import assert from 'node:assert/strict';
import { test } from 'node:test';
import { api, routes, rules, scan } from './repo.ts';

test('minimal API prefixes survive files, extension methods and local functions', async () => {
  const m = await scan({
    'Program.cs': api('var v1 = app.MapGroup("/api").MapGroup("v1").RequireAuthorization();', 'Orders.Map(v1);', 'v1.MapUsers();', 'void Act(string name) => v1.MapPost("/act/" + name, () => 1);', 'Act("ship");', 'Act("cancel");'),
    'Orders.cs': `public static class Orders { const string Root = "orders"; public static void Map(IEndpointRouteBuilder r) { var g = r.MapGroup(Root); g.MapGet("", List); g.MapMethods("/{id:int}", new[] { "PUT", "PATCH" }, () => 1); } static int List() => 1; }`,
    'Users.cs': `public static class Users { public static IEndpointRouteBuilder MapUsers(this IEndpointRouteBuilder app) { app.MapGet($"/users/{{id}}", () => 1); return app; } }`,
  });
  assert.deepEqual(routes(m), ['GET /api/v1/orders', 'GET /api/v1/users/{id}', 'POST /api/v1/act/cancel', 'POST /api/v1/act/ship', 'PUT|PATCH /api/v1/orders/{id:int}']);
  const list = m.routes.find((r) => r.label === 'GET /api/v1/orders')!; assert.deepEqual(list.route.trail.map((t) => t.file), ['Program.cs', 'Program.cs', 'Orders.cs']);
});

test('two classes with a method of the same name keep their own prefix', async () => {
  const m = await scan({ 'Program.cs': api('A.Map(app.MapGroup("/a"));', 'B.Map(app.MapGroup("/b"));'), 'A.cs': `static class A { public static void Map(RouteGroupBuilder g) { g.MapGet("/x", () => 1); } }`, 'B.cs': `static class B { public static void Map(RouteGroupBuilder g) { g.MapGet("/y", () => 1); } }` });
  assert.deepEqual(routes(m), ['GET /a/x', 'GET /b/y']);
});

test('controllers: tokens, absolute templates, inherited routes, several verbs', async () => {
  const m = await scan({
    'Base.cs': `[ApiController][Route("api/[controller]")] public abstract class Base : ControllerBase {}`,
    'Orders.cs': `public class OrdersController : Base { [HttpGet] public int All() => 1; [HttpGet("{id:guid}")] public int One(Guid id) => 1; [HttpPost("~/legacy/orders")] public int Old() => 1; [HttpPut, HttpPatch][Route("{id}/state")] public int State() => 1; [HttpDelete("[action]")] public int PurgeAsync() => 1; public int Helper() => 1; }`,
  });
  assert.deepEqual(routes(m), ['DELETE /api/Orders/Purge', 'GET /api/Orders', 'GET /api/Orders/{id:guid}', 'POST /legacy/orders', 'PUT|PATCH /api/Orders/{id}/state']);
});

test('a fallback does not hide a missing endpoint', async () => {
  const m = await scan({ 'Program.cs': api('app.MapGet("/api/a", () => 1);', 'app.MapFallback("/api/{**rest}", () => Results.NotFound());', 'app.MapFallbackToFile("index.html");'), 'w.ts': `fetch('/api/b');` });
  assert.deepEqual(rules(m), ['route-missing:GET /api/b']);
});

test('a catch-all that dispatches by itself is checked by what its code mentions', async () => {
  const m = await scan({ 'Program.cs': api('app.MapMethods("/v1/{**path}", ["GET", "POST"], (string path) => Router.Go(path));'), 'Router.cs': `static class Router { public static int Go(string p) => p.StartsWith("approvals/") ? 1 : 0; }`, 'w.ts': `fetch('/v1/approvals/7'); fetch('/v1/aprovals/7');` });
  assert.deepEqual(m.findings.map((f) => [f.rule, f.level, f.data.word]), [['route-unhandled', 'warning', 'aprovals']]);
  assert.equal(m.coverage.calls.unverified, 1);
});

test('conventional MVC routing is never called complete', async () => {
  const m = await scan({ 'Program.cs': api('app.MapControllerRoute("default", "{controller=Home}/{action=Index}/{id?}");'), 'HomeController.cs': `public class HomeController : Controller { public int Stats() => 1; }`, 'w.ts': `fetch('/home/stats');` });
  assert.deepEqual(rules(m), []);
});

test('Spring: class prefix, constants, arrays, context path, Feign clients', async () => {
  const m = await scan({
    'src/main/resources/application.properties': 'server.servlet.context-path=/shop\n',
    'A.java': `@RestController @RequestMapping(value = Paths.ROOT + "/orders") class A { @GetMapping({"", "/all"}) List<O> all() { return null; } @RequestMapping(path = "/{id}", method = {RequestMethod.PUT, RequestMethod.PATCH}) void put() {} }`,
    'Paths.java': `@RestController class Paths { static final String ROOT = "/api"; }`,
    'Remote.java': `@FeignClient("x") @RequestMapping("/elsewhere") interface Remote { @GetMapping("/x") void x(); }`,
  });
  assert.deepEqual(routes(m), ['GET /shop/api/orders', 'GET /shop/api/orders/all', 'PUT|PATCH /shop/api/orders/{id}']);
});

test('FastAPI: nested routers, prefixes in both places, relative imports', async () => {
  const m = await scan({
    'app/main.py': `from fastapi import FastAPI\nfrom .routers import users, v1 as version\nfrom .config import PREFIX\napp = FastAPI()\napp.include_router(users.router, prefix=PREFIX + "/v1")\napp.include_router(version.router)\n@app.get("/health")\ndef health(): return 1\n`,
    'app/config.py': `PREFIX = "/api"\n`, 'app/routers/__init__.py': '',
    'app/routers/users.py': `from fastapi import APIRouter\nrouter = APIRouter(prefix="/users")\n@router.get("/{user_id}")\nasync def one(user_id: int): return 1\n@router.api_route("", methods=["GET", "POST"])\ndef many(): return 1\n`,
    'app/routers/v1.py': `from fastapi import APIRouter\nfrom .users import router as nested\nrouter = APIRouter(prefix="/two")\nrouter.include_router(nested)\n`,
  });
  assert.deepEqual(routes(m), ['GET /api/v1/users/{user_id}', 'GET /health', 'GET /two/users/{user_id}', 'GET|POST /api/v1/users', 'GET|POST /two/users']);
});

test('nginx and Vite rewrites are applied, and disagreement between them is reported', async () => {
  const base = { 'Program.cs': api('app.MapGet("/orders", () => 1);'), 'web/package.json': '{}', 'web/src/a.ts': `fetch('/api/orders');`, 'web/vite.config.ts': `export default { server: { proxy: { '/api': { target: 'http://localhost:5000', rewrite: (p) => p.replace(/^\\/api/, '') } } } };` };
  const nginx = (pass: string) => ({ ...base, 'web/nginx.conf': `server { location /api/ { ${pass} } }` });
  assert.deepEqual(rules(await scan(nginx('proxy_pass http://api:8080/;'))), []);
  assert.deepEqual(rules(await scan(nginx('rewrite ^/api/(.*)$ /$1 break; proxy_pass http://api:8080;'))), []);
  assert.deepEqual(rules(await scan(nginx('proxy_pass http://api:8080;'))), ['proxy-mismatch:GET /api/orders']);
  assert.deepEqual(rules(await scan(nginx('rewrite ^/(api|gw)/(.*)$ /$2 break; proxy_pass http://api:8080;'))), [], 'a rewrite that is not understood is not judged');
});

test('with several backends, only the module that owns a catch-all can excuse a call', async () => {
  const files = {
    'pom.xml': '<modules><module>legacy</module><module>shared</module><module>shop</module></modules>',
    'legacy/pom.xml': '<artifactId>legacy</artifactId><dependency><artifactId>shared</artifactId></dependency>',
    'legacy/src/Main.java': `class Main { void main() { server.createContext("/api/", this::handle); } void handle(X x) { if (path.equals("/api/ping")) return; Shared.go(path); } }`,
    'shared/pom.xml': '<artifactId>shared</artifactId>', 'shared/src/Shared.java': `class Shared { static final String BOOKINGS = "/api/bookings"; }`,
    'shop/pom.xml': '<artifactId>shop</artifactId>', 'shop/src/Pay.java': `@RestController @RequestMapping("/api/shop/pay") class Pay { @GetMapping("/salary") int all() { return 1; } @GetMapping("/bonus") int bonus() { return 1; } String s = "payroll"; }`,
  };
  const m = await scan({ ...files, 'web/a.ts': `fetch('/api/ping'); fetch('/api/bookings'); fetch('/api/shop/pay/bonus'); fetch('/api/shop/pay/payroll');` });
  // "payroll" is spelled in the shop module, but the shop's own routes are fully known; the legacy server never mentions it.
  assert.deepEqual(rules(m), ['route-missing:GET /api/shop/pay/payroll']); assert.equal(m.findings[0].level, 'error');
  assert.equal(m.coverage.calls.unverified, 2); assert.equal(m.coverage.calls.ok, 1);
});
