import { join } from './csharp.ts';
import { isFn, strip, type Decl, type Env, type JsProject, type Loc } from './js.ts';
import { locOf, type Route } from './routes.ts';
import { isLit, literalText, type Sym } from './sym.ts';
import type { Source, Syn } from './syntax.ts';

const VERBS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options']);
const CALLS = new Set([...VERBS, 'all', 'use', 'route']);
/** Packages that look at a request and pass it on. Mounted on a prefix, they answer nothing by themselves. */
const PASSING = /^(cors|helmet|morgan|compression|body-parser|cookie-parser|cookie-session|express-session|express-rate-limit|express-slow-down|express-validator|express-mongo-sanitize|express-fileupload|express-jwt|express-oauth2-jwt-bearer|express-winston|express-pino-logger|pino-http|passport|multer|csurf|hpp|xss-clean|connect-.*|response-time|method-override|on-finished|express-async-errors|nocache|celebrate|joi|zod|jsonwebtoken|express-basic-auth|express-request-id|express-http-context|express-useragent|request-ip|i18next-http-middleware)$/;
const PASSING_NAME = /auth|limit|guard|middleware|cors|log|valid|session|protect|permission|role|parse|require|check|verify|cache|upload|sanitize|rate|user|token/i;
/** A function that reads the path itself and decides by it. */
const DISPATCHES = /(===?\s*|\bswitch\s*\(\s*|\()\s*(req|request|ctx)\.(path|url|originalUrl)\b(?!\s*[,`})])|\b(req|request)\.(path|url|originalUrl)\s*(===?|\.(startsWith|match|split|includes|replace|endsWith)\()/;
const NOT_FOUND = /\b404\b|not.?found/i;

/** A value together with the call that decides its parameters. */
interface Val { node: Syn; env: Env | null; pkg?: string; lost?: boolean }
interface Mount { parent: Syn; paths: Sym[]; at: Syn }
interface Entry { router: Syn; paths: Sym[]; methods: string[] | null; at: Syn; handlers: Syn[]; opaque?: 'looks' | 'convention' }

/** Finds Express routes by following app and router objects from where they are created to where they are mounted. */
export class ExpressProject {
  /** Places where a route or a mount exists but could not be resolved. */
  unresolved: Loc[] = [];
  private js: JsProject; private mounts = new Map<Syn, Mount[]>(); private entries: Entry[] = []; private made = new Map<Syn, 'app' | 'router'>();

  constructor(js: JsProject) { this.js = js; }

  /** The files that make up the server, for asking whether it mentions a word. */
  sources(): Source[] { return this.js.reach([...this.js.files.values()].filter((s) => /['"]express(-promise-router)?['"]/.test(s.text)).map((s) => s.path)); }

  // ---------------------------------------------------------------- objects

  /** Whether calling this expression makes an app or a router. */
  private kind(e: Syn | null, depth = 0): 'app' | 'router' | null {
    e = strip(e); if (!e || depth > 5) return null;
    if (e.type === 'identifier') {
      const d = this.js.lookup(e, e.text); if (!d) return null;
      if (d.k === 'import') return d.from === 'express' ? (d.name === 'Router' ? 'router' : /^(default|\*|express)$/.test(d.name) ? 'app' : null) : d.from === 'express-promise-router' ? 'router' : null;
      return d.k === 'var' && !d.path.length ? this.kind(d.init, depth + 1) : d.k === 'var' && d.path.join() === 'Router' && this.kind(d.init, depth + 1) === 'app' ? 'router' : null;
    }
    if (e.type === 'member_expression') return e.f('property')!.text === 'Router' && this.kind(e.f('object'), depth + 1) === 'app' ? 'router' : null;
    return e.type === 'call_expression' && /^require\(\s*['"]express['"]\s*\)$/.test(e.text) ? 'app' : null;
  }
  private creation(n: Syn): boolean {
    if (this.made.has(n)) return true;
    if (n.type !== 'call_expression' && n.type !== 'new_expression') return false;
    const k = this.kind(n.f('function') ?? n.f('constructor')); if (k) this.made.set(n, k); return !!k;
  }
  private declared(d: Decl, at: Syn, env: Env | null, depth: number): Val[] {
    if (d.k === 'fn' || d.k === 'class') return [{ node: d.node, env }];
    if (d.k === 'import') return this.js.module(at.src.path, d.from) ? [{ node: at, env, lost: true }] : [{ node: at, env, ...(d.from.startsWith('.') ? { lost: true } : { pkg: d.from }) }];
    if (d.k === 'var') {
      if (!d.path.length) return this.values(d.init, env, depth + 1);
      return this.values(d.init, env, depth + 1).flatMap((v) => this.pick(v, d.path, depth + 1));
    }
    const b = this.js.bound(d, env, [], 0);
    if (b === 'absent') return [];
    if (b && 'node' in b) return this.values(b.node, b.env, depth + 1);
    if (b !== undefined) return [{ node: at, env, lost: true }];
    const from = this.js.sites(d.fn).flatMap((s) => this.values(s.args[d.index] ?? null, null, depth + 1).flatMap((v) => (d.path.length ? this.pick(v, d.path, depth + 1) : [v])));
    return from.length ? from : [{ node: at, env, lost: true }];
  }
  /** `value.a.b` */
  private pick(v: Val, path: string[], depth: number): Val[] {
    if (!path.length || v.lost || v.pkg) return [v];
    const [name, ...rest] = path; let next: Val[] = [];
    if (v.node.type === 'object') { const p = this.js.project(v.node, [name], v.env, 0); next = p && p !== 'absent' && 'node' in p ? (isFn(p.node) ? [{ node: p.node, env: p.env }] : this.values(p.node, p.env, depth + 1)) : []; }
    else if (/^class(_declaration)?$/.test(v.node.type)) { const held = this.js.held(v.node, name); const m = held ? null : this.js.member(v.node, name); next = held ? this.values(held, null, depth + 1) : m ? [{ node: m, env: null }] : []; }
    return next.length ? next.flatMap((x) => this.pick(x, rest, depth + 1)) : [{ ...v, lost: true }];
  }
  /** Everything an expression may stand for, across files, parameters and factories. */
  private values(expr: Syn | null, env: Env | null, depth = 0): Val[] {
    const n = strip(expr); if (!n || depth > 14) return [];
    const lost: Val[] = [{ node: n, env, lost: true }];
    if (this.creation(n) || isFn(n) || ['object', 'array', 'class', 'class_declaration', 'string', 'template_string', 'regex'].includes(n.type)) return [{ node: n, env }];
    if (n.type === 'identifier' || n.type === 'shorthand_property_identifier') { const r = this.js.resolve(n, n.text); return r ? this.declared(r.decl, r.decl.k === 'import' ? r.at : n, env, depth) : lost; }
    if (n.type === 'this') { const cls = n.up('class_declaration', 'class'); return cls ? [{ node: cls, env }] : lost; }
    if (n.type === 'member_expression') {
      const o = strip(n.f('object'))!; const prop = n.f('property')!.text;
      if (/^(module\.)?exports$/.test(o.text) || n.text === 'module.exports') { const r = this.js.exported(n.src, n.text === 'module.exports' ? 'default' : prop); return r && depth < 8 ? this.declared(r.decl, r.at, null, depth + 1) : lost; }
      const spec = o.type === 'call_expression' && o.f('function')!.text === 'require' ? this.js.string(strip(o.f('arguments')?.kids[0] ?? null)) : null; const from = spec ? this.js.module(n.src.path, spec) : null;
      if (from) { const r = this.js.exported(from, prop); if (r) return this.declared(r.decl, r.at, null, depth + 1); }
      if (o.type === 'identifier') {
        const d = this.js.lookup(o, o.text); const m = d?.k === 'import' && (d.name === '*' || d.cjs) ? this.js.module(o.src.path, d.from) : null;
        const r = m && this.js.exported(m, prop); if (r) return this.declared(r.decl, r.at, null, depth + 1);
      }
      return this.values(o, env, depth + 1).flatMap((v) => this.pick(v, [prop], depth + 1));
    }
    if (n.type === 'ternary_expression') return [...this.values(n.f('consequence'), env, depth + 1), ...this.values(n.f('alternative'), env, depth + 1)];
    if (n.type === 'binary_expression') return [...this.values(n.f('left'), env, depth + 1), ...this.values(n.f('right'), env, depth + 1)];
    if (n.type === 'new_expression') { const c = this.values(n.f('constructor'), env, depth + 1); return c.length ? c : lost; }
    if (n.type === 'call_expression') {
      const f = strip(n.f('function'))!; const args = n.f('arguments')?.kids ?? [];
      if (f.type === 'identifier' && f.text === 'require') { const spec = this.js.string(strip(args[0] ?? null)); const m = spec ? this.js.module(n.src.path, spec) : null; const r = m && this.js.exported(m, 'default'); return r ? this.declared(r.decl, r.at, null, depth + 1) : spec && !/^[./]/.test(spec) ? [{ node: n, env, pkg: spec }] : lost; }
      if (f.type === 'member_expression') {
        const prop = f.f('property')!.text; if (prop === 'bind') return this.values(f.f('object'), env, depth + 1);
        if (CALLS.has(prop)) { const on = this.values(f.f('object'), env, depth + 1).filter((v) => this.made.has(v.node)); if (on.length) return on; }
      }
      const out = this.values(f, env, depth + 1).flatMap((v): Val[] => {
        if (v.pkg || v.lost) return [{ node: n, env, ...(v.pkg ? { pkg: v.pkg } : { lost: true }) }];
        return isFn(v.node) ? this.js.returns(v.node).flatMap((r) => this.values(r, { fn: v.node, site: n, args, parent: env }, depth + 1)) : [];
      });
      return out.length ? out : lost;
    }
    return lost;
  }

  // ---------------------------------------------------------------- registrations

  /**
   * The ways the code around a registration can run: once per element of a list it loops over, and once per call
   * of the function it sits in.
   */
  private contexts(c: Syn): (Env | null)[] {
    const around: Syn[] = []; for (let n = c.parent; n; n = n.parent) if (isFn(n) || n.type === 'for_in_statement') around.unshift(n);
    let envs: (Env | null)[] = [null];
    for (const fn of around) {
      let next: Env[] = [];
      for (const env of envs) {
        const list = this.looped(fn, env);
        if (list) next.push(...list.map((el) => ({ fn, site: c, args: [el.node], parent: el.env ?? env })));
        else if (isFn(fn) && (fn.f('parameters')?.kids.length || fn.f('parameter'))) next.push(...this.js.sites(fn).map((s) => ({ ...s, parent: env })));
      }
      if (next.length && next.length <= 200) envs = next;
    }
    return envs;
  }
  private looped(fn: Syn, env: Env | null): Val[] | null {
    let list: Syn | null = null;
    if (fn.type === 'for_in_statement') { if (fn.f('operator')?.text === 'of') list = fn.f('right'); }
    else if (fn.parent?.type === 'arguments' && fn.parent.parent?.type === 'call_expression') { const f = fn.parent.parent.f('function')!; if (f.type === 'member_expression' && /^(forEach|map)$/.test(f.f('property')!.text)) list = f.f('object'); }
    if (!list) return null;
    const arrays = this.values(list, env).filter((v) => v.node.type === 'array');
    return arrays.length ? arrays.flatMap((v) => v.node.kids.map((node) => ({ node, env: v.env }))) : null;
  }
  /** Paths written in an argument, or null when it is no path. */
  private paths(a: Syn | null, env: Env | null): Sym[] | null {
    a = strip(a); if (!a) return null;
    if (a.type === 'array') { const all = a.kids.map((k) => this.paths(k, env)); return all.length && all.every(Boolean) ? all.flatMap((x) => x!) : null; }
    if (a.type === 'regex') return [[{ hole: a.text.slice(0, 40) }]];
    if (isFn(a) || a.type === 'new_expression') return null;
    const s = this.js.eval(a, env); if (/^(string|template_string|binary_expression)$/.test(a.type)) return s;
    if (s.every((x) => x.length && x.some(isLit) && /^[/*]|^$/.test(literalText(x)))) return s;
    const v = this.values(a, env); return v.length && v.every((x) => x.node.type === 'array') ? v.flatMap((x) => this.paths(x.node, x.env) ?? []) : null;
  }
  private flat(args: Syn[], env: Env | null): Val[] {
    return args.flatMap((a) => { const n = strip(a)!; return n.type === 'array' ? this.flat(n.kids, env) : n.type === 'spread_element' ? this.flat(n.kids, env) : this.values(n, env).flatMap((v) => (v.node.type === 'array' ? this.flat(v.node.kids, v.env) : [v])); });
  }
  /** Functions that run for a route, looking through wrappers such as `asyncHandler(list)`. */
  private functions(args: Syn[], env: Env | null): Syn[] {
    const out = new Set<Syn>();
    const visit = (a: Syn, e: Env | null, depth: number): void => {
      const n = strip(a)!; if (n.type === 'call_expression' && depth < 4) for (const x of n.f('arguments')?.kids ?? []) if (!/string|object|number/.test(x.type)) visit(x, e, depth + 1);
      for (const v of this.flat([n], e)) {
        if (isFn(v.node)) out.add(v.node);
        else if (v.lost && n.type === 'member_expression') { const m = this.js.only(n.f('property')!.text); if (m) out.add(m); }
      }
    };
    for (const a of args) visit(a, env, 0);
    return [...out];
  }

  private collect(): void {
    const files = [...this.js.files.values()]; if (!files.some((s) => /['"]express(-promise-router)?['"]/.test(s.text))) return;
    for (const s of files) for (const c of s.root.all('call_expression')) this.creation(c);
    for (const s of files) for (const c of s.root.all('call_expression')) {
      const f = strip(c.f('function')); if (!f) continue;
      const args = c.f('arguments')?.kids ?? [];
      if (f.type === 'subscript_expression') { if (args.length > 1 && this.values(f.f('object'), null).some((v) => this.made.has(v.node))) this.lost(c); continue; }
      if (f.type !== 'member_expression') continue;
      const name = f.f('property')!.text; if (!CALLS.has(name) || name === 'route') continue;
      // app.route('/x').get(a).post(b) and other chains: go back to the object they started from.
      let on = strip(f.f('object')); let route: Syn | null = null;
      while (on?.type === 'call_expression') { const g = strip(on.f('function')); if (g?.type !== 'member_expression' || !CALLS.has(g.f('property')!.text)) break; if (g.f('property')!.text === 'route') route = on.f('arguments')?.kids[0] ?? null; on = strip(g.f('object')); if (route) break; }
      if (!on || (!route && name !== 'use' && args.length < 2) || !args.length) continue;
      const at = f.f('property')!;
      for (const env of this.contexts(c)) for (const r of this.values(on, env)) {
        if (!this.made.has(r.node)) continue;
        if (name === 'use') this.use(r.node, args, env, at);
        else {
          const paths = this.paths(route ?? args[0], env); if (!paths || paths.some((p) => !literalText(p) && p.length)) { this.lost(at); if (!paths) continue; }
          this.entries.push({ router: r.node, paths: paths.filter((p) => literalText(p) || !p.length), methods: name === 'all' ? null : [name.toUpperCase()], at, handlers: this.functions(route ? args : args.slice(1), env) });
        }
      }
    }
  }
  private lost(n: Syn): void { const at = locOf(n); if (!this.unresolved.some((u) => u.file === at.file && u.line === at.line)) this.unresolved.push(at); }
  private use(router: Syn, args: Syn[], env: Env | null, at: Syn): void {
    const given = this.paths(args[0], env); const paths = given ?? [[]]; const items = this.flat(given ? args.slice(1) : args, env);
    const here = (opaque: Entry['opaque'], handlers: Syn[] = []) => this.entries.push({ router, paths: paths.map((p) => [...p, { lit: '/*' }]), methods: null, at, handlers, opaque });
    if (given?.some((p) => p.length && !literalText(p))) this.lost(at);
    const rooted = !given || given.every((p) => literalText(p).replace(/[/*]/g, '') === '');
    for (const v of items) {
      if (this.made.has(v.node)) { const l = this.mounts.get(v.node) ?? []; if (!l.some((m) => m.parent === router && m.at === at && literalKey(m.paths) === literalKey(paths))) l.push({ parent: router, paths, at }); this.mounts.set(v.node, l); continue; }
      const text = v.node.text.slice(0, 200);
      if (isFn(v.node)) { if (DISPATCHES.test(v.node.text) && !rooted) here('looks', [v.node]); continue; }
      if (v.pkg) { if (v.pkg === 'express' ? !/\bstatic\b/.test(text) : PASSING.test(v.pkg)) continue; if (!rooted) here('convention'); continue; }
      if (!v.lost) continue;
      if (rooted) { if (/rout|controller|\bapi\b/i.test(text)) this.lost(at); } else if (!PASSING_NAME.test(text.replace(/rout\w*/gi, '')) || /rout/i.test(text)) { here('convention'); this.lost(at); }
    }
  }

  // ---------------------------------------------------------------- routes

  private prefixes(n: Syn, depth = 0): { sym: Sym; trail: Loc[]; orphan: boolean }[] {
    const up = this.mounts.get(n) ?? [];
    if (!up.length || depth > 8) return [{ sym: [], trail: [], orphan: this.made.get(n) === 'router' }];
    return up.flatMap((m) => this.prefixes(m.parent, depth + 1).flatMap((p) => m.paths.map((x) => ({ sym: glue(p.sym, template(x)), trail: literalText(x).replace(/\//g, '') ? [...p.trail, locOf(m.at)] : p.trail, orphan: p.orphan })))).slice(0, 64);
  }
  routes(): Route[] {
    this.collect(); const out = new Map<string, Route>();
    for (const e of this.entries) for (const p of this.prefixes(e.router)) {
      if (p.orphan && !e.opaque) this.lost(e.router);
      for (const raw of e.paths) {
        const own = template(raw); const path = glue(p.sym, own); const rest = /\{\*\*/.test(literalText(own)); const code = e.handlers.map((h) => h.text).join('\n');
        const looks = e.opaque === 'looks' || (rest && !e.opaque && DISPATCHES.test(code));
        // `app.get('*')` serves the page shell and `app.all('/api/*')` often answers 404. Neither is an endpoint.
        if (rest && !e.opaque && !looks && (!literalText(own).replace(/\{\*\*\w*\}|\//g, '') || NOT_FOUND.test(code))) continue;
        const partial = p.orphan ? 'this router is never mounted in an app' : e.opaque === 'convention' ? 'handled by convention in a package' : path.some((x) => !isLit(x)) ? 'part of this path is only known at run time' : undefined;
        const at = locOf(e.at); const k = `${at.file}:${e.at.start}|${literalText(path)}|${path.length}`;
        if (!out.has(k)) out.set(k, { framework: 'express', methods: e.methods, path, at, trail: p.trail, handler: e.handlers.at(-1) ?? null, guards: e.handlers.slice(0, -1), fold: true, ...(looks || e.opaque ? { opaque: true } : rest ? { tail: true } : {}), ...(partial ? { partial } : {}) });
      }
    }
    return [...out.values()];
  }
}
const literalKey = (p: Sym[]) => p.map((s) => s.map((x) => (isLit(x) ? x.lit : `{${x.hole}}`)).join('')).join('|');
/** Joins two paths without the trailing slash Express ignores. */
function glue(a: Sym, b: Sym): Sym { return b.length === 1 && isLit(b[0]) && /^\/?$/.test(b[0].lit) ? (a.length ? a : [{ ...b[0], lit: '/' }]) : !b.length ? a : join(a, b); }

/** Rewrites an Express path (version 4 or 5) in the notation the matcher reads. */
export function template(s: Sym): Sym { return s.map((p) => (isLit(p) ? { ...p, lit: convert(p.lit) } : p)); }
function convert(s: string): string {
  const digits = (re: string | undefined) => (re && /^\(\??:?(\\d|\[0-9\])(\+|\*|\{[\d,]+\})?\)$/.test(re) ? ':int' : ''); let out = '', i = 0, n = 0;
  while (i < s.length) {
    const rest = s.slice(i); let m: RegExpExecArray | null;
    if ((m = /^\\(.)/.exec(rest))) out += m[1];
    else if ((m = /^\{\/:(\w+)\}/.exec(rest))) out += `/{${m[1]}?}`;
    else if ((m = /^\{(\/?)[^{}]*\}/.exec(rest))) out += `${m[1]}{**more}`;
    else if ((m = /^:(\w+)(\((?:\\.|[^()\\])*\))?([?*+])?/.exec(rest))) out += m[3] === '*' || m[3] === '+' || m[2] === '(.*)' ? `{**${m[1]}}` : `{${m[1]}${digits(m[2])}${m[3] === '?' ? '?' : ''}}`;
    else if ((m = /^\*(\w*)/.exec(rest))) out += `{**${m[1] || 'rest'}}`;
    else if ((m = /^\((?:\\.|[^()\\])*\)([?*+])?/.exec(rest))) out += /^\(\.\*\)/.test(m[0]) ? '{**rest}' : `{part${++n}${digits(m[0])}}`;
    else if ((m = /^\?/.exec(rest))) out = out.replace(/[^/}]$/, () => `{part${++n}}`);
    else { m = /^[^\\{:*(?]+/.exec(rest) ?? /^[\s\S]/.exec(rest)!; out += m[0]; }
    i += m[0].length;
  }
  return out;
}
