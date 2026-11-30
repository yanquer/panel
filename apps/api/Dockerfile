# 该文件用于构建 Go 后端服务镜像，解决局域网共享 API 在 Compose 环境中的可部署问题。
FROM golang:1.26 AS builder
ARG GO_PROXY_PRIMARY=https://goproxy.cn
ARG GO_PROXY_SECONDARY=https://proxy.golang.com.cn
ARG GO_SUMDB=sum.golang.google.cn
ENV GOPROXY=${GO_PROXY_PRIMARY}|${GO_PROXY_SECONDARY}|direct
ENV GOSUMDB=${GO_SUMDB}
WORKDIR /app
COPY go.mod go.sum ./
RUN go mod download
COPY . .
ARG TARGETARCH
# 构建阶段与运行阶段使用同一目标平台，导出前核对实际二进制中的架构。
RUN CGO_ENABLED=0 go build -o /bin/lan-share-api ./cmd/server && \
    go version -m /bin/lan-share-api | awk -v expected="${TARGETARCH:-$(go env GOARCH)}" \
      '$1 == "build" && $2 == "GOARCH=" expected { ok = 1 } END { if (!ok) { print "API binary architecture mismatch: expected " expected > "/dev/stderr"; exit 1 } }'

FROM gcr.io/distroless/base-debian12
WORKDIR /app
COPY --from=builder /bin/lan-share-api /app/lan-share-api
EXPOSE 8080
ENTRYPOINT ["/app/lan-share-api"]
