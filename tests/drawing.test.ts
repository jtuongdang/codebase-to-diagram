import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Finding, Model } from '../src/analyze.ts';
import { drawBreaks, drawMap, MAX_ROWS } from '../src/draw.ts';
import { measure, problems, shorten, toSvg, wrap, type Scene } from '../src/scene.ts';
import { api, scan } from './repo.ts';

const NASTY = ['Phê duyệt và cấp kinh phí cho đơn vị trực thuộc ngành tài nguyên môi trường', 'x', '<script>alert(1)</script>&"\'', '注文一覧を取得する処理の名前がとても長い場合', 'a'.repeat(300), '/v1/{id:guid}/'.repeat(20), 'e\u0302\u0301'.repeat(40), '🧾 hóa đơn', '\u0000\u001b[31m'];
/** Deterministic pseudo-random numbers, so a failure can be repeated. */
const random = (seed: number) => () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };

test('text is never wider than its limit', () => {
  for (const s of NASTY) for (const w of [40, 120, 316]) { assert.ok(measure(shorten(s, w, 13), 13, 'mono') <= w); for (const l of wrap(s, w, 13, 3)) assert.ok(measure(l, 13, 'mono') <= w, l); }
});
test('Vietnamese measures the same whether composed or decomposed', () => assert.equal(measure('Phê duyệt', 13, 'sans'), measure('Phê duyệt'.normalize('NFD'), 13, 'sans')));

function fake(seed: number, n: number): Model {
  const r = random(seed); const pick = <T>(a: T[]) => a[Math.floor(r() * a.length)]; const word = () => pick(NASTY); const loc = () => ({ file: `${word()}/${word()}.ts`, line: Math.floor(r() * 9999) + 1 });
  const all: Finding['rule'][] = ['route-missing', 'route-method', 'route-unhandled', 'proxy-mismatch', 'table-missing', 'column-missing', 'insert-width', 'env-missing', 'host-missing', 'depends-missing'];
  const findings = Array.from({ length: n }, (_, i): Finding => { const rule = pick(all); const several = (k: number) => Array.from({ length: Math.floor(r() * k) }, () => ({ at: loc(), text: word() }));
    return { id: `f${i}`, rule, level: 'error', data: { call: `GET ${word()}`, path: word(), verb: 'GET', name: word(), table: r() > 0.5 ? word() : '', service: word(), word: word(), ok: 'dev', no: 'nginx', allowed: 'PUT', count: '4', width: '3' }, wants: [{ at: loc(), text: word() }, ...several(6)], has: [...several(3), ...(r() > 0.5 ? [{ at: loc(), text: '/api → /' }] : [])], hint: r() > 0.5 ? word() : null, routes: several(5).map((x) => x.text), screens: several(5).map((x) => x.at.file) }; });
  return { root: '/tmp/' + pick(NASTY.filter((x) => !x.includes('/'))), findings, calls: [], routes: [], queries: [], schema: { tables: new Map() }, compose: { services: [] }, proxies: [], notes: [], coverage: { files: 1, calls: { ok: 1, broken: n, unverified: 2, external: 0 }, opaqueCalls: 0, routes: 0, partialRoutes: 0, uncalledRoutes: 0, queries: 3, unsureQueries: 1, tables: 0, services: 0 } } as unknown as Model;
}
test('300 random break drawings have no overlap, no overflow and valid XML', () => {
  for (let seed = 1; seed <= 300; seed++) for (const lang of ['en', 'vi'] as const) { const s = drawBreaks(fake(seed, 1 + (seed % 14)), lang); assert.deepEqual(problems(s), [], `seed ${seed}`); wellFormed(toSvg(s)); }
});
test('long lists are cut to a readable size and say so', () => {
  const s = drawBreaks(fake(7, 40), 'en'); assert.equal(s.marks.length, MAX_ROWS); assert.ok(s.texts.some((t) => t.s === `+${40 - MAX_ROWS} more breaks in the report`));
});
test('the overview stays readable for a large system', async () => {
  const files: Record<string, string> = { 'db.sql': Array.from({ length: 30 }, (_, i) => `create table t${i}(id int);`).join('\n'), 'Program.cs': api(...Array.from({ length: 30 }, (_, i) => `app.MapGet("/r${i}/x", (Db db) => { db.Query("select id from t${i}"); db.Query("select id from t${(i * 7) % 30}"); });`)) };
  for (let i = 0; i < 40; i++) files[`web/Screen${i}.ts`] = `fetch('/r${i % 30}/x'); fetch('/r${(i * 5) % 30}/x');`;
  const m = await scan(files); const s = drawMap(m, 'vi'); assert.deepEqual(problems(s), []); assert.ok(s.boxes.length <= 27); assert.ok(s.links.length <= 40);
  assert.ok(s.texts.some((t) => /liên kết nhẹ hơn/.test(t.s)), 'hidden links are admitted');
});
test('a screen whose only call is broken still shows on the overview, in red', async () => {
  const s = drawMap(await scan({ 'a.cs': api('app.MapGet("/orders", () => 1);'), 'web/Lost.ts': `fetch('/ordres');` }), 'en'); assert.equal(s.texts.find((t) => t.s === 'Lost.ts')?.look, 'red'); assert.deepEqual(problems(s), []);
});
test('an empty system still draws', async () => { const m = await scan({ 'a.ts': '' }); assert.deepEqual(problems(drawMap(m, 'en')), []); wellFormed(toSvg(drawBreaks(m, 'en'))); });
test('the layout check itself notices bad layouts', () => {
  const s: Scene = { w: 100, h: 100, title: '', desc: '', rules: [], marks: [], boxes: [{ id: 'a', x: 0, y: 0, w: 50, h: 50, look: 'solid' }, { id: 'b', x: 40, y: 40, w: 50, h: 50, look: 'solid' }], texts: [{ x: 5, y: 20, s: 'far too long for this box', size: 13, font: 'mono', look: 'ink', in: 'a' }], links: [{ pts: [[0, 60], [99, 60]], look: 'line', from: 'x', to: 'y' }] };
  const p = problems(s).join('\n'); for (const w of ['boxes a and b overlap', 'leaves box a', 'leaves the page', 'crosses box b']) assert.match(p, new RegExp(w));
});

function wellFormed(svg: string): void {
  assert.doesNotMatch(svg, /<script|<foreignObject|\son\w+=|href=|url\(|<image|[\u0000-\u0008\u000b\u000e-\u001f]/i);
  const stack: string[] = []; const rest = svg.replace(/<style>[\s\S]*?<\/style>/, '').replace(/<(\/?)([a-zA-Z]+)((?:\s+[\w:-]+="[^"<]*")*)\s*(\/?)>/g, (_, close, tag, _attrs, self) => { if (close) assert.equal(stack.pop(), tag); else if (!self) stack.push(tag); return ''; });
  assert.deepEqual(stack, []); assert.doesNotMatch(rest, /[<>]|&(?!(amp|lt|gt|quot);)/);
}
