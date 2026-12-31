import type { CsProject } from './csharp.ts';
import { call } from './csharp.ts';
import type { Source, Syn } from './syntax.ts';
import type { Loc } from './js.ts';
import { locOf } from './routes.ts';
import { known } from './sym.ts';

export interface EnvRead { name: string; at: Loc; how: string }

/**
 * Whether the program cannot start without this value. A read inside a method or behind a condition may belong
 * to a mode this container never runs, so only top-level code counts.
 */
function atStartup(n: Syn): boolean {
  for (let p = n.parent; p; p = p.parent) {
    if (['if_statement', 'conditional_expression', 'switch_expression', 'switch_statement', 'method_declaration', 'local_function_statement', 'class_declaration', 'try_statement', 'function_definition', 'class_definition', 'function_declaration', 'arrow_function', 'catch_clause'].includes(p.type)) return false;
    if (p.type === 'binary_expression' && ['??', '||', '&&'].includes(p.children[1]?.type ?? '') && !n.within(p.children[0])) return false;
  }
  return true;
}

/** `X ?? throw` and `os.environ["X"]`: the program stops when the variable is absent. */
export function requiredEnv(cs: CsProject | null, python: Source[], js: Source[]): EnvRead[] {
  const out: EnvRead[] = [];
  const throws = (n: Syn) => { let p: Syn | null = n; while (p?.parent && ['parenthesized_expression'].includes(p.parent.type)) p = p.parent; const b = p?.parent; return b?.type === 'binary_expression' && b.children[1]?.type === '??' && b.f('left') === p && b.f('right')?.type === 'throw_expression'; };
  if (cs) {
    const wrappers = new Map<string, { cls: string | null; index: number }>();
    for (const s of cs.sources) for (const n of s.root.all('invocation_expression')) {
      const c = call(n); if (!throws(n)) continue;
      const conf = c.name === 'GetConnectionString'; if (c.name !== 'GetEnvironmentVariable' && !conf) continue;
      const v = known(cs.eval(c.args[0])[0]);
      if (v !== null) { if (atStartup(n)) out.push({ name: conf ? `ConnectionStrings__${v}` : v, at: locOf(n), how: n.parent!.text.slice(0, 120) }); continue; }
      const m = n.up('method_declaration', 'local_function_statement'); const id = c.args[0];
      const params = m?.f('parameters')?.kids.filter((p) => p.type === 'parameter') ?? []; const index = params.findIndex((p) => p.f('name')?.text === id?.text);
      if (m && index >= 0) wrappers.set(m.f('name')!.text, { cls: m.up('class_declaration', 'struct_declaration')?.f('name')?.text ?? null, index });
    }
    for (const s of cs.sources) for (const n of s.root.all('invocation_expression', 'element_access_expression')) {
      if (n.type === 'element_access_expression') {
        const a = n.f('subscript')?.kids; const v = a?.length === 1 ? known(cs.eval(a[0].kids[0])[0]) : null;
        if (v !== null && /^[A-Za-z]\w*(:\w+)+$/.test(v) && throws(n) && atStartup(n)) out.push({ name: v.replace(/:/g, '__'), at: locOf(n), how: n.parent!.text.slice(0, 120) });
        continue;
      }
      const c = call(n); const w = wrappers.get(c.name); if (!w) continue;
      if (c.on && c.on.text.split('.').at(-1) !== w.cls) continue;
      const v = c.args[w.index] && known(cs.eval(c.args[w.index])[0]);
      if (v && atStartup(n)) out.push({ name: v, at: locOf(n), how: n.text.slice(0, 120) });
    }
  }
  for (const s of python) for (const n of s.root.all('subscript')) {
    if (!/^(os\.)?environ$/.test(n.f('value')?.text ?? '') || n.f('subscript')?.type !== 'string') continue;
    if (n.parent?.type === 'assignment' && n.field === 'left') continue;
    if (!atStartup(n)) continue;
    out.push({ name: n.f('subscript')!.kid('string_content')?.text ?? '', at: locOf(n), how: n.text });
  }
  for (const s of js) for (const n of s.root.all('if_statement')) {
    const m = /^\(\s*!process\.env\.(\w+)\s*\)$/.exec(n.f('condition')?.text ?? ''); if (m && n.f('consequence')?.all('throw_statement').length && atStartup(n)) out.push({ name: m[1], at: locOf(n), how: n.f('condition')!.text });
  }
  return out.filter((e) => e.name);
}
