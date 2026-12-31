import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hostsIn } from '../src/compose.ts';
import { rules, scan } from './repo.ts';

test('finds host names in URLs and connection strings', () => {
  for (const [v, want] of [
    ['http://api:8080/x', ['api']], ['postgres://u:p%40ss@db:5432/x', ['db']], ['Host=postgres;Database=x', ['postgres']], ['Server=tcp:sql,1433;', ['sql']], ['redis:6379,password=x', ['redis']],
    ['${URL:-http://ollama:11434}', ['ollama']], ['http://${HOST}:80', []], ['https://example.com', []], ['http://localhost:1', []], ['amqp://a:b@mq/', ['mq']], ['Warning', []], ['key:value', []], ['10:30', []],
  ] as [string, string[]][]) assert.deepEqual(hostsIn(v), want, v);
});

const yaml = (s: string) => ({ 'compose.yaml': s });
test('a host that is no service, alias, container name or extra host', async () => {
  assert.deepEqual(rules(await scan(yaml(`services:
  web: { image: x, environment: { A: "http://api:1", B: "http://alias:1", C: "http://boxed:1", D: "http://outside:1", E: "http://nowhere:1" }, extra_hosts: ["outside:10.0.0.1"] }
  api: { image: x, container_name: boxed, networks: { default: { aliases: [alias] } } }`))), ['host-missing:nowhere']);
});
test('dependencies, anchors, merges and override files', async () => {
  const m = await scan({ 'compose.yaml': `x-env: &env { URL: "http://db:1" }\nservices:\n  a:\n    image: x\n    environment: { <<: *env, MORE: "1" }\n    depends_on: [db, cache]\n  db: { image: postgres }`, 'compose.override.yaml': `services:\n  a: { depends_on: { queue: { condition: service_healthy } } }\n  cache: { image: redis }` });
  assert.deepEqual(rules(m), ['depends-missing:queue']); assert.deepEqual(m.findings[0].wants[0].at, { file: 'compose.override.yaml', line: 2 });
});
test('nginx upstreams and variables are followed to the service they name', async () => {
  const c = `services:\n  web: { build: ./web }\n  api: { image: x }`;
  const conf = (s: string) => ({ ...yaml(c), 'web/nginx.conf': s, 'web/a.js': '' });
  assert.deepEqual(rules(await scan(conf('upstream back { server api:80; } server { location / { proxy_pass http://back; } }'))), []);
  assert.deepEqual(rules(await scan(conf('server { location / { set $u apii:80; proxy_pass http://$u; } }'))), ['host-missing:apii']);
});

const cs = (body: string) => `var b = WebApplication.CreateBuilder(args);\n${body}\n`;
test('a variable the program cannot start without', async () => {
  const c = `services:\n  api: { build: ./api, environment: { PRESENT: "1" } }`; const run = (code: string, compose = c, extra = {}) => scan({ ...yaml(compose), 'api/Program.cs': cs(code), 'api/Env.cs': 'static class Env { public static string Need(string k) => Environment.GetEnvironmentVariable(k) ?? throw new Exception(k); }', ...extra });
  assert.deepEqual(rules(await run('var a = Environment.GetEnvironmentVariable("MISSING") ?? throw new Exception(); var c = Env.Need("ALSO"); var d = Env.Need("PRESENT");')), ['env-missing:ALSO', 'env-missing:MISSING']);
  assert.deepEqual(rules(await run('var a = Environment.GetEnvironmentVariable("OPTIONAL") ?? "x"; if (local) { Env.Need("LOCAL_ONLY"); } var h = local ? Env.Need("LOCAL_HOST") : "db"; app.MapGet("/", H); static int H() { Env.Need("LATER"); return 1; }')), []);
  assert.deepEqual(rules(await run('Env.Need("FROM_FILE");', `services:\n  api: { build: ./api, env_file: .env }`)), [], 'the contents of env files are not read, so nothing is claimed');
  assert.deepEqual(rules(await run('Env.Need("BAKED");', c, { 'api/Dockerfile': 'FROM x\nENV BAKED=1 OTHER=2\n' })), []);
  assert.deepEqual(rules(await run('Env.Need("ELSEWHERE");', `services:\n  api: { build: ./api }\n  job: { build: ./api, environment: { ELSEWHERE: "1" } }`)), []);
});
test('Python reads at import time count, guarded ones do not', async () => {
  const m = await scan({ ...yaml(`services:\n  w: { build: ./w }`), 'w/main.py': `import os\nK = os.environ["NEEDED"]\nos.environ["SET_HERE"] = "1"\nO = os.environ.get("OPT")\ndef f():\n    return os.environ["LATER"]\n` });
  assert.deepEqual(rules(m), ['env-missing:NEEDED']); assert.equal(m.findings[0].level, 'warning');
});
test('broken YAML is noted and does not stop the scan', async () => {
  const m = await scan({ 'compose.yaml': 'services: [\n  a: {', 'w.ts': `fetch('/a')` }); assert.equal(m.notes.filter((n) => n.kind === 'syntax').length, 1);
});
