import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fit, routePattern } from '../src/match.ts';
import type { Sym } from '../src/sym.ts';

/** `/a/{x}` where `{x}` is unknown; `{=x}` cannot contain a slash. */
const url = (s: string): Sym => s.split(/(\{[^}]*\})/).filter(Boolean).map((p) => (p.startsWith('{') ? { hole: p.slice(1, -1), segment: p[1] === '=' } : { lit: p }));
const route = (s: string, fold = true) => routePattern([{ lit: s }], fold);

for (const [call, path, want] of [
  ['/orders/{id}', '/orders/{id:guid}', 'strict'],
  ['/orders/', '/orders', 'strict'],
  ['/Orders', '/orders', 'strict'],
  ['/orders?take=5', '/orders', 'strict'],
  ['/orders{qs}', '/orders', 'strict'],
  ['/orders', '/orders/{page:int?}', 'strict'],
  ['/files/a/b/c', '/files/{**path}', 'strict'],
  ['/files/a/b/c', '/files/{path:path}', 'strict'],
  ['/export/{id}.pdf', '/export/{id}.{format}', 'strict'],
  ['/v{n}/orders', '/v{version:apiVersion}/orders', 'strict'],
  // A value may cover several parameters, but not the fixed words of a route.
  ['/review/{token}', '/review/{org:guid}/{id:guid}', 'possible'],
  ['/orders/{order.id}', '/orders/{id}/cancel', 'none'],
  ['/v1/orgs/{org}/sites', '/v1/orgs/{org}/runs/{id}/sites', 'none'],
  ['/orders/{tab}', '/orders/open', 'strict'],
  ['/orders/{order.id}', '/orders/open', 'word'],
  ['/orders/{orderId}', '/orders/open', 'word'],
  ['/orders/{grid}', '/orders/open', 'strict'],
  ['/orders/open', '/orders/{id}', 'word'],
  ['/orders/open', '/orders/{orderId?}', 'word'],
  ['/orders/open', '/orders/{action}', 'strict'],
  ['/v1/{a ? b : c}', '/v1/orders/{id}', 'possible'],
  // Anything named like a path keeps full freedom.
  ['/v1/{path}', '/v1/orders/{id}', 'possible'],
  ['{base}/orders', '/api/v1/orders', 'possible'],
  ['/v1/{=id}', '/v1/orders/{id}', 'none'],
  // A literal that violates the constraint never reaches the route.
  ['/orders/new', '/orders/{id:guid}', 'none'],
  ['/orders/42', '/orders/{id:int}', 'strict'],
  ['/orders/42', '/orders/{id:guid}', 'none'],
  ['/order', '/orders', 'none'],
  ['/orders/{id}/items', '/orders/{id}', 'none'],
  ['/orders', '/orders/{id}', 'none'],
] as const) test(`${call} against ${path} is ${want}`, () => assert.equal(fit(url(call), route(path)), want));

test('Spring and FastAPI paths are case sensitive', () => assert.equal(fit(url('/Orders'), route('/orders', false)), 'none'));
test('many unknowns do not explode', () => {
  const t = performance.now(); fit(url('/a' + '{x}b'.repeat(60)), route('/a' + '{x}b'.repeat(60) + '/{**rest}')); assert.ok(performance.now() - t < 500);
});
