// Package http 实现局域网共享服务的 HTTP 入口，解决外部请求与内部业务能力之间的协议转换问题。
package http

import (
	"encoding/json"
	"errors"
	"io"
	"log"
	"mime"
	"net"
	stdhttp "net/http"
	"strconv"
	"strings"
	"time"

	"lan-share/api/internal/auth"
	"lan-share/api/internal/domain"
	"lan-share/api/internal/service"
)

type Handler struct {
	assets       service.AssetService
	session      auth.SessionManager
	uploadReader service.UploadReader
}

type unlockRequest struct {
	Password string `json:"password"`
}

type snippetRequest struct {
	Title   string `json:"title"`
	Content string `json:"content"`
}

type updateAssetRequest struct {
	Title   *string `json:"title"`
	Content *string `json:"content,omitempty"`
}

// NewHandler 创建 API 处理器并注入业务依赖。
func NewHandler(assets service.AssetService, session auth.SessionManager, maxUploadBytes int64) Handler {
	return Handler{assets: assets, session: session, uploadReader: service.NewUploadReader(maxUploadBytes)}
}

// Unlock 校验管理口令并写入管理态 Cookie。
func (h Handler) Unlock(w stdhttp.ResponseWriter, r *stdhttp.Request) {
	request := unlockRequest{}
	if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
		writeError(w, domain.ErrInvalidInput)
		return
	}
	if !h.session.ValidatePassword(request.Password) {
		writeError(w, domain.ErrUnauthorized)
		return
	}
	stdhttp.SetCookie(w, h.adminCookie())
	writeJSON(w, stdhttp.StatusOK, map[string]bool{"ok": true})
}

// CreateSnippet 创建文字便签资产。
func (h Handler) CreateSnippet(w stdhttp.ResponseWriter, r *stdhttp.Request) {
	request := snippetRequest{}
	if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
		writeError(w, domain.ErrInvalidInput)
		return
	}
	asset, err := h.assets.CreateSnippet(r.Context(), service.CreateSnippetInput{Title: request.Title, Content: request.Content, UploaderIP: clientIP(r)})
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, stdhttp.StatusCreated, asset)
}

// CreateFile 处理图片和文件上传请求。
func (h Handler) CreateFile(w stdhttp.ResponseWriter, r *stdhttp.Request) {
	sourceIP := clientIP(r)
	r.Body = stdhttp.MaxBytesReader(w, r.Body, h.uploadReader.MaxRequestBytes())
	file, header, err := r.FormFile("file")
	if err != nil {
		if isRequestTooLarge(err) {
			log.Printf("upload rejected source=%s reason=request_too_large max_bytes=%d", sourceIP, h.uploadReader.MaxBytes())
			writeError(w, domain.ErrPayloadTooLarge)
			return
		}
		log.Printf("upload invalid source=%s error=%v", sourceIP, err)
		writeError(w, domain.ErrInvalidInput)
		return
	}
	defer file.Close()
	if r.MultipartForm != nil {
		defer r.MultipartForm.RemoveAll()
	}
	payload, err := h.uploadReader.Read(file)
	if err != nil {
		if errors.Is(err, domain.ErrPayloadTooLarge) {
			log.Printf("upload rejected source=%s file=%q reason=file_too_large max_bytes=%d", sourceIP, header.Filename, h.uploadReader.MaxBytes())
			writeJSON(w, stdhttp.StatusRequestEntityTooLarge, errorBody{Message: err.Error(), MaxBytes: h.uploadReader.MaxBytes()})
			return
		}
		log.Printf("upload read failed source=%s file=%q error=%v", sourceIP, header.Filename, err)
		writeError(w, err)
		return
	}
	log.Printf("upload accepted source=%s file=%q size_bytes=%d", sourceIP, header.Filename, len(payload))
	asset, err := h.assets.CreateFile(r.Context(), service.CreateFileInput{FileName: header.Filename, Content: payload, UploaderIP: sourceIP})
	if err != nil {
		log.Printf("upload persist failed source=%s file=%q size_bytes=%d error=%v", sourceIP, header.Filename, len(payload), err)
		writeError(w, err)
		return
	}
	writeJSON(w, stdhttp.StatusCreated, asset)
}

// ListAssets 返回按类型过滤后的资产列表。
func (h Handler) ListAssets(w stdhttp.ResponseWriter, r *stdhttp.Request) {
	filter := parseListFilter(r)
	assets, err := h.assets.List(r.Context(), filter)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, stdhttp.StatusOK, map[string]any{"items": assets})
}

// GetAsset 返回单个资产详情。
func (h Handler) GetAsset(w stdhttp.ResponseWriter, r *stdhttp.Request) {
	asset, err := h.assets.Get(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, stdhttp.StatusOK, asset)
}

// UpdateAsset 更新指定资产的标题与便签正文。
func (h Handler) UpdateAsset(w stdhttp.ResponseWriter, r *stdhttp.Request) {
	if !h.isAdmin(r) {
		writeError(w, domain.ErrUnauthorized)
		return
	}
	request := updateAssetRequest{}
	if err := json.NewDecoder(r.Body).Decode(&request); err != nil || request.Title == nil {
		writeError(w, domain.ErrInvalidInput)
		return
	}
	asset, err := h.assets.Update(r.Context(), service.UpdateAssetInput{ID: r.PathValue("id"), Title: *request.Title, Content: request.Content})
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, stdhttp.StatusOK, asset)
}

// GetContent 输出资产原始内容，用于下载。
func (h Handler) GetContent(w stdhttp.ResponseWriter, r *stdhttp.Request) {
	h.writeObject(w, r, false)
}

// GetPreview 输出资产预览内容，用于前端内嵌展示。
func (h Handler) GetPreview(w stdhttp.ResponseWriter, r *stdhttp.Request) {
	h.writeObject(w, r, true)
}

// DeleteAsset 删除指定资产。
func (h Handler) DeleteAsset(w stdhttp.ResponseWriter, r *stdhttp.Request) {
	if !h.isAdmin(r) {
		writeError(w, domain.ErrUnauthorized)
		return
	}
	if err := h.assets.Delete(r.Context(), r.PathValue("id")); err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, stdhttp.StatusOK, map[string]bool{"ok": true})
}

// writeObject 复用内容读取逻辑并设置预览/下载响应头。
func (h Handler) writeObject(w stdhttp.ResponseWriter, r *stdhttp.Request, previewMode bool) {
	result, err := h.assets.OpenContent(r.Context(), r.PathValue("id"), previewMode)
	if err != nil {
		writeError(w, err)
		return
	}
	defer result.Object.Body.Close()
	expected := result.Asset.SizeBytes
	if result.Object.Info.Size != expected {
		log.Printf("asset stream failed id=%q preview=%t stage=size expected=%d stored=%d", result.Asset.ID, previewMode, expected, result.Object.Info.Size)
		writeError(w, errors.New("stored object size mismatch"))
		return
	}
	setObjectHeaders(w, result.Asset, previewMode)
	w.Header().Set("Content-Length", strconv.FormatInt(expected, 10))
	if r.Method == stdhttp.MethodHead {
		return
	}
	written, err := io.Copy(w, result.Object.Body)
	if err == nil && written != expected {
		err = io.ErrUnexpectedEOF
	}
	if err != nil {
		log.Printf("asset stream failed id=%q preview=%t stage=copy expected=%d written=%d reason=%.320q", result.Asset.ID, previewMode, expected, written, err.Error())
		// 响应可能已开始，交给 net/http 中断流，以便客户端识别不完整下载。
		panic(stdhttp.ErrAbortHandler)
	}
}

// adminCookie 构造管理态 Cookie，供解锁成功后写回浏览器。
func (h Handler) adminCookie() *stdhttp.Cookie {
	expires := time.Now().Add(12 * time.Hour).Truncate(time.Second)
	return &stdhttp.Cookie{Name: auth.CookieName, Value: h.session.IssueToken(expires), Path: "/", HttpOnly: true, SameSite: stdhttp.SameSiteLaxMode, Expires: expires}
}

// isAdmin 判断当前请求是否已经进入管理态。
func (h Handler) isAdmin(r *stdhttp.Request) bool {
	cookie, err := r.Cookie(auth.CookieName)
	return err == nil && h.session.ValidateToken(cookie.Value)
}

// parseListFilter 把查询参数映射为资产筛选条件。
func parseListFilter(r *stdhttp.Request) domain.ListFilter {
	kind := strings.TrimSpace(r.URL.Query().Get("kind"))
	if kind == "" {
		return domain.ListFilter{}
	}
	value := domain.AssetKind(kind)
	return domain.ListFilter{Kind: &value}
}

// isRequestTooLarge 判断 multipart 请求是否在读取阶段超过 HTTP 请求体上限。
func isRequestTooLarge(err error) bool {
	var maxBytesError *stdhttp.MaxBytesError
	return errors.As(err, &maxBytesError)
}

// clientIP 提取当前请求来源 IP 便于展示上传来源。
func clientIP(r *stdhttp.Request) string {
	if forwarded := strings.TrimSpace(r.Header.Get("X-Forwarded-For")); forwarded != "" {
		return strings.Split(forwarded, ",")[0]
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

// setObjectHeaders 根据预览模式设置内容类型与下载头。
func setObjectHeaders(w stdhttp.ResponseWriter, asset domain.Asset, previewMode bool) {
	w.Header().Set("Content-Type", asset.MimeType)
	disposition := "attachment"
	if previewMode {
		disposition = "inline"
		if asset.PreviewKind == domain.PreviewKindText {
			_, params, _ := mime.ParseMediaType(asset.MimeType)
			w.Header().Set("Content-Type", mime.FormatMediaType("text/plain", params))
			w.Header().Set("X-Content-Type-Options", "nosniff")
		}
	}
	w.Header().Set("Content-Disposition", mime.FormatMediaType(disposition, map[string]string{"filename": service.DownloadName(asset)}))
}
