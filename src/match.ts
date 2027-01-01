import { isLit, type Hole, type Sym } from './sym.ts';

/**
 * Route templates and client URLs are both patterns: each may contain parts nobody can know statically.
 * `strict` asks whether they line up when an unknown fills one path segment, the way people write URLs.
 * `possible` asks whether ANY value of the unknowns could make them line up. A call is reported as broken
 * only when even `possible` fails.
 *
 * "Any value" needs one limit to be useful. `/orders/${order.id}` could in theory send "7/cancel", but nobody
 * writes that. So a plain variable may cover several route parameters, yet never the fixed words of a route.
 * Variables that are named like paths, or are the result of an expression, keep full freedom.
 */
export type Tok =
  | { k: 'c'; c: string }          // one literal character
  | { k: 'any'; id?: boolean }     // any text, slashes included, may be empty; `id` when it is named like an identifier
  | { k: 'soft' }                  // a plain value such as an id: may span several parameters, never a fixed word
  | { k: 'seg'; test?: RegExp; id?: boolean };   // text without a slash

const CONSTRAINT: Record<string, RegExp> = {
  int: /^-?\d+$/, long: /^-?\d+$/, guid: /^[0-9a-f]{8}-?([0-9a-f]{4}-?){3}[0-9a-f]{12}$/i,
  bool: /^(true|false)$/i, decimal: /^-?[\d.]+$/, double: /^-?[\d.eE+-]+$/, float: /^-?[\d.eE+-]+$/, alpha: /^[a-z]+$/i,
};

const PATHISH = /path|url|uri|route|endpoint|href|suffix|prefix|rest|query|qs|params|search|base|root|scope|resource|target|link/i;
/** Names of values that single out one record. A variable called `tab` or `action` does pick between fixed words. */
const IDENTIFIER = /(^|[^a-z])(id|uuid|guid|slug|sku|email|username|number|code|key|ref|token)$/;
const identifies = (name: string): boolean => { const n = name.split(/[.?!]+/).filter(Boolean).at(-1) ?? ''; return IDENTIFIER.test(n) || /[a-z](Id|Uuid|Guid|Slug|Sku|Email|Number|Code|Key|Ref|Token)$/.test(n); };
/** `before` is the character in front of the unknown; without a slash there it continues a path or adds a query. */
export function freedom(h: Hole, before: string): 'any' | 'soft' | 'seg' {
  if (h.segment) return 'seg';
  return before !== '/' || h.hole.length < 2 || !/^[\w$.?!]+$/.test(h.hole) || PATHISH.test(h.hole.split(/[.?!]+/).filter(Boolean).at(-1) ?? '') ? 'any' : 'soft';
}

export interface RoutePattern { segs: Seg[]; fold: boolean }
interface Seg { toks: Tok[]; optional: boolean; rest: boolean }

/** Parses `/orders/{id:int}/{**rest}` (ASP.NET, Spring and FastAPI share this shape). */
export function routePattern(sym: Sym, fold: boolean): RoutePattern {
  const segs: Seg[] = []; let cur: Seg = { toks: [], optional: false, rest: false };
  const flush = () => { if (cur.toks.length) segs.push(cur); cur = { toks: [], optional: false, rest: false }; };
  const chars = (s: string) => { for (const c of s) cur.toks.push({ k: 'c', c: fold ? c.toLowerCase() : c }); };
  for (const p of sym) {
    if (!isLit(p)) { cur.toks.push({ k: p.segment ? 'seg' : 'any' }); continue; }
    const s = p.lit;
    for (let i = 0; i < s.length; i++) {
      if (s[i] === '/') { flush(); continue; }
      if (s[i] === '{') {
        let depth = 1, j = i + 1;
        while (j < s.length && depth) { if (s[j] === '{') depth++; else if (s[j] === '}') depth--; j++; }
        const body = s.slice(i + 1, j - 1); i = j - 1;
        if (/^\*/.test(body) || /:path$/.test(body)) { cur.toks.push({ k: 'any' }); cur.rest = true; continue; }
        const kind = /^[^:=?]*:(\w+)/.exec(body)?.[1]?.toLowerCase();
        cur.toks.push({ k: 'seg', test: kind ? CONSTRAINT[kind] : undefined, id: identifies(/^\w*/.exec(body)![0]) });
        if (/\?$/.test(body) || /=/.test(body.replace(/\(.*\)/, ''))) cur.optional = true;
        continue;
      }
      if (s[i] === '*') { if (s[i + 1] === '*') { cur.toks.push({ k: 'any' }); cur.rest = true; i++; } else cur.toks.push({ k: 'seg' }); continue; }
      chars(s[i]);
    }
  }
  flush();
  return { segs, fold };
}

/** The path of a client URL, without its query string. */
export function callPath(sym: Sym): Sym {
  const out: Sym = [];
  for (const p of sym) {
    if (!isLit(p)) { out.push(p); continue; }
    const cut = p.lit.search(/[?#]/);
    if (cut < 0) { out.push(p); continue; }
    if (cut > 0) out.push({ ...p, lit: p.lit.slice(0, cut) });
    break;
  }
  return out;
}

function callSegments(sym: Sym, fold: boolean): Tok[][] {
  const segs: Tok[][] = [[]];
  for (const p of sym) {
    if (!isLit(p)) { segs.at(-1)!.push({ k: p.segment ? 'seg' : 'any', id: identifies(p.hole) }); continue; }
    for (const c of p.lit) if (c === '/') segs.push([]); else segs.at(-1)!.push({ k: 'c', c: fold ? c.toLowerCase() : c });
  }
  return segs.filter((s) => s.length);
}
const plain = (t: Tok[]) => (t.every((x) => x.k === 'c') ? t.map((x) => (x as { c: string }).c).join('') : null);

/** Could two glob-like token lists describe the same text? */
export function overlap(a: Tok[], b: Tok[]): boolean {
  const seen = new Set<number>(); const w = b.length + 1; const stack = [0];
  while (stack.length) {
    const s = stack.pop()!; if (seen.has(s)) continue; seen.add(s);
    const i = Math.floor(s / w), j = s % w;
    if (i === a.length && j === b.length) return true;
    const x = a[i], y = b[j];
    const go = (di: number, dj: number) => stack.push((i + di) * w + j + dj);
    if (x && x.k !== 'c') go(1, 0);
    if (y && y.k !== 'c') go(0, 1);
    if (!x || !y) continue;
    if ((x.k === 'soft' && y.k === 'c' && y.c !== '/') || (y.k === 'soft' && x.k === 'c' && x.c !== '/')) continue;
    if (x.k === 'c' && y.k === 'c') { if (x.c === y.c) go(1, 1); }
    else if (x.k === 'c') { if (y.k !== 'seg' || x.c !== '/') go(1, 0); }
    else if (y.k === 'c') { if (x.k !== 'seg' || y.c !== '/') go(0, 1); }
  }
  return false;
}

function segMatch(call: Tok[], route: Seg): boolean {
  const text = plain(call);
  if (text !== null && route.toks.length === 1 && route.toks[0].k === 'seg' && route.toks[0].test) return route.toks[0].test.test(text);
  return overlap(call.map((t) => (t.k === 'any' ? { k: 'seg' } : t)), route.toks);
}

/** `word` lines up too, but only by letting a fixed word and an unknown stand for each other. */
export type Fit = 'strict' | 'word' | 'possible' | 'none';

/**
 * `/articles/${slug}` against `/articles/feed`, or `/articles/feed` against `/articles/{slug}`. It may be meant, and
 * it is also what is left when the right route was renamed.
 */
function guess(call: Tok[], route: Seg): boolean {
  const word = plain(call); const fixed = plain(route.toks);
  return fixed !== null ? call.every((t) => t.k !== 'c') && call.some((t) => 'id' in t && !!t.id) : word !== null && /^[a-z][a-z-]{2,}$/.test(word) && route.toks.length === 1 && route.toks[0].k === 'seg' && !!route.toks[0].id && !route.toks[0].test;
}

export function fit(call: Sym, route: RoutePattern): Fit {
  const path = callPath(call);
  const segs = callSegments(path, route.fold);
  const lines = (cs: Tok[][], sure: boolean) => {
    const go = (i: number, j: number): boolean => {
      if (j === route.segs.length) return i === cs.length;
      const r = route.segs[j];
      if (r.rest) return true;
      if (i === cs.length) return r.optional && go(i, j + 1);
      return (segMatch(cs[i], r) && !(sure && guess(cs[i], r)) && go(i + 1, j + 1)) || (r.optional && go(i, j + 1));
    };
    return go(0, 0);
  };
  // "/orders" + qs: an unknown glued to the end of a word is normally a query string.
  const last = segs.at(-1); const bare = last && last.length > 1 && last.at(-1)!.k === 'any' ? [...segs.slice(0, -1), last.slice(0, -1)] : null;
  for (const sure of [true, false]) if (lines(segs, sure) || (bare && lines(bare, sure))) return sure ? 'strict' : 'word';
  if (segs.every((s) => plain(s) !== null)) return 'none';
  const join = (list: Tok[][]) => list.flatMap((s) => [{ k: 'c', c: '/' } as Tok, ...s]);
  const callToks: Tok[] = []; let slash = false;
  for (const [i, p] of path.entries()) {
    if (!isLit(p)) { const prev = path[i - 1]; callToks.push({ k: freedom(p, prev && isLit(prev) ? prev.lit.at(-1) ?? '' : '') }); slash = false; continue; }
    for (const c of p.lit) {
      if (c === '/') { if (!slash) callToks.push({ k: 'c', c }); slash = true; } else { callToks.push({ k: 'c', c: route.fold ? c.toLowerCase() : c }); slash = false; }
    }
  }
  if (callToks.length > 1 && slash) callToks.pop();
  if (callToks[0]?.k === 'c' && (callToks[0] as { c: string }).c !== '/') callToks.unshift({ k: 'c', c: '/' });
  const variants: Seg[][] = [route.segs];
  for (let k = route.segs.length; k > 0 && (route.segs[k - 1].optional || route.segs[k - 1].rest); k--) variants.push(route.segs.slice(0, k - 1));
  return variants.some((v) => overlap(callToks, join(v.map((s) => s.toks)))) ? 'possible' : 'none';
}
