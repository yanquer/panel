// 为浏览器测试提供隔离的文本预览和附件下载，避免合成响应改变原生下载行为。
import { defineConfig, mergeConfig, type ViteDevServer } from 'vite';
import appConfig from '../vite.config';

export default mergeConfig(appConfig, defineConfig({
  define: { 'import.meta.env.VITE_API_BASE': JSON.stringify('/api/v1') },
  plugins: [{
    name: 'panel-test-file-response',
    // 只输出固定的本机测试数据，其他未拦截的 API 请求直接返回 404。
    configureServer(server: ViteDevServer): void {
      server.middlewares.use('/api', (request, response) => {
        const download = request.url === '/v1/assets/seed-text/content';
        if (request.method !== 'GET' || (!download && request.url !== '/v1/assets/seed-text/preview')) {
          response.writeHead(404).end();
          return;
        }
        response.setHeader('Content-Type', 'text/plain; charset=utf-8');
        response.setHeader('Content-Disposition', (download ? 'attachment' : 'inline') + "; filename*=UTF-8''" + encodeURIComponent('交接说明.txt'));
        response.end('请核对交接记录。');
      });
    },
  }],
}));
