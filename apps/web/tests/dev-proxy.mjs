// 验证开发服务器默认的同源 API 代理；独占回环上游，端口冲突时不会接触已有服务。
import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

test('本地开发请求可按原路径和正文到达 Go 默认端口', { timeout: 15000 }, async (t) => {
  const calls = [];
  const upstream = createHttpServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    calls.push([request.method, request.url, Buffer.concat(chunks).toString()]);
    response.writeHead(request.method === 'POST' ? 201 : 200, { 'Content-Type': 'application/json' });
    response.end('{"items":[]}');
  });
  await new Promise((resolve, reject) => {
    upstream.once('error', reject);
    upstream.listen(8080, '127.0.0.1', resolve);
  });
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const server = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    server: { host: '127.0.0.1', port: 0, hmr: false }, logLevel: 'error',
  });
  t.after(() => server.close());
  await server.listen();
  const url = 'http://127.0.0.1:' + server.httpServer.address().port;
  const list = await fetch(url + '/api/v1/assets?kind=file');
  assert.match(list.headers.get('content-type') ?? '', /application\/json/);
  assert.deepEqual(await list.json(), { items: [] });
  const body = JSON.stringify({ content: '本地验证' });
  const created = await fetch(url + '/api/v1/assets/snippets', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
  });
  assert.equal(created.status, 201);
  const fixtures = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    configFile: fileURLToPath(new URL('./vite.fixture.ts', import.meta.url)),
    server: { host: '127.0.0.1', port: 0, hmr: false }, logLevel: 'error',
  });
  t.after(() => fixtures.close());
  await fixtures.listen();
  const fixtureURL = 'http://127.0.0.1:' + fixtures.httpServer.address().port;
  for (const path of ['/api/v1/assets/snippets', '/api/unmatched']) {
    assert.equal((await fetch(fixtureURL + path, { method: 'POST', body })).status, 404);
  }
  assert.deepEqual(calls, [['GET', '/api/v1/assets?kind=file', ''], ['POST', '/api/v1/assets/snippets', body]]);
});
