// Package postgres 管理对象发布和持久回收记录，使失败写入与已发布内容隔离。
package postgres

import (
	"context"
	"errors"
	"fmt"
	"log"
	"time"

	"github.com/jackc/pgx/v5"
	"lan-share/api/internal/domain"
)

const queueObjectSQL = "INSERT INTO asset_object_cleanup (driver, object_key) VALUES ($1, $2)"

// publish 先持久登记新键，再持有行锁写对象；元数据与撤销回收标记一并提交。
func (r AssetRepository) publish(ctx context.Context, asset domain.Asset, write func() error, commit func(pgx.Tx) error) error {
	_, err := r.pool.Exec(ctx, `INSERT INTO asset_object_cleanup (driver,object_key,retry_at)
 VALUES ($1,$2,now()+interval '1 minute')`, asset.StorageDriver, asset.StoredKey)
	if err != nil {
		return publishError(asset, "reserve", err)
	}
	stage := "lock"
	err = pgx.BeginFunc(ctx, r.pool, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, "DELETE FROM asset_object_cleanup WHERE driver=$1 AND object_key=$2", asset.StorageDriver, asset.StoredKey)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 1 {
			return errors.New("object reservation expired")
		}
		stage = "put"
		if err = write(); err != nil {
			return err
		}
		stage = "metadata"
		if err = commit(tx); err != nil {
			return err
		}
		stage = "commit"
		return nil
	})
	if err != nil {
		return publishError(asset, stage, err)
	}
	return nil
}

// publishError 在现有 API 日志中留下阶段、资产和底层原因，不输出正文。
func publishError(asset domain.Asset, stage string, err error) error {
	log.Printf("asset publish failed id=%.64q driver=%q stage=%s reason=%.320q", asset.ID, asset.StorageDriver, stage, err.Error())
	return fmt.Errorf("publish asset (%s): %w", stage, err)
}

// CleanOne 锁定一个到期的回收项，失败时推迟重试，支持多个 API 进程共同消费。
func (r AssetRepository) CleanOne(ctx context.Context, driver domain.StorageDriver, remove func(context.Context, string) error) (bool, error) {
	var key string
	err := pgx.BeginFunc(ctx, r.pool, func(tx pgx.Tx) error {
		err := tx.QueryRow(ctx, `SELECT object_key FROM asset_object_cleanup
   WHERE driver=$1 AND retry_at<=now() ORDER BY retry_at LIMIT 1 FOR UPDATE SKIP LOCKED`, driver).Scan(&key)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		if err = remove(ctx, key); err != nil {
			log.Printf("object cleanup deferred driver=%q key=%.128q stage=delete reason=%.320q", driver, key, err.Error())
			_, err = tx.Exec(ctx, "UPDATE asset_object_cleanup SET retry_at=now()+interval '1 minute' WHERE driver=$1 AND object_key=$2", driver, key)
			return err
		}
		_, err = tx.Exec(ctx, "DELETE FROM asset_object_cleanup WHERE driver=$1 AND object_key=$2", driver, key)
		return err
	})
	return key != "", err
}

// RunCleanup 持续回收已退役对象；队列为空或数据库故障时等待，关闭服务时退出。
func (r AssetRepository) RunCleanup(ctx context.Context, driver domain.StorageDriver, remove func(context.Context, string) error) {
	log.Printf("object cleanup started driver=%q", driver)
	defer log.Printf("object cleanup stopped driver=%q", driver)
	var processed int
	for ctx.Err() == nil {
		attempt, cancel := context.WithTimeout(ctx, 30*time.Second)
		found, err := r.CleanOne(attempt, driver, remove)
		cancel()
		if err != nil && ctx.Err() == nil {
			log.Printf("object cleanup failed driver=%q reason=%.320q", driver, err.Error())
		}
		if found && err == nil {
			processed++
		}
		if processed > 0 && (!found || err != nil || processed == 100) {
			log.Printf("object cleanup processed driver=%q count=%d", driver, processed)
			processed = 0
		}
		if found && err == nil {
			continue
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(15 * time.Second):
		}
	}
}
