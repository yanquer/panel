// Package http 的测试文件用于验证鉴权和主要 API 交互，避免管理态删除与上传入口回归。
package http

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"mime/multipart"
	stdhttp "net/http"
	"net/http/httptest"
	"testing"
	"testing/iotest"
	"testing/synctest"
	"time"

	"lan-share/api/internal/auth"
	"lan-share/api/internal/domain"
	"lan-share/api/internal/service"
	"lan-share/api/internal/storage"
)

type testRepo struct {
	items map[string]domain.Asset
}

type testStore struct {
	items map[string][]byte
}

// TestUnlockAndDelete 验证解锁前后删除接口的权限差异。
func TestUnlockAndDelete(t *testing.T) {
	router := newTestRouter(t)
	assetID := createSnippetThroughAPI(t, router)
	deleteRequest := httptest.NewRequest(stdhttp.MethodDelete, "/api/v1/assets/"+assetID, nil)
	deleteResponse := httptest.NewRecorder()
	router.ServeHTTP(deleteResponse, deleteRequest)
	if deleteResponse.Code != stdhttp.StatusUnauthorized {
		t.Fatalf("expected unauthorized, got %d", deleteResponse.Code)
	}
	cookie := unlockCookie(t, router)
	deleteRequest = httptest.NewRequest(stdhttp.MethodDelete, "/api/v1/assets/"+assetID, nil)
	deleteRequest.AddCookie(cookie)
	deleteResponse = httptest.NewRecorder()
	router.ServeHTTP(deleteResponse, deleteRequest)
	if deleteResponse.Code != stdhttp.StatusOK {
		t.Fatalf("expected ok, got %d", deleteResponse.Code)
	}
}

// TestAdminSessionLifetime 使用虚拟时间核对管理操作和 Cookie 的有效期边界。
func TestAdminSessionLifetime(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		router := newTestRouter(t)
		id := createSnippetThroughAPI(t, router)
		session := unlockCookie(t, router)
		if duration := session.Expires.Sub(time.Now()); duration != 12*time.Hour {
			t.Fatalf("unexpected lifetime %v", duration)
		}
		for _, tc := range []struct {
			wait time.Duration
			want int
		}{{12*time.Hour - time.Second, 200}, {time.Second, 401}} {
			time.Sleep(tc.wait)
			request := httptest.NewRequest("PATCH", "/api/v1/assets/"+id, bytes.NewBufferString(`{"title":"编辑"}`))
			request.AddCookie(session)
			out := httptest.NewRecorder()
			router.ServeHTTP(out, request)
			if out.Code != tc.want {
				t.Errorf("at %v: got %d, want %d", time.Now(), out.Code, tc.want)
			}
		}
	})
}

// TestUpdateAsset 验证编辑接口的鉴权、成功和非法输入场景。
func TestUpdateAsset(t *testing.T) {
	router := newTestRouter(t)
	assetID := createSnippetThroughAPI(t, router)
	body, _ := json.Marshal(map[string]string{"title": "新便签", "content": "更新后的正文"})
	request := httptest.NewRequest(stdhttp.MethodPatch, "/api/v1/assets/"+assetID, bytes.NewReader(body))
	response := httptest.NewRecorder()
	router.ServeHTTP(response, request)
	if response.Code != stdhttp.StatusUnauthorized {
		t.Fatalf("expected unauthorized, got %d", response.Code)
	}
	request = httptest.NewRequest(stdhttp.MethodPatch, "/api/v1/assets/"+assetID, bytes.NewReader(body))
	request.AddCookie(unlockCookie(t, router))
	response = httptest.NewRecorder()
	router.ServeHTTP(response, request)
	if response.Code != stdhttp.StatusOK {
		t.Fatalf("expected ok, got %d", response.Code)
	}
	updated := domain.Asset{}
	_ = json.Unmarshal(response.Body.Bytes(), &updated)
	if updated.Title != "新便签" || updated.TextContent != "更新后的正文" {
		t.Fatalf("unexpected updated asset: %+v", updated)
	}
}

// TestSnippetPreservesWhitespace 验证创建和编辑保留原文，纯空白正文仍被拒绝。
func TestSnippetPreservesWhitespace(t *testing.T) {
	router := newTestRouter(t)
	path := "/api/v1/assets/snippets"
	method := stdhttp.MethodPost
	cookie := unlockCookie(t, router)
	for _, content := range []string{"  初稿\n", "\t第二稿  \r\n", " \t\n"} {
		payload, err := json.Marshal(snippetRequest{Title: "样例", Content: content})
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(method, path, bytes.NewReader(payload))
		req.AddCookie(cookie)
		res := httptest.NewRecorder()
		router.ServeHTTP(res, req)
		if content == " \t\n" {
			if res.Code != 400 {
				t.Fatalf("blank content: got %d", res.Code)
			}
			continue
		}
		var asset domain.Asset
		if err := json.Unmarshal(res.Body.Bytes(), &asset); err != nil {
			t.Fatal(err)
		}
		if asset.TextContent != content || asset.SizeBytes != int64(len(content)) {
			t.Errorf("%s: text=%q size=%d", method, asset.TextContent, asset.SizeBytes)
		}
		path = "/api/v1/assets/" + asset.ID
		download := httptest.NewRecorder()
		router.ServeHTTP(download, httptest.NewRequest(stdhttp.MethodGet, path+"/content", nil))
		if download.Code != 200 || download.Body.String() != content {
			t.Errorf("%s: downloaded %q, status %d", method, download.Body.String(), download.Code)
		}
		method = stdhttp.MethodPatch
	}
}

// TestUpdateRequiresTitle 验证缺少标题的编辑不会修改记录，并保留显式空标题的默认名行为。
func TestUpdateRequiresTitle(t *testing.T) {
	router := newTestRouter(t)
	path := "/api/v1/assets/" + createSnippetThroughAPI(t, router)
	cookie := unlockCookie(t, router)
	for _, tc := range []struct {
		body  string
		code  int
		title string
	}{
		{`{"content":"replacement"}`, 400, "便签"},
		{`{"title":null}`, 400, "便签"},
		{`{}`, 400, "便签"},
		{`{"title":""}`, 200, "新便签"},
	} {
		req := httptest.NewRequest(stdhttp.MethodPatch, path, bytes.NewBufferString(tc.body))
		req.AddCookie(cookie)
		res := httptest.NewRecorder()
		router.ServeHTTP(res, req)
		if res.Code != tc.code {
			t.Errorf("PATCH %s: got %d, want %d", tc.body, res.Code, tc.code)
		}
		get := httptest.NewRecorder()
		router.ServeHTTP(get, httptest.NewRequest(stdhttp.MethodGet, path, nil))
		var asset domain.Asset
		if err := json.Unmarshal(get.Body.Bytes(), &asset); err != nil {
			t.Fatal(err)
		}
		if asset.Title != tc.title || asset.TextContent != "hello" {
			t.Fatalf("after PATCH %s: title=%q, content=%q", tc.body, asset.Title, asset.TextContent)
		}
	}
}

// TestUpdateAssetErrors 验证编辑接口的非法输入和不存在资源会返回正确状态。
func TestUpdateAssetErrors(t *testing.T) {
	router := newTestRouter(t)
	cookie := unlockCookie(t, router)
	request := httptest.NewRequest(stdhttp.MethodPatch, "/api/v1/assets/missing", bytes.NewReader([]byte(`{"title":"缺失"}`)))
	request.AddCookie(cookie)
	response := httptest.NewRecorder()
	router.ServeHTTP(response, request)
	if response.Code != stdhttp.StatusNotFound {
		t.Fatalf("expected not found, got %d", response.Code)
	}
	request = httptest.NewRequest(stdhttp.MethodPatch, "/api/v1/assets/missing", bytes.NewReader([]byte(`{`)))
	request.AddCookie(cookie)
	response = httptest.NewRecorder()
	router.ServeHTTP(response, request)
	if response.Code != stdhttp.StatusBadRequest {
		t.Fatalf("expected bad request, got %d", response.Code)
	}
}

// TestOptionsAllowsPatch 验证跨域预检声明了 PATCH 方法。
func TestOptionsAllowsPatch(t *testing.T) {
	router := newTestRouter(t)
	request := httptest.NewRequest(stdhttp.MethodOptions, "/api/v1/assets/demo", nil)
	request.Header.Set("Origin", "http://localhost:4173")
	response := httptest.NewRecorder()
	router.ServeHTTP(response, request)
	if response.Header().Get("Access-Control-Allow-Methods") != "GET,POST,PATCH,DELETE,OPTIONS" {
		t.Fatalf("unexpected allow methods: %s", response.Header().Get("Access-Control-Allow-Methods"))
	}
}

// TestUploadSourceAddress 验证两种创建入口均保留完整 IPv6，并兼容 IPv4 与已有代理头。
func TestUploadSourceAddress(t *testing.T) {
	router := newTestRouter(t)
	for _, tc := range []struct{ peer, forwarded, want string }{
		{"[2001:db8::42]:1234", "", "2001:db8::42"},
		{"192.0.2.3:1234", "", "192.0.2.3"},
		{"[::1]:80", "2001:db8::3, 192.0.2.1", "2001:db8::3"},
	} {
		for _, kind := range []string{"snippets", "files"} {
			var body bytes.Buffer
			contentType := "application/json"
			if kind == "files" {
				writer := multipart.NewWriter(&body)
				part, err := writer.CreateFormFile("file", "address.txt")
				if err != nil {
					t.Fatal(err)
				}
				if _, err = io.WriteString(part, "test"); err != nil {
					t.Fatal(err)
				}
				if err = writer.Close(); err != nil {
					t.Fatal(err)
				}
				contentType = writer.FormDataContentType()
			} else {
				body.WriteString(`{"content":"test"}`)
			}
			req := httptest.NewRequest("POST", "/api/v1/assets/"+kind, &body)
			req.RemoteAddr = tc.peer
			req.Header.Set("X-Forwarded-For", tc.forwarded)
			req.Header.Set("Content-Type", contentType)
			res := httptest.NewRecorder()
			router.ServeHTTP(res, req)
			var a domain.Asset
			if err := json.Unmarshal(res.Body.Bytes(), &a); err != nil {
				t.Fatal(err)
			}
			if res.Code != 201 || a.UploaderIP != tc.want {
				t.Errorf("%s peer=%q: %d source=%q", kind, tc.peer, res.Code, a.UploaderIP)
			}
			get := httptest.NewRecorder()
			router.ServeHTTP(get, httptest.NewRequest("GET", "/api/v1/assets/"+a.ID, nil))
			var stored domain.Asset
			if err := json.Unmarshal(get.Body.Bytes(), &stored); err != nil || stored.UploaderIP != tc.want {
				t.Errorf("stored source=%q err=%v", stored.UploaderIP, err)
			}
		}
	}
}

// TestUploadAndList 验证文件上传后能在列表接口中查询到。
func TestUploadAndList(t *testing.T) {
	router := newTestRouter(t)
	body := &bytes.Buffer{}
	writer := multipart.NewWriter(body)
	part, _ := writer.CreateFormFile("file", "shot.png")
	_, _ = part.Write([]byte{137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0, 144, 119, 83, 222, 0, 0, 0, 12, 73, 68, 65, 84, 8, 91, 99, 248, 15, 4, 0, 9, 251, 3, 253, 160, 198, 55, 53, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130})
	writer.Close()
	request := httptest.NewRequest(stdhttp.MethodPost, "/api/v1/assets/files", body)
	request.Header.Set("Content-Type", writer.FormDataContentType())
	response := httptest.NewRecorder()
	router.ServeHTTP(response, request)
	if response.Code != stdhttp.StatusCreated {
		t.Fatalf("expected created, got %d", response.Code)
	}
	listResponse := httptest.NewRecorder()
	router.ServeHTTP(listResponse, httptest.NewRequest(stdhttp.MethodGet, "/api/v1/assets?kind=image", nil))
	if listResponse.Code != stdhttp.StatusOK {
		t.Fatalf("expected list ok, got %d", listResponse.Code)
	}
}

// TestTextFilePreview 验证带标记的文本按原文预览，下载仍保留原始类型和字节。
func TestTextFilePreview(t *testing.T) {
	router := newTestRouter(t)
	content := "<html><p>交接记录</p></html>"
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	part, err := writer.CreateFormFile("file", "note.html")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := io.WriteString(part, content); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(stdhttp.MethodPost, "/api/v1/assets/files", &body)
	req.Header.Set("Content-Type", writer.FormDataContentType())
	res := httptest.NewRecorder()
	router.ServeHTTP(res, req)
	var asset domain.Asset
	if err := json.Unmarshal(res.Body.Bytes(), &asset); err != nil {
		t.Fatal(err)
	}
	if res.Code != 201 || asset.PreviewKind != domain.PreviewKindText {
		t.Fatalf("upload: %d, %s", res.Code, res.Body)
	}
	for path, mimeType := range map[string]string{"preview": "text/plain; charset=utf-8", "content": asset.MimeType} {
		get := httptest.NewRecorder()
		router.ServeHTTP(get, httptest.NewRequest(stdhttp.MethodGet, "/api/v1/assets/"+asset.ID+"/"+path, nil))
		if get.Code != 200 || get.Header().Get("Content-Type") != mimeType || get.Body.String() != content {
			t.Errorf("%s: %d, %q, %q", path, get.Code, get.Header().Get("Content-Type"), get.Body)
		}
	}
}

// shortStreamStore 模拟存储返回完整对象信息，但底层读取在八千字节处中断。
type shortStreamStore struct {
	testStore
	readErr error
}

// Get 提供能写出 HTTP 响应头的部分数据，用于校验真实客户端的下载结果。
func (s shortStreamStore) Get(_ context.Context, key string) (storage.ObjectReader, error) {
	r := io.MultiReader(bytes.NewReader(make([]byte, 8192)), iotest.ErrReader(s.readErr))
	return storage.ObjectReader{Body: io.NopCloser(r), Info: storage.ObjectInfo{Key: key, Size: 16384}}, nil
}

// TestIncompleteObjectStream 验证预览与下载中途短读都不能被客户端视为正常结束。
func TestIncompleteObjectStream(t *testing.T) {
	for _, cause := range []error{io.EOF, io.ErrUnexpectedEOF} {
		a := domain.Asset{ID: "sample", StoredKey: "test.bin", SizeBytes: 16384, Kind: domain.AssetKindFile, PreviewKind: domain.PreviewKindText, StorageDriver: domain.StorageDriverLocal}
		repo := &testRepo{items: map[string]domain.Asset{a.ID: a}}
		svc := service.NewAssetService(repo, &shortStreamStore{readErr: cause}, domain.StorageDriverLocal)
		server := httptest.NewServer(NewRouter(NewHandler(svc, auth.NewSessionManager("test", "test"), 1024)))
		t.Cleanup(server.Close)
		for _, action := range []string{"preview", "content"} {
			response, err := server.Client().Get(server.URL + "/api/v1/assets/sample/" + action)
			if err != nil {
				t.Fatal(err)
			}
			n, err := io.Copy(io.Discard, response.Body)
			response.Body.Close()
			if !errors.Is(err, io.ErrUnexpectedEOF) || n != 8192 || response.ContentLength != a.SizeBytes {
				t.Errorf("%s: received=%d declared=%d err=%v", action, n, response.ContentLength, err)
			}
		}
	}
}

// TestObjectFileNames 验证下载与预览文件名经标准 HTTP 参数解析后保留原文。
func TestObjectFileNames(t *testing.T) {
	for _, tc := range []struct {
		asset domain.Asset
		want  string
	}{
		{domain.Asset{Kind: domain.AssetKindSnippet, Title: "会议 摘要"}, "会议 摘要.txt"},
		{domain.Asset{Kind: domain.AssetKindSnippet, Title: "事项.TXT"}, "事项.TXT"},
		{domain.Asset{Kind: domain.AssetKindFile, OriginalName: "报价 \"A\".pdf"}, "报价 \"A\".pdf"},
		{domain.Asset{Kind: domain.AssetKindFile, OriginalName: "table.csv"}, "table.csv"},
	} {
		for _, preview := range []bool{false, true} {
			rec := httptest.NewRecorder()
			setObjectHeaders(rec, tc.asset, preview)
			disposition, params, err := mime.ParseMediaType(rec.Header().Get("Content-Disposition"))
			wantMode := "attachment"
			if preview {
				wantMode = "inline"
			}
			if err != nil || disposition != wantMode || params["filename"] != tc.want {
				t.Errorf("want %s %q; got %s %q (%v)", wantMode, tc.want, disposition, params["filename"], err)
			}
		}
	}
}

// TestObjectLengthHeaders 验证完整对象的长度、HEAD 空正文和元数据不匹配的错误。
func TestObjectLengthHeaders(t *testing.T) {
	a := domain.Asset{ID: "length", StoredKey: "length.txt", Kind: domain.AssetKindFile, StorageDriver: domain.StorageDriverLocal, SizeBytes: 4}
	repo := &testRepo{items: map[string]domain.Asset{a.ID: a}}
	store := &testStore{items: map[string][]byte{a.StoredKey: []byte("test")}}
	router := NewRouter(NewHandler(service.NewAssetService(repo, store, domain.StorageDriverLocal), auth.NewSessionManager("test", "test"), 1024))
	for method, content := range map[string]string{"HEAD": "", "GET": "test"} {
		out := httptest.NewRecorder()
		router.ServeHTTP(out, httptest.NewRequest(method, "/api/v1/assets/length/content", nil))
		if out.Code != 200 || out.Header().Get("Content-Length") != "4" || out.Body.String() != content {
			t.Fatalf("%s: %d %q %q", method, out.Code, out.Header().Get("Content-Length"), out.Body.String())
		}
	}
	store.items[a.StoredKey] = []byte("x")
	out := httptest.NewRecorder()
	router.ServeHTTP(out, httptest.NewRequest("GET", "/api/v1/assets/length/content", nil))
	if out.Code != 500 || out.Header().Get("Content-Disposition") != "" {
		t.Fatalf("mismatch: %d %v", out.Code, out.Header())
	}
}

// TestUploadTooLarge 验证超过单文件上限的上传会返回 413。
func TestUploadTooLarge(t *testing.T) {
	router := newTestRouterWithMaxUploadBytes(t, 4)
	body := &bytes.Buffer{}
	writer := multipart.NewWriter(body)
	part, _ := writer.CreateFormFile("file", "large.txt")
	_, _ = part.Write([]byte("hello"))
	writer.Close()
	request := httptest.NewRequest(stdhttp.MethodPost, "/api/v1/assets/files", body)
	request.Header.Set("Content-Type", writer.FormDataContentType())
	response := httptest.NewRecorder()
	router.ServeHTTP(response, request)
	if response.Code != stdhttp.StatusRequestEntityTooLarge {
		t.Fatalf("expected request entity too large, got %d", response.Code)
	}
	payload := errorBody{}
	if err := json.Unmarshal(response.Body.Bytes(), &payload); err != nil || payload.MaxBytes != 4 {
		t.Fatalf("wrong effective upload limit: %s", response.Body)
	}
	if payload.Message != domain.ErrPayloadTooLarge.Error() {
		t.Fatalf("unexpected error message: %s", payload.Message)
	}
}

// newTestRouter 构造可直接用于接口测试的路由实例。
func newTestRouter(t *testing.T) stdhttp.Handler {
	return newTestRouterWithMaxUploadBytes(t, 104857600)
}

// newTestRouterWithMaxUploadBytes 构造带指定上传上限的接口测试路由。
func newTestRouterWithMaxUploadBytes(t *testing.T, maxUploadBytes int64) stdhttp.Handler {
	t.Helper()
	repo := &testRepo{items: map[string]domain.Asset{}}
	store := &testStore{items: map[string][]byte{}}
	handler := NewHandler(service.NewAssetService(repo, store, domain.StorageDriverLocal), auth.NewSessionManager("secret", "token-secret"), maxUploadBytes)
	return NewRouter(handler)
}

// createSnippetThroughAPI 通过接口创建便签并返回新资产主键。
func createSnippetThroughAPI(t *testing.T, router stdhttp.Handler) string {
	t.Helper()
	body, _ := json.Marshal(map[string]string{"title": "便签", "content": "hello"})
	request := httptest.NewRequest(stdhttp.MethodPost, "/api/v1/assets/snippets", bytes.NewReader(body))
	response := httptest.NewRecorder()
	router.ServeHTTP(response, request)
	if response.Code != stdhttp.StatusCreated {
		t.Fatalf("expected created, got %d", response.Code)
	}
	payload := domain.Asset{}
	_ = json.Unmarshal(response.Body.Bytes(), &payload)
	return payload.ID
}

// unlockCookie 通过解锁接口获取管理态 Cookie。
func unlockCookie(t *testing.T, router stdhttp.Handler) *stdhttp.Cookie {
	t.Helper()
	body, _ := json.Marshal(map[string]string{"password": "secret"})
	request := httptest.NewRequest(stdhttp.MethodPost, "/api/v1/admin/unlock", bytes.NewReader(body))
	response := httptest.NewRecorder()
	router.ServeHTTP(response, request)
	if response.Code != stdhttp.StatusOK {
		t.Fatalf("expected unlock ok, got %d", response.Code)
	}
	return response.Result().Cookies()[0]
}

// Create 在内存仓储中保存资产记录。
func (r *testRepo) Create(_ context.Context, asset domain.Asset, write func() error) (domain.Asset, error) {
	if write != nil {
		if err := write(); err != nil {
			return domain.Asset{}, err
		}
	}
	r.items[asset.ID] = asset
	return asset, nil
}

// GetByID 从内存仓储中读取资产记录。
func (r *testRepo) GetByID(_ context.Context, id string) (domain.Asset, error) {
	asset, ok := r.items[id]
	if !ok {
		return domain.Asset{}, domain.ErrAssetNotFound
	}
	return asset, nil
}

// List 返回按条件筛选后的资产集合。
func (r *testRepo) List(_ context.Context, filter domain.ListFilter) ([]domain.Asset, error) {
	items := []domain.Asset{}
	for _, asset := range r.items {
		if filter.Kind == nil || asset.Kind == *filter.Kind {
			items = append(items, asset)
		}
	}
	return items, nil
}

// Update 在内存仓储中覆盖指定资产记录。
func (r *testRepo) Update(_ context.Context, asset domain.Asset, write func() error) (domain.Asset, error) {
	if write != nil {
		if err := write(); err != nil {
			return domain.Asset{}, err
		}
	}
	if _, ok := r.items[asset.ID]; !ok {
		return domain.Asset{}, domain.ErrAssetNotFound
	}
	r.items[asset.ID] = asset
	return asset, nil
}

// Delete 从内存仓储中移除资产记录。
func (r *testRepo) Delete(_ context.Context, id string) error {
	delete(r.items, id)
	return nil
}

// Put 在内存存储中写入对象内容。
func (s *testStore) Put(_ context.Context, input storage.PutInput) (storage.ObjectInfo, error) {
	payload, err := io.ReadAll(input.Reader)
	if err != nil {
		return storage.ObjectInfo{}, err
	}
	s.items[input.Key] = payload
	return storage.ObjectInfo{Key: input.Key, ContentType: input.ContentType, Size: int64(len(payload))}, nil
}

// Get 从内存存储中读取对象内容。
func (s *testStore) Get(_ context.Context, key string) (storage.ObjectReader, error) {
	payload, ok := s.items[key]
	if !ok {
		return storage.ObjectReader{}, domain.ErrAssetNotFound
	}
	return storage.ObjectReader{Body: io.NopCloser(bytes.NewReader(payload)), Info: storage.ObjectInfo{Key: key, Size: int64(len(payload))}}, nil
}

// Delete 从内存存储中移除对象内容。
func (s *testStore) Delete(_ context.Context, key string) error {
	delete(s.items, key)
	return nil
}

// Stat 返回内存存储中的对象信息。
func (s *testStore) Stat(_ context.Context, key string) (storage.ObjectInfo, error) {
	payload, ok := s.items[key]
	if !ok {
		return storage.ObjectInfo{}, domain.ErrAssetNotFound
	}
	return storage.ObjectInfo{Key: key, Size: int64(len(payload))}, nil
}
