import { posix } from 'node:path';
import type { Source, Syn } from './syntax.ts';
import { concat, hole, lit, parameter, type Sym } from './sym.ts';
import { join } from './csharp.ts';
import { locOf, type Route } from './routes.ts';
import type { Loc } from './js.ts';

export class PyProject {
  sources: Source[]; private byPath = new Map<string, Source>(); private globals = new Map<Source, Map<string, Syn>>(); private imports = new Map<Source, Map<string, { mod: Source | null; name: string | null }>>();
  constructor(sources: Source[]) {
    this.sources = sources;
    for (const s of sources) this.byPath.set(s.path, s);
    for (const s of sources) {
      const g = new Map<string, Syn>();
      for (const a of s.root.all('assignment')) if (a.parent?.parent?.type === 'module' && a.f('left')?.type === 'identifier' && a.f('right')) g.set(a.f('left')!.text, a.f('right')!);
      this.globals.set(s, g);
      const im = new Map<string, { mod: Source | null; name: string | null }>();
      for (const i of s.root.all('import_from_statement')) {
        const mod = i.f('module_name')!.text;
        for (const n of i.children.filter((c) => c.field === 'name')) {
          const name = (n.f('name') ?? n).text; const alias = n.f('alias')?.text ?? name;
          const sub = this.module(s, mod + (mod.endsWith('.') ? '' : '.') + name);
          im.set(alias, sub ? { mod: sub, name: null } : { mod: this.module(s, mod), name });
        }
      }
      for (const i of s.root.all('import_statement')) for (const n of i.children.filter((c) => c.field === 'name')) { const name = (n.f('name') ?? n).text; im.set(n.f('alias')?.text ?? name, { mod: this.module(s, name), name: null }); }
      this.imports.set(s, im);
    }
  }
  private module(from: Source, spec: string): Source | null {
    const dots = /^\.*/.exec(spec)![0].length; const rest = spec.slice(dots).split('.').filter(Boolean).join('/');
    let dir = posix.dirname(from.path);
    if (dots) { for (let i = 1; i < dots; i++) dir = posix.dirname(dir); return this.file(posix.join(dir, rest)); }
    for (;;) { const f = this.file(posix.join(dir, rest)); if (f) return f; if (dir === '.' || dir === '/') return null; dir = posix.dirname(dir); }
  }
  private file(p: string): Source | null { return this.byPath.get(posix.normalize(p + '.py')) ?? this.byPath.get(posix.normalize(p + '/__init__.py')) ?? null; }

  evalBound(n: Syn): Sym[] { this.bound = true; try { return this.eval(n); } finally { this.bound = false; } }
  private bound = false;
  eval(n: Syn | null, depth = 0): Sym[] {
    if (!n || depth > 12) return [hole('?')];
    if (n.type === 'string') {
      const start = n.kid('string_start')?.text ?? '"';
      return concat(...n.kids.filter((c) => c.type === 'string_content' || c.type === 'interpolation').map((c) => {
        if (c.type === 'interpolation') { const v = this.eval(c.f('expression'), depth + 1); return this.bound ? [parameter(c.text, v)] : v; }
        const f = /f/i.test(start); return [lit(f ? c.text.replace(/\{\{/g, '{').replace(/\}\}/g, '}') : c.text, c, c.start)];
      }));
    }
    if (n.type === 'concatenated_string') return concat(...n.kids.map((k) => this.eval(k, depth + 1)));
    if (n.type === 'parenthesized_expression') return this.eval(n.kids[0], depth + 1);
    if (n.type === 'binary_operator' && n.f('operator')?.text === '+') return concat(this.eval(n.f('left'), depth + 1), this.eval(n.f('right'), depth + 1));
    if (n.type === 'identifier') {
      const g = this.globals.get(n.src)?.get(n.text); if (g) return this.eval(g, depth + 1);
      const i = this.imports.get(n.src)?.get(n.text); const v = i?.mod && i.name ? this.globals.get(i.mod)?.get(i.name) : null;
      return v ? this.eval(v, depth + 1) : [hole(n.text)];
    }
    if (n.type === 'attribute') {
      const i = this.imports.get(n.src)?.get(n.f('object')!.text); const v = i?.mod && !i.name ? this.globals.get(i.mod)?.get(n.f('attribute')!.text) : null;
      return v ? this.eval(v, depth + 1) : [hole(n.text)];
    }
    return [hole(n.text)];
  }
  private kw(c: Syn, name: string): Syn | null { return c.f('arguments')?.kids.find((k) => k.type === 'keyword_argument' && k.f('name')?.text === name)?.f('value') ?? null; }
  /** The FastAPI/APIRouter call an expression names, following imports. */
  private router(n: Syn | null): Syn | null {
    if (!n) return null;
    let v: Syn | null | undefined = null;
    if (n.type === 'identifier') {
      v = this.globals.get(n.src)?.get(n.text);
      if (!v) { const i = this.imports.get(n.src)?.get(n.text); v = i?.mod && i.name ? this.globals.get(i.mod)?.get(i.name) : null; }
      if (!v) { // built inside a factory function
        for (const a of n.src.root.all('assignment')) if (a.f('left')?.text === n.text && a.f('right')?.type === 'call') v = a.f('right');
      }
    } else if (n.type === 'attribute') { const i = this.imports.get(n.src)?.get(n.f('object')!.text); v = i?.mod && !i.name ? this.globals.get(i.mod)?.get(n.f('attribute')!.text) : null; }
    return v?.type === 'call' && /(^|\.)(FastAPI|APIRouter)$/.test(v.f('function')!.text) ? v : null;
  }

  routes(): Route[] {
    const mounts = new Map<Syn, { parent: Syn; prefix: Syn | null; at: Syn }[]>(); const out: Route[] = [];
    for (const s of this.sources) for (const c of s.root.all('call')) {
      const f = c.f('function')!; if (f.type !== 'attribute' || f.f('attribute')!.text !== 'include_router') continue;
      const parent = this.router(f.f('object')); const child = this.router(c.f('arguments')?.kids[0] ?? null);
      if (parent && child) mounts.set(child, [...(mounts.get(child) ?? []), { parent, prefix: this.kw(c, 'prefix'), at: c }]);
    }
    const prefixes = (r: Syn, depth = 0): { sym: Sym; trail: Loc[]; orphan: boolean }[] => {
      if (depth > 8) return [];
      if (/FastAPI$/.test(r.f('function')!.text)) return [{ sym: [], trail: [], orphan: false }];
      const own = this.kw(r, 'prefix'); const owns = own ? this.eval(own) : [[]]; const up = mounts.get(r) ?? [];
      if (!up.length) return owns.map((o) => ({ sym: o, trail: own ? [locOf(own)] : [], orphan: true }));
      return up.flatMap((m) => prefixes(m.parent, depth + 1).flatMap((p) => (m.prefix ? this.eval(m.prefix) : [[]]).flatMap((x) => owns.map((o) => ({ sym: [...p.sym, ...x, ...o], trail: [...p.trail, ...(m.prefix ? [locOf(m.at)] : []), ...(own ? [locOf(own)] : [])], orphan: p.orphan })))));
    };
    for (const s of this.sources) {
      for (const d of s.root.all('decorator')) {
        const c = d.kids[0]; if (c?.type !== 'call') continue;
        const f = c.f('function')!; if (f.type !== 'attribute') continue;
        const verb = f.f('attribute')!.text; const r = this.router(f.f('object')); if (!r) continue;
        const methods = /^(get|post|put|patch|delete|head|options)$/.test(verb) ? [verb.toUpperCase()] : verb === 'websocket' ? ['GET'] : verb === 'api_route' ? this.kw(c, 'methods')?.all('string').map((x) => (this.eval(x)[0]?.[0] as { lit?: string })?.lit ?? '') ?? ['GET'] : null;
        if (!methods) continue;
        const fn = d.parent?.f('definition') ?? null; const arg = c.f('arguments')?.kids.find((k) => k.type !== 'keyword_argument') ?? this.kw(c, 'path');
        for (const p of prefixes(r)) for (const x of this.eval(arg)) {
          out.push({ framework: 'fastapi', methods, path: join(p.sym, x), at: locOf(d), trail: p.trail, handler: fn, fold: false, ...(p.orphan ? { partial: 'this router is never included in an app' } : {}) });
        }
      }
      for (const c of s.root.all('call')) {
        const f = c.f('function')!; if (f.type !== 'attribute' || f.f('attribute')!.text !== 'mount') continue;
        const r = this.router(f.f('object')); if (!r) continue;
        for (const p of prefixes(r)) for (const x of this.eval(c.f('arguments')?.kids[0] ?? null)) out.push({ framework: 'fastapi', methods: null, path: [...join(p.sym, x), { lit: '/{**rest}' }], at: locOf(c), trail: p.trail, handler: null, opaque: true, fold: false });
      }
    }
    return out;
  }
}
