import type { Source, Syn } from './syntax.ts';
import { concat, hole, known, lit, parameter, refs, union, type Sym } from './sym.ts';
import { locOf, type Route } from './routes.ts';
import type { Loc } from './js.ts';

export interface Method { name: string; cls: string | null; node: Syn; params: { name: string; type: string; self: boolean; fallback: Syn | null }[]; body: Syn | null }
interface Env { fn: Syn; args: (Syn | null)[]; parent: Env | null }
type Decl = { k: 'var'; init: Syn | null; type: string } | { k: 'param'; fn: Syn; index: number; type: string } | { k: 'lambda'; fn: Syn; type: string } | { k: 'member'; init: Syn | null; type: string };

const CLASSES = ['class_declaration', 'record_declaration', 'struct_declaration', 'interface_declaration'];
const SCOPES = ['method_declaration', 'local_function_statement', 'constructor_declaration'];
const VERB: Record<string, string> = { MapGet: 'GET', MapPost: 'POST', MapPut: 'PUT', MapPatch: 'PATCH', MapDelete: 'DELETE' };

const inner = (n: Syn | null): Syn | null => {
  while (n && ['parenthesized_expression', 'await_expression', 'cast_expression', 'postfix_unary_expression'].includes(n.type)) n = n.type === 'cast_expression' ? n.kids.at(-1)! : n.kids[0] ?? null;
  return n;
};
/** `a.b.C<T>(x)` as its last name, receiver and arguments. */
export function call(n: Syn): { name: string; on: Syn | null; args: Syn[] } {
  const f = n.f('function')!; const id = (x: Syn) => (x.type === 'generic_name' ? x.kids[0].text : x.text);
  const args = (n.f('arguments')?.kids ?? []).filter((a) => a.type === 'argument').map((a) => a.kids.at(-1) ?? a);
  if (f.type === 'member_access_expression') return { name: id(f.f('name')!), on: f.f('expression'), args };
  if (f.type === 'conditional_access_expression') return { name: f.all('member_binding_expression').at(-1)?.f('name')?.text ?? '', on: f.kids[0], args };
  return { name: id(f), on: null, args };
}
export const attr = (n: Syn, ...names: string[]): Syn[] => n.children.filter((c) => c.type === 'attribute_list').flatMap((l) => l.kids).filter((a) => a.type === 'attribute' && names.includes(a.f('name')!.text.split('.').at(-1)!.replace(/Attribute$/, '')));

export class CsProject {
  sources: Source[];
  methods = new Map<string, Method[]>();
  classes = new Map<string, Syn[]>();
  bases = new Map<string, string[]>();
  private invocations = new Map<string, Syn[]>();
  private owner = new Map<Syn, Method>();
  notes: { at: Loc; text: string }[] = [];

  constructor(sources: Source[]) {
    this.sources = sources;
    const push = <T>(m: Map<string, T[]>, k: string, v: T) => { const l = m.get(k); if (l) l.push(v); else m.set(k, [v]); };
    for (const s of sources) {
      for (const c of s.root.all(...CLASSES)) {
        const name = c.f('name')?.text; if (!name) continue;
        push(this.classes, name, c);
        for (const b of c.kid('base_list')?.kids ?? []) push(this.bases, name, (b.type === 'generic_name' ? b.kids[0] : b.type === 'primary_constructor_base_type' ? b.kids[0] : b).text);
      }
      for (const m of s.root.all('method_declaration', 'local_function_statement')) {
        const method: Method = {
          name: m.f('name')!.text, cls: m.up(...CLASSES)?.f('name')?.text ?? null, node: m, body: m.f('body') ?? m.kid('arrow_expression_clause', 'block'),
          params: (m.f('parameters')?.kids ?? []).filter((p) => p.type === 'parameter').map((p) => ({ name: p.f('name')?.text ?? '', type: p.f('type')?.text ?? '', self: p.children.some((c) => c.type === 'modifier' && c.text === 'this'), fallback: null })),
        };
        push(this.methods, method.name, method); this.owner.set(m, method);
      }
      for (const i of s.root.all('invocation_expression')) push(this.invocations, call(i).name, i);
    }
  }

  lookup(at: Syn, name: string): Decl | null {
    for (let n: Syn | null = at.parent, from = at; n; from = n, n = n.parent) {
      if (n.type === 'block' || n.type === 'compilation_unit' || n.type === 'switch_section') {
        for (const s of n.kids) {
          const st = s.type === 'global_statement' ? s.kids[0] : s;
          if (st?.type !== 'local_declaration_statement') continue;
          const vd = st.kid('variable_declaration');
          for (const d of vd?.kids.filter((k) => k.type === 'variable_declarator') ?? []) if (d.f('name')?.text === name) return { k: 'var', init: d.kids.length > 1 ? d.kids.at(-1)! : null, type: vd!.f('type')!.text };
        }
      } else if (SCOPES.includes(n.type)) {
        const ps = (n.f('parameters')?.kids ?? []).filter((p) => p.type === 'parameter');
        const i = ps.findIndex((p) => p.f('name')?.text === name);
        if (i >= 0) return { k: 'param', fn: n, index: i, type: ps[i].f('type')?.text ?? '' };
      } else if (n.type === 'lambda_expression' && from !== n) {
        const p = n.f('parameters');
        const hit = p?.type === 'parameter_list' ? p.kids.find((x) => x.f('name')?.text === name) : p?.text === name ? p : null;
        if (hit) return { k: 'lambda', fn: n, type: hit.f('type')?.text ?? '' };
      } else if (n.type === 'foreach_statement' && n.f('left')?.text === name) return { k: 'lambda', fn: n, type: '' };
      else if (CLASSES.includes(n.type)) {
        const ctor = n.kid('parameter_list')?.kids.find((p) => p.f('name')?.text === name);
        if (ctor) return { k: 'member', init: null, type: ctor.f('type')?.text ?? '' };
        const m = this.field(n, name); if (m) return m;
      }
    }
    return null;
  }
  private field(cls: Syn, name: string): Decl | null {
    for (const f of cls.f('body')?.kids ?? []) {
      if (f.type === 'field_declaration') {
        const vd = f.kid('variable_declaration');
        for (const d of vd?.kids.filter((k) => k.type === 'variable_declarator') ?? []) if (d.f('name')?.text === name) {
          const fixed = f.children.some((c) => c.type === 'modifier' && /^(const|readonly)$/.test(c.text));
          return { k: 'member', init: fixed && d.kids.length > 1 ? d.kids.at(-1)! : null, type: vd!.f('type')!.text };
        }
      }
      if (f.type === 'property_declaration' && f.f('name')?.text === name) return { k: 'member', init: null, type: f.f('type')?.text ?? '' };
    }
    return null;
  }

  // ---------------------------------------------------------------- strings

  /** Evaluates a string that may be a parameterised query: `{x}` stays unknown even when x is a constant. */
  evalBound(n: Syn): Sym[] { this.bound = true; try { return this.eval(n); } finally { this.bound = false; } }
  private bound = false;
  eval(expr: Syn | null, env: Env | null = null, depth = 0): Sym[] {
    const n = inner(expr);
    if (!n || depth > 20) return [hole('?')];
    const again = (x: Syn | null) => this.eval(x, env, depth + 1);
    switch (n.type) {
      case 'string_literal': case 'verbatim_string_literal': case 'raw_string_literal': return [text(n)];
      case 'interpolated_string_expression': return concat(...pieces(n).map((p) => (typeof p === 'string' ? [lit(p, n)] : 'lit' in p ? [[p]] : this.bound ? [parameter(p.node.text, again(p.node))] : again(p.node))));
      case 'integer_literal': return [lit(n.text, n)];
      case 'binary_expression':
        if (n.children[1]?.type === '+') return concat(again(n.f('left')), again(n.f('right')));
        if (n.children[1]?.type === '??') return union(again(n.f('left')), again(n.f('right')));
        return [hole(n.text)];
      case 'conditional_expression': return union(again(n.f('consequence')), again(n.f('alternative')));
      case 'identifier': {
        const d = this.lookup(n, n.text);
        if (d?.k === 'param') {
          for (let e = env; e; e = e.parent) if (e.fn === d.fn) return e.args[d.index] ? this.eval(e.args[d.index], e.parent, depth + 1) : [hole(n.text)];
          return [hole(n.text, { ref: { fn: d.fn } })];
        }
        if (d && (d.k === 'var' || d.k === 'member') && d.init) return again(d.init);
        return [hole(n.text)];
      }
      case 'member_access_expression': {
        const cls = this.classes.get(n.f('expression')!.text.split('.').at(-1)!); const name = n.f('name')!.text;
        for (const c of cls ?? []) { const f = this.field(c, name); if (f?.k === 'member' && f.init) return this.eval(f.init, null, depth + 1); }
        return [hole(n.text)];
      }
      case 'invocation_expression': {
        const c = call(n);
        if (c.name === 'nameof' && c.args[0]) return [lit(c.args[0].text.split('.').at(-1)!, n)];
        return [hole(n.text)];
      }
      default: return [hole(n.text)];
    }
  }

  // ---------------------------------------------------------------- routes

  private sites(fn: Syn): Env[] {
    const m = this.owner.get(fn); if (!m) return [];
    const out: Env[] = [];
    for (const i of this.invocations.get(m.name) ?? []) {
      const c = call(i); if (i.within(fn)) continue;
      const ext = m.params[0]?.self;
      if (fn.type === 'local_function_statement') { if (c.on || !i.within(fn.parent!.type === 'global_statement' ? fn.parent!.parent! : fn.parent!)) continue; }
      else if (c.on) {
        const q = c.on.text.split('.').at(-1)!;
        if (this.classes.has(q) && !this.lookup(c.on, q)) { if (q !== m.cls) continue; }
        else if (!ext && this.kindOf(c.on) && !this.isA(this.kindOf(c.on)!, m.cls)) continue;
      } else if (i.up(...CLASSES)?.f('name')?.text !== m.cls && !ext) continue;
      const qualified = c.on && this.classes.has(c.on.text.split('.').at(-1)!);
      out.push({ fn, args: ext && c.on && !qualified ? [c.on, ...c.args] : c.args, parent: null });
    }
    return out;
  }
  private kindOf(n: Syn): string | null {
    const d = n.type === 'identifier' ? this.lookup(n, n.text) : null;
    const t = d ? (d.type === 'var' && d.k === 'var' && d.init?.type === 'object_creation_expression' ? d.init.f('type')!.text : d.type) : '';
    return t && t !== 'var' ? t.replace(/[?]|<.*$/g, '') : null;
  }
  private isA(type: string, cls: string | null, depth = 0): boolean {
    if (!cls || depth > 5) return false;
    return type === cls || (this.bases.get(cls) ?? []).some((b) => b === type || this.isA(type, b, depth + 1));
  }

  /** The path prefix carried by a route builder expression. */
  private prefix(expr: Syn | null, env: Env | null, depth = 0): { sym: Sym; trail: Loc[] }[] {
    const n = inner(expr);
    if (!n || depth > 20) return [{ sym: hole('?'), trail: [] }];
    if (n.type === 'invocation_expression') {
      const c = call(n);
      if (c.name === 'MapGroup') return this.prefix(c.on, env, depth + 1).flatMap((p) => this.eval(c.args[0], env).map((s) => ({ sym: join(p.sym, s), trail: known(s) === '' ? p.trail : [...p.trail, locOf(n.f('function')!.f('name') ?? n)] })));
      if (c.name === 'Build' || c.name === 'Create') return [{ sym: [], trail: [] }];
      const own = this.methods.get(c.name)?.filter((m) => m.params[0]?.self) ?? [];
      if (own.length) return [{ sym: hole(c.name + '()'), trail: [] }];
      return c.on ? this.prefix(c.on, env, depth + 1) : [{ sym: hole(n.text), trail: [] }];
    }
    if (n.type === 'identifier') {
      const d = this.lookup(n, n.text);
      if (d?.k === 'var') return d.init ? this.prefix(d.init, env, depth + 1) : [{ sym: hole(n.text), trail: [] }];
      if (d?.k === 'param') {
        for (let e = env; e; e = e.parent) if (e.fn === d.fn) return this.prefix(e.args[d.index] ?? null, e.parent, depth + 1);
        return [{ sym: hole(n.text, { ref: { fn: d.fn } }), trail: [] }];
      }
      if (d?.k === 'lambda') return [{ sym: [], trail: [] }];
      return [{ sym: d ? hole(n.text) : [], trail: [] }];
    }
    return [{ sym: hole(n.text), trail: [] }];
  }

  routes(): Route[] {
    const out: Route[] = [];
    const base = this.sources.flatMap((s) => s.root.all('invocation_expression')).filter((i) => call(i).name === 'UsePathBase').map((i) => known(this.eval(call(i).args[0])[0]));
    const add = (n: Syn, methods: string[] | null, pattern: Syn | null, handler: Syn | null, extra: Partial<Route> = {}) => {
      const c = call(n); let budget = 400;
      const visit = (env: Env | null, trail: Syn[], depth: number): void => {
        if (budget-- <= 0) return;
        const opts = this.prefix(c.on, env).flatMap((p) => (pattern ? this.eval(pattern, env) : [lit('')]).map((s) => ({ path: join(p.sym, s), trail: p.trail })));
        const next = [...new Set(opts.flatMap((o) => refs(o.path)))].sort((a, b) => b.start - a.start)[0];
        const sites = next && depth < 8 ? this.sites(next).filter((s) => !trail.includes(s.args[0] ?? s.fn)) : [];
        if (next && sites.length) { for (const s of sites) visit(bind(env, s), trail, depth + 1); return; }
        for (const o of opts) {
          const orphan = o.path.find((x) => 'hole' in x && x.ref);
          out.push({ framework: 'aspnet', methods, path: o.path, at: locOf(n.f('function')!.f('name') ?? n), trail: o.trail, handler: this.handler(handler, n), fold: true, ...extra, ...(orphan ? { partial: `no caller found for ${this.owner.get(next!)?.name ?? 'the mapping method'}` } : {}) });
        }
      };
      visit(null, [], 0);
    };
    for (const s of this.sources) {
      for (const n of s.root.all('invocation_expression')) {
        const { name, args, on } = call(n);
        if (!on || !/^(Map|Use)/.test(name)) continue;
        if (VERB[name] && args.length >= 1) add(n, [VERB[name]], args[0], args.at(-1)!);
        else if (name === 'MapMethods' && args.length >= 2) {
          const verbs = args[1].all('string_literal').map((x) => known(text(x))!.toUpperCase());
          add(n, verbs.length ? verbs : null, args[0], args.at(-1)!);
        } else if (name === 'MapHub' || name === 'MapGrpcService') { if (args[0]) add(n, null, args[0], null, { opaque: true }); }
        else if (name === 'MapHealthChecks' || name === 'MapMetrics' || name === 'MapPrometheusScrapingEndpoint') { if (args[0]) add(n, ['GET'], args[0], null); }
        else if (name === 'Map' && args.length === 2 && /string_literal|interpolated/.test(args[0].type)) add(n, null, args[0], args[1], { opaque: args[1].type === 'lambda_expression' && /\.(Run|Use\w*)\(/.test(args[1].text) });
        else if (name === 'MapIdentityApi') for (const [m, p] of [['POST', 'register'], ['POST', 'login'], ['POST', 'refresh'], ['GET', 'confirmEmail'], ['POST', 'resendConfirmationEmail'], ['POST', 'forgotPassword'], ['POST', 'resetPassword'], ['POST', 'manage/2fa'], ['GET', 'manage/info'], ['POST', 'manage/info']]) {
          for (const pre of this.prefix(on, null)) out.push({ framework: 'aspnet', methods: [m], path: join(pre.sym, lit(p)), at: locOf(n), trail: pre.trail, handler: null, fold: true });
        }
        // A fallback answers what nothing else matched: a 404 or the SPA shell, never the endpoint a caller wanted.
        else if (name === 'MapFallback' && /forward|proxy|httpclient/i.test(args.at(-1)?.text ?? '')) add(n, null, args.length === 2 ? args[0] : null, args.at(-1)!, { opaque: true });
        else if (/^(MapControllerRoute|MapDefaultControllerRoute|MapAreaControllerRoute|MapRazorPages|UseFastEndpoints|MapFastEndpoints|MapReverseProxy|UseOcelot)$/.test(name)) {
          out.push({ framework: 'aspnet', methods: null, path: lit('/{**any}'), at: locOf(n.f('function')!.f('name')!), trail: [], handler: null, opaque: true, partial: `${name} picks routes by convention or configuration`, fold: true });
        }
      }
      for (const cls of s.root.all('class_declaration')) this.controller(cls, out);
    }
    if (base.length === 1 && base[0]) return out.flatMap((r) => [r, { ...r, path: join(lit(base[0]!), r.path) }]);
    return out;
  }
  private handler(h: Syn | null, at: Syn): Syn | null {
    h = inner(h); if (!h) return null;
    if (h.type === 'lambda_expression' || h.type === 'anonymous_method_expression') return h;
    const name = h.type === 'identifier' ? h.text : h.type === 'member_access_expression' ? h.f('name')!.text : null; if (!name) return null;
    const all = this.methods.get(name) ?? []; const cls = h.type === 'identifier' ? at.up(...CLASSES)?.f('name')?.text ?? null : h.f('expression')!.text.split('.').at(-1)!;
    return (all.find((m) => m.cls === cls) ?? (all.length === 1 ? all[0] : null))?.node ?? null;
  }
  private controller(cls: Syn, out: Route[]): void {
    const name = cls.f('name')!.text; const own = attr(cls, 'Route');
    const body = cls.f('body'); if (!body) return;
    const verbs: Record<string, string[]> = { HttpGet: ['GET'], HttpPost: ['POST'], HttpPut: ['PUT'], HttpPatch: ['PATCH'], HttpDelete: ['DELETE'], HttpHead: ['HEAD'], HttpOptions: ['OPTIONS'] };
    const arg = (a: Syn): Syn | null => a.kid('attribute_argument_list')?.kids.find((x) => x.kids[0]?.type !== 'assignment_expression' && !x.children.some((c) => c.type === 'name_equals'))?.kids[0] ?? null;
    const inherited = own.length ? own : (this.bases.get(name) ?? []).flatMap((b) => (this.classes.get(b) ?? []).flatMap((c) => attr(c, 'Route')));
    const area = attr(cls, 'Area')[0];
    for (const m of body.kids.filter((k) => k.type === 'method_declaration' && k.children.some((c) => c.type === 'modifier' && c.text === 'public'))) {
      const http = attr(m, ...Object.keys(verbs), 'AcceptVerbs'); const routes = attr(m, 'Route');
      if (!http.length && !routes.length) continue;
      const action = m.f('name')!.text.replace(/Async$/, '');
      const token = (s: Sym): Sym => s.map((p) => ('lit' in p ? { ...p, lit: p.lit.replace(/\[controller\]/gi, name.replace(/Controller$/, '')).replace(/\[action\]/gi, action).replace(/\[area\]/gi, area ? known(this.eval(arg(area))[0]) ?? '' : '') } : p));
      const pairs: { methods: string[] | null; t: Syn | null; at: Syn }[] = [];
      const bare = http.filter((h) => !arg(h)); const kinds = (h: Syn) => verbs[h.f('name')!.text.split('.').at(-1)!.replace(/Attribute$/, '')] ?? null;
      for (const h of http) if (arg(h)) pairs.push({ methods: kinds(h), t: arg(h), at: h });
      if (routes.length) for (const r of routes) pairs.push({ methods: bare.length ? bare.flatMap((b) => kinds(b) ?? []) : http.length ? http.flatMap((b) => kinds(b) ?? []) : null, t: arg(r), at: r });
      else for (const h of bare) pairs.push({ methods: kinds(h), t: null, at: h });
      for (const p of pairs) for (const s of p.t ? this.eval(p.t) : [lit('')]) {
        const own = token(s); const abs = 'lit' in (own[0] ?? {}) && /^~?\//.test((own[0] as { lit: string }).lit);
        const bases = abs || !inherited.length ? [null] : inherited;
        for (const b of bases) for (const bs of b ? this.eval(arg(b)) : [lit('')]) {
          const path = abs ? own.map((x, i) => (i === 0 && 'lit' in x ? { ...x, lit: x.lit.replace(/^~/, '') } : x)) : join(token(bs), own);
          out.push({ framework: 'aspnet', methods: p.methods, path, at: locOf(p.at), trail: b ? [locOf(b)] : [], handler: m, fold: true });
        }
      }
    }
  }
}

function bind(env: Env | null, site: Env): Env { return env ? { ...env, parent: bind(env.parent, site) } : site; }
export function join(a: Sym, b: Sym): Sym {
  const head = a[0]; if (head && 'lit' in head && head.lit && !head.lit.startsWith('/')) a = [{ ...head, lit: '/' + head.lit }, ...a.slice(1)];
  a = a.filter((p) => !('lit' in p) || p.lit); if (!b.length) return a.length ? a : lit('/');
  const first = b[0]; if (first && 'lit' in first && first.lit === '' && b.length === 1) return a.length ? a : lit('/');
  const la = a.at(-1); const end = la && 'lit' in la && la.lit.endsWith('/'); const begin = first && 'lit' in first && first.lit.startsWith('/');
  if (!a.length) return begin ? b : [{ lit: '/' }, ...b];
  if (end && begin) return [...a.slice(0, -1), { ...la, lit: la.lit.slice(0, -1) }, ...b];
  return end || begin ? [...a, ...b] : [...a, { lit: '/' }, ...b];
}

/** The value of a C# string literal, keeping the offset of its first character. */
export function text(n: Syn): Sym {
  const raw = n.text;
  if (n.type === 'verbatim_string_literal') return lit(raw.slice(2, -1).replace(/""/g, '"'), n, n.start + 2);
  if (n.type === 'raw_string_literal') { const q = /^"+/.exec(raw)![0].length; return lit(raw.slice(q, -q), n, n.start + q); }
  return lit(n.kids.map((c) => (c.type === 'escape_sequence' ? escape(c.text) : c.text)).join(''), n, n.start + 1);
}
export type Piece = { lit: string; at: Syn; off: number } | { node: Syn };
export function pieces(n: Syn): Piece[] {
  const start = n.kid('interpolation_start')?.text ?? '$'; const raw = n.children.find((c) => c.type === 'interpolation_quote')?.text.startsWith('"""'); const verbatim = start.includes('@');
  return n.kids.filter((c) => ['string_content', 'interpolation', 'escape_sequence', 'string_literal_content'].includes(c.type)).map((c) => {
    if (c.type === 'interpolation') return { node: c.kids.find((k) => k.type !== 'interpolation_brace' && k.type !== 'interpolation_format_clause' && k.type !== 'interpolation_alignment_clause') ?? c };
    let t = c.type === 'escape_sequence' ? escape(c.text) : c.text;
    if (!raw) t = t.replace(/\{\{/g, '{').replace(/\}\}/g, '}');
    if (verbatim) t = t.replace(/""/g, '"');
    return { lit: t, at: n, off: c.start };
  });
}
function escape(s: string): string {
  const m: Record<string, string> = { '\\n': '\n', '\\t': '\t', '\\r': '\r', '\\0': '\0', '{{': '{', '}}': '}' };
  if (m[s]) return m[s];
  const u = /^\\[uUx]([0-9a-fA-F]+)$/.exec(s); return u ? String.fromCodePoint(parseInt(u[1], 16)) : s.replace(/^\\/, '');
}
