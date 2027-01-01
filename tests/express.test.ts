import assert from 'node:assert/strict';
import { test } from 'node:test';
import { calls, routes, rules, scan } from './repo.ts';

const PKG = { 'package.json': '{"dependencies":{"express":"^4"}}' };

test('CommonJS routers, nested mounts, chained routes and middleware', async () => {
  const m = await scan({
    ...PKG,
    'server.js': `const express = require('express');\nconst cors = require('cors');\nconst app = express();\napp.use(cors());\napp.use('/api', require('express-rate-limit')({}));\napp.use('/api/v1', require('./routes'));\napp.get('/health', (req, res) => res.send('ok'));\napp.get('env');\napp.get('*', (req, res) => res.sendFile('index.html'));\napp.listen(3000);`,
    'routes/index.js': `const router = require('express').Router();\nconst { auth } = require('../middleware');\nconst users = require('./users');\nrouter.use('/users', auth, users);\nrouter.use('/shops/:shopId', require('./orders').router);\nmodule.exports = router;`,
    'routes/users.js': `var express = require('express'), ctrl = require('../controllers/users');\nvar router = express.Router();\nrouter.route('/').get(ctrl.list).post(ctrl.create);\nrouter.get('/:id(\\\\d+)', ctrl.one);\nmodule.exports = router;`,
    'routes/orders.js': `const { Router } = require('express');\nexports.router = Router({ mergeParams: true });\nexports.router.all('/orders/:orderId?', (req, res) => res.json({}));`,
    'controllers/users.js': `exports.list = (req, res) => res.json([]);\nexports.create = async (req, res) => {};\nexports.one = (req, res) => {};`,
    'middleware.js': `module.exports = { auth: (req, res, next) => next() };`,
  });
  assert.deepEqual(routes(m), ['ANY /api/v1/shops/{shopId}/orders/{orderId?}', 'GET /api/v1/users', 'GET /api/v1/users/{id:int}', 'GET /health', 'POST /api/v1/users']);
  assert.deepEqual(m.notes, []); const one = m.routes.find((r) => r.label === 'GET /api/v1/users/{id:int}')!;
  assert.deepEqual([one.route.at, one.route.trail], [{ file: 'routes/users.js', line: 4 }, [{ file: 'server.js', line: 6 }, { file: 'routes/index.js', line: 4 }]]);
});

test('ES modules: default and named routers, re-exports, route tables in a loop', async () => {
  const table = (loop: string) => scan({
    ...PKG,
    'src/app.ts': `import express, { type Application } from 'express';\nimport { router as api } from './routes/index.js';\nconst app: Application = express();\napp.use('/v1', api);\nexport default app;`,
    'src/routes/index.ts': `import { Router } from 'express';\nimport userRoute from './user.route';\nimport { docs, shop as store } from './more';\nexport const router = Router();\nconst defaults = [{ path: '/users', route: userRoute }, { path: '/shop', route: store }];\n${loop}\nif (process.env.NODE_ENV === 'development') router.use('/docs', docs);`,
    'src/routes/user.route.ts': `import express from 'express';\nconst r = express.Router();\nr.get(['/', '/all'], async (_req, res) => { res.json([]); });\nexport default r;`,
    'src/routes/more.ts': `export { shop, docs } from './deep';`,
    'src/routes/deep.ts': `import { Router } from 'express';\nexport const shop = Router(); export const docs = Router();\nshop.delete('/:sku', (req, res) => {}); docs.get('/', (q, s) => {});`,
  });
  const want = ['DELETE /v1/shop/{sku}', 'GET /v1/docs', 'GET /v1/users', 'GET /v1/users/all'];
  for (const loop of ['defaults.forEach((d) => { router.use(d.path, d.route); });', 'for (const { path, route } of defaults) router.use(path, route);']) { const m = await table(loop); assert.deepEqual(routes(m), want); assert.deepEqual(m.notes, []); }
});

test('apps passed to functions, router factories and classes', async () => {
  const m = await scan({
    ...PKG,
    'index.js': `const app = require('express')();\nrequire('./setup')(app);\nconst { mount } = require('./named');\nmount(app, '/named');\napp.use('/api', crud('cats'), crud('dogs'));\nfunction crud(name) { const r = express.Router(); r.get('/' + name, h); return r; }\nconst express = require('express');\nfunction h(req, res) {}`,
    'setup.js': `module.exports = (app) => { app.post('/login', (req, res) => {}); };`,
    'named.js': `exports.mount = function (server, prefix) { server.put(prefix + '/:id', (req, res) => {}); };`,
    'server.ts': `import express = require('express');\nimport { Router } from 'express';\nclass Users { public path = '/people'; public router = Router(); constructor() { this.init(); } private init() { this.router.get(\`\${this.path}/:id\`, this.one); } private one = (req, res) => {}; }\nclass Server { private app; constructor() { this.app = express(); this.routes(); } routes() { this.app.use('/cls', new Users().router); this.app.get('/up', (q, s) => {}); } }\nnew Server();`,
  });
  assert.deepEqual(routes(m), ['GET /api/cats', 'GET /api/dogs', 'GET /cls/people/{id}', 'GET /up', 'POST /login', 'PUT /named/{id}']);
});

test('calls are checked against Express routes, without regard to case or a trailing slash', async () => {
  const files = { ...PKG, 'server.js': `const app = require('express')(); const r = require('express').Router(); r.get('/Orders/:id', (q, s) => {}); r.post('/orders', (q, s) => {}); app.use('/api', r);`, 'web/a.js': `const axios = require('axios'); axios.get('/api/orders/' + id); axios.post('/API/orders/'); axios.put('/api/orders/' + id); axios.get('/api/order/' + id);` };
  assert.deepEqual(rules(await scan(files)), ['route-method:PUT /api/orders/{id}', 'route-missing:GET /api/order/{id}']);
});

test('a renamed prefix breaks the call, and the finding points at the mount', async () => {
  const m = await scan({ ...PKG, 'a.js': `const app = require('express')();\napp.use('/api/members', require('./u'));`, 'u.js': `const r = require('express').Router();\nr.get('/:id', (q, s) => {});\nmodule.exports = r;`, 'w.ts': 'fetch(`/api/users/${id}`);' });
  assert.deepEqual(rules(m), ['route-missing:GET /api/users/{id}']);
  const n = await scan({ ...PKG, 'a.js': `const app = require('express')();\napp.use('/api/user', require('./u'));`, 'u.js': `const r = require('express').Router();\nr.get('/:id', (q, s) => {});\nmodule.exports = r;`, 'w.ts': 'fetch(`/api/users/${id}`);' });
  assert.deepEqual(n.findings[0].has.map((h) => h.at), [{ file: 'u.js', line: 2 }, { file: 'a.js', line: 2 }]);
});

test('what cannot be resolved lowers certainty instead of raising alarms', async () => {
  const web = { 'web/a.ts': `fetch('/api/users');` };
  const dynamic = await scan({ ...PKG, ...web, 'a.js': `const app = require('express')(); const fs = require('fs');\nfs.readdirSync('./routes').forEach((f) => app.use('/api/' + f, require('./routes/' + f)));`, 'routes/users.js': `const r = require('express').Router(); r.get('/', (q, s) => s.json('users')); module.exports = r;` });
  assert.deepEqual(rules(dynamic), []); assert.equal(dynamic.coverage.calls.unverified, 1); assert.match(dynamic.notes[0].text, /^Express/);
  const pkg = await scan({ ...PKG, ...web, 'a.js': `const app = require('express')(); const { createProxyMiddleware } = require('http-proxy-middleware'); app.use('/api', createProxyMiddleware({}));` });
  assert.deepEqual(rules(pkg), []); assert.equal(pkg.coverage.calls.unverified, 1);
  const own = await scan({ ...PKG, ...web, 'a.js': `const app = require('express')(); app.use('/api', (req, res) => { if (req.path === '/users') return res.json([]); res.sendStatus(404); });` });
  assert.deepEqual(rules(own), []); assert.equal(own.coverage.calls.unverified, 1);
});

test('middleware, 404 handlers and the page fallback do not hide a missing route', async () => {
  const m = await scan({ ...PKG, 'web/a.ts': `fetch('/api/nope');`, 'a.js': `const express = require('express'); const app = express(); const rateLimit = require('express-rate-limit');
const log = (req, res, next) => { console.log(req.method, req.url); next(); };
app.use(express.json()); app.use(log); app.use('/api', log); app.use('/api', rateLimit({ max: 5 })); app.use('/api', requireAuth);
app.use('/static', express.static('public'));
app.get('/api/yes', (q, s) => {});
app.all('/api/*', (q, s) => s.status(404).end()); app.use('/api', (q, s) => s.status(404).end());
app.get('/{*splat}', (q, s) => s.sendFile('index.html')); app.use(express.static('dist'));` });
  assert.deepEqual(rules(m), ['route-missing:GET /api/nope']);
});

test('path syntax of versions 4 and 5', async () => {
  const m = await scan({ ...PKG, 'a.js': `const app = require('express')(); const h = (q, s) => {};
app.get('/a/:x?', h); app.get('/b{/:y}', h); app.get('/files/*', h); app.get('/more/*rest', h); app.get('/range/:from-:to', h); app.get('/pic/:name.:ext(png|jpg)', h); app.get('/n/:rest(.*)', h);`, 'w.ts': `fetch('/a'); fetch('/a/1'); fetch('/b'); fetch('/b/2'); fetch('/files/x/y.txt'); fetch('/more/deep/er'); fetch('/range/1-2'); fetch('/pic/me.png'); fetch('/n/any/thing'); fetch('/a/1/2'); fetch('/range/12');` });
  assert.deepEqual(rules(m), ['route-missing:GET /a/1/2', 'route-missing:GET /range/12']); assert.equal(m.coverage.calls.ok, 9);
});

test('a route is followed through controllers and services to its tables', async () => {
  const m = await scan({
    'package.json': '{"dependencies":{"express":"^4","pg":"^8"}}', 'db.sql': 'create table orders(id int, state text); create table users(id int, token text);',
    'app.js': `const app = require('express')(); const { asyncHandler } = require('./util'); const orders = require('./orders.controller'); const auth = require('./auth');\napp.get('/orders', auth, asyncHandler(orders.list)); app.get('/other', (q, s) => {});`,
    'util.js': `exports.asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);`,
    'auth.js': `const db = require('./db'); module.exports = async (req, res, next) => { await db.query('select id from users where token = $1', [1]); next(); };`,
    'orders.controller.js': `const service = require('./orders.service'); class OrdersController { async list(req, res) { res.json(await service.findAll()); } } module.exports = new OrdersController();`,
    'orders.service.js': `const db = require('./db'); const findAll = () => db.query('select id, status from orders'); module.exports = { findAll };`, 'db.js': `module.exports = new (require('pg').Pool)();`, 'web/List.tsx': `fetch('/orders');`,
  });
  assert.deepEqual(rules(m), ['column-missing:orders.status']); assert.deepEqual([m.findings[0].routes, m.findings[0].screens], [['GET /orders'], ['web/List.tsx']]);
  assert.deepEqual(m.routes.find((r) => r.label === 'GET /orders')!.tables.map((t) => t.name), ['orders', 'users']);
});

test('other objects with get and use are not taken for an app', async () => {
  const m = await scan({ ...PKG, 'a.js': `const app = require('express')(); app.get('/a', (q, s) => {}); const m = new Map(); m.get('/b', 1); cache.use('/c', 1); i18n.use(Backend); axios.get('/a', {});` });
  assert.deepEqual(routes(m), ['GET /a']); assert.deepEqual(calls(m), []);
});

test('every word of a route is load-bearing: renaming any of them is reported', async () => {
  const files = {
    ...PKG, 'app.js': `const express = require('express'); const app = express(); app.use('/api', require('./routes')); app.get('/ping', (q, s) => {}); app.use((q, s) => s.status(404).end());`,
    'routes/index.js': `const r = require('express').Router(); r.use('/orders', require('./orders')); r.use('/users', require('./users')); module.exports = r;`,
    'routes/orders.js': `const r = require('express').Router(); r.get('/', h); r.route('/:id/lines').get(h).delete(h); r.post('/:id/cancel', h); function h(q, s) {} module.exports = r;`,
    'routes/users.js': `const { Router } = require('express'); const r = Router(); r.get('/search', h); r.patch('/:id', h); function h(q, s) {} module.exports = r;`,
  };
  const web = { 'web/a.ts': "const api = axios.create({ baseURL: '/api' }); import axios from 'axios'; export const f = (id: string) => { api.get('/orders'); api.get(`/orders/${id}/lines`); api.delete(`/orders/${id}/lines`); api.post(`/orders/${id}/cancel`); api.get('/users/search'); api.patch(`/users/${id}`); fetch('/ping'); };" };
  const whole = await scan({ ...files, ...web }); assert.deepEqual([rules(whole), whole.coverage.calls.ok], [[], 7]);
  for (const [file, from, to] of [['app.js', "'/api'", "'/apx'"], ['app.js', '/ping', '/pong'], ['routes/index.js', "'/orders'", "'/order'"], ['routes/index.js', "'/users'", "'/members'"], ['routes/orders.js', '/lines', '/items'], ['routes/orders.js', '/cancel', '/void'], ['routes/orders.js', '.delete(', '.put('], ['routes/orders.js', "r.get('/',", "r.put('/',"], ['routes/users.js', '/search', '/find'], ['routes/users.js', 'r.patch', 'r.put']] as const) {
    const m = await scan({ ...files, [file]: files[file].replace(from, to), ...web }); assert.ok(m.findings.some((f) => f.level === 'error'), `${file}: ${from} → ${to}`);
  }
});

test('a fixed word and a parameter standing for each other is not proof', async () => {
  const at = async (routes: string[], call: string) => { const m = await scan({ ...PKG, 'a.js': `const app = require('express')(); const h = (q, s) => {}; ${routes.map((r) => `app.get('${r}', h);`).join(' ')}`, 'w.ts': `fetch(${call});` }); return [m.calls[0].status, m.calls[0].why, rules(m).length]; };
  const both = ['/articles/feed', '/articles/:slug'];
  assert.deepEqual(await at(both, '`/articles/${slug}`'), ['ok', undefined, 0]); assert.deepEqual(await at(both, "'/articles/feed'"), ['ok', undefined, 0]);
  // Either route may have been renamed away, or the code may mean it.
  assert.deepEqual(await at(['/articles/feed'], '`/articles/${slug}`'), ['unverified', 'word', 0]); assert.deepEqual(await at(['/articles/:slug'], "'/articles/feed'"), ['unverified', 'word', 0]);
  assert.deepEqual(await at(['/articles/:slug'], "'/articles/42'"), ['ok', undefined, 0]); assert.deepEqual(await at(['/articles/:slug'], "'/article/feed'"), ['broken', undefined, 1]);
});
