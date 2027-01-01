import { createRequire } from 'node:module';
import { posix } from 'node:path';
import { lineAt, lineStarts, type Source, type Syn } from './syntax.ts';
import { isLit, type Sym } from './sym.ts';
import type { Loc } from './js.ts';
import { parseQuery, parseScript, Unknown, type Change } from './tsql.ts';

const pg = createRequire(import.meta.url)('libpg-query') as { parse(q: string): Promise<{ stmts?: { stmt: Node; stmt_location?: number; stmt_len?: number }[] }> };
type Node = Record<string, any>;

/** `dirs` are the folders whose scripts give the table this column. */
export interface Column { name: string; at: Loc; type: string; dirs?: Set<string> }
/** Something a later migration took away; `to` is its new name if it was renamed. */
export interface Gone { at: Loc; sure: boolean; to?: string }
/** `dirs` are the folders that create the table; two of them are two accounts of the same database. */
export interface Table { name: string; ns?: string; dirs?: Set<string>; at: Loc; columns: Map<string, Column>; dropped: Map<string, Gone>; open: string | null; view: boolean }
export interface Fk { from: string; to: string; at: Loc }

const str = (n: Node | undefined): string => n?.String?.sval ?? '';
const SYSTEM = new Set(['ctid', 'xmin', 'xmax', 'cmin', 'cmax', 'tableoid', 'oid']);
/** Signs of each dialect. A script with none of them fits whichever database the others point to. */
const TSQL = /\b(NVARCHAR|NCHAR|DATETIME2|DATETIMEOFFSET|SMALLDATETIME|UNIQUEIDENTIFIER|NONCLUSTERED|GETDATE|GETUTCDATE|SYSUTCDATETIME|SYSDATETIME|NEWID|SCOPE_IDENTITY|COL_LENGTH|OBJECT_ID|sp_rename|sp_executesql)\b|\bIDENTITY\s*\(\s*\d|\bSET\s+(NOCOUNT|XACT_ABORT|QUOTED_IDENTIFIER|ANSI_NULLS)\b|\[\w+\]\s*[.(]|\[\w+\]\s+\[?\w+|\bdbo\s*\.|^\s*GO\s*$|\bN'|@@\w|\bDECLARE\s+@|\bCREATE\s+OR\s+ALTER\b|\bIF\s+(NOT\s+)?EXISTS\s*\(\s*SELECT/im;
const OTHER = /\b(AUTO_INCREMENT|ENGINE\s*=|AUTOINCREMENT|VARCHAR2|SYSDATE)\b|`\w+`\s+\w+/i;
const POSTGRES = /\b(BIGSERIAL|SMALLSERIAL|SERIAL|JSONB|TIMESTAMPTZ|BYTEA|PLPGSQL|ILIKE|CREATE\s+EXTENSION|USING\s+GIN|gen_random_uuid)\b|[\w)']::\w|\$\$/i;
export type Dialect = 'postgres' | 'sqlserver';

export class Schema {
  tables = new Map<string, Table>();
  gone = new Map<string, Gone>();
  fks: Fk[] = [];
  notes: { at: Loc; text: string; kind: 'dialect' | 'syntax' }[] = [];
  /** Schema definitions exist in a form this tool does not read, so "missing" cannot be claimed. */
  unread: { at: Loc; what: string }[] = [];
  dialect: Dialect = 'postgres';
  /** Why no query can be judged, when that is so. */
  declined: string | null = null;
  private spelling = new Map<string, string>();
  /** SQL Server compares names without case, so its names are kept in lower case and shown as first written. */
  key = (name: string): string => { if (this.dialect !== 'sqlserver') return name; const k = name.toLowerCase(); if (!this.spelling.has(k)) this.spelling.set(k, name); return k; };
  spell(key: string): string { return this.spelling.get(key) ?? key; }
  table(name: string): Table | undefined { return this.tables.get(this.key(name)); }
  column(t: Table | undefined, name: string): Column | undefined { return t?.columns.get(this.key(name)); }

  /**
   * Reads scripts in path order, except that a script changing a table waits for the one creating it.
   * Repositories often keep `infra/upgrade.sql` next to `schema.sql`.
   */
  async addFiles(files: { path: string; text: string }[], driver: Dialect | null = null): Promise<void> {
    files = files.filter((f) => /\b(create|alter|drop)\s|\bsp_rename\b/i.test(f.text));
    const bare = new Map(files.map((f) => [f, f.text.replace(/--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'/g, (m) => (m[0] === "'" ? "''" : ' '))]));
    const at = (re: RegExp) => files.find((f) => re.test(bare.get(f)!.replace(re === POSTGRES ? /(?!)/ : /\$(\w*)\$[\s\S]*?\$\1\$/g, '')));
    const other = at(OTHER), ms = at(TSQL), pgs = at(POSTGRES);
    if (other) { this.declined = 'the database is neither PostgreSQL nor SQL Server'; this.notes.push({ at: { file: other.path, line: 1 }, text: 'SQL for a database this tool does not read', kind: 'dialect' }); return; }
    if (ms && pgs) { this.declined = 'the repository mixes SQL dialects'; this.notes.push({ at: { file: ms.path, line: 1 }, text: `SQL Server here, PostgreSQL in ${pgs.path}`, kind: 'dialect' }); return; }
    if (ms || (driver === 'sqlserver' && !pgs)) this.dialect = 'sqlserver';
    const names = (t: string, re: RegExp) => new Set([...t.replace(/[[\]]/g, '').matchAll(re)].map((m) => m[1].toLowerCase()));
    let left = files.map((f) => ({ ...f, makes: names(f.text, /\bcreate\s+(?:unlogged\s+)?table\s+(?:if\s+not\s+exists\s+)?(?:"?\w+"?\.)?"?(\w+)/gi), needs: names(f.text, /\balter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?(?:"?\w+"?\.)?"?(\w+)/gi) }));
    while (left.length) {
      const next = left.find((f) => ![...f.needs].some((n) => !f.makes.has(n) && !this.tables.has(n) && left.some((o) => o !== f && o.makes.has(n)))) ?? left[0];
      left = left.filter((f) => f !== next); await this.addFile(next.path, next.text);
    }
  }
  async addFile(path: string, text: string): Promise<void> {
    if (this.dialect === 'sqlserver') { const lines = lineStarts(text); await this.applyScript(text, (off) => ({ file: path, line: lineAt(lines, off) })); return; }
    // Only the forward half of a migration describes the current database.
    const down = /^--\s*(\+goose\s+down|\+migrate\s+down|migrate:down|@down|rollback)\b/im.exec(text);
    let sql = down ? text.slice(0, down.index) : text;
    // psql commands and COPY data are not SQL; blank them so that line numbers stay right.
    const blank = (m: string) => m.replace(/[^\n]/g, ' ');
    sql = sql.replace(/^COPY\b[^;]*FROM\s+stdin[^;]*;[\s\S]*?^\\\.\s*$/gim, blank).replace(/^\s*\\[a-z!][^\n]*/gim, blank);
    sql = psqlVariables(sql);
    const starts = lineStarts(sql);
    await this.apply(sql, (off) => ({ file: path, line: lineAt(starts, off) }));
  }

  /** Replays a Transact-SQL script. */
  private async applyScript(sql: string, loc: (off: number) => Loc): Promise<void> {
    const { changes, unread } = parseScript(sql, this.key);
    for (const u of unread) this.unread.push({ at: loc(u.at), what: u.what });
    for (const c of changes) {
      const name = c.node.Broken?.relname ?? (c.guard === 'maybe' ? touched(c) : null);
      if (name) { const t = this.tables.get(name); if (t || c.node.Broken) { (t ?? this.define(name, loc(c.at))).open = c.node.Broken ? 'a statement on this table could not be parsed' : 'changed only under some condition'; continue; } }
      if (!c.node.Broken) await this.statement(c.node, (o) => loc(o ?? c.at), sql, loc);
    }
  }
  async apply(sql: string, loc: (off: number) => Loc, quiet = false): Promise<void> {
    if (this.dialect === 'sqlserver') return this.applyScript(sql, loc);
    const bytes = byteMap(sql);
    let list: { node: Node; base: number }[] = [];
    try { list = ((await pg.parse(sql)).stmts ?? []).map((s) => ({ node: s.stmt, base: 0 })); }
    catch {
      for (const part of await split(sql)) {
        try { for (const s of (await pg.parse(part.text)).stmts ?? []) list.push({ node: s.stmt, base: part.at }); }
        catch (e) {
          const m = /^\s*(?:--[^\n]*\n\s*)*(create\s+(?:unlogged\s+)?table(?:\s+if\s+not\s+exists)?|alter\s+table(?:\s+if\s+exists)?(?:\s+only)?)\s+(?:"?\w+"?\.)?"?(\w+)/i.exec(part.text);
          const at = loc(part.at + (part.text.length - part.text.trimStart().length));
          if (quiet) { const t = m && this.table(m[2].toLowerCase()); if (t) t.open = 'changed by dynamic SQL'; else if (/\b(add|drop|rename)\s+(column\b|%|to\b)/i.test(part.text)) this.unread.push({ at, what: 'dynamic SQL that alters columns' }); continue; }
          if (m) { const t = this.define(m[2].toLowerCase(), at); t.open = 'a statement on this table could not be parsed'; }
          this.notes.push({ at, text: (e as Error).message, kind: 'syntax' });
        }
      }
    }
    for (const { node, base } of list) {
      // Statement offsets are bytes; the parts were parsed on their own.
      const at = (n: number | undefined) => loc(base ? base + byteMap(sql.slice(base)).char(n ?? 0) : bytes.char(n ?? 0));
      try { await this.statement(node, at, sql, loc); }
      catch (e) { this.unread.push({ at: at(0), what: 'dynamic: a statement in an unexpected form' }); this.notes.push({ at: at(0), text: `unexpected statement: ${(e as Error).message}`, kind: 'syntax' }); }
    }
  }
  private define(name: string, at: Loc, view = false): Table {
    let t = this.table(name);
    const k = this.key(name);
    if (!t) { t = { name: this.spell(k), at, columns: new Map(), dropped: new Map(), open: null, view }; this.tables.set(k, t); }
    this.gone.delete(k);
    return t;
  }
  private async statement(n: Node, at: (o?: number) => Loc, sql: string, loc: (o: number) => Loc): Promise<void> {
    if (n.CreateStmt) {
      const c = n.CreateStmt; const existed = this.table(c.relation.relname); const t = this.define(c.relation.relname, at(c.relation.location));
      const ns = /^(dbo|public)$/.test(c.relation.schemaname ?? 'public') ? '' : c.relation.schemaname; t.ns ??= ns;
      // The same name in another schema, or a full dump kept beside the migrations, adds to what is known instead of replacing it.
      const dir = posix.dirname(at(c.relation.location).file); const again = existed && ns === t.ns && posix.dirname(existed.at.file) === dir;
      if (ns === t.ns) (t.dirs ??= new Set()).add(dir);
      if (again && !c.if_not_exists) { t.at = at(c.relation.location); t.columns.clear(); t.dropped.clear(); }
      for (const e of c.tableElts ?? []) {
        if (e.ColumnDef) this.addColumn(t, e.ColumnDef, at);
        if (e.TableLikeClause) { const src = this.table(e.TableLikeClause.relation.relname); if (src) for (const [k, v] of src.columns) t.columns.set(k, v); else t.open = 'copies a table that was not found'; }
        if (e.Constraint?.contype === 'CONSTR_FOREIGN') this.fks.push({ from: t.name, to: e.Constraint.pktable.relname, at: at(e.Constraint.location) });
      }
      for (const p of c.inhRelations ?? []) { const src = this.table(p.RangeVar.relname); if (src) for (const [k, v] of src.columns) t.columns.set(k, v); else t.open = 'inherits from a table that was not found'; }
      if (c.ofTypename) t.open = 'typed table';
    } else if (n.AlterTableStmt) {
      const a = n.AlterTableStmt; const t = this.define(a.relation.relname, at(a.relation.location)); if (!t.columns.size && !t.view) t.open ??= 'altered, but its CREATE TABLE was not found';
      for (const { AlterTableCmd: cmd } of a.cmds ?? []) {
        if (cmd?.subtype === 'AT_AddColumn') this.addColumn(t, cmd.def.ColumnDef, at);
        else if (cmd?.subtype === 'AT_DropColumn') {
          const had = t.columns.get(cmd.name); const where = at(a.relation.location);
          t.columns.delete(cmd.name); if (had) t.dropped.set(cmd.name, { at: where, sure: posix.dirname(had.at.file) === posix.dirname(where.file) });
        } else if (cmd?.def?.Constraint?.contype === 'CONSTR_FOREIGN') this.fks.push({ from: t.name, to: cmd.def.Constraint.pktable.relname, at: at(cmd.def.Constraint.location) });
        else if (cmd?.subtype === 'AT_AddInherit') t.open = 'inherits columns';
      }
    } else if (n.RenameStmt) {
      const r = n.RenameStmt; const t = r.relation && this.table(r.relation.relname); if (!t) return;
      const where = at(r.relation.location); const sure = posix.dirname(t.at.file) === posix.dirname(where.file);
      if (r.renameType === 'OBJECT_COLUMN') { const c = t.columns.get(r.subname); t.columns.delete(r.subname); t.columns.set(r.newname, { name: this.spell(r.newname), at: where, type: c?.type ?? '' }); t.dropped.set(r.subname, { at: where, sure, to: this.spell(r.newname) }); t.dropped.delete(r.newname); }
      else if (r.renameType === 'OBJECT_TABLE' || r.renameType === 'OBJECT_VIEW') { this.tables.delete(r.relation.relname); this.gone.set(r.relation.relname, { at: where, sure, to: this.spell(r.newname) }); t.name = this.spell(r.newname); this.tables.set(r.newname, t); }
    } else if (n.DropStmt && /^OBJECT_(TABLE|VIEW|MATVIEW)$/.test(n.DropStmt.removeType)) {
      for (const o of n.DropStmt.objects) { const name = str(o.List.items.at(-1)); const t = this.table(name); if (t) { this.tables.delete(name); this.gone.set(name, { at: at(0), sure: posix.dirname(t.at.file) === posix.dirname(at(0).file) }); } }
    } else if (n.ViewStmt || n.CreateTableAsStmt) {
      const rel = n.ViewStmt?.view ?? n.CreateTableAsStmt.into.rel; const q = n.ViewStmt ? n.ViewStmt.query : n.CreateTableAsStmt.query; const names = n.ViewStmt ? n.ViewStmt.aliases : n.CreateTableAsStmt.into.colNames;
      const t = this.define(rel.relname, at(rel.location), true); t.view = true; t.columns.clear();
      const cols = names?.length ? names.map(str) : new Reader(this).shape(q?.SelectStmt);
      if (!cols) t.open = 'its columns come from a query with *'; else for (const c of cols) t.columns.set(c, { name: this.spell(c), at: at(rel.location), type: '' });
    } else if (n.DoStmt || n.CreateFunctionStmt) {
      // PL/pgSQL bodies may change tables too. Pull those statements out rather than ignore them.
      const args = (n.DoStmt?.args ?? n.CreateFunctionStmt.options ?? []) as Node[]; const as = args.find((a) => a.DefElem?.defname === 'as')?.DefElem.arg;
      const body: string = str(as) || str(as?.List?.items?.[0]);
      for (const m of body.matchAll(/\b(create\s+(temp(orary)?\s+|unlogged\s+)?table|alter\s+table)\b[^;]*;/gi)) {
        const off = sql.indexOf(m[0]);
        if (/\bdrop\s+column|\brename\b/i.test(m[0])) { const name = /alter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?(?:\w+\.)?"?(\w+)/i.exec(m[0])?.[1]; const t = name && this.table(name.toLowerCase()); if (t) t.open = 'changed conditionally inside a DO block'; continue; }
        if (/\bexecute\b[^;]*$/i.test(body.slice(0, m.index).split(';').at(-1)!) && !/\b(add|drop)\s+column|\brename\b|create\b/i.test(m[0])) continue;
        await this.apply(m[0], () => loc(Math.max(0, off)), true);
      }
    }
  }
  private addColumn(t: Table, d: Node, at: (o?: number) => Loc): void {
    const dirs = t.columns.get(d.colname)?.dirs ?? new Set<string>(); dirs.add(posix.dirname(at(d.location).file));
    if (!t.columns.has(d.colname)) t.columns.set(d.colname, { name: this.spell(d.colname), at: at(d.location), type: str(d.typeName?.names?.at(-1)), dirs });
    t.dropped.delete(d.colname);
    for (const { Constraint: c } of d.constraints ?? []) if (c?.contype === 'CONSTR_FOREIGN') this.fks.push({ from: t.name, to: c.pktable.relname, at: at(c.location) });
  }

  /** Entity Framework keeps the current schema in a generated snapshot. */
  addSnapshot(src: Source): void {
    for (const e of src.root.all('invocation_expression')) {
      const f = e.f('function'); if (f?.type !== 'member_access_expression' || f.f('name')!.text !== 'Entity') continue;
      const args = e.f('arguments')?.kids ?? []; const lambda = args.at(-1)?.kids[0]; if (lambda?.type !== 'lambda_expression') continue;
      const entity = args[0].text.replace(/^"|"$/g, '').split('.').at(-1)!; let table = entity; const cols: { name: string; at: Loc }[] = [];
      for (const s of lambda.f('body')?.kids ?? []) {
        const t = s.text; const at = { file: src.path, line: s.line };
        const tt = /^\w+\.ToTable\(\s*"([^"]+)"/.exec(t); if (tt) table = tt[1];
        const p = /^\w+\.Property(?:<[^(]*>)?\(\s*"([^"]+)"/.exec(t); if (p) cols.push({ name: /\.HasColumnName\(\s*"([^"]+)"/.exec(t)?.[1] ?? p[1], at });
        const o = /^\w+\.(OwnsOne|OwnsMany|ComplexProperty)\(/.exec(t); if (o) cols.push({ name: '*', at });
      }
      this.entities.set(entity, table); if (!cols.length) continue;
      const t = this.define(table, { file: src.path, line: e.line });
      for (const c of cols) if (c.name === '*') t.open = 'has owned types'; else t.columns.set(this.key(c.name), { ...c, type: '' });
    }
  }
  /** Entity class name to table name. */
  entities = new Map<string, string>();
}

/** The table a conditional statement may or may not have changed. Adding something is taken at its word. */
function touched(c: Change): string | null {
  const a = c.node.AlterTableStmt;
  if (a) return a.cmds.some((x: Node) => x.AlterTableCmd.subtype === 'AT_DropColumn') ? a.relation.relname : null;
  return c.node.RenameStmt?.relation.relname ?? (c.node.DropStmt ? str(c.node.DropStmt.objects[0].List.items[0]) : null);
}
/** `:name`, `:'name'` and `:"name"` are filled in by psql. Quoted text is left alone. */
function psqlVariables(sql: string): string {
  let out = '', from = 0;
  for (const [a, b] of plainRuns(sql)) {
    out += sql.slice(from, a) + sql.slice(a, b).replace(/(^|[^:\w\]]):([A-Za-z_]\w*)/g, '$1 $2').replace(/(^|[^:\w]):$/, '$1 ');
    from = b;
  }
  return out + sql.slice(from);
}
/** Stretches of a script outside quotes and comments. */
function plainRuns(sql: string): [number, number][] {
  const out: [number, number][] = []; let from = 0, i = 0;
  const skip = (to: number) => { if (i > from) out.push([from, i]); i = Math.min(to, sql.length); from = i; };
  while (i < sql.length) {
    const c = sql[i];
    if (c === "'" || c === '"') { let j = i + 1; const e = c === "'" && /(^|\W)[eE]$/.test(sql.slice(Math.max(0, i - 2), i)); while (j < sql.length && sql[j] !== c) j += e && sql[j] === '\\' ? 2 : 1; skip(j + 1); }
    else if (sql.startsWith('--', i)) { const e = sql.indexOf('\n', i); skip(e < 0 ? sql.length : e); }
    else if (sql.startsWith('/*', i)) { const e = sql.indexOf('*/', i); skip(e < 0 ? sql.length : e + 2); }
    else if (c === '$') { const tag = /^\$\w*\$/.exec(sql.slice(i, i + 64))?.[0]; if (tag) { const e = sql.indexOf(tag, i + tag.length); skip(e < 0 ? sql.length : e + tag.length); } else i++; }
    else i++;
  }
  if (i > from) out.push([from, i]);
  return out;
}
/** Splits a script the parser rejected as a whole, so that one odd statement does not hide the others. */
async function split(sql: string): Promise<{ text: string; at: number }[]> {
  const out: { text: string; at: number }[] = []; let from = 0;
  const push = (to: number) => { const text = sql.slice(from, to); if (text.trim()) out.push({ text, at: from }); from = to + 1; };
  for (const [a, b] of plainRuns(sql)) for (let i = a; i < b; i++) if (sql[i] === ';') push(i);
  push(sql.length);
  return out;
}
/** The parser reports UTF-8 byte offsets; everything else here counts UTF-16 units. */
function byteMap(s: string): { char(b: number): number } {
  if (!/[^\x00-\x7f]/.test(s)) return { char: (b) => b };
  const map: number[] = [];
  for (let i = 0; i < s.length;) { const cp = s.codePointAt(i)!; const w = cp > 0xffff ? 2 : 1; const n = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4; for (let k = 0; k < n; k++) map.push(i); i += w; }
  return { char: (b) => map[b] ?? s.length };
}

// ------------------------------------------------------------------ queries

export interface Issue { kind: 'table' | 'column' | 'values'; name: string; table?: string; candidates: string[]; off: number; dropped?: Gone; count?: number }
interface Rel { alias: string; cols: Set<string> | null; table: Table | null }
type Scope = { rels: Rel[]; names?: Set<string> };
const HOLE = '__c2d_hole';

/** Walks one statement with PostgreSQL's own scoping rules and records what it touches. */
export class Reader {
  schema: Schema; reads = new Set<string>(); writes = new Set<string>(); issues: Issue[] = []; unsure = 0; checked = 0;
  constructor(schema: Schema) { this.schema = schema; }

  private rel(rv: Node, ctes: Map<string, string[] | null>, write = false): Rel {
    const name: string = rv.relname; const alias = rv.alias?.aliasname ?? name;
    if (rv.open) return { alias, cols: null, table: null };
    if (name.includes(HOLE) || alias.includes(HOLE)) { this.unsure++; return { alias, cols: null, table: null }; }
    if (!rv.schemaname && ctes.has(name)) { const c = ctes.get(name)!; return { alias, cols: c ? new Set(c) : null, table: null }; }
    if (/^(pg_catalog|information_schema)$/.test(rv.schemaname ?? '') || /^pg_/.test(name)) return { alias, cols: null, table: null };
    const t = this.schema.tables.get(name);
    if (!t) {
      const gone = this.schema.gone.get(name);
      if ((gone && !gone.sure) || (!gone && this.schema.unread.length)) this.unsure++;
      else this.issues.push({ kind: 'table', name: this.schema.spell(name), candidates: near(name, [...this.schema.tables.keys()]).map((k) => this.schema.spell(k)), off: rv.location ?? 0, ...(gone ? { dropped: gone } : {}) });
      return { alias, cols: null, table: null };
    }
    (write ? this.writes : this.reads).add(t.name); this.checked++;
    if (rv.alias?.colnames?.length) return { alias, cols: null, table: t };
    return { alias, cols: t.open ? null : new Set(t.columns.keys()), table: t };
  }
  private from(items: Node[], ctes: Map<string, string[] | null>, outer: Scope[]): Rel[] {
    const out: Rel[] = [];
    const visit = (n: Node): void => {
      if (n.RangeVar) out.push(this.rel(n.RangeVar, ctes));
      else if (n.JoinExpr) {
        const j = n.JoinExpr; visit(j.larg); visit(j.rarg);
        if (j.alias) out.push({ alias: j.alias.aliasname, cols: null, table: null });
      } else if (n.RangeSubselect) {
        const s = n.RangeSubselect; const cols = this.select(s.subquery.SelectStmt, ctes, s.lateral ? [{ rels: out }, ...outer] : outer);
        out.push({ alias: s.alias?.aliasname ?? '', cols: s.alias?.colnames?.length ? new Set(s.alias.colnames.map(str)) : cols && new Set(cols), table: null });
      } else if (n.RangeFunction) {
        const f = n.RangeFunction; const names = (f.coldeflist ?? []).map((c: Node) => c.ColumnDef.colname).concat((f.alias?.colnames ?? []).map(str));
        out.push({ alias: f.alias?.aliasname ?? '', cols: names.length && !f.ordinality ? new Set(names) : null, table: null });
      } else out.push({ alias: '', cols: null, table: null });
    };
    for (const i of items) visit(i);
    const scope = [{ rels: out }, ...outer];
    const joins = (n: Node): void => { if (n.JoinExpr) { joins(n.JoinExpr.larg); joins(n.JoinExpr.rarg); this.expr(n.JoinExpr.quals, ctes, scope); } else if (n.RangeFunction) this.expr(n.RangeFunction.functions, ctes, scope); };
    for (const i of items) joins(i);
    return out;
  }
  private withs(w: Node | undefined, ctes: Map<string, string[] | null>, outer: Scope[]): Map<string, string[] | null> {
    if (!w) return ctes;
    const next = new Map(ctes);
    for (const { CommonTableExpr: c } of w.ctes) {
      const named = c.aliascolnames?.map(str) ?? null;
      if (w.recursive) next.set(c.ctename, named);
      const cols = c.ctequery.SelectStmt ? this.select(c.ctequery.SelectStmt, next, outer) : this.write(c.ctequery, next, outer);
      next.set(c.ctename, named ?? (c.search_clause || c.cycle_clause ? null : cols));
    }
    return next;
  }
  /** Column names a query produces, or null when `*` hides them. */
  select(s: Node, ctes: Map<string, string[] | null> = new Map(), outer: Scope[] = []): string[] | null {
    ctes = this.withs(s.withClause, ctes, outer);
    if (s.op && s.op !== 'SETOP_NONE') {
      const l = this.select(s.larg, ctes, outer); this.select(s.rarg, ctes, outer);
      return l;
    }
    if (s.valuesLists) { this.expr(s.valuesLists, ctes, outer); return s.valuesLists[0].List.items.map((_: Node, i: number) => `column${i + 1}`); }
    const rels = this.from(s.fromClause ?? [], ctes, outer); const scope: Scope[] = [{ rels }, ...outer];
    const cols: string[] = []; let star = false; let dynamic = false;
    for (const { ResTarget: r } of s.targetList ?? []) {
      this.expr(r.val, ctes, scope);
      const f = r.val?.ColumnRef?.fields;
      if (r.name) cols.push(r.name);
      else if (f?.at(-1)?.A_Star) {
        const over = f.length > 1 ? rels.filter((x) => x.alias === str(f.at(-2))) : rels;
        if (over.length && over.every((x) => x.cols)) for (const x of over) cols.push(...x.cols!); else star = true;
      } else if (f) cols.push(str(f.at(-1)));
      else { cols.push(outName(r.val)); if (r.val?.ParamRef) dynamic = true; }
    }
    for (const k of ['whereClause', 'havingClause', 'limitCount', 'limitOffset', 'windowClause', 'distinctClause']) this.expr(s[k], ctes, scope);
    const named: Scope[] = [{ rels: star || dynamic ? [{ alias: '', cols: null, table: null }] : [], names: new Set(cols) }, ...scope];
    this.expr(s.sortClause, ctes, named); this.expr(s.groupClause, ctes, named);
    return star ? null : cols;
  }
  shape(s: Node | undefined): string[] | null { return s ? new Reader(this.schema).select(s) : null; }

  private write(n: Node, ctes: Map<string, string[] | null>, outer: Scope[] = []): string[] | null {
    const s = n.InsertStmt ?? n.UpdateStmt ?? n.DeleteStmt ?? n.MergeStmt; if (!s) { this.unsure++; return null; }
    ctes = this.withs(s.withClause, ctes, outer);
    const me = this.rel(s.relation, s.viaCte ? ctes : new Map(), true); const scope: Scope[] = [{ rels: [me] }, ...outer];
    const target = (list: Node[] | undefined) => { for (const { ResTarget: r } of list ?? []) { if (r.name) this.column([{ rels: [me] }], [r.name], r.location, true); this.expr(r.val, ctes, scope); } };
    if (n.InsertStmt) {
      target(s.cols);
      if (s.selectStmt) {
        const q = s.selectStmt.SelectStmt; this.select(q, ctes, outer);
        const width = s.cols?.length ?? (me.table && !me.table.open ? me.table.columns.size : null);
        for (const { List: l } of q.valuesLists ?? []) if (width !== null && l.items.length > width) { this.issues.push({ kind: 'values', name: me.table?.name ?? s.relation.relname, table: me.table?.name, candidates: [String(width)], count: l.items.length, off: s.relation.location ?? 0 }); break; }
      }
      const c = s.onConflictClause;
      if (c) {
        for (const { IndexElem: i } of c.infer?.indexElems ?? []) if (i.name) this.column([{ rels: [me] }], [i.name], c.infer.location ?? c.location, true); else this.expr(i.expr, ctes, scope);
        const both: Scope[] = [{ rels: [me, { alias: 'excluded', cols: me.cols, table: me.table }] }];
        for (const { ResTarget: r } of c.targetList ?? []) { this.column([{ rels: [me] }], [r.name], r.location, true); this.expr(r.val, ctes, both); }
        this.expr(c.whereClause, ctes, both); this.expr(c.infer?.whereClause, ctes, scope);
      }
    } else {
      const items = s.fromClause ?? s.usingClause ?? (s.sourceRelation ? [s.sourceRelation] : []);
      const more = this.from(items, ctes, [{ rels: [me] }, ...outer]); scope[0] = { rels: [me, ...more] };
      target(s.targetList); this.expr(s.whereClause, ctes, scope); this.expr(s.joinCondition, ctes, scope);
      for (const { MergeWhenClause: w } of s.mergeWhenClauses ?? []) { this.expr(w.condition, ctes, scope); if (w.commandType === 'CMD_UPDATE' || w.commandType === 'CMD_INSERT') target(w.targetList); this.expr(w.values, ctes, scope); }
    }
    const ret = s.returningClause?.exprs ?? s.returningList ?? []; const rs: Scope[] = [{ rels: [...scope[0].rels, { alias: 'old', cols: me.cols, table: me.table }, { alias: 'new', cols: me.cols, table: me.table }] }, ...outer];
    let star = false; const cols: string[] = [];
    for (const { ResTarget: r } of ret) { this.expr(r.val, ctes, rs); const f = r.val?.ColumnRef?.fields; if (f?.at(-1)?.A_Star) star = true; else cols.push(r.name ?? (f ? str(f.at(-1)) : outName(r.val))); }
    return star ? null : cols;
  }
  statement(n: Node): void { if (n.SelectStmt) this.select(n.SelectStmt); else this.write(n, new Map()); }

  private expr(n: any, ctes: Map<string, string[] | null>, scope: Scope[]): void {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { for (const x of n) this.expr(x, ctes, scope); return; }
    if (n.ColumnRef) { const f = n.ColumnRef.fields; if (!f.at(-1).A_Star) this.column(scope, f.map(str), n.ColumnRef.location); return; }
    if (n.SelectStmt) { this.select(n.SelectStmt, ctes, scope); return; }
    for (const k of Object.keys(n)) if (k !== 'typeName' && k !== 'location') this.expr(n[k], ctes, scope);
  }
  private column(scope: Scope[], path: string[], off: number, target = false): void {
    if (path.some((p) => p.includes(HOLE))) { this.unsure++; return; }
    const name = path.at(-1)!; const owner = path.length > 1 ? path.at(-2)! : null; this.checked++;
    if (owner) {
      const rel = scope.flatMap((s) => s.rels).find((r) => r.alias === owner);
      if (!rel || !rel.cols) { if (!scope[0].rels.some((r) => r.cols?.has(owner))) this.unsure++; return; }
      if (rel.cols.has(name) || SYSTEM.has(name)) { this.disputed(rel, name); return; }
      this.miss(name, [rel], off); return;
    }
    let open = false;
    for (const s of scope) {
      if (s.names?.has(name)) return;
      for (const r of s.rels) { if (r.alias === name && !target && this.schema.dialect === 'postgres') return; if (!r.cols) open = true; else if (r.cols.has(name) || SYSTEM.has(name)) { this.disputed(r, name); return; } }
    }
    if (open) { this.unsure++; return; }
    this.miss(name, scope.flatMap((s) => s.rels), off);
  }
  /** Migrations and a dump beside them may disagree about a column. Then nobody can say whether it exists. */
  private disputed(r: Rel, name: string): void {
    const t = r.table; const c = t?.columns.get(name); if (c?.dirs && t!.dirs && t!.dirs.size > 1 && ![...t!.dirs].every((d) => c.dirs!.has(d))) this.unsure++;
  }
  private miss(name: string, rels: Rel[], off: number): void {
    const tables = [...new Set(rels.map((r) => r.table).filter((t): t is Table => !!t))];
    const drop = tables.map((t) => t.dropped.get(name)).find(Boolean);
    if ((drop && !drop.sure) || this.schema.unread.some((u) => u.what.startsWith('dynamic'))) { this.unsure++; return; }
    this.issues.push({ kind: 'column', name: this.schema.spell(name), ...(tables.length === 1 ? { table: tables[0].name } : {}), candidates: near(name, rels.flatMap((r) => [...(r.cols ?? [])])).map((k) => this.schema.spell(k)), off, ...(drop ? { dropped: drop } : {}) });
  }
}
function outName(v: Node | undefined): string {
  if (!v) return '?column?';
  if (v.FuncCall) return str(v.FuncCall.funcname.at(-1));
  if (v.TypeCast) { const n = outName(v.TypeCast.arg); return n === '?column?' ? str(v.TypeCast.typeName.names.at(-1)) : n; }
  if (v.ColumnRef) return str(v.ColumnRef.fields.at(-1));
  if (v.CoalesceExpr) return 'coalesce';
  if (v.CaseExpr) return 'case';
  if (v.SubLink?.subLinkType === 'EXISTS_SUBLINK') return 'exists';
  if (v.SubLink?.subLinkType === 'EXPR_SUBLINK') { const t = v.SubLink.subselect.SelectStmt.targetList?.[0]?.ResTarget; return t?.name ?? outName(t?.val); }
  return '?column?';
}
export function near(name: string, all: string[]): string[] {
  const d = (a: string, b: string) => { const p = Array.from({ length: b.length + 1 }, (_, i) => i); for (let i = 1; i <= a.length; i++) { let l = p[0]; p[0] = i; for (let j = 1; j <= b.length; j++) { const t = p[j]; p[j] = Math.min(p[j] + 1, p[j - 1] + 1, l + (a[i - 1] === b[j - 1] ? 0 : 1)); l = t; } } return p[b.length]; };
  return [...new Set(all)].map((x) => ({ x, s: d(name, x) / Math.max(name.length, x.length) - (x.includes(name) || name.includes(x) ? 0.3 : 0) })).filter((o) => o.s < 0.42).sort((a, b) => a.s - b.s || a.x.localeCompare(b.x)).slice(0, 2).map((o) => o.x);
}

// ------------------------------------------------------------------ SQL written inside code

export const SQL_START = /^[\s;]*(?:--[^\n]*\n\s*|\/\*[\s\S]*?\*\/\s*)*\(?\s*(select|insert\s+(?:into\b|[\w.[\]]+\s*\()|update|delete\s+(?:from|\w+\s+from\s+[\w.[\]]+\s+(?:as\s+)?\w+\s+(?:with|inner|left|join|where|cross))|with|merge\s+(?:into|top|[\w.[\]]+\s+(?:(?:as\s+)?\w+\s+)?(?:using|with\s*\())|create|alter|(?:if|while)\s+(?:not\s+)?(?:exists|object_id|col_length)\s*\(|declare\s+@|set\s+(?:nocount|xact_abort)|begin\s+(?:tran|try))(?<=\(|\b)/i;
export interface Query { at: Loc; node: Syn; sql: string; reads: string[]; writes: string[]; issues: (Issue & { at: Loc })[]; unsure: string | null; ddl: boolean }

/** Turns a string with unknown parts into SQL the parser accepts, remembering where each piece came from. */
function assemble(sym: Sym, as: 'param' | 'name', tsql = false): { sql: string; source(off: number): { src: Source; off: number } | null } {
  const segs: { at: number; len: number; src: Syn | null; off: number }[] = []; let sql = ''; let n = 0; let quote: string | null = null;
  const put = (t: string, src: Syn | null, off: number) => { segs.push({ at: sql.length, len: t.length, src, off }); sql += t; };
  for (const p of sym) {
    // A constant is part of the text where SQL needs a name, and a parameter everywhere else.
    if (!isLit(p) && p.text !== undefined && !quote && /\b(from|join|into|update|table|only)\s+("?\w+"?\.)?"?$/i.test(sql)) { put(p.text, null, 0); continue; }
    if (!isLit(p)) {
      // Glued to a word, an unknown may complete a name as well as start the next clause: then that name is unknown too.
      const glued = as === 'param' && !quote && /[\p{L}_#][\p{L}\p{N}_@#]*$/u.test(sql);
      put(quote ? 'x' : as === 'name' ? `${HOLE}_${++n}` : glued ? `${HOLE}_${++n}${tsql ? ` $${++n}` : ''}` : `$${++n}`, null, 0); continue;
    }
    const t = p.lit; let from = 0; const off = p.off ?? -1; const src = p.at ?? null;
    const swap = (i: number, len: number) => { if (i > from) put(t.slice(from, i), src, off < 0 ? -1 : off + from); put(`$${++n}`, null, 0); from = i + len; };
    for (let i = 0; i < t.length; i++) {
      const c = t[i];
      if (quote) { if (quote === '--' ? c === '\n' : t.startsWith(quote, i)) { i += quote.length - 1; quote = null; } continue; }
      if (c === "'" || c === '"') { quote = c; continue; }
      if (t.startsWith('--', i)) { quote = '--'; i++; continue; }
      if (c === '$') { const tag = /^\$[A-Za-z_]*\$/.exec(t.slice(i, i + 40))?.[0]; if (tag) { quote = tag; i += tag.length - 1; continue; } }
      const rest = t.slice(i, i + 80);
      const m = /^%\(\w+\)s|^%s|^\{\d+\}/.exec(rest) ?? (/[\w:@]/.test(t[i - 1] ?? '') ? null : /^:[A-Za-z_]\w*|^@[A-Za-z_]\w*/.exec(rest)) ?? (c === '?' && /[\s,(=]/.test(t[i - 1] ?? ' ') ? /^\?(?=\s*($|[,);:])|\s+(?:and|or|limit|offset|order|group|returning|is|then|else|end|as|from|where|on)\b)/i.exec(rest) : null);
      // T-SQL variables are read as they are: one may also be a table.
      if (m && !(tsql && c === '@')) { swap(i, m[0].length); i += m[0].length - 1; }
    }
    if (from < t.length) put(t.slice(from), src, off < 0 ? -1 : off + from);
  }
  return { sql, source(o) { const s = [...segs].reverse().find((x) => x.at <= o && x.src); return s?.src ? { src: s.src.src, off: s.off < 0 ? s.src.start : s.off + Math.min(o - s.at, s.len) } : null; } };
}

/** `bound` has every interpolation as an unknown value, the way parameterised queries treat it; `spliced` has constants filled in. */
export async function readQuery(bound: Sym, spliced: Sym, node: Syn, schema: Schema): Promise<Query | null> {
  const at: Loc = { file: node.src.path, line: node.line };
  if (schema.dialect === 'sqlserver') return readTsql(bound, spliced, node, schema, at);
  for (const [sym, as] of [[bound, 'param'], [spliced, 'param'], [spliced, 'name']] as const) {
    const a = assemble(sym, as); let stmts: Node[];
    try { stmts = ((await pg.parse(a.sql)).stmts ?? []).map((s) => s.stmt); } catch { continue; }
    const ddl = stmts.some((s) => s.CreateStmt || s.AlterTableStmt || s.ViewStmt || s.CreateTableAsStmt || s.DropStmt);
    const r = new Reader(schema);
    try { for (const s of stmts) if (s.SelectStmt || s.InsertStmt || s.UpdateStmt || s.DeleteStmt || s.MergeStmt) r.statement(s); }
    catch { return { at, node, sql: a.sql, reads: [...r.reads], writes: [...r.writes], issues: [], unsure: 'this statement has a form the checker does not know', ddl }; }
    const bytes = byteMap(a.sql);
    const issues = r.issues.map((i) => { const s = a.source(bytes.char(i.off)); return { ...i, at: s ? { file: s.src.path, line: lineAt(s.src.lines, s.off) } : at }; });
    return { at, node, sql: a.sql, reads: [...r.reads], writes: [...r.writes], issues, unsure: r.unsure ? 'one of its tables or columns could not be pinned down' : null, ddl };
  }
  return unread(assemble(bound, 'param').sql, node, at);
}
function unread(text: string, node: Syn, at: Loc): Query | null {
  return SQL_START.test(text) && /\b(from|into|set|table|values)\b/i.test(text) ? { at, node, sql: text, reads: [], writes: [], issues: [], unsure: 'this SQL is assembled at run time', ddl: false } : null;
}
function readTsql(bound: Sym, spliced: Sym, node: Syn, schema: Schema, at: Loc): Query | null {
  let best: { a: ReturnType<typeof assemble>; q: ReturnType<typeof parseQuery> } | null = null;
  for (const [sym, as] of [[bound, 'param'], [spliced, 'param'], [spliced, 'name']] as const) {
    const a = assemble(sym, as, true);
    if (/\b(create|alter|into)\b/i.test(a.sql)) { const s = parseScript(a.sql, schema.key); if (s.changes.length) return { at, node, sql: a.sql, reads: [], writes: [], issues: [], unsure: null, ddl: true }; }
    try { const q = parseQuery(a.sql, schema.key); if (q.stmts.length && (!best || !q.spliced)) best = { a, q }; if (!q.spliced) break; }
    catch (e) { if (!(e instanceof Unknown)) throw e; }
  }
  if (!best) return unread(assemble(bound, 'param', true).sql, node, at);
  const { a, q } = best; const r = new Reader(schema); for (const s of q.stmts) r.statement(s);
  const issues = r.issues.map((i) => { const s = a.source(i.off); return { ...i, at: s ? { file: s.src.path, line: lineAt(s.src.lines, s.off) } : at }; });
  return { at, node, sql: a.sql, reads: [...r.reads], writes: [...r.writes], issues, unsure: q.spliced ? 'part of this SQL is added at run time' : r.unsure ? 'one of its tables or columns could not be pinned down' : null, ddl: false };
}
export async function applyCodeDdl(q: Query, schema: Schema): Promise<void> { await schema.apply(q.sql, () => q.at); }
