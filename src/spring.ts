import type { Source, Syn } from './syntax.ts';
import { concat, hole, known, lit, type Sym } from './sym.ts';
import { join } from './csharp.ts';
import { locOf, type Route } from './routes.ts';

const VERB: Record<string, string> = { GetMapping: 'GET', PostMapping: 'POST', PutMapping: 'PUT', PatchMapping: 'PATCH', DeleteMapping: 'DELETE' };

export class JavaProject {
  sources: Source[]; private consts = new Map<string, Syn[]>();
  constructor(sources: Source[]) {
    this.sources = sources;
    for (const s of sources) for (const f of s.root.all('field_declaration')) {
      if (!/\bfinal\b/.test(f.kid('modifiers')?.text ?? '') && f.parent?.type !== 'interface_body') continue;
      for (const d of f.children.filter((c) => c.type === 'variable_declarator')) if (d.f('value')) { const k = d.f('name')!.text; this.consts.set(k, [...(this.consts.get(k) ?? []), d]); }
    }
  }
  eval(n: Syn | null, depth = 0): Sym[] {
    if (!n || depth > 12) return [hole('?')];
    if (n.type === 'string_literal') { const block = n.text.startsWith('"""'); return [lit(n.kids.map((c) => (c.type === 'escape_sequence' ? c.text.replace(/^\\n$/, '\n').replace(/^\\/, '') : c.text)).join('').replace(block ? /^\s*?\n/ : /^$/, ''), n, n.start + (block ? 3 + (/^\s*?\n/.exec(n.text.slice(3))?.[0].length ?? 0) : 1))]; }
    if (n.type === 'parenthesized_expression') return this.eval(n.kids[0], depth + 1);
    if (n.type === 'binary_expression' && n.f('operator')?.text === '+') return concat(this.eval(n.f('left'), depth + 1), this.eval(n.f('right'), depth + 1));
    if (n.type === 'identifier' || n.type === 'field_access') {
      const name = n.type === 'identifier' ? n.text : n.f('field')!.text; const owner = n.type === 'identifier' ? n.up('class_declaration', 'interface_declaration')?.f('name')?.text : n.f('object')!.text.split('.').at(-1);
      const all = this.consts.get(name) ?? []; const pick = all.find((d) => d.up('class_declaration', 'interface_declaration', 'enum_declaration')?.f('name')?.text === owner) ?? (all.length === 1 ? all[0] : null);
      return pick ? this.eval(pick.f('value'), depth + 1) : [hole(n.text)];
    }
    return [hole(n.text)];
  }
  private values(a: Syn, ...keys: string[]): Syn[] {
    const list = a.f('arguments')?.kids ?? []; const out: Syn[] = [];
    for (const x of list) {
      const v = x.type === 'element_value_pair' ? (keys.includes(x.f('key')!.text) ? x.f('value')! : null) : keys.includes('value') ? x : null;
      if (v) out.push(...(v.type === 'element_value_array_initializer' ? v.kids : [v]));
    }
    return out;
  }
  routes(context = ''): Route[] {
    const out: Route[] = [];
    const marks = (n: Syn, ...names: string[]) => (n.kid('modifiers')?.kids ?? []).filter((a) => /annotation$/.test(a.type) && names.includes(a.f('name')!.text.split('.').at(-1)!));
    for (const s of this.sources) {
      for (const cls of s.root.all('class_declaration', 'interface_declaration')) {
        if (marks(cls, 'FeignClient', 'HttpExchange').length) continue;
        const direct = marks(cls, 'RestController', 'Controller').length > 0;
        if (!direct && !(cls.type === 'interface_declaration' && marks(cls, 'RequestMapping').length)) continue;
        const top = marks(cls, 'RequestMapping')[0]; const bases = top ? this.values(top, 'value', 'path').flatMap((v) => this.eval(v)) : [];
        for (const m of cls.f('body')?.kids.filter((k) => k.type === 'method_declaration') ?? []) for (const a of marks(m, 'RequestMapping', ...Object.keys(VERB))) {
          const kind = a.f('name')!.text.split('.').at(-1)!;
          const verbs = kind === 'RequestMapping' ? this.values(a, 'method').map((v) => v.text.split('.').at(-1)!) : [VERB[kind]];
          const own = this.values(a, 'value', 'path').flatMap((v) => this.eval(v));
          for (const b of bases.length ? bases : [lit('')]) for (const p of own.length ? own : [lit('')]) {
            out.push({ framework: 'spring', methods: verbs.length ? verbs : null, path: join(join(lit(context), b), p), at: locOf(a), trail: top ? [locOf(top)] : [], handler: m, fold: false });
          }
        }
      }
      for (const i of s.root.all('method_invocation')) {
        if (i.f('name')?.text !== 'createContext' || !i.f('object')) continue;
        const p = known(this.eval(i.f('arguments')?.kids[0] ?? null)[0]); if (p === null || !p.startsWith('/')) continue;
        out.push({ framework: 'other', methods: null, path: lit(p.replace(/\/$/, '') + '/{**rest}'), at: locOf(i), trail: [], handler: null, opaque: true, partial: 'com.sun.net.httpserver dispatches inside the handler', fold: false });
      }
    }
    return out;
  }
}
