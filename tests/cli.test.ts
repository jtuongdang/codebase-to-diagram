import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { api, repo } from './repo.ts';

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url)); const SHOP = fileURLToPath(new URL('../examples/broken-shop', import.meta.url));
const c2d = (args: string[], cwd = SHOP) => { const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, ...args], { cwd, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } }); return { code: r.status, out: r.stdout, err: r.stderr }; };
const ok = { 'a.cs': api('app.MapGet("/a", () => 1);'), 'w.ts': `fetch('/a');` };

test('the sample shop: three breaks in three layers, nothing else', () => {
  const r = c2d(['check', '--json']); assert.equal(r.code, 1); const j = JSON.parse(r.out);
  assert.deepEqual(j.findings.map((f: { rule: string; hint: string }) => [f.rule, f.hint]), [['column-missing', 'state'], ['route-missing', '/v1/shops/{shop:guid}/products'], ['host-missing', 'db']]);
  assert.deepEqual(j.findings[0].screens, ['web/src/Orders.tsx']); assert.deepEqual(j.findings[0].wants[0].at, { file: 'api/Endpoints/OrderRoutes.cs', line: 7 });
});
test('fixing the three lines makes the check pass', () => {
  const dir = repo({}, SHOP); const edit = (f: string, a: string, b: string) => writeFileSync(join(dir, f), readFileSync(join(dir, f), 'utf8').replace(a, b));
  edit('api/Endpoints/OrderRoutes.cs', 'o.status', 'o.state'); edit('web/src/Catalog.tsx', '/product"', '/products"'); edit('compose.yaml', 'Host=postgres', 'Host=db');
  const r = c2d(['check', dir]); assert.equal(r.code, 0, r.out); assert.match(r.out, /No breaks found/);
});
test('exit codes', () => {
  assert.equal(c2d(['check', repo(ok)]).code, 0);
  for (const bad of [['nope'], ['check', '/no/such/dir'], ['check', '--lang', 'xx'], ['check', '--what'], ['explain'], ['explain', 'route-missing-00000000'], ['check', '.', 'extra'], ['check', repo({ 'readme.txt': 'x' })], []]) { const r = c2d(bad); assert.equal(r.code, 2, bad.join(' ')); assert.doesNotMatch(r.err, /at .*\.ts:\d+/, 'usage errors have no stack trace'); }
  assert.equal(c2d(['--help']).code, 0); assert.match(c2d(['--version']).out, /^\d+\.\d+\.\d+/);
});
test('a repository that is mostly unreadable is not called clean', () => {
  const r = c2d(['check', repo({ ...ok, 'x.ts': `export const a = (path: string) => fetch('/z/' + path); fetch('/q/' + location.hash.slice(1));`, 'server.js': 'const s = new Hono(); s.get("/z/:id"); s.get("/q/:id");' }), '--lang', 'vi']);
  assert.equal(r.code, 0); assert.match(r.out, /trong phần kiểm tra được/); assert.doesNotMatch(r.out, /✓/);
});
test('warnings fail only with --strict', () => {
  const dir = repo({ 'compose.yaml': 'services:\n  a: { build: ./a }', 'a/m.py': 'import os\nX = os.environ["X"]\n' }); assert.equal(c2d(['check', dir]).code, 0); assert.equal(c2d(['check', dir, '--strict']).code, 1);
});
test('an accepted break stays quiet until a new one appears', () => {
  const dir = repo({ ...ok, 'x.ts': `fetch('/old');` }); assert.equal(c2d(['check', dir]).code, 1); assert.equal(c2d(['accept', dir]).code, 0);
  const again = c2d(['check', dir]); assert.equal(again.code, 0); assert.match(again.out, /1 accepted earlier/);
  writeFileSync(join(dir, 'x.ts'), `\n\n\nfetch('/old'); fetch('/new');`); const r = c2d(['check', dir]); assert.equal(r.code, 1); assert.match(r.out, /\/new/); assert.doesNotMatch(r.out, /\/old/, 'moving a line does not change its id');
});
test('the same input gives the same bytes', () => {
  const dir = repo({}); const run = (n: string) => { c2d(['draw', '-o', join(dir, n)]); c2d(['check', '--json', join(dir, n + '.json')]); return readFileSync(join(dir, n), 'utf8') + readFileSync(join(dir, n + '.json'), 'utf8'); };
  assert.equal(run('1.svg'), run('2.svg')); assert.deepEqual(readdirSync(dir).filter((f) => f.includes('tmp')), []);
});
test('GitHub annotations are escaped', () => {
  const dir = repo({ 'a.cs': api('app.MapGet("/a", () => 1);'), 'web/x,y.ts': `fetch('/b%0A::error::x');` }); const r = c2d(['check', dir, '--format', 'github']);
  assert.match(r.out, /^::error file=web\/x%2Cy\.ts,line=1,title=c2d route-missing::/); assert.equal(r.out.split('\n').filter((l) => l.startsWith('::')).length, 1);
});
test('configuration mistakes are explained', () => {
  for (const c of ['{', '{"exclude":"x"}', '{"proxy":{"api":""}}']) { const r = c2d(['check', repo({ ...ok, 'c2d.config.json': c })]); assert.equal(r.code, 2); assert.match(r.err, /c2d\.config\.json/); }
  assert.equal(c2d(['check', repo({ ...ok, 'old/x.ts': `fetch('/gone');`, 'c2d.config.json': '{"exclude":["old"]}' })]).code, 0);
});

test('secrets, links out of the tree and hostile names', () => {
  const outside = repo({ 'secret.ts': `fetch('/leaked');` }); const dir = repo({ ...ok, '.env': 'TOKEN=hunter2\n', '.env.production': 'TOKEN=hunter2\n', 'api/.env.local': 'TOKEN=hunter2', 'compose.yaml': 'services:\n  a: { build: ., env_file: .env, environment: { URL: "http://user:hunter2@gone:1/" } }', 'z\u001b[2Jz.ts': `fetch('/bad');` });
  symlinkSync(join(outside, 'secret.ts'), join(dir, 'link.ts'));
  const text = c2d(['check', dir, '--svg', join(dir, 'o.svg')]); const all = text.out + text.err + c2d(['check', dir, '--json']).out + readFileSync(join(dir, 'o.svg'), 'utf8');
  assert.doesNotMatch(all, /hunter2|leaked/); assert.doesNotMatch(text.out, /\u001b/); assert.match(text.out, /gone/);
});
test('nothing in the repository is executed', () => {
  const dir = repo(ok); const git = (...a: string[]) => spawnSync('git', a, { cwd: dir }); git('init', '-q');
  const hook = join(dir, 'hook.sh'); writeFileSync(hook, `#!/bin/sh\ntouch "${join(dir, 'ran')}"\n`, { mode: 0o755 }); git('config', 'core.fsmonitor', hook);
  mkdirSync(join(dir, 'node_modules'), { recursive: true }); writeFileSync(join(dir, 'vite.config.js'), `require('fs').writeFileSync(${JSON.stringify(join(dir, 'ran'))}, '')`);
  assert.equal(c2d(['check', dir]).code, 0); assert.equal(existsSync(join(dir, 'ran')), false);
});
test('large and strange files are survived', () => {
  const dir = repo({ ...ok, 'big.ts': `export const x = [${'1,'.repeat(200_000)}];`, 'deep.ts': `const y = ${'('.repeat(4000)}1${')'.repeat(4000)};`, 'chain.ts': `const s = ${Array.from({ length: 3000 }, (_, i) => `"p${i}"`).join(' + ')};`, 'broken.cs': 'class { ((( "unterminated', 'nul.sql': 'create table t(a int);\u0000\u0000', 'bom.sql': '\ufeffcreate table u(a int);' });
  const r = c2d(['check', dir]); assert.equal(r.code, 0, r.err + r.out);
});

test('explain uses structured evidence and omits credentials from the original lines', () => {
  const dir = repo({
    'compose.yaml': 'services:\n  api: { build: ./api, environment: { DB: "Host=oldhost;Password=fixtureOnly42" } }',
    'api/nginx.conf': 'location / { proxy_pass http://oldweb:80/private?key=fixtureOnly42; }',
    'api/main.py': 'from fastapi import FastAPI\napp = FastAPI()\nclient = Client(base_url="http://user:fixtureOnly42@oldapi:90/")',
    'web.js': "fetch('https://user:fixtureOnly42@example.com/private');",
  });
  const svg = join(dir, 'report.svg');
  const r = c2d(['check', dir, '--json', '--svg', svg]);
  assert.equal(r.code, 1, r.err);
  const data = JSON.parse(r.out);
  assert.equal(data.coverage.calls.external, 1);
  assert.doesNotMatch(r.out + r.err + readFileSync(svg, 'utf8'), /fixtureOnly42|\/private/);
  for (const host of ['oldhost', 'oldweb', 'oldapi']) {
    const issue = data.findings.find((f: { title: string }) => f.title.includes(host));
    assert.ok(issue, host);
    const detail = c2d(['explain', issue.id, dir]);
    assert.equal(detail.code, 0);
    assert.match(detail.out, /wants .+:\d+/);
    assert.ok(detail.out.includes(host));
    assert.doesNotMatch(detail.out + detail.err, /fixtureOnly42|Password=|\/private/);
  }
  if (process.platform !== 'win32') assert.equal(statSync(svg).mode & 0o077, 0);
});

test('configuration errors omit input and config symlinks are refused', () => {
  const dir = repo({ ...ok, 'c2d.config.json': 'invalid private-setting-value' });
  const result = c2d(['check', dir]);
  assert.equal(result.code, 2);
  assert.doesNotMatch(result.err, /private-setting-value/);
  const other = repo(ok);
  symlinkSync(join(dir, 'c2d.config.json'), join(other, 'c2d.config.json'));
  assert.match(c2d(['check', other]).err, /regular JSON file/);
});
