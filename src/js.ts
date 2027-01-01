import { posix } from 'node:path';
import type { Tree } from './files.ts';
import type { Source, Syn } from './syntax.ts';
import { concat, hole, isLit, key, known, lit, literalText, parameter, refs, union, type Part, type Sym } from './sym.ts';

export interface Loc { file: string; line: number }
export interface ClientCall {
  url: Sym; methods: string[] | null; at: Loc;
  /** Places that end up making this request through `at`, outermost last. */
  via: Loc[]; external?: string;
}

const FN = ['function_declaration', 'function_expression', 'arrow_function', 'method_definition', 'generator_function_declaration', 'generator_function', 'function'];
export const isFn = (n: Syn | null | undefined): boolean => !!n && FN.includes(n.type);
const VERBS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'];
const UNWRAP = new Set(['useCallback', 'useMemo', 'memo', 'forwardRef', 'debounce', 'throttle', 'cache']);
export const strip = (n: Syn | null): Syn | null => {
  while (n && ['parenthesized_expression', 'as_expression', 'satisfies_expression', 'non_null_expression', 'type_assertion', 'await_expression'].includes(n.type)) {
    n = n.type === 'type_assertion' ? n.kids.at(-1) ?? null : n.kids[0] ?? null;
  }
  return n;
};

export type Decl =
  | { k: 'var'; name: string; init: Syn | null; mutable: boolean; scope: Syn; path: string[]; fallback?: Syn }
  | { k: 'param'; fn: Syn; index: number; path: string[]; fallback?: Syn }
  | { k: 'fn'; node: Syn } | { k: 'class'; node: Syn }
  /** `cjs` marks `const x = require('…')`, which may be used as one value or as a namespace. */
  | { k: 'import'; from: string; name: string; cjs?: boolean };

/** A value found by following properties; `fn` means "ask the callers of this function". */
export type Found = { node: Syn; env: Env | null } | { fn: Syn } | 'absent' | null;
/** Values bound to one function's parameters at one call site. */
export interface Env { fn: Syn; site: Syn; args: (Syn | null)[]; props?: Syn; parent: Env | null }

export class JsProject {
  files = new Map<string, Source>();
  private scopes = new Map<Syn, Map<string, Decl>>();
  private calls = new Map<string, Syn[]>();
  private tags = new Map<string, Syn[]>();
  private methods = new Map<string, Syn[]>();
  private aliases: { prefix: string; dir: string }[] = [];
  /** Requests whose URL has no literal text at all. */
  opaque: Loc[] = [];

  constructor(tree: Tree, sources: Source[]) {
    const push = (m: Map<string, Syn[]>, k: string, v: Syn) => { const l = m.get(k); if (l) l.push(v); else m.set(k, [v]); };
    for (const s of sources) {
      this.files.set(s.path, s);
      for (const c of s.root.all('call_expression')) {
        const f = c.f('function');
        const name = f?.type === 'identifier' ? f.text : f?.type === 'member_expression' ? f.f('property')?.text : null;
        if (name) push(this.calls, name, c);
        else if (f?.type === 'call_expression') push(this.calls, '()', c);
      }
      for (const t of s.root.all('jsx_opening_element', 'jsx_self_closing_element')) { const n = t.f('name'); if (n && /^[A-Z]/.test(n.text)) push(this.tags, n.text.split('.').at(-1)!, t); }
      for (const m of s.root.all('method_definition')) if (m.parent?.type === 'class_body') push(this.methods, m.f('name')?.text ?? '', m);
    }
    for (const f of tree.files) {
      if (!/(^|\/)[tj]sconfig[^/]*\.json$/.test(f)) continue;
      const dir = posix.dirname(f);
      try {
        const cfg = JSON.parse(tree.read(f).replace(/\/\*[\s\S]*?\*\/|(^|\s)\/\/.*$/gm, '').replace(/,\s*([}\]])/g, '$1'));
        const base = posix.join(dir, cfg.compilerOptions?.baseUrl ?? '.');
        for (const [k, v] of Object.entries<string[]>(cfg.compilerOptions?.paths ?? {})) this.aliases.push({ prefix: k.replace(/\*$/, ''), dir: posix.join(base, String(v[0]).replace(/\*$/, '')) });
      } catch { /* a config this tool cannot read only costs alias resolution */ }
    }
  }

  // ---------------------------------------------------------------- names

  private scope(n: Syn): Map<string, Decl> {
    let m = this.scopes.get(n);
    if (m) return m;
    m = new Map(); this.scopes.set(n, m);
    const pattern = (p: Syn | null, path: string[], add: (name: string, path: string[], fallback?: Syn) => void, fallback?: Syn): void => {
      if (!p) return;
      if (p.type === 'identifier' || p.type === 'shorthand_property_identifier_pattern') add(p.text, p.type === 'identifier' ? path : [...path, p.text], fallback);
      else if (p.type === 'object_pattern') for (const c of p.kids) {
        if (c.type === 'shorthand_property_identifier_pattern') add(c.text, [...path, c.text]);
        else if (c.type === 'object_assignment_pattern') { const l = c.f('left')!; add(l.text, [...path, l.text], c.f('right') ?? undefined); }
        else if (c.type === 'pair_pattern') pattern(c.f('value'), [...path, c.f('key')!.text], add);
      }
      else if (p.type === 'assignment_pattern') pattern(p.f('left'), path, add, p.f('right') ?? undefined);
      else if (p.type === 'array_pattern') p.kids.forEach((c, i) => pattern(c, [...path, String(i)], add));
    };
    const statement = (s: Syn): void => {
      if (s.type === 'export_statement') { const d = s.f('declaration'); if (d) statement(d); return; }
      if (s.type === 'lexical_declaration' || s.type === 'variable_declaration') {
        for (const d of s.children.filter((c) => c.type === 'variable_declarator')) {
          const req = this.required(d.f('value'));
          if (req) {
            pattern(d.f('name'), req.pick ? [req.pick] : [], (name, path, fallback) => m!.set(name, path.length <= 1 ? { k: 'import', from: req.from, name: path[0] ?? 'default', ...(path.length ? {} : { cjs: true }) } : { k: 'var', name, init: d.f('value'), mutable: false, scope: n, path, fallback }));
            continue;
          }
          pattern(d.f('name'), [], (name, path, fallback) => m!.set(name, { k: 'var', name, init: d.f('value'), mutable: s.children[0]?.type !== 'const', scope: n, path, fallback }));
        }
      } else if (s.type === 'function_declaration' || s.type === 'generator_function_declaration') m!.set(s.f('name')!.text, { k: 'fn', node: s });
      else if (s.type === 'class_declaration') m!.set(s.f('name')!.text, { k: 'class', node: s });
      else if (s.type === 'import_statement') {
        const old = s.kid('import_require_clause'); // import x = require('y')
        if (old) { const spec = this.string(old.f('source') ?? old.kid('string')); if (spec) m!.set(old.kids[0].text, { k: 'import', from: spec, name: 'default', cjs: true }); return; }
        const from = this.string(s.f('source')); if (!from) return;
        const clause = s.kid('import_clause');
        for (const c of clause?.kids ?? []) {
          if (c.type === 'identifier') m!.set(c.text, { k: 'import', from, name: 'default' });
          else if (c.type === 'namespace_import') m!.set(c.kids[0].text, { k: 'import', from, name: '*' });
          else for (const x of c.kids) m!.set((x.f('alias') ?? x.f('name'))!.text, { k: 'import', from, name: x.f('name')!.text });
        }
      }
    };
    if (n.type === 'for_in_statement') pattern(n.f('left'), [], (name, path) => m!.set(name, { k: 'param', fn: n, index: 0, path }));
    else if (isFn(n)) {
      const params = n.f('parameters')?.kids ?? (n.f('parameter') ? [n.f('parameter')!] : []);
      params.forEach((p, index) => {
        const pat = p.f('pattern') ?? p;
        pattern(pat, [], (name, path, fallback) => m!.set(name, { k: 'param', fn: n, index, path, fallback }), p.f('value') ?? undefined);
      });
    } else for (const s of n.kids) statement(s);
    return m;
  }
  lookup(at: Syn, name: string): Decl | null {
    for (let n: Syn | null = at; n; n = n.parent) {
      if (n.type === 'statement_block' || n.type === 'program' || n.type === 'for_in_statement' || isFn(n)) { const d = this.scope(n).get(name); if (d) return d; }
    }
    return null;
  }
  /** `require('x')` or `require('x').y`. */
  private required(v: Syn | null): { from: string; pick?: string } | null {
    v = strip(v); let pick: string | undefined;
    if (v?.type === 'member_expression') { pick = v.f('property')!.text; v = strip(v.f('object')); }
    if (v?.type !== 'call_expression' || v.f('function')?.text !== 'require') return null;
    const from = this.string(strip(v.f('arguments')?.kids[0] ?? null)); return from ? { from, ...(pick ? { pick } : {}) } : null;
  }
  /** What a CommonJS file exports: the value of `module.exports` under "default", and everything set by name. */
  private commonjs(src: Source): Map<string, Syn> {
    let m = this.cjs.get(src); if (m) return m;
    m = new Map(); this.cjs.set(src, m);
    if (!/\bexports\b/.test(src.text)) return m;
    for (const s of src.root.kids) {
      let a = s.type === 'expression_statement' ? s.kids[0] : null; const names: string[] = [];
      while (a?.type === 'assignment_expression') { const e = /^(?:module\.)?exports(?:\.(\w+))?$/.exec(a.f('left')!.text); if (e && (e[1] || a.f('left')!.text !== 'exports')) names.push(e[1] ?? 'default'); a = a.f('right'); }
      if (a) for (const n of names) m.set(n, a);
    }
    return m;
  }
  private cjs = new Map<Source, Map<string, Syn>>();
  string(n: Syn | null): string | null {
    return n?.type === 'string' ? n.kids.map((c) => (c.type === 'escape_sequence' ? unescape(c.text) : c.text)).join('') : null;
  }
  module(from: string, spec: string): Source | null {
    const tries: string[] = [];
    if (spec.startsWith('.')) tries.push(posix.join(posix.dirname(from), spec));
    else {
      for (const a of this.aliases) if (spec.startsWith(a.prefix) && a.prefix) tries.push(posix.join(a.dir, spec.slice(a.prefix.length)));
      const m = /^[@~]\/(.*)/.exec(spec); const src = /^(.*?)(?:^|\/)src\//.exec(from);
      if (m && src) tries.push(posix.join(src[1], 'src', m[1]));
    }
    for (const t of tries) for (const s of ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '/index.ts', '/index.tsx', '/index.js', '/index.jsx', '/index.mjs', '/index.cjs']) {
      const f = this.files.get(posix.normalize(t + s)) ?? this.files.get(posix.normalize((t + s).replace(/\.js$/, '.ts')));
      if (f) return f;
    }
    return null;
  }
  exported(src: Source, name: string, depth = 0): { decl: Decl; at: Syn } | null {
    if (depth > 6) return null;
    const here = this.scope(src.root);
    for (const s of src.root.kids.filter((k) => k.type === 'export_statement')) {
      const clause = s.kid('export_clause'); const from = this.string(s.f('source'));
      for (const x of clause?.kids ?? []) {
        if ((x.f('alias') ?? x.f('name'))!.text !== name) continue;
        const inner = x.f('name')!.text;
        if (!from) return here.has(inner) ? this.settle({ decl: here.get(inner)!, at: s }, depth) : null;
        const next = this.module(src.path, from); return next ? this.exported(next, inner, depth + 1) : null;
      }
      if (name === 'default' && s.children.some((c) => c.type === 'default' || c.type === '=')) {
        const v = s.f('value') ?? s.f('declaration') ?? s.kids[0];
        if (v?.type === 'identifier') return here.has(v.text) ? this.settle({ decl: here.get(v.text)!, at: v }, depth) : null;
        if (v) return { decl: { k: 'var', name, init: v, mutable: false, scope: src.root, path: [] }, at: v };
      }
      if (!clause && from && s.children.some((c) => c.type === '*')) { const next = this.module(src.path, from); const r = next && this.exported(next, name, depth + 1); if (r) return r; }
    }
    const cjs = this.commonjs(src);
    if (cjs.size) {
      const v = (name: string, init: Syn) => ({ decl: { k: 'var' as const, name, init, mutable: false, scope: src.root, path: [] }, at: init });
      const whole = cjs.get('default'); const own = cjs.get(name); if (own) return v(name, own);
      const req = whole && name === 'default' ? null : this.required(whole ?? null); const next = req && this.module(src.path, req.from); if (next) return this.exported(next, name, depth + 1);
      const inner = whole && this.member(this.target(whole), name); if (inner) return v(name, inner);
      return null;
    }
    return name !== 'default' && here.has(name) ? this.settle({ decl: here.get(name)!, at: src.root }, depth) : null;
  }
  private settle(r: { decl: Decl; at: Syn }, depth: number): { decl: Decl; at: Syn } | null {
    if (r.decl.k !== 'import') return r;
    const m = this.module(r.at.src.path, r.decl.from);
    return m ? this.exported(m, r.decl.name, depth + 1) : r;
  }
  resolve(at: Syn, name: string): { decl: Decl; at: Syn } | null {
    const d = this.lookup(at, name);
    return d ? this.settle({ decl: d, at }, 0) : null;
  }

  /** The object or function an expression stands for, when that is statically certain. */
  target(expr: Syn | null, depth = 0): Syn | null {
    const n = strip(expr);
    if (!n || depth > 8) return null;
    if (isFn(n) || n.type === 'object' || n.type === 'class_declaration' || n.type === 'class') return n;
    if (n.type === 'call_expression') {
      const callee = n.f('function')!; const name = (callee.type === 'member_expression' ? callee.f('property')! : callee).text;
      if (name === 'lazy' || name === 'dynamic') return this.lazy(n);
      if (name === 'require') { const q = this.required(n); const m = q && this.module(n.src.path, q.from); const r = m && this.exported(m, 'default'); return r ? this.declared(r.decl, depth) : null; }
      return UNWRAP.has(name) ? this.target(n.f('arguments')?.kids[0] ?? null, depth + 1) : null;
    }
    if (n.type === 'new_expression') return this.target(n.f('constructor'), depth + 1);
    if (n.type === 'this') return n.up('class_declaration', 'class');
    if (n.type === 'identifier' || n.type === 'shorthand_property_identifier') {
      const r = this.resolve(n, n.text); if (!r) return null;
      if (r.decl.k === 'fn' || r.decl.k === 'class') return r.decl.node;
      if (r.decl.k === 'var' && !r.decl.path.length) return this.target(r.decl.init, depth + 1);
      return null;
    }
    if (n.type === 'member_expression') {
      const prop = n.f('property')!.text; const obj = strip(n.f('object'))!;
      if (obj.type === 'identifier') {
        const d = this.lookup(obj, obj.text);
        if (d?.k === 'import' && (d.name === '*' || d.cjs)) {
          const m = this.module(obj.src.path, d.from); const r = m && this.exported(m, prop);
          if (r || !d.cjs) return !r ? null : r.decl.k === 'fn' || r.decl.k === 'class' ? r.decl.node : r.decl.k === 'var' ? this.target(r.decl.init, depth + 1) : null;
        }
      }
      return this.member(this.target(obj, depth + 1), prop, depth);
    }
    return null;
  }
  private declared(d: Decl, depth: number): Syn | null { return d.k === 'fn' || d.k === 'class' ? d.node : d.k === 'var' && !d.path.length ? this.target(d.init, depth + 1) : null; }
  /** `lazy(() => import('./X'))`, with or without `.then((m) => ({ default: m.X }))`. */
  private lazy(n: Syn): Syn | null {
    const imp = n.all('call_expression').find((c) => c.f('function')?.type === 'import');
    const spec = imp && this.string(imp.f('arguments')?.kids[0] ?? null); const m = spec ? this.module(n.src.path, spec) : null;
    if (!m) return null;
    const pick = n.all('pair').find((p) => p.f('key')?.text === 'default')?.f('value');
    const r = this.exported(m, pick?.type === 'member_expression' ? pick.f('property')!.text : 'default');
    return !r ? null : r.decl.k === 'fn' || r.decl.k === 'class' ? r.decl.node : r.decl.k === 'var' ? this.target(r.decl.init, 1) : null;
  }
  member(o: Syn | null, prop: string, depth = 0): Syn | null {
    if (o?.type === 'object') for (const c of o.kids) {
      if (c.type === 'pair' && c.f('key')!.text.replace(/^['"]|['"]$/g, '') === prop) return this.target(c.f('value'), depth + 1) ?? strip(c.f('value'));
      if (c.type === 'shorthand_property_identifier' && c.text === prop) return this.target(c, depth + 1) ?? c;
      if (c.type === 'method_definition' && c.f('name')!.text === prop) return c;
    }
    if (o?.type === 'class_declaration' || o?.type === 'class') for (const c of o.f('body')?.kids ?? []) {
      if ((c.type === 'method_definition' && c.f('name')!.text === prop)) return c;
      if (/field_definition$/.test(c.type) && (c.f('name') ?? c.f('property'))?.text === prop) return this.target(c.f('value'), depth + 1) ?? c.f('value');
    }
    return null;
  }
  /** The value a class gives to `this.name`, in a field or in its constructor. */
  held(cls: Syn | null, name: string): Syn | null {
    for (const c of cls?.f('body')?.kids ?? []) if (/field_definition$/.test(c.type) && (c.f('name') ?? c.f('property'))?.text === name && c.f('value')) return c.f('value');
    const set = (cls?.all('assignment_expression') ?? []).filter((a) => a.f('left')!.text === `this.${name}`); return set.length === 1 ? set[0].f('right') : null;
  }

  // ---------------------------------------------------------------- values

  /** Follows `.a.b` into an argument that was written as an object literal. */
  project(n: Syn | null, path: string[], env: Env | null, depth: number): Found {
    n = strip(n);
    if (!n) return 'absent';
    if (!path.length) return { node: n, env };
    if (depth > 12) return null;
    if (n.type === 'object') {
      let open = false; let ask: Found = null;
      for (const c of [...n.kids].reverse()) {
        if (c.type === 'spread_element') { const r = this.project(c.kids[0], path, env, depth + 1); if (r && r !== 'absent' && 'node' in r) return r; if (r !== 'absent') { open = true; ask ??= r; } continue; }
        const name = (c.f('key') ?? c.f('name') ?? c).text.replace(/^['"]|['"]$/g, '');
        if (name !== path[0]) continue;
        if (c.type === 'pair') return this.project(c.f('value'), path.slice(1), env, depth + 1);
        return path.length === 1 ? { node: c, env } : this.project(c, path.slice(1), env, depth + 1);
      }
      return open ? ask : 'absent';
    }
    if (n.type === 'identifier' || n.type === 'shorthand_property_identifier') {
      const r = this.resolve(n, n.text); if (!r) return n.text === 'undefined' ? 'absent' : null;
      if (r.decl.k === 'var' && !r.decl.mutable) return this.project(r.decl.init, [...r.decl.path, ...path], env, depth + 1);
      if (r.decl.k === 'param') { const b = this.bound(r.decl, env, path, depth); return b === undefined ? { fn: r.decl.fn } : b; }
    }
    if (n.type === 'undefined' || n.type === 'null') return 'absent';
    // `site && { base }` and `site ? { base } : null` only render when the object is there.
    if (n.type === 'binary_expression' && n.f('operator')!.text === '&&') return this.project(n.f('right'), path, env, depth + 1);
    if (n.type === 'ternary_expression') {
      const both = [n.f('consequence'), n.f('alternative')].map((x) => this.project(x, path, env, depth + 1));
      if (both[0] === 'absent') return both[1];
      if (both[1] === 'absent') return both[0];
      return null;
    }
    if (n.type === 'member_expression') return this.project(n.f('object'), [n.f('property')!.text, ...path], env, depth + 1);
    return null;
  }
  /** What the current call site passed for a parameter. `undefined` means no binding is known. */
  bound(d: Extract<Decl, { k: 'param' }>, env: Env | null, extra: string[], depth: number): Found | undefined {
    for (let e = env; e; e = e.parent) {
      if (e.fn !== d.fn) continue;
      const path = [...d.path, ...extra];
      if (!e.props) return this.project(e.args[d.index] ?? null, path, e.parent, depth + 1);
      if (d.index > 0 || !path.length) return null;
      let open = false; let ask: Found = null;
      for (const a of e.props.children.filter((c) => c.field === 'attribute').reverse()) {
        const spread = a.type === 'jsx_expression' ? a.kid('spread_element') : null;
        if (spread) { const r = this.project(spread.kids[0], path, e.parent, depth + 1); if (r && r !== 'absent' && 'node' in r) return r; if (r !== 'absent') { open = true; ask ??= r; } continue; }
        const [name, value] = a.kids;
        if (name?.text !== path[0]) continue;
        return this.project(value?.type === 'jsx_expression' ? value.kids[0] ?? null : value ?? null, path.slice(1), e.parent, depth + 1);
      }
      return open ? ask : 'absent';
    }
    return undefined;
  }

  /** `true`/`false` when a condition is decided by what the call site passed, otherwise null. */
  private truth(c: Syn | null, env: Env | null): boolean | null {
    c = strip(c); if (!c) return null;
    if (c.type === 'unary_expression' && c.children[0].type === '!') { const v = this.truth(c.f('argument'), env); return v === null ? null : !v; }
    if (c.type === 'binary_expression') {
      const op = c.f('operator')!.text; const l = strip(c.f('left'))!, r = strip(c.f('right'))!;
      if (op === '&&' || op === '||') {
        const a = this.truth(l, env), b = this.truth(r, env);
        if (op === '&&') return a === false || b === false ? false : a && b ? true : null;
        return a || b ? true : a === false && b === false ? false : null;
      }
      const eq = /^===?$/.test(op) ? true : /^!==?$/.test(op) ? false : null;
      if (eq === null) return null;
      if (r.type === 'undefined' || r.type === 'null') { const d = this.defined(l, env, 0); return d === null ? null : d ? !eq : eq; }
      const a = this.eval(l, env).map(known), b = this.eval(r, env).map(known);
      return a.length === 1 && b.length === 1 && a[0] !== null && b[0] !== null ? (a[0] === b[0]) === eq : null;
    }
    const d = this.defined(c, env, 0);
    if (d === false) return false;
    if (c.type === 'true') return true;
    if (c.type === 'false') return false;
    if (d && ['object', 'array', 'new_expression', 'arrow_function'].includes(c.type)) return true;
    if (d && c.type === 'identifier') { const v = this.eval(c, env).map(known); return v.every((x) => x) ? true : v.every((x) => x === '') ? false : null; }
    return null;
  }
  private defined(n: Syn | null, env: Env | null, depth: number): boolean | null {
    n = strip(n); if (!n) return false;
    if (n.type === 'undefined' || n.type === 'null') return false;
    if (['object', 'array', 'string', 'template_string', 'number', 'new_expression', 'arrow_function', 'true', 'false', 'binary_expression'].includes(n.type)) return true;
    if (n.type === 'call_expression') return n.f('function')!.text === 'JSON.stringify' ? true : null;
    if (depth < 8 && (n.type === 'identifier' || n.type === 'shorthand_property_identifier' || n.type === 'member_expression')) {
      if (n.type === 'member_expression') { const p = this.project(n, [], env, 0); if (p === 'absent') return false; return null; }
      const r = this.resolve(n, n.text);
      if (r?.decl.k === 'param') {
        const b = this.bound(r.decl, env, [], 0);
        if (b === 'absent') return r.decl.fallback ? this.defined(r.decl.fallback, env, depth + 1) : false;
        return b && 'node' in b ? this.defined(b.node, b.env, depth + 1) : null;
      }
      if (r?.decl.k === 'var' && !r.decl.mutable && !r.decl.path.length) return this.defined(r.decl.init, env, depth + 1);
    }
    return null;
  }

  /** Evaluates a string that may be a parameterised query: `${x}` stays unknown even when x is a constant. */
  evalBound(n: Syn): Sym[] { this.bindAll = true; try { return this.eval(n); } finally { this.bindAll = false; } }
  private bindAll = false;
  eval(expr: Syn | null, env: Env | null = null, depth = 0): Sym[] {
    const n = strip(expr);
    if (!n) return [hole('?')];
    if (depth > 24) return [hole('…')];
    const again = (x: Syn | null, e = env) => this.eval(x, e, depth + 1);
    switch (n.type) {
      case 'string': return [lit(this.string(n)!, n)];
      case 'number': return [lit(n.text, n)];
      case 'template_string': return concat(...n.kids.map((c) => (c.type === 'template_substitution' ? (this.bindAll ? [parameter(c.text, again(c.kids[0]))] : again(c.kids[0])) : [lit(c.type === 'escape_sequence' ? unescape(c.text) : c.text, c)])));
      case 'binary_expression': {
        const op = n.f('operator')!.text;
        if (op === '+') return concat(again(n.f('left')), again(n.f('right')));
        if (op === '||' || op === '??') return union(again(n.f('left')), again(n.f('right')));
        if (op === '&&') return union([lit('')], again(n.f('right')));
        return [hole(n.text)];
      }
      case 'ternary_expression': {
        const t = this.truth(n.f('condition'), env);
        return t === true ? again(n.f('consequence')) : t === false ? again(n.f('alternative')) : union(again(n.f('consequence')), again(n.f('alternative')));
      }
      case 'identifier': case 'shorthand_property_identifier': {
        const r = this.resolve(n, n.text);
        if (!r) return [hole(n.text)];
        const d = r.decl;
        if (d.k === 'param') {
          const b = this.bound(d, env, [], 0);
          if (b === undefined) return [hole(n.text, { ref: { fn: d.fn } })];
          if (b === 'absent') return d.fallback ? again(d.fallback) : [hole(n.text)];
          return this.take(b, n, depth);
        }
        if (d.k !== 'var') return [hole(n.text)];
        if (d.path.length) { const p = this.project(d.init, d.path, env, 0); return p === 'absent' && d.fallback ? again(d.fallback) : p && p !== 'absent' ? this.take(p, n, depth) : [hole(n.text, this.refOf(d.init, env))]; }
        let vals = d.init ? again(d.init) : [];
        if (d.mutable) for (const a of d.scope.all('assignment_expression', 'augmented_assignment_expression')) {
          if (a.f('left')?.text !== d.name || this.lookup(a, d.name) !== d) continue;
          if (a.type === 'assignment_expression') { if (!a.f('right')!.all('identifier').some((x) => x.text === d.name)) vals = union(vals, again(a.f('right'))); else vals = union(vals, [hole(n.text)]); }
          else vals = union(vals, concat(vals, again(a.f('right'))));
        }
        return vals.length ? vals : [hole(n.text)];
      }
      case 'member_expression': case 'subscript_expression': {
        if (/^(import\.meta\.env|process\.env)\./.test(n.text)) return [hole(n.text)];
        // The grammar reads `"a/" + b!.c` as `("a/" + b)!.c`; only `b!.c` is unknown here.
        const inner = n.f('object')?.type === 'non_null_expression' ? n.f('object')!.kids[0] : null;
        if (inner?.type === 'binary_expression' && inner.f('operator')!.text === '+') return concat(again(inner.f('left')), [hole(n.src.text.slice(inner.f('right')!.start, n.end), this.refOf(inner.f('right'), env))]);
        if (n.type === 'member_expression') {
          const t = this.member(this.target(n.f('object')), n.f('property')!.text);
          if (t && !isFn(t) && t.type !== 'object') return again(t, null);
          const p = this.project(n, [], env, 0);
          if (p && p !== 'absent' && 'node' in p && p.node !== n) return this.eval(p.node, p.env, depth + 1);
          const q = this.project(n.f('object'), [n.f('property')!.text], env, 0);
          if (q && q !== 'absent') return this.take(q, n, depth);
          if (n.f('property')!.text === 'href' || n.f('property')!.text === 'pathname') return again(n.f('object'));
        }
        return [hole(n.text, this.refOf(n, env))];
      }
      case 'call_expression': {
        const f = n.f('function')!; const args = n.f('arguments')?.kids ?? [];
        const name = (f.type === 'member_expression' ? f.f('property')! : f).text;
        if (name === 'encodeURIComponent') return again(args[0]).map((s) => (known(s) !== null ? s : [{ hole: args[0]?.text.slice(0, 40) ?? '?', segment: true, ...(refs(s)[0] ? { ref: { fn: refs(s)[0] } } : {}) }]));
        if (name === 'String' || name === 'encodeURI') return again(args[0]);
        if (f.type === 'member_expression' && ['toString', 'trim', 'valueOf'].includes(name)) return again(f.f('object'));
        if (f.type === 'member_expression' && name === 'concat') return concat(again(f.f('object')), ...args.map((a) => again(a)));
        const fn = this.target(f);
        if (fn && isFn(fn) && depth < 12) {
          const rets = this.returns(fn);
          if (rets.length && rets.length <= 6) return union(...rets.map((r) => this.eval(r, { fn, site: n, args, parent: env }, depth + 1)));
        }
        return [hole(n.text, this.refOf(n, env))];
      }
      case 'new_expression': {
        const what = n.f('constructor')!.text; const args = n.f('arguments')?.kids ?? [];
        if (what === 'URL' || what === 'Request') return again(args[0]);
        return [hole(n.text)];
      }
      default: return [hole(n.text)];
    }
  }
  private take(f: Exclude<Found, 'absent'>, n: Syn, depth: number): Sym[] {
    return !f ? [hole(n.text)] : 'node' in f ? this.eval(f.node, f.env, depth + 1) : [hole(n.text, { ref: { fn: f.fn } })];
  }
  /** Marks an unknown that would become known at the call sites of an enclosing function. */
  private refOf(n: Syn | null, env: Env | null): { ref?: { fn: Syn } } {
    for (const id of n?.all('identifier', 'shorthand_property_identifier') ?? []) {
      const d = this.lookup(id, id.text);
      if (d?.k !== 'param') continue;
      let e = env; while (e && e.fn !== d.fn) e = e.parent;
      if (!e) return { ref: { fn: d.fn } };
    }
    return {};
  }
  returns(fn: Syn): Syn[] {
    const body = fn.f('body'); if (!body) return [];
    if (body.type !== 'statement_block') return [body];
    return body.all('return_statement').filter((r) => { let p = r.parent; while (p && !isFn(p)) p = p.parent; return p === fn; }).map((r) => r.kids[0]).filter(Boolean);
  }

  // ---------------------------------------------------------------- requests

  private nameOf(fn: Syn): string | null {
    if (fn.type === 'function_declaration' || fn.type === 'generator_function_declaration' || fn.type === 'method_definition') return fn.f('name')?.text ?? null;
    let p = fn.parent;
    while (p && ['parenthesized_expression', 'as_expression', 'satisfies_expression'].includes(p.type)) p = p.parent;
    if (p?.type === 'arguments' && p.parent?.type === 'call_expression') {
      const c = p.parent.f('function')!; if (!UNWRAP.has((c.type === 'member_expression' ? c.f('property')! : c).text)) return null;
      p = p.parent.parent;
    }
    if (p?.type === 'variable_declarator') return p.f('name')!.text;
    if (p?.type === 'pair') return p.f('key')!.text;
    if (p && /field_definition$/.test(p.type)) return (p.f('name') ?? p.f('property'))?.text ?? null;
    return null;
  }
  /** Every name a function is imported under, whatever it was called on the way. */
  private localNames(): Map<Syn, Set<string>> {
    if (this.renamed) return this.renamed;
    this.renamed = new Map();
    for (const f of this.files.values()) for (const [local, d] of this.scope(f.root)) {
      if (d.k !== 'import' || d.name === '*') continue;
      const r = this.settle({ decl: d, at: f.root }, 0); if (!r || r.decl.k === 'import') continue;
      const t = r.decl.k === 'fn' || r.decl.k === 'class' ? r.decl.node : r.decl.k === 'var' && !r.decl.path.length ? this.target(r.decl.init) : null;
      if (t) this.renamed.set(t, (this.renamed.get(t) ?? new Set()).add(local));
    }
    return this.renamed;
  }
  private renamed: Map<Syn, Set<string>> | null = null;
  sites(fn: Syn): Env[] {
    let r = this.siteCache.get(fn); if (!r) this.siteCache.set(fn, (r = this.findSites(fn))); return r;
  }
  private siteCache = new Map<Syn, Env[]>();
  private findSites(fn: Syn): Env[] {
    const name = this.nameOf(fn); const names = new Set([...(name ? [name] : []), ...(this.localNames().get(fn) ?? [])]);
    const out: Env[] = [];
    // module.exports = (app) => …, run as require('./routes')(app)
    for (const site of this.calls.get('()') ?? []) if (this.target(site.f('function')) === fn) out.push({ fn, site, args: site.f('arguments')?.kids ?? [], parent: null });
    const cls = fn.type === 'method_definition' && fn.parent?.type === 'class_body';
    for (const nm of names) {
      for (const site of this.calls.get(nm) ?? []) {
        const callee = site.f('function')!; const t = this.target(callee);
        const loose = cls && !t && callee.type === 'member_expression' && this.methods.get(nm)?.length === 1;
        if (t === fn || loose) out.push({ fn, site, args: site.f('arguments')?.kids ?? [], parent: null });
      }
      for (const site of this.tags.get(nm) ?? []) if (this.target(site.f('name')) === fn) out.push({ fn, site, args: [], props: site, parent: null });
    }
    return out;
  }

  /** Recognises the library call at the bottom of every wrapper. */
  private primitive(c: Syn): { url: Syn | null; base?: Syn; method: string | { init: Syn | null; path: string[] } } | null {
    const f = strip(c.f('function')); const args = c.f('arguments')?.kids ?? [];
    if (!f) return null;
    if (f.type === 'identifier') {
      const d = this.lookup(f, f.text);
      const lib = d?.k === 'import' ? d.from : null;
      if (['fetch', '$fetch', 'ofetch', 'useFetch', 'fetchEventSource'].includes(f.text) && (!d || (lib && !this.module(c.src.path, lib)))) {
        const req = strip(args[0]);
        return { url: args[0], method: { init: req?.type === 'new_expression' && req.f('constructor')!.text === 'Request' ? req.f('arguments')!.kids[1] ?? null : args[1] ?? null, path: ['method'] } };
      }
      const inst = this.instance(f);
      if (inst) return args[0] && strip(args[0])!.type === 'object' ? { url: this.prop(args[0], 'url'), base: inst.base, method: { init: args[0], path: ['method'] } } : { url: args[0], base: inst.base, method: { init: args[1] ?? null, path: ['method'] } };
      return null;
    }
    if (f.type !== 'member_expression') return null;
    const name = f.f('property')!.text; const obj = strip(f.f('object'))!; const verb = VERBS.includes(name.toLowerCase()) ? name.toUpperCase() : null;
    if (name === 'fetch' && /^(window|globalThis|self)$/.test(obj.text)) return { url: args[0], method: { init: args[1] ?? null, path: ['method'] } };
    if (name === 'sendBeacon' && obj.text.endsWith('navigator')) return { url: args[0], method: 'POST' };
    if ((obj.text === '$' || obj.text === 'jQuery') && !this.lookup(obj, obj.text)) {
      if (verb || name === 'getJSON') return { url: args[0], method: verb ?? 'GET' };
      if (name === 'ajax') return { url: this.prop(args[0], 'url'), method: { init: args[0], path: [this.prop(args[0], 'type') ? 'type' : 'method'] } };
    }
    if (name === 'open' && args.length >= 2) { const v = this.string(args[0]); if (v && VERBS.includes(v.toLowerCase())) return { url: args[1], method: v.toUpperCase() }; }
    if (verb || name === 'request') {
      const inst = this.instance(obj) ?? (this.angular(obj) ? {} as { base?: Syn } : null);
      if (inst) {
        if (verb) return { url: args[0], base: inst.base, method: verb };
        if (args[0] && strip(args[0])!.type === 'object') return { url: this.prop(args[0], 'url'), base: inst.base, method: { init: args[0], path: ['method'] } };
        return { url: args[1], base: inst.base, method: this.string(args[0])?.toUpperCase() ?? { init: null, path: ['?'] } };
      }
    }
    return null;
  }
  private prop(o: Syn | null, name: string): Syn | null {
    const p = this.project(o, [name], null, 0); return p && p !== 'absent' && 'node' in p ? p.node : null;
  }
  private instance(n: Syn): { base?: Syn } | null {
    if (n.type === 'member_expression') {
      const t = this.member(this.target(n.f('object')), n.f('property')!.text);
      return t?.type === 'call_expression' ? this.created(t) : null;
    }
    if (n.type !== 'identifier') return null;
    const raw = this.lookup(n, n.text);
    if (raw?.k === 'import' && /^(axios|ky|ky-universal|got|superagent)$/.test(raw.from)) return {};
    const r = this.resolve(n, n.text);
    return r?.decl.k === 'var' && !r.decl.path.length ? this.created(strip(r.decl.init)) : null;
  }
  private created(init: Syn | null): { base?: Syn } | null {
    if (init?.type !== 'call_expression') return null;
    const f = init.f('function')!; if (f.type !== 'member_expression' || !['create', 'extend'].includes(f.f('property')!.text)) return null;
    const parent = this.instance(strip(f.f('object'))!); if (!parent) return null;
    const cfg = init.f('arguments')?.kids[0] ?? null;
    return { base: this.prop(cfg, 'baseURL') ?? this.prop(cfg, 'prefixUrl') ?? parent.base };
  }
  private angular(obj: Syn): boolean {
    if (obj.type !== 'member_expression' || obj.f('object')?.type !== 'this') return false;
    const cls = obj.up('class_declaration', 'class'); const name = obj.f('property')!.text;
    return !!cls && new RegExp(`\\b${name.replace(/[^\w]/g, '')}\\s*(:\\s*HttpClient\\b|=\\s*inject\\(\\s*HttpClient)`).test(cls.text);
  }

  /** The functions a piece of code calls, for following a handler down to its queries. */
  callees(from: Syn): Syn[] {
    const out: Syn[] = [];
    for (const c of from.all('call_expression')) {
      const f = strip(c.f('function')); if (!f) continue; const t = this.target(f);
      if (isFn(t)) { out.push(t!); continue; }
      if (t || f.type !== 'member_expression') continue;
      // `this.orders.list()` on an injected service: certain enough when one class method has that name.
      const m = this.only(f.f('property')!.text); if (m) out.push(m);
    }
    return out;
  }
  only(name: string): Syn | null { const all = this.methods.get(name); return all?.length === 1 && name.length > 4 ? all[0] : null; }
  /** Files reached from these through imports. */
  reach(from: string[]): Source[] {
    const seen = new Set<Source>(); const queue = from.map((f) => this.files.get(f)).filter((s): s is Source => !!s);
    for (let s; (s = queue.pop());) { if (seen.has(s)) continue; seen.add(s); for (const m of s.text.matchAll(/(?:\bfrom|\bimport|\brequire\()\s*\(?\s*['"]([^'"\n]+)['"]/g)) { const n = this.module(s.path, m[1]); if (n) queue.push(n); } }
    return [...seen];
  }

  requests(): ClientCall[] {
    const found = new Map<string, ClientCall>(); const opaque = new Map<string, Loc>();
    const loc = (n: Syn): Loc => ({ file: n.src.path, line: n.line });
    const all: Syn[] = [];
    for (const s of this.files.values()) all.push(...s.root.all('call_expression', 'new_expression'));
    for (const c of all) {
      let prim: ReturnType<JsProject['primitive']>;
      if (c.type === 'new_expression') {
        if (c.f('constructor')?.text !== 'EventSource' || this.lookup(c, 'EventSource')) continue;
        prim = { url: c.f('arguments')?.kids[0] ?? null, method: 'GET' };
      } else prim = this.primitive(c);
      if (!prim || !prim.url) continue;
      const p = prim; let placed = false; const unknown: Loc[] = [];
      let budget = 600;
      const visit = (env: Env | null, trail: Syn[], depth: number): void => {
        if (budget-- <= 0) return;
        const base = p.base ? this.eval(p.base, null) : [[]];
        const urls = concat(base, this.eval(p.url, env));
        let methods: Sym[];
        if (typeof p.method === 'string') methods = [lit(p.method)];
        else {
          const m = p.method.init ? this.project(p.method.init, p.method.path, env, 0) : 'absent';
          methods = m === 'absent' ? [lit('GET')] : m ? this.take(m, p.method.init!, 0) : [hole('method', this.refOf(p.method.init, env))];
        }
        const open = new Set([...urls, ...methods].flatMap(refs));
        // Bind the innermost function that has callers. Callbacks such as `.map((d) => …)` have none and stay unknown.
        let sites: Env[] = [];
        if (depth < 8) for (const fn of [...open].sort((a, b) => b.start - a.start)) { sites = this.sites(fn).filter((s) => !trail.includes(s.site)); if (sites.length) break; }
        if (sites.length) {
          for (const s of sites) visit(bind(env, s), s.props ? trail : [...trail, s.site], depth + 1);
          return;
        }
        const verbs = methods.map(known); const list = verbs.every((v) => v !== null) ? [...new Set(verbs.map((v) => v!.toUpperCase()))].sort() : null;
        for (const raw of urls) {
          const url = tidy(raw);
          const text = literalText(url);
          if (!/[A-Za-z0-9]/.test(text.replace(/\?.*/, ''))) { unknown.push(loc(c)); continue; }
          placed = true;
          // The request belongs to the place where its path was written, not to the shared helper.
          const writer = [c, ...trail][Math.max(0, ...raw.map((x) => ownerOf(x, [c, ...trail])))];
          const at = loc(writer); const outer = trail.slice(trail.indexOf(writer) + 1).map(loc);
          const id = `${at.file}:${at.line}|${list}|${key(url)}`;
          const had = found.get(id);
          if (had) { for (const v of outer) if (!had.via.some((x) => x.file === v.file && x.line === v.line)) had.via.push(v); continue; }
          const ext = /^(https?:|wss?:)?\/\/([^/]*)/i.exec(text);
          found.set(id, { url, methods: list, at, via: outer, ...(ext && isLit(url[0]) ? { external: ext[2] } : {}) });
        }
      };
      visit(null, [], 0);
      if (!placed && unknown.length) opaque.set(`${c.src.path}:${c.start}`, unknown[0]);
    }
    this.opaque = [...opaque.values()];
    return [...found.values()].sort((a, b) => a.at.file.localeCompare(b.at.file) || a.at.line - b.at.line || key(a.url).localeCompare(key(b.url)));
  }
}

/** Adds a binding below the chain, so arguments are evaluated where the caller wrote them. */
function bind(env: Env | null, site: Env): Env {
  if (!env) return site;
  return { ...env, parent: bind(env.parent, site) };
}
/** Which step of the call chain wrote this piece of the path: the one whose own function contains it. */
function ownerOf(p: Part, chain: Syn[]): number {
  if (!isLit(p) || !p.at || !/[A-Za-z0-9]/.test(p.lit)) return 0;
  return Math.max(0, chain.findIndex((site) => {
    let top: Syn = site;
    for (let n = site.parent; n; n = n.parent) if (isFn(n)) top = n;
    return p.at!.within(top);
  }));
}

function tidy(url: Sym): Sym {
  const out: Sym = [];
  for (const p of url) {
    const last = out.at(-1);
    if (isLit(p) && last && isLit(last)) out[out.length - 1] = { ...last, lit: last.lit + p.lit, at: last.lit.length > 1 ? last.at : p.at ?? last.at };
    else if (!isLit(p) || p.lit) out.push(p);
  }
  return out;
}
function unescape(s: string): string {
  const m: Record<string, string> = { '\\n': '\n', '\\t': '\t', '\\r': '\r', '\\b': '\b', '\\0': '\0' };
  if (m[s]) return m[s];
  const u = /^\\u\{?([0-9a-fA-F]+)\}?$|^\\x([0-9a-fA-F]{2})$/.exec(s);
  return u ? String.fromCodePoint(parseInt(u[1] ?? u[2], 16)) : s.slice(1);
}
