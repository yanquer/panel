// 使用独立 PostgreSQL schema 和测试对象存储验证元数据提交失败时的可见内容。
package postgres_test

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"lan-share/api/internal/domain"
	"lan-share/api/internal/repository/postgres"
	"lan-share/api/internal/service"
	"lan-share/api/internal/storage"
)

var pgPort = flag.Uint("panel-test-pg-port", 0, "独占回环 PostgreSQL 测试实例的映射端口")

var minioPort = flag.Uint("panel-test-minio-port", 0, "独占回环 MinIO 测试实例的映射端口")

// testStorage 仅连接指定回环测试服务；缺省使用用例独占的临时目录。
func testStorage(t *testing.T) (storage.Store, domain.StorageDriver) {
	t.Helper()
	if *minioPort == 0 {
		store, err := storage.NewLocalStore(t.TempDir())
		if err != nil {
			t.Fatal(err)
		}
		return store, domain.StorageDriverLocal
	}
	store, err := storage.NewMinioStore(context.Background(), storage.MinioConfig{
		Endpoint: fmt.Sprintf("127.0.0.1:%d", *minioPort), AccessKey: "review-local", SecretKey: "review-local-only", Bucket: "panel-review"})
	if err != nil {
		t.Fatal(err)
	}
	return store, domain.StorageDriverMinio
}

// testPool 为单个用例创建独立 schema，结束时仅回收本用例的数据。
func testPool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	if *pgPort == 0 {
		t.Skip("需显式指定独占 PostgreSQL 测试端口")
	}
	ctx := context.Background()
	cfg, err := pgxpool.ParseConfig(fmt.Sprintf("postgres://postgres:panel-review-only@127.0.0.1:%d/panel_review?sslmode=disable", *pgPort))
	if err != nil {
		t.Fatal(err)
	}
	admin, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(admin.Close)
	schema := fmt.Sprintf("review_%d", time.Now().UnixNano())
	name := pgx.Identifier{schema}.Sanitize()
	if _, err := admin.Exec(ctx, "CREATE SCHEMA "+name); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if _, err := admin.Exec(ctx, "DROP SCHEMA "+name+" CASCADE"); err != nil {
			t.Error(err)
		}
	})
	cfg = cfg.Copy()
	cfg.ConnConfig.RuntimeParams["search_path"] = schema
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	return pool
}

// TestRejectedUpdateKeepsContent 通过真实数据库拒绝编辑，核对旧记录及存储字节。
func TestRejectedUpdateKeepsContent(t *testing.T) {
	ctx := context.Background()
	pool := testPool(t)
	repo := postgres.NewAssetRepository(pool)
	if err := repo.EnsureSchema(ctx); err != nil {
		t.Fatal(err)
	}
	store, driver := testStorage(t)
	svc := service.NewAssetService(repo, store, driver)
	old, err := svc.CreateSnippet(ctx, service.CreateSnippetInput{Title: "初稿", Content: "旧正文"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, "ALTER TABLE assets ADD CHECK (title <> '拒绝')"); err != nil {
		t.Fatal(err)
	}
	content := "替换正文"
	if _, err := svc.Update(ctx, service.UpdateAssetInput{ID: old.ID, Title: "拒绝", Content: &content}); err == nil {
		t.Fatal("expected database rejection")
	}
	got, err := svc.OpenContent(ctx, old.ID, false)
	if err != nil {
		t.Fatal(err)
	}
	defer got.Object.Body.Close()
	data, err := io.ReadAll(got.Object.Body)
	if err != nil || string(data) != old.TextContent || got.Asset.Title != old.Title {
		t.Fatalf("after rejection: title=%q download=%q err=%v", got.Asset.Title, data, err)
	}
	assertObject(t, store, old.StoredKey, old.TextContent)
	// 文件创建与便签编辑使用同一发布协议，两次失败各留下一个可重试的回收项。
	if _, err = svc.CreateFile(ctx, service.CreateFileInput{FileName: "拒绝", Content: []byte("pending")}); err == nil {
		t.Fatal("expected failed create")
	}
	var keys []string
	if err = pool.QueryRow(ctx, "SELECT array_agg(object_key) FROM asset_object_cleanup").Scan(&keys); err != nil || len(keys) != 2 {
		t.Fatalf("queue: %v %v", keys, err)
	}
	drain(t, pool, driver, store, 2)
	for _, key := range keys {
		if _, err := store.Stat(ctx, key); err == nil {
			t.Fatalf("orphan remains: %q", key)
		}
	}
	assertObject(t, store, old.StoredKey, old.TextContent)
}

// assertObject 核对实际对象字节，避免仅验证数据库中的正文副本。
func assertObject(t *testing.T, store storage.Store, key, content string) {
	t.Helper()
	obj, err := store.Get(context.Background(), key)
	if err != nil {
		t.Fatal(err)
	}
	defer obj.Body.Close()
	data, err := io.ReadAll(obj.Body)
	if err != nil || string(data) != content {
		t.Fatalf("stored bytes %q, err=%v", data, err)
	}
}

// drain 模拟进程重启与重试到期，检查所有回收项均有最终结果。
func drain(t *testing.T, pool *pgxpool.Pool, driver domain.StorageDriver, store storage.Store, want int) {
	t.Helper()
	ctx := context.Background()
	if _, err := pool.Exec(ctx, "UPDATE asset_object_cleanup SET retry_at=now()"); err != nil {
		t.Fatal(err)
	}
	repo := postgres.NewAssetRepository(pool)
	for i := 0; i <= want; i++ {
		got, err := repo.CleanOne(ctx, driver, store.Delete)
		if err != nil || got != (i < want) {
			t.Fatalf("cleanup %d: got=%v err=%v", i, got, err)
		}
	}
}

// TestDeleteAndCleanupRetry 验证删除拒绝时对象可读，提交后立即不可见，清理失败可重试。
func TestDeleteAndCleanupRetry(t *testing.T) {
	ctx := context.Background()
	pool := testPool(t)
	repo := postgres.NewAssetRepository(pool)
	if err := repo.EnsureSchema(ctx); err != nil {
		t.Fatal(err)
	}
	store, driver := testStorage(t)
	svc := service.NewAssetService(repo, store, driver)
	a, err := svc.CreateFile(ctx, service.CreateFileInput{FileName: "demo.txt", Content: []byte("file")})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = pool.Exec(ctx, "CREATE TABLE hold (id text REFERENCES assets)"); err != nil {
		t.Fatal(err)
	}
	if _, err = pool.Exec(ctx, "INSERT INTO hold VALUES ($1)", a.ID); err != nil {
		t.Fatal(err)
	}
	if err = svc.Delete(ctx, a.ID); err == nil {
		t.Fatal("expected database rejection")
	}
	assertObject(t, store, a.StoredKey, "file")
	if _, err = pool.Exec(ctx, "DELETE FROM hold"); err != nil {
		t.Fatal(err)
	}
	opened, err := svc.OpenContent(ctx, a.ID, false)
	if err != nil {
		t.Fatal(err)
	}
	defer opened.Object.Body.Close()
	if err = svc.Delete(ctx, a.ID); err != nil {
		t.Fatal(err)
	}
	if _, err = svc.OpenContent(ctx, a.ID, false); !errors.Is(err, domain.ErrAssetNotFound) {
		t.Fatal(err)
	}
	got, err := repo.CleanOne(ctx, driver, func(context.Context, string) error { return errors.New("test storage offline") })
	if err != nil || !got {
		t.Fatalf("defer: %v %v", got, err)
	}
	got, err = repo.CleanOne(ctx, driver, store.Delete)
	if err != nil || got {
		t.Fatalf("unexpected immediate retry: %v %v", got, err)
	}
	assertObject(t, store, a.StoredKey, "file")
	drain(t, pool, driver, store, 1)
	if _, err = store.Stat(ctx, a.StoredKey); err == nil {
		t.Fatal("deleted object remains")
	}
	data, err := io.ReadAll(opened.Object.Body)
	if err != nil || string(data) != "file" {
		t.Fatalf("open download after deletion: %q %v", data, err)
	}
}

// TestConcurrentEdits 验证并发正文编辑与只改标题交错时，当前键和正文始终对应。
func TestConcurrentEdits(t *testing.T) {
	ctx := context.Background()
	pool := testPool(t)
	repo := postgres.NewAssetRepository(pool)
	if err := repo.EnsureSchema(ctx); err != nil {
		t.Fatal(err)
	}
	store, driver := testStorage(t)
	svc := service.NewAssetService(repo, store, driver)
	a, err := svc.CreateSnippet(ctx, service.CreateSnippetInput{Title: "初稿", Content: "旧正文"})
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i := range 8 {
		wg.Go(func() {
			<-start
			content := fmt.Sprintf("正文%d", i)
			updated, e := svc.Update(ctx, service.UpdateAssetInput{ID: a.ID, Title: content, Content: &content})
			if e != nil {
				t.Error(e)
				return
			}
			if updated.TextContent != content {
				t.Errorf("returned %q", updated.TextContent)
			}
			// 用更新前的快照模拟读取和重命名请求交错，仓储只应修改标题。
			stale := a
			stale.Title = "重命名"
			if _, e = repo.Update(ctx, stale, nil); e != nil {
				t.Error(e)
			}
			read, e := svc.OpenContent(ctx, a.ID, false)
			if e != nil {
				t.Error(e)
				return
			}
			defer read.Object.Body.Close()
			body, e := io.ReadAll(read.Object.Body)
			if e != nil || string(body) != read.Asset.TextContent {
				t.Errorf("read mismatch %q %v", body, e)
			}
		})
	}
	close(start)
	wg.Wait()
	current, err := svc.Get(ctx, a.ID)
	if err != nil {
		t.Fatal(err)
	}
	if current.TextContent == a.TextContent || current.StoredKey == a.StoredKey {
		t.Fatal("stale rename restored initial content")
	}
	drain(t, pool, driver, store, 8)
	assertObject(t, store, current.StoredKey, current.TextContent)
}

// TestInterruptedPut 验证未完成的写入不会发布，清理器跳过仍在写入的键。
func TestInterruptedPut(t *testing.T) {
	ctx := context.Background()
	pool := testPool(t)
	repo := postgres.NewAssetRepository(pool)
	if err := repo.EnsureSchema(ctx); err != nil {
		t.Fatal(err)
	}
	store, driver := testStorage(t)
	a := domain.Asset{ID: "interrupted", StoredKey: fmt.Sprintf("assets/interrupted-%d", time.Now().UnixNano()), StorageDriver: driver}
	// 让该用例的预约立即到期，确保使用行锁而非宽限期来保护正在写入的对象。
	if _, err := pool.Exec(ctx, `CREATE FUNCTION due_now() RETURNS trigger LANGUAGE plpgsql AS $$
	BEGIN NEW.retry_at := now(); RETURN NEW; END $$;
	CREATE TRIGGER due_now BEFORE INSERT ON asset_object_cleanup FOR EACH ROW EXECUTE FUNCTION due_now()`); err != nil {
		t.Fatal(err)
	}
	started := make(chan struct{})
	release := make(chan struct{})
	done := make(chan error, 1)
	defer func() {
		select {
		case <-release:
		default:
			close(release)
		}
	}()
	go func() {
		_, err := repo.Create(ctx, a, func() error {
			close(started)
			<-release
			return errors.New("injected put failure")
		})
		done <- err
	}()
	select {
	case <-started:
	case err := <-done:
		t.Fatalf("publish: %v", err)
	case <-time.After(5 * time.Second):
		t.Fatal("write not reached")
	}
	got, err := repo.CleanOne(ctx, driver, func(context.Context, string) error { t.Error("deleted live reservation"); return nil })
	if err != nil || got {
		t.Fatalf("cleanup during put: %v %v", got, err)
	}
	close(release)
	if err = <-done; err == nil {
		t.Fatal("expected put failure")
	}
	if _, err = repo.GetByID(ctx, a.ID); !errors.Is(err, domain.ErrAssetNotFound) {
		t.Fatal(err)
	}
	drain(t, pool, driver, store, 1)
}
