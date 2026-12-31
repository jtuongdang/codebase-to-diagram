import { posix } from 'node:path';
import type { Tree } from './files.ts';
import type { Source, Syn } from './syntax.ts';
import { isLit, type Sym } from './sym.ts';
import type { Loc } from './js.ts';

/** One place that forwards a path prefix to the API. `to` is null when the rewrite could not be understood. */
export interface ProxyRule { kind: 'nginx' | 'dev' | 'config'; dir: string; prefix: string; to: string | null; at: Loc; target?: string }

function nginx(path: string, text: string): ProxyRule[] {
  const out: ProxyRule[] = []; const clean = text.replace(/#[^\n]*/g, (m) => ' '.repeat(m.length));
  const re = /\blocation\s+(=|\^~|~\*?|)\s*([^\s{]+)\s*\{/g;
  for (let m; (m = re.exec(clean));) {
    let depth = 1, i = re.lastIndex; while (i < clean.length && depth) { if (clean[i] === '{') depth++; else if (clean[i] === '}') depth--; i++; }
    const body = clean.slice(re.lastIndex, i - 1); const pass = /\bproxy_pass\s+([^;]+);/.exec(body); if (!pass) continue;
    const at = { file: path, line: text.slice(0, m.index).split('\n').length }; const prefix = m[2]; let to: string | null = prefix;
    if (m[1].startsWith('~')) { out.push({ kind: 'nginx', dir: posix.dirname(path), prefix: '/', to: null, at }); continue; }
    const uri = /^https?:\/\/[^/]+(\/.*)?$/.exec(pass[1].trim())?.[1];
    if (uri !== undefined) to = uri.includes('$') ? null : uri;
    const rewrites = [...body.matchAll(/\brewrite\s+(\S+)\s+(\S+)(?:\s+(\w+))?\s*;/g)];
    if (rewrites.length === 1) {
      const r = /^\^([^(\\^$]*(?:\\.[^(\\^$]*)*)\(\.[*+]\)\$?$/.exec(rewrites[0][1]); const from = r?.[1].replace(/\\(.)/g, '$1').replace(/\/\?$/, '/');
      to = r && from === prefix && /^[^$]*\$1$/.test(rewrites[0][2]) ? rewrites[0][2].slice(0, -2) : null;
    } else if (rewrites.length) to = null;
    out.push({ kind: 'nginx', dir: posix.dirname(path), prefix, to, at, target: pass[1].trim() });
  }
  return out;
}

function rewriteOf(fn: Syn | null, prefix: string): string | null {
  if (!fn) return prefix;
  const body = fn.f('body') ?? fn; const text = (body.type === 'statement_block' ? body.all('return_statement')[0]?.text.replace(/^return\s*/, '').replace(/;$/, '') : body.text) ?? '';
  const slice = /^\w+\.(?:slice|substring)\((\d+)\)$/.exec(text); if (slice) return Number(slice[1]) <= prefix.length ? prefix.slice(Number(slice[1])) : null;
  const rep = /^\w+\.replace\(\s*(?:\/\^((?:\\.|[^/\\])*)\/\w*|(['"])(.*?)\2)\s*,\s*(['"])(.*?)\4\s*\)$/.exec(text);
  if (rep) { const from = (rep[1] ?? rep[3]).replace(/\\(.)/g, '$1'); return prefix.startsWith(from) ? rep[5] + prefix.slice(from.length) : from.startsWith(prefix) ? null : prefix; }
  return null;
}

export function proxyRules(tree: Tree, js: Map<string, Source>, config: Record<string, string> = {}): ProxyRule[] {
  const out: ProxyRule[] = Object.entries(config).map(([prefix, to]) => ({ kind: 'config' as const, dir: '.', prefix, to, at: { file: 'c2d.config.json', line: 1 } }));
  for (const f of tree.files) {
    if (/(^|\/)(nginx[^/]*\.conf|[^/]*\.nginx|[^/]*nginx[^/]*\.(conf|template)(\.template)?|conf\.d\/[^/]+\.conf(\.template)?)$/i.test(f)) out.push(...nginx(f, tree.read(f)));
    if (/(^|\/)proxy\.conf\.json$/.test(f)) {
      try {
        for (const [k, v] of Object.entries<{ pathRewrite?: Record<string, string> }>(JSON.parse(tree.read(f)))) {
          const rw = Object.entries(v.pathRewrite ?? {}); const prefix = k.replace(/\/?\*+$/, ''); const from = rw[0]?.[0].replace(/^\^/, '');
          out.push({ kind: 'dev', dir: posix.dirname(f), prefix, to: !rw.length ? prefix : rw.length === 1 && from === prefix ? rw[0][1] : null, at: { file: f, line: 1 } });
        }
      } catch { /* not strict JSON */ }
    }
    if (/(^|\/)(vite|vue|rsbuild|webpack)\.config\.[cm]?[jt]s$/.test(f)) {
      const s = js.get(f); if (!s) continue;
      for (const p of s.root.all('pair')) {
        if (p.f('key')?.text !== 'proxy' || p.f('value')?.type !== 'object') continue;
        for (const e of p.f('value')!.kids.filter((k) => k.type === 'pair')) {
          const key = e.f('key')!.text.replace(/^['"`]|['"`]$/g, ''); const v = e.f('value')!; const at = { file: f, line: e.line };
          if (key.startsWith('^')) { out.push({ kind: 'dev', dir: posix.dirname(f), prefix: '/', to: null, at }); continue; }
          const get = (n: string) => (v.type === 'object' ? v.kids.find((x) => x.f('key')?.text === n)?.f('value') ?? v.kids.find((x) => x.type === 'method_definition' && x.f('name')?.text === n) ?? null : null);
          const pr = get('pathRewrite'); let to = rewriteOf(get('rewrite'), key);
          if (pr) { const x = pr.kids.length === 1 && pr.kids[0].type === 'pair' ? pr.kids[0] : null; const from = x?.f('key')!.text.replace(/^['"]\^?|['"]$/g, ''); to = from === key ? x!.f('value')!.text.replace(/^['"]|['"]$/g, '') : null; }
          out.push({ kind: 'dev', dir: posix.dirname(f), prefix: key, to, at });
        }
      }
    }
  }
  return out;
}

export interface Hop { path: Sym; rule: ProxyRule | null; unsure: boolean }

/** The paths the API may receive for a request, one per environment that forwards it. */
export function forward(url: Sym, file: string, rules: ProxyRule[]): Hop[] {
  const near = (kind: ProxyRule['kind']) => {
    const all = rules.filter((r) => r.kind === kind); const mine = all.filter((r) => r.dir === '.' || file.startsWith(r.dir + '/'));
    return mine.length ? mine : kind === 'nginx' ? all : [];
  };
  const first = url[0]; if (!first || !isLit(first) || !first.lit.startsWith('/')) return [{ path: url, rule: null, unsure: false }];
  const hops: Hop[] = [];
  for (const kind of ['config', 'nginx', 'dev'] as const) {
    const hit = near(kind).filter((r) => first.lit.startsWith(r.prefix)).sort((a, b) => b.prefix.length - a.prefix.length)[0];
    if (!hit) continue;
    if (hit.to === null) { hops.push({ path: [{ hole: 'rewrite' }, ...url], rule: hit, unsure: true }); continue; }
    let text = hit.to + first.lit.slice(hit.prefix.length); if (!text.startsWith('/')) text = '/' + text;
    hops.push({ path: [{ ...first, lit: text.replace(/^\/\//, '/') }, ...url.slice(1)], rule: hit, unsure: false });
    if (kind === 'config') return hops;
  }
  return hops.length ? hops : [{ path: url, rule: null, unsure: false }];
}
