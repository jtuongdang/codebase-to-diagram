import type { CsProject } from './csharp.ts';
import { call } from './csharp.ts';
import type { JsProject } from './js.ts';
import type { Schema, Query } from './sql.ts';
import { readQuery, SQL_START } from './sql.ts';
import type { Source, Syn } from './syntax.ts';
import { literalText, type Sym } from './sym.ts';

const STRINGS: Record<string, string[]> = {
  'c-sharp': ['string_literal', 'verbatim_string_literal', 'raw_string_literal', 'interpolated_string_expression'],
  java: ['string_literal'], python: ['string', 'concatenated_string'], typescript: ['string', 'template_string'], tsx: ['string', 'template_string'],
};
const JOINS = new Set(['binary_expression', 'binary_operator', 'parenthesized_expression', 'concatenated_string']);
const RUNS = /(query|exec|sql|rows?|record|command|cmd|raw|fetch|prepare|statement|scalar|unsafe|cursor)/i;
export const FUNCS = ['method_declaration', 'local_function_statement', 'constructor_declaration', 'function_definition', 'function_declaration', 'arrow_function', 'method_definition', 'function_expression', 'lambda_expression'];

/** Whether a string is handed to something that runs SQL, as opposed to a sentence that starts with "Select". */
function runs(n: Syn): boolean {
  let p = n.parent;
  for (let i = 0; p && i < 7; i++, p = p.parent) {
    if (['invocation_expression', 'call_expression', 'call', 'method_invocation', 'object_creation_expression', 'new_expression'].includes(p.type)) {
      const f = p.f('function') ?? p.f('name') ?? p.f('type') ?? p.f('constructor'); const name = f?.text.split('.').at(-1) ?? '';
      return RUNS.test(name) || /^(One|Many|All|Single|First|Q|q|text|jdbc)\b/i.test(name);
    }
    if (['variable_declarator', 'assignment', 'assignment_expression', 'field_declaration', 'property_declaration'].includes(p.type)) { const name = (p.f('name') ?? p.f('left') ?? p).text.slice(0, 60); return RUNS.test(name) || /^(q|stmt)$/i.test(name); }
    if (FUNCS.includes(p.type) || /statement$/.test(p.type)) return false;
  }
  return false;
}

export async function queriesIn(src: Source, evaluate: (n: Syn, bound: boolean) => Sym[], schema: Schema): Promise<Query[]> {
  if (!/\b(select|insert|update|delete|create\s+table|alter\s+table)\b/i.test(src.text)) return [];
  const out: Query[] = []; const seen = new Set<Syn>();
  for (const s of src.root.all(...STRINGS[src.lang])) {
    let top = s;
    while (top.parent && JOINS.has(top.parent.type)) top = top.parent;
    if (seen.has(top) || s.up('interpolation') && seen.has(s.up('interpolation')!.parent!)) continue;
    seen.add(top);
    const usable = (a: Sym) => SQL_START.test(literalText(a)) && /\b(from|into|set|table|values|view)\b/i.test(literalText(a));
    const bound = evaluate(top, true); const alts = evaluate(top, false).filter(usable).slice(0, 6);
    if (!alts.length) continue;
    const sure = runs(top); const got: Query[] = [];
    for (const a of bound.length === 1 && usable(bound[0]) ? alts.slice(0, 1) : alts) {
      const q = await readQuery(bound.length === 1 && usable(bound[0]) ? bound[0] : a, a, top, schema); if (!q) continue;
      if (!sure && !q.reads.length && !q.writes.length && !q.ddl) continue;
      got.push(q);
    }
    if (!got.length) continue;
    const first = got[0];
    if (got.length > 1) {
      // Only what is wrong in every variant is certainly wrong.
      first.issues = first.issues.filter((i) => got.every((g) => g.issues.some((x) => x.kind === i.kind && x.name === i.name)));
      first.reads = [...new Set(got.flatMap((g) => g.reads))]; first.writes = [...new Set(got.flatMap((g) => g.writes))];
    }
    out.push(first);
  }
  return out;
}

// ------------------------------------------------------------------ which code a handler reaches

export interface Reach { queries: Query[]; sets: string[] }
const COMMON = new Set(['Add', 'Remove', 'Get', 'Set', 'Select', 'Where', 'Any', 'All', 'First', 'Single', 'Count', 'Find', 'Update', 'Save', 'Contains', 'ToString', 'Equals', 'Dispose', 'Invoke', 'Send', 'Create', 'Delete', 'Close', 'Open', 'Read', 'Write', 'Start', 'Stop', 'add', 'get', 'set', 'remove', 'update', 'save', 'find', 'delete', 'create', 'close', 'open', 'read', 'write', 'run', 'main', 'execute', 'build', 'init', 'format', 'list']);

export class CallGraph {
  private byName = new Map<string, { node: Syn; cls: string | null }[]>();
  private direct = new Map<Syn, Query[]>(); private memo = new Map<Syn, Reach>();
  private cs: CsProject | null; private js: JsProject; private sets = new Map<string, string>();
  constructor(sources: Source[], queries: Query[], cs: CsProject | null, js: JsProject, schema: Schema) {
    this.cs = cs; this.js = js;
    for (const s of sources) for (const f of s.root.all('method_declaration', 'local_function_statement', 'function_definition', 'function_declaration', 'method_definition')) {
      const name = f.f('name')?.text; if (!name) continue;
      const e = { node: f, cls: f.up('class_declaration', 'class_definition', 'record_declaration', 'struct_declaration')?.f('name')?.text ?? null };
      const l = this.byName.get(name); if (l) l.push(e); else this.byName.set(name, [e]);
    }
    for (const q of queries) { const l = this.direct.get(q.node.src.root); if (l) l.push(q); else this.direct.set(q.node.src.root, [q]); }
    if (cs) for (const s of cs.sources) for (const p of s.root.all('property_declaration')) {
      const t = p.f('type'); if (t?.type !== 'generic_name' || t.kids[0].text !== 'DbSet') continue;
      const entity = t.kids[1].kids[0].text.split('.').at(-1)!; const table = schema.entities.get(entity) ?? (schema.table(p.f('name')!.text) ? p.f('name')!.text : null);
      if (table) this.sets.set(p.f('name')!.text, table);
    }
  }
  private targets(from: Syn): Syn[] {
    if (from.src.lang === 'typescript' || from.src.lang === 'tsx') return this.js.callees(from);
    const out: Syn[] = [];
    for (const i of from.all('invocation_expression', 'method_invocation', 'call')) {
      let name: string, on: Syn | null;
      if (i.type === 'invocation_expression') { const c = call(i); name = c.name; on = c.on; }
      else if (i.type === 'method_invocation') { name = i.f('name')!.text; on = i.f('object'); }
      else { const f = i.f('function')!; name = f.type === 'attribute' ? f.f('attribute')!.text : f.text; on = f.type === 'attribute' ? f.f('object') : null; }
      const all = this.byName.get(name); if (!all) continue;
      const mine = i.up('class_declaration', 'class_definition', 'record_declaration')?.f('name')?.text ?? null;
      let pick = !on || /^(this|self|base)$/.test(on.text) ? all.filter((a) => a.cls === mine || a.node.type === 'local_function_statement') : [];
      if (!pick.length && on) {
        const q = on.text.split('.').at(-1)!; pick = all.filter((a) => a.cls === q);
        if (!pick.length && on.type === 'identifier') {
          const d = this.cs && from.src.lang === 'c-sharp' ? this.cs.lookup(on, on.text)?.type : this.declared(on);
          const t = d?.replace(/[?]|<.*$/g, '');
          if (t && t !== 'var') { const impl = all.filter((a) => a.cls === t || (a.cls && this.cs?.bases.get(a.cls)?.includes(t))); if (impl.length || !COMMON.has(name)) pick = impl; }
          else if (all.length === 1 && !COMMON.has(name)) pick = all;
        } else if (!pick.length && all.length === 1 && !COMMON.has(name)) pick = all;
      }
      if (!pick.length && !on && all.length === 1) pick = all;
      out.push(...pick.map((p) => p.node));
    }
    return out;
  }
  private declared(id: Syn): string | undefined {
    return new RegExp(`\\b([A-Z]\\w*)(?:<[^>;(]*>)?\\s+${id.text}\\b\\s*[;=,)]`).exec(id.src.text)?.[1];
  }
  reach(from: Syn, depth = 0, trail = new Set<Syn>()): Reach {
    const had = this.memo.get(from); if (had) return had;
    if (depth > 8 || trail.has(from)) return { queries: [], sets: [] };
    trail.add(from);
    const queries = new Set((this.direct.get(from.src.root) ?? []).filter((q) => q.node.within(from))); const sets = new Set<string>();
    if (this.sets.size && from.src.lang === 'c-sharp') for (const m of from.all('member_access_expression')) { const t = this.sets.get(m.f('name')!.text); if (t) sets.add(t); }
    for (const t of new Set(this.targets(from))) { const r = this.reach(t, depth + 1, trail); r.queries.forEach((q) => queries.add(q)); r.sets.forEach((s) => sets.add(s)); }
    const r = { queries: [...queries], sets: [...sets] };
    if (depth === 0) this.memo.set(from, r);
    return r;
  }
}
