// Package service 实现资产共享的核心业务流程，解决上传、查询、预览与删除的统一编排问题。
package service

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"path/filepath"
	"strings"
	"time"

	"lan-share/api/internal/domain"
	"lan-share/api/internal/metadata"
	"lan-share/api/internal/preview"
	"lan-share/api/internal/storage"
)

type AssetRepository interface {
	Create(ctx context.Context, asset domain.Asset, write func() error) (domain.Asset, error)
	GetByID(ctx context.Context, id string) (domain.Asset, error)
	List(ctx context.Context, filter domain.ListFilter) ([]domain.Asset, error)
	Update(ctx context.Context, asset domain.Asset, write func() error) (domain.Asset, error)
	Delete(ctx context.Context, id string) error
}

type AssetService struct {
	repo   AssetRepository
	store  storage.Store
	driver domain.StorageDriver
}

type CreateSnippetInput struct {
	Title      string
	Content    string
	UploaderIP string
}

type CreateFileInput struct {
	FileName   string
	Content    []byte
	UploaderIP string
}

type UpdateAssetInput struct {
	ID      string
	Title   string
	Content *string
}

type ContentResult struct {
	Asset   domain.Asset
	Object  storage.ObjectReader
	Inline  bool
	Preview bool
}

const multipartUploadOverheadBytes int64 = 10 * 1024 * 1024

// UploadReader 封装上传文件读取和单文件大小限制校验。
type UploadReader struct {
	maxBytes int64
}

// NewAssetService 创建资产服务并注入仓储与存储实现。
func NewAssetService(repo AssetRepository, store storage.Store, driver domain.StorageDriver) AssetService {
	return AssetService{repo: repo, store: store, driver: driver}
}

// NewUploadReader 创建带单文件大小限制的上传读取器。
func NewUploadReader(maxBytes int64) UploadReader {
	return UploadReader{maxBytes: maxBytes}
}

// MaxBytes 返回允许保存的单文件最大字节数。
func (r UploadReader) MaxBytes() int64 {
	return r.maxBytes
}

// MaxRequestBytes 返回 multipart 请求体读取保护上限。
func (r UploadReader) MaxRequestBytes() int64 {
	return r.maxBytes + multipartUploadOverheadBytes
}

// Read 在限制内读取上传文件内容，超出单文件上限时返回业务错误。
func (r UploadReader) Read(reader io.Reader) ([]byte, error) {
	payload, err := io.ReadAll(io.LimitReader(reader, r.maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(payload)) > r.maxBytes {
		return nil, domain.ErrPayloadTooLarge
	}
	return payload, nil
}

// CreateSnippet 创建文字便签并把内容存入统一对象存储。
func (s AssetService) CreateSnippet(ctx context.Context, input CreateSnippetInput) (domain.Asset, error) {
	payload, meta, err := snippetPayload(input.Content)
	if err != nil {
		return domain.Asset{}, err
	}
	asset := buildAsset(domain.AssetKindSnippet, cleanTitle(input.Title, "新便签"), "snippet.txt", "text/plain; charset=utf-8", payload, meta, s.driver, input.UploaderIP)
	asset.TextContent = input.Content
	return s.persist(ctx, asset, payload)
}

// CreateFile 创建图片或通用文件资产并提取必要属性。
func (s AssetService) CreateFile(ctx context.Context, input CreateFileInput) (domain.Asset, error) {
	if len(input.Content) == 0 || strings.TrimSpace(input.FileName) == "" {
		return domain.Asset{}, domain.ErrInvalidInput
	}
	mimeType := http.DetectContentType(input.Content)
	meta := metadata.FromBytes(mimeType, input.Content)
	kind := detectAssetKind(mimeType)
	asset := buildAsset(kind, cleanTitle(input.FileName, input.FileName), input.FileName, mimeType, input.Content, meta, s.driver, input.UploaderIP)
	return s.persist(ctx, asset, input.Content)
}

// List 返回按时间倒序排列的资产列表。
func (s AssetService) List(ctx context.Context, filter domain.ListFilter) ([]domain.Asset, error) {
	return s.repo.List(ctx, filter)
}

// Get 读取指定资产详情。
func (s AssetService) Get(ctx context.Context, id string) (domain.Asset, error) {
	return s.repo.GetByID(ctx, id)
}

// OpenContent 打开资产内容流，供下载或预览接口复用。
func (s AssetService) OpenContent(ctx context.Context, id string, previewMode bool) (ContentResult, error) {
	asset, err := s.repo.GetByID(ctx, id)
	if err != nil {
		return ContentResult{}, err
	}
	if previewMode && asset.PreviewKind == domain.PreviewKindUnsupported {
		return ContentResult{}, domain.ErrPreviewBlocked
	}
	// 便签正文已随元数据提交；读取同一快照也兼容历史版本的存储键。
	if asset.Kind == domain.AssetKindSnippet && asset.TextContent != "" {
		object := storage.ObjectReader{Body: io.NopCloser(strings.NewReader(asset.TextContent)), Info: storage.ObjectInfo{Key: asset.StoredKey, Size: int64(len(asset.TextContent)), ContentType: asset.MimeType}}
		return ContentResult{Asset: asset, Object: object, Inline: previewMode, Preview: previewMode}, nil
	}
	if asset.StorageDriver != s.driver {
		return ContentResult{}, fmt.Errorf("asset storage driver %q unavailable", asset.StorageDriver)
	}
	object, err := s.store.Get(ctx, asset.StoredKey)
	if err != nil {
		// 元数据读取与打开对象之间可能发生删除，复核记录以区分并发删除和存储故障。
		if _, lookupErr := s.repo.GetByID(ctx, id); errors.Is(lookupErr, domain.ErrAssetNotFound) {
			return ContentResult{}, lookupErr
		}
		return ContentResult{}, err
	}
	return ContentResult{Asset: asset, Object: object, Inline: previewMode, Preview: previewMode}, nil
}

// Update 更新资产标题，并在便签场景下同步更新正文与元数据。
func (s AssetService) Update(ctx context.Context, input UpdateAssetInput) (domain.Asset, error) {
	asset, err := s.repo.GetByID(ctx, input.ID)
	if err != nil {
		return domain.Asset{}, err
	}
	asset.Title = resolveAssetTitle(asset, input.Title)
	if input.Content == nil {
		return s.repo.Update(ctx, asset, nil)
	}
	if asset.Kind != domain.AssetKindSnippet {
		return domain.Asset{}, domain.ErrInvalidInput
	}
	payload, meta, err := snippetPayload(*input.Content)
	if err != nil {
		return domain.Asset{}, err
	}
	asset = applySnippetUpdate(asset, payload, meta)
	asset.StoredKey = storageKey(newID(), asset.OriginalName)
	asset.StorageDriver = s.driver
	return s.repo.Update(ctx, asset, s.writeObject(ctx, asset, payload))
}

// Delete 删除资产记录及其对应对象内容。
func (s AssetService) Delete(ctx context.Context, id string) error {
	return s.repo.Delete(ctx, id)
}

// persist 持久化对象内容与元数据记录。
func (s AssetService) persist(ctx context.Context, asset domain.Asset, payload []byte) (domain.Asset, error) {
	return s.repo.Create(ctx, asset, s.writeObject(ctx, asset, payload))
}

// writeObject 提供事务内的对象写入步骤；仓储登记待回收键后才开始上传。
func (s AssetService) writeObject(ctx context.Context, asset domain.Asset, payload []byte) func() error {
	return func() error {
		info, err := s.store.Put(ctx, storage.PutInput{Key: asset.StoredKey, ContentType: asset.MimeType, Reader: bytes.NewReader(payload), Size: int64(len(payload))})
		if err == nil && info.Size != int64(len(payload)) {
			return io.ErrShortWrite
		}
		return err
	}
}

// buildAsset 构造统一的资产元数据模型。
func buildAsset(kind domain.AssetKind, title string, originalName string, mimeType string, payload []byte, meta metadata.Result, driver domain.StorageDriver, uploaderIP string) domain.Asset {
	id := newID()
	hash := sumSHA256(payload)
	storedKey := storageKey(id, originalName)
	return domain.Asset{ID: id, Kind: kind, Title: title, OriginalName: originalName, StoredKey: storedKey, MimeType: mimeType, SizeBytes: int64(len(payload)), SHA256: hash, PreviewKind: preview.Detect(kind, mimeType), Width: meta.Width, Height: meta.Height, CharCount: meta.CharCount, StorageDriver: driver, UploaderIP: uploaderIP, CreatedAt: time.Now().UTC()}
}

// detectAssetKind 根据 MIME 判断资产大类。
func detectAssetKind(mimeType string) domain.AssetKind {
	if strings.HasPrefix(mimeType, "image/") {
		return domain.AssetKindImage
	}
	return domain.AssetKindFile
}

// cleanTitle 统一整理标题文本，避免展示名称为空。
func cleanTitle(raw string, fallback string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return fallback
	}
	return trimmed
}

// resolveAssetTitle 根据资产类型整理编辑后的展示标题。
func resolveAssetTitle(asset domain.Asset, raw string) string {
	fallback := asset.OriginalName
	if asset.Kind == domain.AssetKindSnippet {
		fallback = "新便签"
	}
	return cleanTitle(raw, fallback)
}

// snippetPayload 校验便签正文并按原始字节生成元数据。
func snippetPayload(content string) ([]byte, metadata.Result, error) {
	if strings.TrimSpace(content) == "" {
		return nil, metadata.Result{}, domain.ErrInvalidInput
	}
	payload := []byte(content)
	return payload, metadata.FromBytes("text/plain; charset=utf-8", payload), nil
}

// applySnippetUpdate 把便签正文更新同步映射回资产元数据。
func applySnippetUpdate(asset domain.Asset, payload []byte, meta metadata.Result) domain.Asset {
	asset.TextContent = string(payload)
	asset.MimeType = "text/plain; charset=utf-8"
	asset.SizeBytes = int64(len(payload))
	asset.SHA256 = sumSHA256(payload)
	asset.CharCount = meta.CharCount
	return asset
}

// newID 生成用于资产主键的随机十六进制标识。
func newID() string {
	buf := make([]byte, 16)
	_, _ = rand.Read(buf)
	return hex.EncodeToString(buf)
}

// sumSHA256 计算上传内容的哈希值，便于属性展示与后续排查。
func sumSHA256(payload []byte) string {
	sum := sha256.Sum256(payload)
	return hex.EncodeToString(sum[:])
}

// storageKey 生成对象存储中的稳定键名。
func storageKey(id string, originalName string) string {
	ext := filepath.Ext(originalName)
	return fmt.Sprintf("assets/%s%s", id, strings.ToLower(ext))
}

// DownloadName 返回下载时推荐使用的文件名。
func DownloadName(asset domain.Asset) string {
	if asset.Kind == domain.AssetKindSnippet {
		return titleWithExt(asset.Title, ".txt")
	}
	return asset.OriginalName
}

// titleWithExt 为便签标题补全下载后缀。
func titleWithExt(title string, ext string) string {
	base := strings.TrimSpace(title)
	if strings.HasSuffix(strings.ToLower(base), ext) {
		return base
	}
	return mime.QEncoding.Encode("utf-8", base) + ext
}
