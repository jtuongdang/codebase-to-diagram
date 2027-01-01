import assert from 'node:assert/strict';
import { test } from 'node:test';
import { api, calls, rules, scan } from './repo.ts';

const get = (...paths: string[]) => api(...paths.map((p) => `app.MapGet("${p}", () => 1);`));

test('follows a helper through imports, renames and default exports', async () => {
  const m = await scan({
    'api.cs': get('/api/orders', '/api/users'),
    'web/http.ts': `export default function send(path: string) { return fetch(\`/api\${path}\`); }\nexport const get = (p: string) => send(p);`,
    'web/index.ts': `export { get as read } from './http';`,
    'web/a.ts': `import go from './http'; import { read } from './index'; go('/orders'); read('/users');`,
  });
  assert.deepEqual(calls(m), ['GET /api/orders ok', 'GET /api/users ok']);
  assert.deepEqual(m.calls.map((c) => c.call.at.file), ['web/a.ts', 'web/a.ts'], 'the screen is reported, not the helper');
});

test('decides the method from what each call site passes', async () => {
  const m = await scan({
    'api.cs': api('app.MapGet("/a", () => 1);', 'app.MapPost("/a", () => 1);', 'app.MapDelete("/a", () => 1);'),
    'w.ts': `function call(path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') { return fetch(path, { method, body: JSON.stringify(body) }); }
      call('/a'); call('/a', { x: 1 }); call('/a', undefined, 'DELETE');`,
  });
  assert.deepEqual(calls(m), ['DELETE /a ok', 'GET /a ok', 'POST /a ok']);
});

test('reads the method out of an options object handed through a wrapper', async () => {
  const m = await scan({
    'api.cs': api('app.MapPut("/a/{id}", () => 1);'),
    'w.ts': `const request = (path: string, init: RequestInit = {}) => fetch(path, { ...init, headers: {} });
      export const save = (id: string) => request(\`/a/\${id}\`, { method: 'PUT' });
      export const drop = (id: string) => request(\`/a/\${id}\`, { method: 'DELETE' });`,
  });
  assert.deepEqual(rules(m), ['route-method:DELETE /a/{id}']);
  assert.equal(m.findings[0].data.allowed, 'PUT');
});

test('resolves props through nested, lazy and spread components', async () => {
  const m = await scan({
    'api.cs': get('/v1/orgs/{org}/runs', '/v1/orgs/{org}/runs/{id}'),
    'web/App.tsx': `import { lazy } from 'react'; const Runs = lazy(() => import('./Runs'));
      export function App({ org, ready }: any) { const base = '/v1/orgs/' + org; const context = ready ? { base, org } : null; return context && <Runs {...context} />; }`,
    'web/Runs.tsx': `function Row({ base, id }: any) { return <button onClick={() => fetch(base + '/runs/' + id)} />; }
      export default function Runs(context: any) { const { base } = context; fetch(\`\${base}/runs\`); return [1].map((id) => <Row {...context} id={id} key={id} />); }`,
  });
  assert.deepEqual(calls(m), ['GET /v1/orgs/{org}/runs ok', 'GET /v1/orgs/{org}/runs/{id} ok']);
});

test('understands axios instances, Angular HttpClient, jQuery and XMLHttpRequest', async () => {
  const m = await scan({
    'api.cs': api('app.MapGet("/api/a", () => 1);', 'app.MapPost("/api/b", () => 1);', 'app.MapPatch("/api/c", () => 1);', 'app.MapGet("/api/d", () => 1);', 'app.MapPut("/api/e", () => 1);'),
    'web/client.ts': `import axios from 'axios'; export const http = axios.create({ baseURL: '/api' });`,
    'web/use.ts': `import { http } from './client'; http.get('/a'); http({ url: '/b', method: 'post' }); $.get('/api/d'); const x = new XMLHttpRequest(); x.open('PUT', '/api/e');`,
    'web/svc.ts': `import { HttpClient } from '@angular/common/http'; export class Svc { constructor(private http: HttpClient) {} go() { return this.http.patch<void>('/api/c', {}); } }`,
  });
  assert.deepEqual(calls(m), ['GET /api/a ok', 'GET /api/d ok', 'PATCH /api/c ok', 'POST /api/b ok', 'PUT /api/e ok']);
});

test('things that only look like requests are ignored', async () => {
  const m = await scan({
    'api.cs': get('/a'),
    'w.ts': `const map = new Map(); map.get('/nope'); const cache = { get: (k: string) => k }; cache.get('/nope'); function fetch2(u: string) { return u; } fetch2('/nope');
      { const fetch = (u: string) => u; fetch('/nope'); } window.open('/nope', '_blank'); fetch('/a');`,
    'w.test.ts': `fetch('/broken-on-purpose');`, 'e2e/x.ts': `fetch('/broken-on-purpose');`,
  });
  assert.deepEqual(calls(m), ['GET /a ok']);
});

test('unknown parts never become a break', async () => {
  const m = await scan({
    'api.cs': get('/api/orders/{id}'),
    'w.ts': `export const a = (path: string) => fetch('/api/' + path); export const b = (x: string) => fetch(x); fetch(\`\${import.meta.env.VITE_OTHER}/v2/things\`); fetch('https://example.com/nope'); fetch('/api/' + location.hash.slice(1));`,
  });
  assert.deepEqual(rules(m), []);
  assert.equal(m.coverage.calls.external, 1); assert.equal(m.coverage.opaqueCalls, 1); assert.ok(m.coverage.calls.unverified >= 3);
});

test('a configured base address is trusted once other calls through it match', async () => {
  const m = await scan({
    'api.cs': get('/orders'),
    'w.ts': `const base = import.meta.env.VITE_API; fetch(base + '/orders'); fetch(base + '/ordres');`,
  });
  assert.deepEqual(rules(m), ['route-missing:GET /ordres']); assert.equal(m.findings[0].hint, '/orders');
});

test('a prefix every call shares is somebody else rewriting it, not many breaks', async () => {
  const files = { 'api.cs': get('/a', '/b', '/c'), 'w.ts': `fetch('/gw/a'); fetch('/gw/b'); fetch('/gw/c');` };
  const m = await scan(files); assert.deepEqual(rules(m), []); assert.match(m.calls[0].why!, /prefix \/gw/);
  assert.deepEqual(calls(await scan({ ...files, 'w2.ts': `fetch('/gw/d');` }, { proxy: { '/gw': '' } })), ['GET /gw/a ok', 'GET /gw/b ok', 'GET /gw/c ok', 'GET /gw/d broken']);
});

test('a repository with no API says so instead of accusing every call', async () => {
  const m = await scan({ 'w.ts': `fetch('/a');` }); assert.deepEqual(rules(m), []); assert.equal(m.calls[0].why, 'no-backend');
});

test('a framework that is not supported lowers certainty', async () => {
  const m = await scan({ 'server.js': `const app = new Hono(); app.get('/orders', list);`, 'w.ts': `fetch('/orders'); fetch('/zebra');` });
  assert.deepEqual(m.findings.map((f) => [f.rule, f.level, f.data.word]), [['route-unhandled', 'warning', 'zebra']]);
});

test('recursive helpers and components terminate', async () => {
  const m = await scan({ 'api.cs': get('/a'), 'w.tsx': `function go(p: string): any { return p.length > 9 ? fetch(p) : go(p + '/x'); } go('/a'); const T = ({ u }: any) => { fetch(u); return <T u={u + '/k'} />; }; const a = b, b = a; fetch(a);` });
  assert.ok(m.calls.length < 60);
});
