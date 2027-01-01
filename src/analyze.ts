import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { CallGraph, queriesIn } from './code.ts';
import { hostsIn, readCompose, type Compose } from './compose.ts';
import { CsProject } from './csharp.ts';
import { ExpressProject } from './express.ts';
import { requiredEnv } from './env.ts';
import { isTest, openTree, type Tree } from './files.ts';
import { JsProject, type ClientCall, type Loc } from './js.ts';
import { callPath, fit, routePattern, type Fit, type RoutePattern } from './match.ts';
import { ormTables } from './orm.ts';
import { forward, proxyRules, type ProxyRule } from './proxy.ts';
import { PyProject } from './python.ts';
import type { Route } from './routes.ts';
import { JavaProject } from './spring.ts';
import { applyCodeDdl, near, Schema, type Dialect, type Query } from './sql.ts';
import { isLit, literalText, show, type Sym } from './sym.ts';
import { parseSource, type Lang, type Source } from './syntax.ts';

export type Rule = 'route-missing' | 'route-method' | 'route-unhandled' | 'proxy-mismatch' | 'table-missing' | 'column-missing' | 'insert-width' | 'env-missing' | 'host-missing' | 'depends-missing';
export type Level = 'error' | 'warning';
export interface Evidence { at: Loc; text: string }
export interface Finding {
  id: string; rule: Rule; level: Level;
  /** Words the message is built from; see i18n.ts. */
  data: Record<string, string>;
  /** Code that expects something. */
  wants: Evidence[];
  /** The closest thing that exists on the other side, or where it should have been. */
  has: Evidence[];
  /** The fix that would make both sides agree, when one candidate stands out. */
  hint: string | null;
  screens: string[]; routes: string[];
}
export interface CallInfo { call: ClientCall; path: string; status: 'ok' | 'broken' | 'unverified' | 'external'; route: number | null; why?: string }
export interface RouteInfo { route: Route; label: string; callers: number[]; tables: { name: string; write: boolean }[]; queries: number[] }
export interface Model {
  root: string; findings: Finding[]; calls: CallInfo[]; routes: RouteInfo[]; queries: Query[]; schema: Schema; compose: Compose; proxies: ProxyRule[];
  notes: { at: Loc; text: string; kind: string }[];
  coverage: { files: number; calls: Record<'ok' | 'broken' | 'unverified' | 'external', number>; opaqueCalls: number; routes: number; partialRoutes: number; uncalledRoutes: number; queries: number; unsureQueries: number; tables: number; services: number };
}
export interface Config { exclude?: string[]; proxy?: Record<string, string>; ignore?: string[] }

const LANG: [RegExp, Lang][] = [[/\.cs$/, 'c-sharp'], [/\.java$/, 'java'], [/\.py$/, 'python'], [/\.d\.[cm]?ts$|\.min\.[cm]?js$/, null as never], [/\.[cm]?ts$/, 'typescript'], [/\.(tsx|[cm]?jsx?)$/, 'tsx']];
/** Only files that can contribute facts are parsed. */
const WORTH: Partial<Record<Lang, RegExp>> = {
  java: /static\s+final\s+String|final\s+static\s+String|Mapping\(|@(Rest)?Controller|createContext\(|\b(select|insert|update|delete)\s/i, python: /fastapi|APIRouter|environ|\b(select|insert|update|delete)\s/i,
};
const FOREIGN: [string, RegExp, RegExp][] = [
  ['Fastify', /\.[cm]?[jt]s$/, /\bfastify\(|from ['"]fastify['"]/i], ['NestJS', /\.ts$/, /from ['"]@nestjs\/common['"][\s\S]*@Controller\(/],
  ['Hono', /\.[jt]sx?$/, /new Hono[<(]/], ['Koa', /\.[cm]?[jt]s$/, /new Koa\(/], ['tRPC', /\.ts$/, /from ['"]@trpc\/server/], ['Flask', /\.py$/, /\bFlask\(__name__|Blueprint\(/], ['Django', /\.py$/, /\burlpatterns\s*=/],
  ['Go', /\.go$/, /http\.HandleFunc\(|gin\.(Default|New)\(|echo\.New\(|chi\.NewRouter\(|fiber\.New\(|mux\.NewRouter\(/], ['Laravel', /\.php$/, /\bRoute::(get|post|put|resource|apiResource)\(/], ['Rails', /\.rb$/, /routes\.draw/],
  ['JAX-RS', /\.(java|kt)$/, /@Path\(/], ['Ktor', /\.kt$/, /\brouting\s*\{/], ['Spring (Kotlin)', /\.kt$/, /@RestController/], ['Azure Functions', /\.cs$/, /\[HttpTrigger\(/], ['axum/actix', /\.rs$/, /Router::new\(\)|HttpServer::new\(/],
];
const NEXT = /(^|\/)(app\/.*\/route\.[jt]s|pages\/api\/.*\.[jt]s)$/;

const id = (rule: Rule, key: string) => `${rule}-${createHash('sha256').update(`${rule}|${key}`).digest('hex').slice(0, 8)}`;
const tidyPath = (s: Sym) => show(callPath(s)).replace(/\/{2,}/g, '/') || '/';
const slot = (s: Sym) => callPath(s).map((p) => (isLit(p) ? p.lit : '{}')).join('');
const segments = (s: Sym) => slot(s).split('/').filter(Boolean);

export async function analyze(root: string, config: Config = {}): Promise<Model> {
  const tree = openTree(root, config.exclude);
  const by: Record<Lang, Source[]> = { typescript: [], tsx: [], 'c-sharp': [], java: [], python: [] };
  const notes: Model['notes'] = tree.skipped.map((s) => ({ at: { file: s.path, line: 1 }, text: s.why, kind: 'skipped' }));
  // A FastAPI app keeps its prefixes in ordinary modules, so then every Python file matters.
  const fastapi = tree.files.some((f) => /\.py$/.test(f) && !isTest(f) && /\b(FastAPI|APIRouter)\(/.test(tree.read(f)));
  for (const f of tree.files) {
    const lang = LANG.find(([re]) => re.test(f))?.[1]; if (!lang || isTest(f)) continue;
    const text = tree.read(f); const want = WORTH[lang]; if (want && !want.test(text) && !(lang === 'python' && fastapi)) continue;
    if (/^\/\/ <auto-generated|^\/\* eslint-disable \*\/[\s\S]{0,200}generated/i.test(text) && !/ModelSnapshot\.cs$/.test(f)) continue;
    if (text.length > 200_000 && Math.max(...text.split('\n', 50).map((l) => l.length)) > 5000) { notes.push({ at: { file: f, line: 1 }, text: 'bundled or minified', kind: 'skipped' }); continue; }
    try { by[lang].push(await parseSource(f, text, lang)); } catch (e) { notes.push({ at: { file: f, line: 1 }, text: (e as Error).message, kind: 'syntax' }); }
  }
  const js = new JsProject(tree, [...by.typescript, ...by.tsx]);
  const cs = new CsProject(by['c-sharp']); const java = new JavaProject(by.java); const py = new PyProject(by.python);

  // ---- database
  const schema = new Schema();
  await schema.addFiles(tree.files.filter((f) => /\.sql$/i.test(f) && !isTest(f) && !/\.down\.sql$|(^|\/)(down|rollback)\//i.test(f)).map((path) => ({ path, text: tree.read(path) })), driver(tree));
  for (const s of by['c-sharp']) if (/ModelSnapshot\.cs$/.test(s.path)) schema.addSnapshot(s);
  ormTables(tree, schema);
  const read = async () => {
    const out: Query[] = [];
    for (const s of by['c-sharp']) out.push(...await queriesIn(s, (n, b) => (b ? cs.evalBound(n) : cs.eval(n)), schema));
    for (const s of by.java) out.push(...await queriesIn(s, (n) => java.eval(n), schema));
    for (const s of by.python) out.push(...await queriesIn(s, (n, b) => (b ? py.evalBound(n) : py.eval(n)), schema));
    for (const s of js.files.values()) out.push(...await queriesIn(s, (n, b) => (b ? js.evalBound(n) : js.eval(n)), schema));
    return out;
  };
  let queries = await read();
  if (queries.some((q) => q.ddl)) { for (const q of queries) if (q.ddl) await applyCodeDdl(q, schema); queries = await read(); }
  notes.push(...schema.notes);
  if (schema.declined || !schema.tables.size) for (const q of queries) { q.unsure = schema.declined ?? 'no schema was found in this repository'; q.issues = []; }
  queries = queries.filter((q) => !q.ddl);

  // ---- API
  const context = tree.files.filter((f) => /application[^/]*\.(properties|ya?ml)$/.test(f) && !isTest(f)).map((f) => /(?:server\.servlet\.context-path\s*[=:]|context-path\s*:)\s*["']?(\/[^\s"'#]*)/.exec(tree.read(f))?.[1]).find(Boolean) ?? '';
  const express = new ExpressProject(js);
  const routes: Route[] = [...cs.routes(), ...java.routes(context), ...py.routes(), ...express.routes()];
  const patterns = routes.map((r) => routePattern(r.path, r.fold));
  const graph = new CallGraph([...by['c-sharp'], ...by.java, ...by.python], queries, by['c-sharp'].length ? cs : null, js, schema);
  const infos: RouteInfo[] = routes.map((r) => {
    const parts = [...(r.guards ?? []), ...(r.handler ? [r.handler] : [])].map((h) => graph.reach(h)); const reach = { queries: [...new Set(parts.flatMap((p) => p.queries))], sets: parts.flatMap((p) => p.sets) }; const t = new Map<string, boolean>();
    for (const s of reach.sets) t.set(s, false);
    for (const q of reach.queries) { for (const x of q.reads) t.set(x, t.get(x) ?? false); for (const x of q.writes) t.set(x, true); }
    return { route: r, label: `${r.methods?.join('|') ?? 'ANY'} ${show(r.path)}`, callers: [], tables: [...t].map(([name, write]) => ({ name, write })).sort((a, b) => a.name.localeCompare(b.name)), queries: reach.queries.map((q) => queries.indexOf(q)).filter((i) => i >= 0) };
  });
  const foreign = tree.files.flatMap((f) => (isTest(f) ? [] : NEXT.test(f) ? [{ name: 'Next.js', at: { file: f, line: 1 } }] : FOREIGN.filter(([, ext, re]) => ext.test(f) && re.test(tree.read(f))).map(([name]) => ({ name, at: { file: f, line: 1 } }))));
  foreign.push(...express.unresolved.map((at) => ({ name: 'Express, some routes could not be resolved', at })));
  for (const f of foreign.filter((x, i) => foreign.findIndex((y) => y.name === x.name) === i)) notes.push({ at: f.at, text: f.name, kind: 'backend' });

  // ---- frontend to API
  const compose = readCompose(tree); for (const n of compose.notes) notes.push({ ...n, kind: 'syntax' });
  const proxies = proxyRules(tree, js.files, config.proxy); const serviceNames = new Set(compose.services.flatMap((s) => [...s.names]));
  const requests = js.requests(); const findings: Finding[] = [];
  const linked = link({ tree, requests, routes, patterns, proxies, serviceNames, foreign, sources: [...by['c-sharp'], ...by.java, ...by.python, ...express.sources()] });
  linked.calls.forEach((c, i) => { if (c.route !== null) infos[c.route].callers.push(i); });
  findings.push(...linked.findings);

  // ---- API to database
  const screens = (qs: number[]) => {
    const hit = infos.filter((r) => r.queries.some((q) => qs.includes(q)));
    return { routes: [...new Set(hit.map((r) => r.label))].sort(), screens: [...new Set(hit.flatMap((r) => r.callers.map((c) => linked.calls[c].call.at.file)))].sort() };
  };
  const groups = new Map<string, { q: number[]; issues: Query['issues'] }>();
  queries.forEach((q, i) => { for (const x of q.issues) { const k = x.kind === 'values' ? `values|${x.name}|${q.at.file}|${x.count}` : `${x.kind}|${x.table ?? ''}|${x.name}`; const g = groups.get(k) ?? { q: [], issues: [] }; g.q.push(i); if (!g.issues.some((y) => y.at.file === x.at.file && y.at.line === x.at.line)) g.issues.push(x); groups.set(k, g); } });
  for (const [k, g] of groups) {
    const x = g.issues[0]; const t = x.table ? schema.table(x.table) : undefined; const cand = x.candidates[0];
    const rule: Rule = x.kind === 'table' ? 'table-missing' : x.kind === 'column' ? 'column-missing' : 'insert-width';
    const has: Evidence[] = []; const from = x.kind === 'table' ? (cand ? schema.table(cand) : undefined) : t;
    if (x.dropped) has.push({ at: x.dropped.at, text: x.dropped.to ? `renamed to ${x.dropped.to}` : x.kind === 'table' ? `DROP TABLE ${x.name}` : `DROP COLUMN ${x.name}` });
    else if (x.kind === 'column' && cand && t && schema.column(t, cand)) has.push({ at: schema.column(t, cand)!.at, text: `${t.name}.${cand}` });
    else if (from) has.push({ at: from.at, text: from.name });
    findings.push({
      id: id(rule, k), rule, level: 'error', data: { name: x.name, table: x.table ?? '', count: String(x.count ?? ''), width: x.kind === 'values' ? cand : '' },
      wants: g.issues.map((i) => ({ at: i.at, text: x.kind === 'column' ? (x.table ? `${x.table}.${x.name}` : x.name) : x.name })), has, hint: x.kind === 'values' ? null : x.dropped ? x.dropped.to ?? null : cand ?? null, ...screens(g.q),
    });
  }

  // ---- containers
  findings.push(...containers(tree, compose, requiredEnv(by['c-sharp'].length ? cs : null, by.python, [...js.files.values()]), by.python));

  const drop = new Set(config.ignore ?? []);
  const kept = findings.filter((f) => !drop.has(f.id)).sort((a, b) => (a.level === b.level ? 0 : a.level === 'error' ? -1 : 1) || order(a.rule) - order(b.rule) || b.screens.length - a.screens.length || a.id.localeCompare(b.id));
  const count = (s: CallInfo['status']) => linked.calls.filter((c) => c.status === s).length;
  return {
    root: tree.root, findings: kept, calls: linked.calls, routes: infos, queries, schema, compose, proxies, notes,
    coverage: {
      files: Object.values(by).reduce((n, l) => n + l.length, 0) + tree.files.filter((f) => /\.sql$/i.test(f)).length + compose.files.length,
      calls: { ok: count('ok'), broken: count('broken'), unverified: count('unverified'), external: count('external') }, opaqueCalls: js.opaque.length,
      routes: routes.length, partialRoutes: routes.filter((r) => r.partial).length, uncalledRoutes: infos.filter((r) => !r.callers.length && !r.route.opaque).length,
      queries: queries.length, unsureQueries: queries.filter((q) => q.unsure).length, tables: schema.tables.size, services: compose.services.length,
    },
  };
}
/** Which database the build files say the code talks to, for scripts that could belong to either. */
function driver(tree: Tree): Dialect | null {
  const text = tree.files.filter((f) => !isTest(f) && /(^|\/)(package\.json|pom\.xml|build\.gradle(\.kts)?|pyproject\.toml|requirements[^/]*\.txt)$|\.(cs|fs)proj$|(^|\/)Directory\.Packages\.props$/.test(f)).map((f) => tree.read(f)).join('\n');
  const ms = /"(mssql|tedious|msnodesqlv8)"|mssql-jdbc|Data\.SqlClient|EntityFrameworkCore\.SqlServer|\bpymssql\b/i.test(text); const pg = /"(pg|postgres|@neondatabase\/serverless)"|Npgsql|postgresql|psycopg|asyncpg/i.test(text);
  return ms === pg ? null : ms ? 'sqlserver' : 'postgres';
}
const ORDER: Rule[] = ['column-missing', 'table-missing', 'insert-width', 'route-missing', 'route-method', 'proxy-mismatch', 'host-missing', 'depends-missing', 'env-missing', 'route-unhandled'];
const order = (r: Rule) => ORDER.indexOf(r);

interface LinkInput { tree: Tree; requests: ClientCall[]; routes: Route[]; patterns: RoutePattern[]; proxies: ProxyRule[]; serviceNames: Set<string>; foreign: { name: string; at: Loc }[]; sources: Source[] }

function link(x: LinkInput): { calls: CallInfo[]; findings: Finding[] } {
  const { routes, patterns } = x; const calls: CallInfo[] = [];
  const allows = (r: Route, m: string[] | null) => !r.methods || !m || m.some((v) => r.methods!.includes(v) || (v === 'HEAD' && r.methods!.includes('GET')));
  interface Hit { best: Fit; route: number | null; method: number | null; opaque: number | null }
  const search = (path: Sym, methods: string[] | null): Hit => {
    const h: Hit = { best: 'none', route: null, method: null, opaque: null }; let loose: number | null = null, word: number | null = null;
    patterns.forEach((p, i) => {
      const f = fit(path, p); if (f === 'none') return;
      const catchAll = routes[i].opaque || (!routes[i].tail && p.segs.at(-1)?.rest && !routes[i].path.some((q) => !isLit(q)) && p.segs.length <= 3);
      if (catchAll) { h.opaque ??= i; return; }
      if (!allows(routes[i], methods)) { if (f === 'strict' || f === 'word') h.method ??= i; return; }
      if (f === 'strict') { if (h.best !== 'strict' || literal(routes[i]) > literal(routes[h.route!])) h.route = i; h.best = 'strict'; } else if (f === 'word') word ??= i; else loose ??= i;
    });
    if (h.best === 'none' && (word ?? loose) !== null) { h.best = word !== null ? 'word' : 'possible'; h.route = word ?? loose; }
    return h;
  };
  const literal = (r: Route) => literalText(r.path).replace(/\{[^}]*\}/g, '').length;
  const vocabulary = words(x.tree, x.sources);
  const foreignText = x.foreign.map((f) => x.tree.read(f.at.file).toLowerCase());

  const bad: { info: CallInfo; hops: ReturnType<typeof forward>; url: Sym; method: number | null; shift: string | null; baseKey: string | null; opaque: number | null; mismatch?: { ok: ProxyRule; no: ProxyRule; path: Sym } }[] = [];
  const goodBases = new Set<string>(); const direct = new Set<string>();
  const pkg = (f: string) => { let d = posix.dirname(f); while (d !== '.' && !x.tree.has(d + '/package.json')) d = posix.dirname(d); return d; };
  for (const call of x.requests) {
    let url = call.url; const info: CallInfo = { call, path: `${call.methods?.join('|') ?? '?'} [external]`, status: 'ok', route: null }; calls.push(info);
    if (call.external !== undefined) {
      const host = call.external.split(':')[0].replace(/\{.*$/, '');
      if (!/^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[?::1\]?)$/.test(host) && !x.serviceNames.has(host)) { info.status = 'external'; continue; }
      url = afterHost(url);
    }
    let baseKey: string | null = null;
    if (url[0] && !isLit(url[0])) {
      baseKey = url[0].hole; const next = url[1];
      if (next && isLit(next)) url = next.lit.startsWith('/') ? url.slice(1) : [{ ...next, lit: '/' + next.lit }, ...url.slice(2)];
    } else if (url[0] && isLit(url[0]) && !url[0].lit.startsWith('/')) url = [{ ...url[0], lit: '/' + url[0].lit.replace(/^\.\//, '') }, ...url.slice(1)];
    info.path = `${call.methods?.join('|') ?? '?'} ${tidyPath(url)}`;
    const hops = forward(url, call.at.file, x.proxies); const hits = hops.map((h) => search(h.path, call.methods));
    const ok = hits.findIndex((h) => h.best === 'strict');
    if (ok >= 0) {
      info.route = hits[ok].route; if (baseKey) goodBases.add(baseKey); else if (!hops[ok].rule) direct.add(pkg(call.at.file));
      const no = hits.findIndex((h, i) => i !== ok && h.best === 'none' && h.opaque === null && !hops[i].unsure);
      if (no >= 0 && hops[ok].rule && hops[no].rule) { info.status = 'broken'; bad.push({ info, hops, url, method: null, shift: null, baseKey, opaque: null, mismatch: { ok: hops[ok].rule!, no: hops[no].rule!, path: hops[no].path } }); }
      continue;
    }
    const loose = hits.find((h) => h.best === 'word') ?? hits.find((h) => h.best === 'possible');
    if (loose) { info.route = loose.route; info.status = 'unverified'; info.why = loose.best === 'word' ? 'word' : 'dynamic'; continue; }
    if (hops.some((h) => h.unsure)) { info.status = 'unverified'; info.why = 'proxy'; continue; }
    const file = slot(url).split('/').filter(Boolean).at(-1) ?? '';
    if (/\.[a-z0-9]{2,11}$/i.test(file) && !file.includes('{}') && x.tree.files.some((f) => f.endsWith('/' + file) || f === file)) { info.status = 'external'; info.why = 'asset'; continue; }
    // Would the call match with its first segment removed? Then something in front of the API may be stripping it.
    const segs = segments(url); const first = url[0];
    const shifted = segs.length > 1 && isLit(first) && !hops.some((h) => h.rule) && first.lit.startsWith('/' + segs[0] + '/') && search([{ ...first, lit: first.lit.slice(segs[0].length + 1) }, ...url.slice(1)], call.methods).best === 'strict' ? '/' + segs[0] : null;
    info.status = 'broken';
    bad.push({ info, hops, url, method: hits.find((h) => h.method !== null)?.method ?? null, shift: shifted, baseKey, opaque: hits.find((h) => h.opaque !== null)?.opaque ?? null });
  }

  const groups = new Map<string, Finding>();
  for (const b of bad) {
    const { info, url } = b; const set = (why: string) => { info.status = 'unverified'; info.why = why; };
    if (!routes.length && !x.foreign.length) { set('no-backend'); continue; }
    if (b.shift && !direct.has(pkg(info.call.at.file)) && bad.filter((o) => o.shift === b.shift).length >= 3) { set(`prefix ${b.shift}`); continue; }
    if (b.baseKey && !goodBases.has(b.baseKey) && b.opaque === null) { set('base'); continue; }
    const target = b.hops[0].rule?.target; const host = target && /^https?:\/\/([^/:$]+)/.exec(target)?.[1];
    if (host?.includes('.') && !/^[\d.]+$/.test(host) && !x.serviceNames.has(host)) { info.status = 'external'; continue; }
    const seen = b.hops[0].path; const fixed = segments(seen).filter((s) => /[a-z]{3}/i.test(s) && !s.includes('{}') && !/^[0-9a-f-]{16,}$/i.test(s)); const verb = info.call.methods?.join('|') ?? 'ANY';
    const close = closest(seen, info.call.methods, routes);
    let rule: Rule = 'route-missing', level: Level = 'error', has: Evidence[] = [], hint: string | null = null; const data: Record<string, string> = { call: info.path, path: tidyPath(seen), verb };
    if (b.mismatch) {
      rule = 'proxy-mismatch'; data.path = tidyPath(b.mismatch.path); data.ok = b.mismatch.ok.kind; data.no = b.mismatch.no.kind;
      if (b.mismatch.no.kind === 'dev') level = 'warning';
      has = [{ at: b.mismatch.no.at, text: `${b.mismatch.no.prefix} → ${b.mismatch.no.to}` }, { at: b.mismatch.ok.at, text: `${b.mismatch.ok.prefix} → ${b.mismatch.ok.to}` }];
    } else if (b.method !== null) {
      rule = 'route-method'; const like = (k: Fit) => routes.filter((r, i) => !r.opaque && fit(seen, patterns[i]) === k); const exact = like('strict'); const same = exact.length ? exact : like('word'); data.allowed = [...new Set(same.flatMap((r) => r.methods ?? []))].join(', ');
      has = same.slice(0, 3).map((r) => ({ at: r.at, text: `${r.methods?.join('|')} ${show(r.path)}` })); hint = data.allowed;
    } else {
      const opaque = b.opaque !== null ? routes[b.opaque] : null;
      if (opaque || x.foreign.length) {
        // The backend picks the handler itself. If it never mentions a word of the path, it cannot be handling it.
        const missing = fixed.find((w) => opaque ? !vocabulary(opaque.at.file).has(w.toLowerCase()) : !foreignText.some((t) => t.includes(w.toLowerCase())) && !x.sources.some((s) => s.text.toLowerCase().includes(w.toLowerCase())));
        const shared = close && opaque ? common(seen, close.route) > segments(opaque.path).filter((s) => !s.includes('{')).length : false;
        if (!missing || opaque?.partial?.includes('convention')) { set(opaque ? 'dispatch' : 'foreign'); continue; }
        if (!shared) { rule = 'route-unhandled'; level = 'warning'; data.word = missing; if (opaque) has = [{ at: opaque.at, text: show(opaque.path) }]; else has = [{ at: x.foreign[0].at, text: x.foreign[0].name }]; }
      }
      if (rule === 'route-missing' && close) { has = [{ at: close.route.at, text: `${close.route.methods?.join('|') ?? 'ANY'} ${show(close.route.path)}` }, ...close.route.trail.slice(-1).map((t) => ({ at: t, text: 'prefix' }))]; if (close.sure) hint = show(close.route.path); }
      if (b.hops[0].rule && b.hops[0].rule.to !== b.hops[0].rule.prefix) has.push({ at: b.hops[0].rule.at, text: `${b.hops[0].rule.prefix} → ${b.hops[0].rule.to}` });
    }
    const k = `${verb}|${slot(url).toLowerCase()}`; const had = groups.get(rule + k); const mine: Evidence[] = [{ at: info.call.at, text: info.path }];
    if (had) { for (const e of mine) if (!had.wants.some((w) => w.at.file === e.at.file && w.at.line === e.at.line)) had.wants.push(e); had.screens = [...new Set([...had.screens, info.call.at.file])].sort(); continue; }
    groups.set(rule + k, { id: id(rule, k), rule, level, data, wants: mine, has, hint, screens: [info.call.at.file], routes: [] });
  }
  return { calls, findings: [...groups.values()] };
}
/**
 * The words a backend module writes in its string literals, together with those of the modules it references.
 * A dispatcher that never spells a path segment cannot be handling it. Looking only at the module that owns the
 * catch-all matters when a repository holds several backends.
 */
function words(tree: Tree, sources: Source[]): (file: string) => Set<string> {
  const builds = tree.files.filter((f) => /\.csproj$|(^|\/)(pom\.xml|build\.gradle(\.kts)?|pyproject\.toml|package\.json)$/.test(f)).map((f) => ({ dir: posix.dirname(f), file: f })).sort((a, b) => b.dir.length - a.dir.length);
  const home = (file: string) => builds.find((b) => b.dir !== '.' && file.startsWith(b.dir + '/')) ?? null; const memo = new Map<string, Set<string>>();
  return (file) => {
    const start = home(file); const id = start?.dir ?? '.'; const had = memo.get(id); if (had) return had;
    const dirs = new Set([id]); const queue = start ? [start] : [];
    for (let b; (b = queue.pop());) { const text = tree.read(b.file); for (const o of builds) if (!dirs.has(o.dir) && o.dir !== '.' && !id.startsWith(o.dir + '/') && new RegExp(`[>\\\\/:"']${posix.basename(o.dir).replace(/[^\w-]/g, '.')}[<\\\\/"'.]`).test(text)) { dirs.add(o.dir); queue.push(o); } }
    const out = new Set<string>();
    for (const s of sources) { if (start && !dirs.has(home(s.path)?.dir ?? '.')) continue; for (const n of s.root.all('string_literal', 'verbatim_string_literal', 'raw_string_literal', 'interpolated_string_expression', 'string', 'template_string', 'regex')) for (const w of n.text.toLowerCase().split(/[^a-z0-9_-]+/)) if (w) out.add(w); }
    memo.set(id, out); return out;
  };
}
function afterHost(url: Sym): Sym {
  const out: Sym = []; let passed = false; let slashes = 0;
  for (const p of url) {
    if (passed) { out.push(p); continue; }
    if (!isLit(p)) continue;
    for (let i = 0; i < p.lit.length; i++) if (p.lit[i] === '/' && ++slashes === 3) { passed = true; out.push({ ...p, lit: p.lit.slice(i) }); break; }
  }
  return out.length ? out : [{ lit: '/' }];
}
const shape = (r: Sym) => show(r).split('/').filter(Boolean).map((s) => (/\{/.test(s) ? '{}' : s.toLowerCase()));
function common(call: Sym, r: Route): number { const a = segments(call).map((s) => s.toLowerCase()), b = shape(r.path); let i = 0; while (i < a.length && i < b.length && a[i] === b[i] && a[i] !== '{}') i++; return i; }

/** The route a developer most likely meant, by edit distance over whole segments. */
function closest(call: Sym, methods: string[] | null, routes: Route[]): { route: Route; sure: boolean } | null {
  const a = segments(call).map((s) => (s.includes('{}') ? '{}' : s.toLowerCase())); let best: { route: Route; cost: number } | null = null; let second = Infinity;
  const same = (x: string, y: string) => (x === y ? 0 : x === '{}' || y === '{}' ? 0.75 : near(x, [y]).length ? 0.4 : 1.5);
  for (const r of routes) {
    if (r.opaque) continue;
    const b = shape(r.path); const row = Array.from({ length: b.length + 1 }, (_, j) => j * 0.9);
    for (let i = 1; i <= a.length; i++) { let diag = row[0]; row[0] = i * 0.9; for (let j = 1; j <= b.length; j++) { const t = row[j]; row[j] = Math.min(row[j] + 0.9, row[j - 1] + 0.9, diag + same(a[i - 1], b[j - 1])); diag = t; } }
    const cost = row[b.length] + (methods && r.methods && !methods.some((m) => r.methods!.includes(m)) ? 0.5 : 0);
    if (!best || cost < best.cost) { if (best) second = best.cost; best = { route: r, cost }; } else if (cost < second && show(r.path) !== show(best.route.path)) second = cost;
  }
  if (!best || best.cost > Math.max(1, a.length * 0.5)) return null;
  return { route: best.route, sure: best.cost <= 1 && second - best.cost > 0.05 };
}

/** `docker.io/library/postgres:17` runs what people call "postgres". */
const image = (s: Compose['services'][number]) => s.image?.split('@')[0].split('/').at(-1)!.split(':')[0].toLowerCase() ?? '';
function containers(tree: Tree, compose: Compose, reads: ReturnType<typeof requiredEnv>, python: Source[]): Finding[] {
  const out: Finding[] = []; const seen = new Set<string>();
  const add = (rule: Rule, key: string, f: Omit<Finding, 'id' | 'rule' | 'screens' | 'routes'>) => { const k = id(rule, key); if (seen.has(k)) return; seen.add(k); out.push({ id: k, rule, screens: [], routes: [], ...f }); };
  const names = new Set(compose.services.flatMap((s) => [...s.names]));
  const settings = tree.files.filter((f) => /(^|\/)appsettings[^/]*\.json$/.test(f)).map((f) => tree.read(f)).join('\n');
  for (const s of compose.services) {
    const peers = compose.services.filter((o) => o.project === s.project); const all = new Set(peers.flatMap((o) => [...o.names]));
    for (const n of s.needs) if (!peers.some((o) => o.name === n.on)) add('depends-missing', `${s.project}|${s.name}|${n.on}`, { level: 'error', data: { service: s.name, name: n.on }, wants: [{ at: n.at, text: `${s.name} → ${n.on}` }], has: [], hint: near(n.on, peers.map((o) => o.name))[0] ?? null });
    for (const [k, v] of s.env) for (const h of v.value ? hostsIn(v.value) : []) if (!all.has(h) && !names.has(h)) {
      const t = peers.find((o) => o !== s && image(o) === h.toLowerCase()) ?? peers.find((o) => o.names.has(near(h, [...all])[0] ?? '')); const c = t?.name;
      add('host-missing', `${s.project}|${s.name}|${h}`, { level: 'error', data: { service: s.name, name: h, key: k }, wants: [{ at: v.at, text: `${k}=…${h}…` }], has: t ? [{ at: t.at, text: t.name }] : [], hint: c ?? null });
    }
    if (!s.code || s.envUnknown) continue;
    const dir = s.code === '.' ? '' : s.code + '/'; const missing = new Map<string, Evidence[]>();
    for (const r of reads) {
      if (!r.at.file.startsWith(dir) || s.env.has(r.name)) continue;
      // One image often runs as several services; the variable may belong to the other one.
      if (compose.services.some((o) => o !== s && o.code === s.code && (o.env.has(r.name) || o.envUnknown))) continue;
      // Another service's code may be nested below a shared build context.
      if (compose.services.some((o) => o !== s && o.code && o.code !== s.code && o.code.startsWith(dir) && r.at.file.startsWith(o.code + '/'))) continue;
      const leaf = r.name.split('__').at(-1)!; if (r.name.includes('__') && new RegExp(`"${leaf}"\\s*:`).test(settings)) continue;
      missing.set(r.name, [...(missing.get(r.name) ?? []), { at: r.at, text: r.how }]);
    }
    for (const [name, wants] of missing) { const c = near(name, [...s.env.keys()])[0]; add('env-missing', `${s.project}|${s.name}|${name}`, { level: 'warning', data: { service: s.name, name }, wants, has: [{ at: c ? s.env.get(c)!.at : s.at, text: c ?? s.name }], hint: c ?? null }); }
  }
  if (!compose.services.length) return out;
  const code = (file: string) => compose.services.find((s) => s.code && (s.code === '.' || file.startsWith(s.code + '/')));
  const target = (h: string, at: Loc, text: string) => { const s = code(at.file); if (!s || names.has(h)) return; const t = compose.services.find((o) => image(o) === h.toLowerCase()) ?? compose.services.find((o) => o.names.has(near(h, [...names])[0] ?? '')); const c = t?.name; add('host-missing', `${at.file}|${h}`, { level: 'error', data: { service: s.name, name: h, key: text }, wants: [{ at, text }], has: t ? [{ at: t.at, text: t.name }] : [], hint: c ?? null }); };
  for (const f of tree.files.filter((n) => /nginx[^/]*\.(conf|template)|\.nginx$|conf\.d\/[^/]+\.conf$/i.test(n))) {
    const text = tree.read(f).replace(/#[^\n]*/g, (m) => ' '.repeat(m.length)); const ups = new Set([...text.matchAll(/\bupstream\s+(\S+)\s*\{/g)].map((m) => m[1])); const line = (i: number) => text.slice(0, i).split('\n').length;
    for (const m of text.matchAll(/\b(?:proxy_pass\s+https?:\/\/|server\s+|set\s+\$\w+\s+["']?(?:https?:\/\/)?)([A-Za-z][\w-]*)(?=:\d+|\/|;)[^;{\n]*;/g)) if (!ups.has(m[1]) && !/^(localhost|unix)$/.test(m[1])) target(m[1], { file: f, line: line(m.index) }, `nginx → ${m[1]}`);
  }
  for (const s of python) for (const n of s.root.all('keyword_argument')) {
    if (!/^(host|base_url|url)$/.test(n.f('name')?.text ?? '') || n.f('value')?.type !== 'string') continue;
    const v = n.f('value')!.kids.filter((c) => c.type === 'string_content').map((c) => c.text).join('');
    for (const h of /^[a-z][\w-]*$/i.test(v) && v !== 'localhost' && n.f('name')!.text === 'host' ? [v] : hostsIn(v)) target(h, { file: s.path, line: n.line }, `${n.f('name')!.text} → ${h}`);
  }
  return out;
}
