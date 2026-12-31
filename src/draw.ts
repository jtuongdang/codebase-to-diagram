import { posix } from 'node:path';
import type { Evidence, Finding, Model } from './analyze.ts';
import { breakLabel, summary, tally, title, ui, type Lang } from './i18n.ts';
import type { Loc } from './js.ts';
import { measure, shorten, wrap, type Box, type Scene, type Text } from './scene.ts';
import { literalText, show } from './sym.ts';

const M = 32, W = 1200, PAD = 12;
const COLS = [{ x: M, w: 300 }, { x: 396, w: 340 }, { x: 828, w: 340 }];
export const MAX_ROWS = 9;
const MAX_LINKS = 18;
const where = (l: Loc) => `${l.file}:${l.line}`;
const short = (l: Loc) => `${posix.basename(l.file)}:${l.line}`;

interface Line { s: string; look: Text['look']; bold?: boolean; font?: Text['font']; size?: number; full?: string }
class Page {
  s: Scene; y = 0; private n = 0;
  constructor(name: string, desc: string) { this.s = { w: W, h: 0, title: name, desc, boxes: [], texts: [], links: [], marks: [], rules: [] }; }
  text(x: number, y: number, s: string, t: Partial<Text> = {}): void { this.s.texts.push({ x, y, s, size: 13, font: 'sans', look: 'ink', ...t }); }
  /** Lays out lines inside a box whose height follows from the text. */
  box(x: number, y: number, w: number, look: Box['look'], lines: Line[]): Box {
    const b: Box = { id: `b${this.n++}`, x, y, w, h: 0, look }; let at = y + PAD;
    for (const l of lines) {
      const size = l.size ?? 13; const font = l.font ?? 'mono';
      for (const part of wrap(l.s, w - PAD * 2, size, l.bold ? 2 : 1, font, l.bold)) { at += size; this.s.texts.push({ x: x + PAD, y: at, s: part, size, font, look: l.look, bold: l.bold, in: b.id, full: l.full ?? l.s }); at += 5; }
    }
    b.h = at - 5 + PAD - y; this.s.boxes.push(b); return b;
  }
  head(heading: string, sub: string): void {
    this.text(M, 48, shorten(heading, W - M * 2, 24, 'sans', true), { size: 24, bold: true, full: heading });
    this.text(M, 74, shorten(sub, W - M * 2, 14, 'sans'), { size: 14, look: 'muted' }); this.y = 100;
  }
  columns(labels: string[]): void { labels.forEach((l, i) => this.text(COLS[i].x, this.y + 12, l, { size: 11, look: 'head', bold: true })); this.y += 26; }
  end(legend: string): Scene {
    this.s.rules.push({ x1: M, x2: W - M, y: this.y }); this.text(M, this.y + 24, legend, { size: 12, look: 'muted' });
    this.s.h = this.y + 44; return this.s;
  }
}

const isRoute = (f: Finding) => /^route-|^proxy-/.test(f.rule);
const isData = (f: Finding) => /^(table|column|insert)-/.test(f.rule);

/** One row per break: what expects something, the gap, and the nearest thing that is really there. */
export function drawBreaks(m: Model, lang: Lang, name = posix.basename(m.root)): Scene {
  if (!m.findings.length) return drawMap(m, lang, name);
  const shown = m.findings.slice(0, MAX_ROWS); const heading = ui('broken', lang, { name }); const p = new Page(heading, shown.map((f) => title(f, lang)).join('. '));
  p.head(heading, summary(m, lang));
  p.columns([ui('caller', lang), ui('through', lang), ui('target', lang)]);
  for (const f of shown) {
    p.s.rules.push({ x1: M, x2: W - M, y: p.y }); p.y += 16;
    const heading = title(f, lang); for (const l of wrap(heading, W - M * 2, 14, 2, 'sans', true)) { p.text(M, p.y + 14, l, { size: 14, bold: true, full: heading }); p.y += 20; }
    p.y += 6; const top = p.y; const boxes: Box[] = [];
    const list = (x: number, w: number, all: { s: string; full: string; sub?: string }[], max: number): Box => {
      const lines: Line[] = all.slice(0, max).flatMap((a, i) => [{ s: a.s, full: a.full, look: 'ink' as const, bold: i === 0 && all.length === 1 }, ...(a.sub ? [{ s: a.sub, look: 'muted' as const, size: 11 }] : [])]);
      if (all.length > max) lines.push({ s: ui('more', lang, { n: all.length - max }), look: 'muted', size: 11 });
      return p.box(x, top, w, 'solid', lines);
    };
    const wants = f.wants.map((w) => ({ s: short(w.at), full: where(w.at), sub: posix.dirname(w.at.file) }));
    let left: Box | null = null, mid: Box | null = null;
    if (isData(f)) {
      if (f.screens.length) left = list(COLS[0].x, COLS[0].w, f.screens.map((s) => ({ s: posix.basename(s), full: s })), 3);
      const lines: Line[] = f.routes.slice(0, 2).map((r) => ({ s: r.replace(/(.)\/$/, '$1'), look: 'ink', bold: true }));
      if (f.routes.length > 2) lines.push({ s: ui('more', lang, { n: f.routes.length - 2 }), look: 'muted', size: 11 });
      if (!f.routes.length) lines.push({ s: ui('unreached', lang), look: 'muted', font: 'sans', size: 12 });
      f.wants.slice(0, 2).forEach((w) => lines.push({ s: `SQL ${short(w.at)}`, full: where(w.at), look: 'muted', size: 11 }));
      mid = p.box(COLS[1].x, top, COLS[1].w, 'solid', lines);
    } else if (isRoute(f)) {
      left = list(COLS[0].x, COLS[0].w, wants, 3);
      const via = f.has.find((h) => / → /.test(h.text));
      if (via) mid = p.box(COLS[1].x, top, COLS[1].w, 'plain', [{ s: `proxy ${via.text}`, look: 'ink' }, { s: where(via.at), look: 'muted', size: 11 }]);
    } else mid = p.box(COLS[1].x, top, COLS[1].w, 'solid', [{ s: f.data.service, look: 'ink', bold: true }, ...f.wants.slice(0, 2).flatMap((w): Line[] => [{ s: w.text, look: 'ink', size: 11 }, { s: where(w.at), look: 'muted', size: 11 }])]);

    const ghost = p.box(COLS[2].x, top, COLS[2].w, 'ghost', [{ s: isRoute(f) ? `${f.data.verb} ${f.data.path}` : f.data.table && f.rule === 'column-missing' ? `${f.data.table}.${f.data.name}` : f.data.name, look: 'red', bold: true }, { s: ui('missing', lang), look: 'red', font: 'sans', size: 11 }]);
    let low = ghost.y + ghost.h;
    const real = f.has.filter((h) => !/ → /.test(h.text) && h.text !== 'prefix').slice(0, 1) as Evidence[];
    for (const h of real) { const b = p.box(COLS[2].x, low + 10, COLS[2].w, 'plain', [{ s: h.text, look: 'ink' }, { s: `${/^(DROP|renamed) /.test(h.text) ? ui('changed', lang) : ui('exists', lang)}: ${where(h.at)}`, look: 'muted', size: 11 }]); low = b.y + b.h; }
    const y = top + Math.min(ghost.h, left?.h ?? 999, mid?.h ?? 999) / 2; const last = mid ?? left;
    if (left && mid) p.s.links.push({ pts: [[left.x + left.w, y], [mid.x, y]], look: 'line', from: left.id, to: mid.id, arrow: true });
    if (last) {
      const x1 = last.x + last.w, x2 = ghost.x; const c = mid ? (x1 + x2) / 2 : (COLS[1].x + COLS[1].w + COLS[2].x) / 2;
      p.s.links.push({ pts: [[x1, y], [c - 16, y]], look: 'red', from: last.id, to: last.id }, { pts: [[c + 16, y], [x2, y]], look: 'red', from: ghost.id, to: ghost.id }); p.s.marks.push({ x: c, y });
      p.text(c, y - 16, breakLabel(f, lang), { size: 11, look: 'red', bold: true, anchor: 'middle' });
    }
    boxes.push(...[left, mid].filter((b): b is Box => !!b)); p.y = Math.max(low, ...boxes.map((b) => b.y + b.h)) + 20;
  }
  if (m.findings.length > shown.length) { p.s.rules.push({ x1: M, x2: W - M, y: p.y }); p.text(M, p.y + 24, ui('moreBreaks', lang, { n: m.findings.length - shown.length }), { look: 'muted' }); p.y += 40; }
  return p.end(ui('legend', lang));
}

interface Node { key: string; label: string; sub: string; weight: number; bad: boolean; order: number }
interface Edge { a: string; b: string; n: number; bad: boolean }

/** Screens, API areas and tables, each column capped so that the picture stays readable. */
export function drawMap(m: Model, lang: Lang, name = posix.basename(m.root)): Scene {
  const heading = ui(m.findings.length ? 'map' : tally(m).unsure > tally(m).links ? 'partly' : 'clean', lang, { name }); const p = new Page(heading, summary(m, lang)); p.head(heading, summary(m, lang));
  const area = groupRoutes(m);
  const cols: Map<string, Node>[] = [new Map(), new Map(), new Map()]; const edges = [new Map<string, Edge>(), new Map<string, Edge>()];
  const node = (c: number, key: string, label: string, bad = false) => { const n = cols[c].get(key) ?? { key, label, sub: '', weight: 0, bad: false, order: 0 }; n.weight++; n.bad ||= bad; cols[c].set(key, n); };
  const edge = (c: number, a: string, b: string, bad = false) => { const k = `${a}\0${b}`; const e = edges[c].get(k) ?? { a, b, n: 0, bad: false }; e.n++; e.bad ||= bad; edges[c].set(k, e); };
  for (const c of m.calls) { const f = c.call.at.file; if (c.status === 'broken') node(0, f, posix.basename(f), true); if (c.route === null || c.status === 'broken') continue; node(0, f, posix.basename(f)); edge(0, f, area(c.route)); }
  const badTables = new Set(m.findings.filter(isData).map((f) => f.data.table || f.data.name));
  m.routes.forEach((r, i) => { const a = area(i); node(1, a, a); for (const t of r.tables) { node(2, t.name, t.name, badTables.has(t.name)); edge(1, a, t.name, badTables.has(t.name)); } });
  const CAP = 9; const rest = '\0rest';
  cols.forEach((col, ci) => {
    const all = [...col.values()].sort((a, b) => Number(b.bad) - Number(a.bad) || b.weight - a.weight || a.key.localeCompare(b.key)); if (all.length <= CAP) return;
    const gone = new Set(all.slice(CAP - 1).map((n) => n.key)); for (const k of gone) col.delete(k);
    col.set(rest, { key: rest, label: ui('more', lang, { n: gone.size }), sub: '', weight: 0, bad: false, order: 0 });
    for (const [ei, side] of [[ci - 1, 'b'], [ci, 'a']] as const) { const es = edges[ei]; if (!es) continue; const next = new Map<string, Edge>(); for (const e of es.values()) { const x = { ...e, [side]: gone.has(e[side]) ? rest : e[side] }; const k = `${x.a}\0${x.b}`; const had = next.get(k); if (had) { had.n += x.n; had.bad ||= x.bad; } else next.set(k, x); } edges[ei] = next; }
  });
  // Order each column by the average position of its neighbours; ties fall back to the name so output is stable.
  const lists = cols.map((c) => [...c.values()].sort((a, b) => a.key.localeCompare(b.key))); const place = () => lists.forEach((l) => l.forEach((n, i) => { n.order = i / Math.max(1, l.length - 1); })); place();
  for (let round = 0; round < 6; round++) for (const ci of [1, 0, 2, 1]) {
    const pos = new Map<string, number>(); for (const n of lists[ci]) {
      const near = [...(edges[ci - 1]?.values() ?? [])].filter((e) => e.b === n.key).map((e) => [cols[ci - 1].get(e.a)!.order, e.n]).concat([...(edges[ci]?.values() ?? [])].filter((e) => e.a === n.key).map((e) => [cols[ci + 1].get(e.b)!.order, e.n]));
      const w = near.reduce((s, [, k]) => s + k, 0); pos.set(n.key, w ? near.reduce((s, [o, k]) => s + o * k, 0) / w : n.order);
    }
    lists[ci].sort((a, b) => Number(a.key === rest) - Number(b.key === rest) || pos.get(a.key)! - pos.get(b.key)! || a.key.localeCompare(b.key)); place();
  }
  p.columns([ui('screens', lang), ui('api', lang), ui('tables', lang)]);
  // Past about twenty lines a gutter stops being readable. Keep each box's strongest link, then the strongest overall.
  let hidden = 0;
  edges.forEach((es, ei) => {
    const all = [...es.values()].sort((a, b) => Number(b.bad) - Number(a.bad) || b.n - a.n || `${a.a}\0${a.b}`.localeCompare(`${b.a}\0${b.b}`)); if (all.length <= MAX_LINKS) return;
    const keep = new Set<Edge>(all.filter((e) => e.bad)); const met = new Set([...keep].flatMap((e) => ['a' + e.a, 'b' + e.b]));
    for (const e of all) if (!met.has('a' + e.a) || !met.has('b' + e.b)) { keep.add(e); met.add('a' + e.a).add('b' + e.b); }
    for (const e of all) if (keep.size < MAX_LINKS && e.a !== rest && e.b !== rest) keep.add(e);
    hidden += all.length - keep.size; edges[ei] = new Map([...es].filter(([, e]) => keep.has(e)));
  });
  const counts = m.routes.reduce((s, _, i) => s.set(area(i), (s.get(area(i)) ?? 0) + 1), new Map<string, number>());
  const H = 46, GAP = 12, rows = Math.max(1, ...lists.map((l) => l.length)), top = p.y + 6; const at = new Map<string, Box>();
  lists.forEach((l, ci) => l.forEach((n, i) => {
    const y = top + ((rows - l.length) * (H + GAP)) / 2 + i * (H + GAP); const sub = n.key === rest ? '' : ci === 0 ? ui('calls', lang, { n: n.weight }) : ci === 1 ? ui('routes', lang, { n: counts.get(n.key) ?? 0 }) : '';
    const b: Box = { id: `n${ci}-${i}`, x: COLS[ci].x, y, w: COLS[ci].w, h: H, look: n.key === rest ? 'plain' : 'solid' }; p.s.boxes.push(b); at.set(`${ci}\0${n.key}`, b);
    const sw = sub ? measure(sub, 11, 'sans') + 10 : 0; const max = b.w - PAD * 2 - sw;
    p.text(b.x + PAD, y + 28, shorten(n.label, max, 13), { font: 'mono', look: n.key === rest ? 'muted' : n.bad ? 'red' : 'ink', in: b.id, full: n.key === rest ? n.label : n.key }); if (sub) p.text(b.x + b.w - PAD, y + 27, sub, { size: 11, look: 'muted', anchor: 'end', in: b.id });
  }));
  edges.forEach((es, ei) => {
    const list = [...es.values()].sort((a, b) => a.a.localeCompare(b.a) || a.b.localeCompare(b.b));
    const slot = (key: string, side: 'a' | 'b', e: Edge) => { const mine = list.filter((x) => x[side] === key).sort((x, y) => { const o = side === 'a' ? 'b' : 'a'; const c = side === 'a' ? ei + 1 : ei; return at.get(`${c}\0${x[o]}`)!.y - at.get(`${c}\0${y[o]}`)!.y; }); return (mine.indexOf(e) + 1) / (mine.length + 1); };
    for (const e of list) { const a = at.get(`${ei}\0${e.a}`)!, b = at.get(`${ei + 1}\0${e.b}`)!; p.s.links.push({ pts: [[a.x + a.w, a.y + H * slot(e.a, 'a', e)], [b.x, b.y + H * slot(e.b, 'b', e)]], look: e.bad ? 'red' : 'line', from: a.id, to: b.id, curve: true, width: Math.min(3, 1 + Math.log2(e.n) * 0.45) }); }
  });
  p.y = top + rows * (H + GAP) + 10;
  return p.end(ui('legendMap', lang) + (hidden ? ' ' + ui('hidden', lang, { n: hidden }) : ''));
}

/** Names an API area by the first path segments that tell routes apart: `/v1/orgs/{org}/runs/…` becomes `runs`. */
function groupRoutes(m: Model): (i: number) => string {
  const segs = m.routes.map((r) => show(r.route.path).split('/').filter(Boolean)); const real = segs.filter((_, i) => !m.routes[i].route.opaque);
  const common = (list: string[][]) => { let k = 0; while (list.length > 1 && list.every((s) => s.length > k + 1 && s[k] === list[0][k])) k++; return k; };
  const heads = new Map<string, string[][]>(); for (const s of real) { const h = s[0] ?? ''; heads.set(h, [...(heads.get(h) ?? []), s]); }
  const depth = new Map([...heads].map(([h, l]) => [h, l.length >= 4 ? common(l) : 0]));
  return (i) => { const s = segs[i]; const d = depth.get(s[0] ?? '') ?? 0; const rest = s.slice(d).filter((x) => !x.startsWith('{')); return '/' + (rest[0] ?? s.filter((x) => !x.startsWith('{')).at(-1) ?? literalText(m.routes[i].route.path).replace(/^\//, '')); };
}
