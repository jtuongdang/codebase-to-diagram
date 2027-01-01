/**
 * Reads Transact-SQL into the same tree shape that libpg-query produces, so that one set of scoping rules checks
 * both databases. Only what decides which tables and columns are used is kept. Anything this reader does not know
 * makes it throw, and the statement is then reported as not certain.
 */
type Node = Record<string, any>;
type Kind = 'id' | 'q' | 'str' | 'num' | 'var' | 'par' | 'op' | 'go' | 'end';
/** `u` is the upper-case word of an unquoted identifier and empty for everything else. */
interface Tok { t: Kind; v: string; u: string; at: number; end: number }

const set = (s: string) => new Set(s.split(/\s+/));
const RESERVED = set(`ADD ALL ALTER AND ANY AS ASC AUTHORIZATION BACKUP BEGIN BETWEEN BREAK BROWSE BULK BY CASCADE CASE CHECK CHECKPOINT CLOSE CLUSTERED COALESCE COLLATE COLUMN COMMIT COMPUTE CONSTRAINT CONTAINS CONTAINSTABLE CONTINUE CONVERT CREATE CROSS CURRENT CURRENT_DATE CURRENT_TIME CURRENT_TIMESTAMP CURRENT_USER CURSOR DATABASE DBCC DEALLOCATE DECLARE DEFAULT DELETE DENY DESC DISTINCT DISTRIBUTED DROP ELSE END ERRLVL ESCAPE EXCEPT EXEC EXECUTE EXISTS EXIT EXTERNAL FETCH FILLFACTOR FOR FOREIGN FREETEXT FREETEXTTABLE FROM FULL FUNCTION GOTO GRANT GROUP HAVING HOLDLOCK IDENTITY IDENTITY_INSERT IDENTITYCOL IF IN INDEX INNER INSERT INTERSECT INTO IS JOIN KEY KILL LEFT LIKE MERGE NOCHECK NONCLUSTERED NOT NULL NULLIF OF OFF OFFSETS ON OPEN OPENDATASOURCE OPENQUERY OPENROWSET OPENXML OPTION OR ORDER OUTER OVER PERCENT PIVOT PLAN PRIMARY PRINT PROC PROCEDURE PUBLIC RAISERROR READTEXT RECONFIGURE REFERENCES REPLICATION RESTORE RESTRICT RETURN REVERT REVOKE RIGHT ROLLBACK ROWCOUNT ROWGUIDCOL SAVE SCHEMA SELECT SESSION_USER SET SETUSER SHUTDOWN SOME STATISTICS SYSTEM_USER TABLE TABLESAMPLE TEXTSIZE THEN TO TOP TRAN TRANSACTION TRIGGER TRUNCATE TRY_CONVERT UNION UNIQUE UNPIVOT UPDATE UPDATETEXT USE USER VALUES VARYING VIEW WAITFOR WHEN WHERE WHILE WITH WITHIN WRITETEXT`);
/** Words that open a statement. Without a semicolon they are also what ends the previous one. */
const STARTS = set('ALTER BEGIN BREAK CLOSE COMMIT CONTINUE CREATE DBCC DEALLOCATE DECLARE DELETE DENY DROP EXEC EXECUTE FETCH GOTO GRANT IF INSERT MERGE OPEN PRINT RAISERROR RESTORE RETURN REVERT REVOKE ROLLBACK SELECT SET THROW TRUNCATE UPDATE USE WAITFOR WHILE WITH');
const FUNCTIONS = set('COALESCE CONVERT NULLIF LEFT RIGHT TRY_CONVERT CONTAINS FREETEXT IDENTITY USER UPDATE');
const NILADIC = set('CURRENT_TIMESTAMP CURRENT_DATE CURRENT_TIME CURRENT_USER SESSION_USER SYSTEM_USER USER');
/** Not reserved, but they follow a table name where an alias could stand. */
const NOT_ALIAS = set('OUTPUT USING OFFSET WINDOW MATCHED');
const DATEPARTS = set('DATEADD DATEDIFF DATEDIFF_BIG DATENAME DATEPART DATETRUNC DATE_BUCKET');
/** Methods of xml, geography and hierarchyid values: what stands before them is a column, not a schema. */
const METHODS = set('VALUE QUERY EXIST NODES MODIFY WRITE TOSTRING GETLEVEL GETANCESTOR GETDESCENDANT ISDESCENDANTOF STASTEXT STDISTANCE STINTERSECTS STCONTAINS STWITHIN STBUFFER STAREA STLENGTH STASBINARY');
const TWO = ['<=', '>=', '<>', '!=', '!<', '!>', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '||', '::'];
const BINARY = new Set(['+', '-', '*', '/', '%', '&', '|', '^', '=', '<', '>', '<=', '>=', '<>', '!=', '!<', '!>', '||']);
const ROWSETS: Record<string, string[]> = { OPENJSON: ['key', 'value', 'type'], STRING_SPLIT: ['value', 'ordinal'], GENERATE_SERIES: ['value'] };

export class Unknown extends Error {}
const S = (sval: string): Node => ({ String: { sval } });

function tokens(sql: string): Tok[] {
  const out: Tok[] = []; let i = 0; const n = sql.length;
  const push = (t: Kind, v: string, at: number, end: number) => { out.push({ t, v, u: t === 'id' ? v.toUpperCase() : '', at, end }); i = end; };
  const quoted = (from: number, close: string): number => { let j = from; for (;;) { j = sql.indexOf(close, j); if (j < 0) throw new Unknown('unterminated quote'); if (sql[j + 1] === close) j += 2; else return j; } };
  const word = /[\p{L}_#](?:[\p{L}\p{N}\p{M}_@#]|\$(?!\d))*/uy; const num = /0x[0-9a-f]*|(\d+(\.\d*)?|\.\d+)(e[+-]?\d+)?/iy; const at = /@{1,2}[\p{L}\p{N}_@#$]+/uy; const par = /\$\d+|\?|:[A-Za-z_]\w*/y; const cmd = /\$\((\w+)\)/y;
  const go = /GO([ \t]+\d+)?[ \t]*(--[^\n]*)?(?=\r?\n|$)/iy;
  const match = (re: RegExp) => { re.lastIndex = i; return re.exec(sql)?.[0]; };
  while (i < n) {
    const c = sql[i];
    if (/\s/.test(c)) { i++; continue; }
    if (sql.startsWith('--', i)) { const e = sql.indexOf('\n', i); i = e < 0 ? n : e; continue; }
    if (sql.startsWith('/*', i)) { let d = 1; i += 2; while (i < n && d) { if (sql.startsWith('/*', i)) { d++; i += 2; } else if (sql.startsWith('*/', i)) { d--; i += 2; } else i++; } continue; }
    if (c === "'" || ((c === 'N' || c === 'n') && sql[i + 1] === "'")) { const s = c === "'" ? i + 1 : i + 2; const e = quoted(s, "'"); push('str', sql.slice(s, e), i, e + 1); continue; }
    if (c === '[') { const e = quoted(i + 1, ']'); push('q', sql.slice(i + 1, e).replace(/\]\]/g, ']'), i, e + 1); continue; }
    if (c === '"') { const e = quoted(i + 1, '"'); push('q', sql.slice(i + 1, e).replace(/""/g, '"'), i, e + 1); continue; }
    if ((c === 'G' || c === 'g') && /(^|\n)[ \t]*$/.test(sql.slice(Math.max(0, i - 40), i))) { const g = match(go); if (g) { push('go', g, i, i + g.length); continue; } }
    let m: string | undefined;
    if ((m = match(word))) { push('id', m, i, i + m.length); continue; }
    if ((m = match(num))) { push('num', m, i, i + m.length); continue; }
    if ((m = match(at))) { push('var', m, i, i + m.length); continue; }
    if ((m = match(par))) { push('par', m, i, i + m.length); continue; }
    // A sqlcmd variable such as $(Schema) is text the deployment fills in.
    if ((m = match(cmd))) { push('q', `__c2d_hole_${m.slice(2, -1)}`, i, i + m.length); continue; }
    if (c === '$' && /\$action\b/iy.test(sql.slice(i, i + 8))) { push('num', '$action', i, i + 7); continue; }
    const two = sql.slice(i, i + 2); if (TWO.includes(two)) { push('op', two, i, i + 2); continue; }
    if (!'()+-*/%&|^~=<>,.;'.includes(c)) throw new Unknown(`unexpected ${c}`);
    push('op', c, i, i + 1);
  }
  out.push({ t: 'end', v: '', u: '', at: n, end: n });
  return out;
}

/** Turns a name into its lookup key. SQL Server compares names without case unless told otherwise. */
export type Keep = (name: string) => string;

class Parser {
  toks: Tok[]; i = 0; sql: string; keep: Keep;
  /** Text of unknown content that was spliced into the statement. */
  spliced = 0;
  constructor(sql: string, keep: Keep, toks = tokens(sql)) { this.sql = sql; this.keep = keep; this.toks = toks; }

  get tok(): Tok { return this.toks[this.i] ?? this.toks.at(-1)!; }
  peek(k = 1): Tok { return this.toks[Math.max(0, Math.min(this.i + k, this.toks.length - 1))]; }
  is(...w: string[]): boolean { const t = this.tok; return t.t === 'id' ? w.includes(t.u) : t.t === 'op' && w.includes(t.v); }
  take(...w: string[]): boolean { if (!this.is(...w)) return false; this.i++; return true; }
  need(...w: string[]): void { if (!this.take(...w)) throw new Unknown(`expected ${w[0]} near "${this.tok.v}"`); }
  /** Jumps over a bracketed group. */
  skip(): void {
    this.need('('); let d = 1;
    while (d) { const t = this.tok; if (t.t === 'end') throw new Unknown('unbalanced brackets'); if (t.t === 'op') { if (t.v === '(') d++; else if (t.v === ')') d--; } this.i++; }
  }
  isName(t = this.tok): boolean { return t.t === 'q' || (t.t === 'id' && !RESERVED.has(t.u)); }
  name(): string { const t = this.tok; if (!this.isName(t)) throw new Unknown(`expected a name near "${t.v}"`); this.i++; return this.keep(t.v); }
  path(): string[] {
    const out = [this.name()];
    while (this.take('.')) { if (this.is('.')) { out.push('dbo'); continue; } const t = this.tok; if (t.t === 'id') { this.i++; out.push(this.keep(t.v)); } else out.push(this.name()); }
    return out;
  }
  splice(): boolean { const had = this.spliced; while (this.tok.t === 'par' && this.tok.v[0] === '$') { this.i++; this.spliced++; } return this.spliced > had; }

  /** A table as it is written. `open` marks what this repository cannot define: temp tables, other databases, system views. */
  relation(p: string[], at: number): Node {
    const ns = p.length > 1 ? p.at(-2)! : undefined; const rel = p.at(-1)!;
    const open = p.length > 2 || rel.startsWith('#') || ns === 'sys' || ns === 'information_schema' || (!ns && /^(inserted|deleted|sys(objects|columns|indexes|types|users|comments))$/.test(rel));
    return { relname: rel, ...(ns ? { schemaname: ns } : {}), location: at, ...(open ? { open } : {}) };
  }

  // -------------------------------------------------------------- expressions

  /** Operators are not ranked: which columns are used does not depend on it. */
  expr(): Node {
    const list: Node[] = [];
    for (;;) {
      while (this.take('NOT', '-', '+', '~')) { /* prefix */ }
      list.push(this.postfix(this.primary()));
      for (;;) {
        if (this.take('COLLATE')) { this.i++; continue; }
        if (this.is('AT') && this.peek().u === 'TIME') { this.i += 3; list.push(this.primary()); continue; }
        if (this.take('IS')) { this.take('NOT'); if (this.take('NULL')) continue; this.need('DISTINCT'); this.need('FROM'); list.push(this.postfix(this.primary())); continue; }
        if (this.is('IN') || (this.is('NOT') && this.peek().u === 'IN')) { this.take('NOT'); this.i++; if (this.tok.t === 'par' || this.tok.t === 'var') this.i++; else list.push(this.group()); continue; }
        if (this.splice()) continue;
        break;
      }
      if (this.is('NOT') && ['LIKE', 'BETWEEN'].includes(this.peek().u)) { this.i += 2; continue; }
      if (this.tok.t === 'op' && BINARY.has(this.tok.v)) { this.i++; continue; }
      if (this.take('AND', 'OR', 'LIKE', 'BETWEEN', 'ESCAPE')) continue;
      return list.length === 1 ? list[0] : { all: list };
    }
  }
  private list(): Node[] { const out = [this.expr()]; while (this.take(',')) out.push(this.expr()); return out; }
  /** A bracketed query, value or row. */
  private group(): Node {
    this.need('(');
    if (this.startsQuery()) { const q = this.query(); this.need(')'); return { SelectStmt: q }; }
    const all = this.list(); this.need(')'); return all.length === 1 ? all[0] : { all };
  }
  private startsQuery(): boolean { let k = 0; while (this.peek(k).t === 'op' && this.peek(k).v === '(') k++; return this.peek(k).u === 'SELECT'; }
  private postfix(n: Node): Node {
    while (this.is('.')) { this.i++; this.i++; if (this.is('(')) n = { all: [n, ...this.args()] }; }
    return n;
  }
  private args(): Node[] {
    this.need('('); if (this.take(')')) return [];
    this.take('DISTINCT', 'ALL'); const out: Node[] = [];
    do { if (this.take('*')) continue; if (this.take('DEFAULT')) continue; out.push(this.expr()); if (this.take('FROM', 'USING', 'AS')) out.push(this.expr()); } while (this.take(','));
    this.need(')'); return out;
  }
  private type(): void {
    if (this.tok.t !== 'id' && this.tok.t !== 'q') throw new Unknown('expected a type'); this.i++;
    while (this.take('.')) this.i++;
    this.take('PRECISION', 'VARYING'); if (this.is('(')) this.skip();
  }
  private primary(): Node {
    const t = this.tok;
    if (t.t === 'str' || t.t === 'num' || t.t === 'var' || t.t === 'par') { this.i++; return {}; }
    if (this.is('(')) return this.group();
    if (t.t === 'q' || (t.t === 'id' && !RESERVED.has(t.u))) {
      const call = t.u && this.peek().v === '(' && this.peek().t === 'op';
      if (call && (t.u === 'CAST' || t.u === 'TRY_CAST' || t.u === 'PARSE' || t.u === 'TRY_PARSE')) { this.i += 2; const x = this.expr(); this.need('AS'); this.type(); if (this.take('USING')) this.expr(); this.need(')'); return { all: [x] }; }
      if (call && DATEPARTS.has(t.u)) { this.i += 2; this.i++; const out: Node[] = []; while (this.take(',')) out.push(this.expr()); this.need(')'); return { all: out }; }
      if (t.u === 'NEXT' && this.peek().u === 'VALUE') { this.i += 2; this.need('FOR'); this.path(); return {}; }
      const p = this.path0();
      if (p.star) return { ColumnRef: { fields: [...p.names.map(S), { A_Star: {} }], location: t.at } };
      if (this.is('(')) {
        const args = this.args(); const own = p.names.length > 1 && METHODS.has(p.names.at(-1)!.toUpperCase());
        return this.tail({ all: [...args, ...(own ? [{ ColumnRef: { fields: p.names.slice(0, -1).map(S), location: t.at } }] : [])] });
      }
      return { ColumnRef: { fields: p.names.map(S), location: t.at } };
    }
    if (this.take('CASE')) {
      const all: Node[] = []; if (!this.is('WHEN')) all.push(this.expr());
      while (this.take('WHEN')) { all.push(this.expr()); this.need('THEN'); all.push(this.expr()); }
      if (this.take('ELSE')) all.push(this.expr()); this.need('END'); return { all };
    }
    if (this.take('EXISTS', 'ALL', 'ANY', 'SOME')) return { all: [this.group()] };
    if (this.take('NULL', 'DEFAULT')) return {};
    if (this.is('CONVERT', 'TRY_CONVERT')) { this.i++; this.need('('); this.type(); const all: Node[] = []; while (this.take(',')) all.push(this.expr()); this.need(')'); return { all }; }
    if (t.t === 'id' && FUNCTIONS.has(t.u) && this.peek().v === '(') { this.i++; return this.tail({ all: this.args() }); }
    if (t.t === 'id' && NILADIC.has(t.u)) { this.i++; return {}; }
    throw new Unknown(`unexpected "${t.v}"`);
  }
  private path0(): { names: string[]; star: boolean } {
    const names = [this.name()];
    while (this.is('.')) { this.i++; if (this.take('*')) return { names, star: true }; const t = this.tok; if (t.t === 'op' && t.v === '.') { names.push('dbo'); continue; } if (t.t !== 'id' && t.t !== 'q') throw new Unknown('expected a name'); this.i++; names.push(this.keep(t.v)); }
    return { names, star: false };
  }
  /** What may follow the closing bracket of a function. */
  private tail(n: Node): Node {
    const all = [n];
    if (this.take('WITHIN')) { this.need('GROUP'); this.need('('); all.push(...this.order()); this.need(')'); }
    if (this.is('IGNORE', 'RESPECT') && this.peek().u === 'NULLS') this.i += 2;
    if (this.take('OVER')) {
      if (this.take('(')) {
        if (this.take('PARTITION')) { this.need('BY'); all.push(...this.list()); }
        if (this.is('ORDER')) all.push(...this.order());
        while (!this.is(')')) { if (this.tok.t === 'end') throw new Unknown('unbalanced brackets'); this.i++; }
        this.need(')');
      } else this.name();
    }
    return { all };
  }
  private order(): Node[] { this.need('ORDER'); this.need('BY'); const out: Node[] = []; do { out.push(this.expr()); this.take('ASC', 'DESC'); } while (this.take(',')); return out; }

  // -------------------------------------------------------------- queries

  query(): Node {
    let left = this.term();
    while (this.is('UNION', 'EXCEPT', 'INTERSECT')) { this.i++; this.take('ALL'); left = { op: 'SETOP', larg: left, rarg: this.term() }; }
    if (this.is('ORDER')) { const by = this.order(); if (!left.op) left.sortClause = by; }
    if (this.take('OFFSET')) { left.limitOffset = this.expr(); this.need('ROWS', 'ROW'); if (this.take('FETCH')) { this.need('NEXT', 'FIRST'); left.limitCount = this.expr(); this.need('ROWS', 'ROW'); this.need('ONLY'); } }
    if (this.take('FOR')) {
      if (this.take('BROWSE')) { /* no effect on names */ } else { this.need('XML', 'JSON'); left.packed = true; this.i++; while (this.tok.t !== 'end' && !this.is(')', ';', 'OPTION', 'END') && !(this.tok.t === 'id' && STARTS.has(this.tok.u))) { if (this.is('(')) this.skip(); else this.i++; } }
    }
    if (this.take('OPTION')) this.skip();
    return left;
  }
  private term(): Node {
    if (this.take('(')) { const q = this.query(); this.need(')'); return q; }
    if (this.take('VALUES')) return { valuesLists: this.rows() };
    this.need('SELECT'); this.take('ALL', 'DISTINCT'); const s: Node = {};
    if (this.take('TOP')) { if (this.is('(')) s.limitCount = this.group(); else this.i++; this.take('PERCENT'); if (this.is('WITH') && this.peek().u === 'TIES') this.i += 2; }
    s.targetList = []; do s.targetList.push({ ResTarget: this.item() }); while (this.take(','));
    if (this.splice()) s.targetList.push({ ResTarget: { val: { ColumnRef: { fields: [{ A_Star: {} }], location: this.tok.at } } } });
    if (this.take('INTO')) { const at = this.tok.at; s.into = this.relation(this.path(), at); }
    if (this.take('FROM')) s.fromClause = this.from();
    if (this.take('WHERE')) s.whereClause = this.expr();
    if (this.take('GROUP')) { this.need('BY'); this.take('ALL'); s.groupClause = this.grouping(); if (this.is('WITH') && ['ROLLUP', 'CUBE'].includes(this.peek().u)) this.i += 2; }
    if (this.take('HAVING')) s.havingClause = this.expr();
    return s;
  }
  private grouping(): Node[] {
    const out: Node[] = [];
    do {
      if (this.is('GROUPING') && this.peek().u === 'SETS') { this.i += 2; this.need('('); out.push(...this.grouping()); this.need(')'); }
      else if (this.is('(') && this.peek().v === ')') this.i += 2;
      else out.push(this.expr());
    } while (this.take(','));
    return out;
  }
  rows(): Node[] { const out: Node[] = []; do { this.need('('); const items = this.list(); this.need(')'); out.push({ List: { items } }); } while (this.take(',')); return out; }
  private item(): Node {
    const t = this.tok; const next = this.peek();
    if (this.take('*')) return { val: { ColumnRef: { fields: [{ A_Star: {} }], location: t.at } } };
    if (t.t === 'var' && next.t === 'op' && /^[-+*/%&|^]?=$/.test(next.v)) { this.i += 2; return { val: { all: [this.expr()] } }; }
    if ((this.isName(t) || t.t === 'str') && next.t === 'op' && next.v === '=') { this.i += 2; return { name: this.keep(t.v), val: this.expr() }; }
    const val = this.expr(); const a = this.tok;
    if (this.take('AS')) { const b = this.tok; if (b.t !== 'id' && b.t !== 'q' && b.t !== 'str') throw new Unknown('expected an alias'); this.i++; return { name: this.keep(b.v), val }; }
    if (this.isName(a) || a.t === 'str') { this.i++; return { name: this.keep(a.v), val }; }
    return { val };
  }
  private alias(): string | null {
    if (this.take('AS')) return this.name();
    return this.isName() && !NOT_ALIAS.has(this.tok.u) ? this.name() : null;
  }
  private columns(): Node[] | undefined {
    if (!this.is('(')) return undefined;
    this.i++; const out = [S(this.name())]; while (this.take(',')) out.push(S(this.name())); this.need(')'); return out;
  }
  private hints(): void {
    if (this.is('WITH') && this.peek().v === '(') { this.i++; this.skip(); } else if (this.is('(')) this.skip();
  }
  from(): Node[] {
    const out: Node[] = []; const before = this.spliced;
    do out.push(this.joined(out)); while (this.take(','));
    // A spliced piece after the tables may well be another join.
    this.splice(); if (this.spliced > before) out.push({ RangeVar: { relname: '', open: true } });
    return out;
  }
  private joined(extra: Node[]): Node {
    let left = this.source(extra);
    for (;;) {
      if (this.is('CROSS', 'OUTER') && ['JOIN', 'APPLY'].includes(this.peek().u)) { this.i++; const lateral = this.tok.u === 'APPLY'; this.i++; const right = this.source(extra); if (lateral && right.RangeSubselect) right.RangeSubselect.lateral = true; left = { JoinExpr: { larg: left, rarg: right } }; continue; }
      const at = this.i; this.take('INNER') || (this.take('LEFT', 'RIGHT', 'FULL') && this.take('OUTER')); this.take('LOOP', 'HASH', 'MERGE', 'REMOTE');
      if (!this.take('JOIN')) { this.i = at; return left; }
      const right = this.joinedRight(extra); this.need('ON'); left = { JoinExpr: { larg: left, rarg: right, quals: this.expr() } };
    }
  }
  /** `a JOIN b JOIN c ON … ON …` nests to the right. */
  private joinedRight(extra: Node[]): Node {
    const right = this.source(extra);
    if (!this.is('INNER', 'LEFT', 'RIGHT', 'FULL', 'JOIN')) return right;
    const at = this.i; this.take('INNER') || (this.take('LEFT', 'RIGHT', 'FULL') && this.take('OUTER')); if (!this.take('JOIN')) { this.i = at; return right; }
    const inner = this.joinedRight(extra); this.need('ON'); return { JoinExpr: { larg: right, rarg: inner, quals: this.expr() } };
  }
  private source(extra: Node[]): Node {
    const t = this.tok; let n: Node;
    if (this.is('(')) {
      if (this.startsQuery() || this.peek().u === 'VALUES') {
        this.i++; const q = this.query(); this.need(')'); const aliasname = this.alias() ?? ''; const colnames = this.columns();
        n = q.packed ? { RangeFunction: { functions: [{ SelectStmt: q }], alias: { aliasname, colnames } } } : { RangeSubselect: { subquery: { SelectStmt: q }, alias: { aliasname, colnames } } };
      } else { this.i++; n = this.joined(extra); this.need(')'); return n; }
    } else if (t.t === 'var') {
      this.i++; if (this.postfixNodes()) return this.rowset([], t.at, []);
      const a = this.alias(); this.hints(); n = { RangeVar: { relname: this.keep(t.v), open: true, location: t.at, ...(a ? { alias: { aliasname: a } } : {}) } };
    } else {
      const p = this.path(); const next = this.peek();
      if (this.is('(') && !(next.t === 'id' && /^(NOLOCK|ROWLOCK|UPDLOCK|HOLDLOCK|TABLOCKX?|PAGLOCK|READPAST|READUNCOMMITTED|READCOMMITTED|REPEATABLEREAD|SERIALIZABLE|XLOCK|NOWAIT|INDEX|FORCESEEK|NOEXPAND)$/.test(next.u))) {
        const args = this.args(); const own = p.length > 1 && METHODS.has(p.at(-1)!.toUpperCase());
        return this.rowset([...args, ...(own ? [{ ColumnRef: { fields: p.slice(0, -1).map(S), location: t.at } }] : [])], t.at, p.length === 1 ? ROWSETS[p[0].toUpperCase()] ?? [] : []);
      }
      if (this.take('FOR')) { this.need('SYSTEM_TIME'); if (!this.take('ALL')) { if (this.take('AS')) { this.need('OF'); this.expr(); } else if (this.take('CONTAINED')) { this.need('IN'); this.skip(); } else { this.need('FROM', 'BETWEEN'); this.expr(); if (this.take('TO')) this.expr(); } } }
      const a = this.alias(); this.hints(); if (this.take('TABLESAMPLE')) { this.take('SYSTEM'); this.skip(); }
      n = { RangeVar: { ...this.relation(p, t.at), ...(a ? { alias: { aliasname: a } } : {}) } };
    }
    while (this.take('PIVOT', 'UNPIVOT')) { this.skip(); this.take('AS'); const a = this.name(); extra.push({ RangeVar: { relname: a, open: true } }); }
    return n;
  }
  private postfixNodes(): boolean { if (!this.is('.')) return false; this.i += 2; if (this.is('(')) this.args(); return true; }
  private rowset(functions: Node[], at: number, names: string[]): Node {
    let cols = names;
    if (this.is('WITH') && this.peek().v === '(') {
      // OPENJSON(...) WITH (id int '$.id', payload nvarchar(max) AS JSON)
      this.i += 2; cols = []; do { cols.push(this.name()); this.type(); if (this.tok.t === 'str') this.i++; if (this.take('AS')) this.need('JSON'); } while (this.take(',')); this.need(')');
    }
    const aliasname = this.alias() ?? ''; const colnames = this.columns();
    return { RangeFunction: { functions, alias: { aliasname, ...(colnames ? { colnames } : {}) }, ...(cols.length && !colnames ? { coldeflist: cols.map((c) => ({ ColumnDef: { colname: c } })) } : {}), location: at } };
  }

  // -------------------------------------------------------------- statements that change data

  private target(): Node {
    const t = this.tok; if (t.t === 'var') { this.i++; return { relname: this.keep(t.v), open: true, location: t.at }; }
    const r = this.relation(this.path(), t.at); if (this.is('WITH') && this.peek().v === '(') this.hints(); return r;
  }
  /** OUTPUT inserted.id [INTO @rows]: the same idea as RETURNING. */
  private output(s: Node): void {
    while (this.take('OUTPUT')) {
      const list: Node[] = []; do list.push({ ResTarget: this.item() }); while (this.take(','));
      const rename = (n: any): void => { if (!n || typeof n !== 'object') return; if (n.ColumnRef) { const f = n.ColumnRef.fields; if (f.length > 1 && f[0].String) f[0] = S(f[0].String.sval === 'inserted' ? 'new' : f[0].String.sval === 'deleted' ? 'old' : f[0].String.sval); return; } for (const k of Object.keys(n)) if (k !== 'SelectStmt') rename(n[k]); };
      rename(list); s.returningList = [...(s.returningList ?? []), ...list];
      if (this.take('INTO')) { this.target(); if (this.is('(')) this.skip(); }
    }
  }
  private top(): void { if (this.take('TOP')) { if (this.is('(')) this.skip(); else this.i++; this.take('PERCENT'); } }
  private assignments(): Node[] {
    const out: Node[] = [];
    do {
      let t = this.tok; if (t.t === 'var') { this.i += 2; if (!(this.isName() && this.assigned())) { out.push({ ResTarget: { val: this.expr() } }); continue; } t = this.tok; }
      const p = this.path(); if (this.is('(')) { out.push({ ResTarget: { name: p.length > 1 && METHODS.has(p.at(-1)!.toUpperCase()) ? p.at(-2) : undefined, val: { all: this.args() }, location: t.at } }); continue; }
      const op = this.tok; if (op.t !== 'op' || !/^[-+*/%&|^]?=$/.test(op.v)) throw new Unknown('expected ='); this.i++;
      out.push({ ResTarget: { name: p.at(-1), val: this.expr(), location: t.at } });
    } while (this.take(','));
    return out;
  }
  private assigned(): boolean { let k = 1; while (this.peek(k).v === '.') k += 2; return this.peek(k).v === '='; }
  /** UPDATE and DELETE may name an alias that only the FROM clause explains. */
  private aim(s: Node): void {
    const want: string = s.relation.relname; if (s.relation.schemaname) { const same = s.fromClause?.length && this.seek(s.fromClause, (v) => !v.alias && v.relname === want); if (same) s.relation = { ...same }; return; }
    const hit = this.seek(s.fromClause ?? [], (v) => (v.alias?.aliasname ?? v.relname) === want);
    if (hit) s.relation = { ...hit }; else if (this.seek(s.fromClause ?? [], () => true) || s.fromClause) s.relation = { ...s.relation, ...(this.derived(s.fromClause, want) ? { open: true } : {}) };
  }
  private seek(list: Node[], ok: (v: Node) => boolean): Node | null {
    for (const n of list) { if (n.RangeVar && ok(n.RangeVar)) return n.RangeVar; if (n.JoinExpr) { const r = this.seek([n.JoinExpr.larg, n.JoinExpr.rarg], ok); if (r) return r; } }
    return null;
  }
  private derived(list: Node[], want: string): boolean { return list.some((n) => (n.RangeSubselect ?? n.RangeFunction)?.alias?.aliasname === want || (n.JoinExpr && this.derived([n.JoinExpr.larg, n.JoinExpr.rarg], want))); }

  private change(): Node {
    const s: Node = { viaCte: true };
    if (this.take('INSERT')) {
      this.top(); this.take('INTO'); s.relation = this.target();
      if (this.is('(') && !this.startsQuery()) { this.i++; s.cols = []; do { const t = this.tok; const p = this.path(); s.cols.push({ ResTarget: { name: p.at(-1), location: t.at } }); } while (this.take(',')); this.need(')'); }
      this.output(s);
      if (this.take('DEFAULT')) this.need('VALUES'); else if (this.is('EXEC', 'EXECUTE')) this.command(); else s.selectStmt = { SelectStmt: this.query() };
      return { InsertStmt: s };
    }
    if (this.take('UPDATE')) {
      this.top(); s.relation = this.target(); this.need('SET'); s.targetList = this.assignments(); this.output(s);
      if (this.take('FROM')) s.fromClause = this.from(); this.where(s); this.aim(s); return { UpdateStmt: s };
    }
    if (this.take('DELETE')) {
      this.top(); this.take('FROM'); s.relation = this.target(); this.output(s);
      if (this.take('FROM')) s.fromClause = this.from(); this.where(s); this.aim(s); return { DeleteStmt: s };
    }
    this.need('MERGE'); this.top(); this.take('INTO'); s.relation = this.target(); const a = this.alias(); if (a) s.relation.alias = { aliasname: a }; if (this.is('WITH')) this.hints();
    this.need('USING'); const extra: Node[] = []; s.sourceRelation = this.source(extra); this.need('ON'); s.joinCondition = this.expr(); s.mergeWhenClauses = [];
    while (this.take('WHEN')) {
      this.take('NOT'); this.need('MATCHED'); if (this.take('BY')) this.need('TARGET', 'SOURCE'); const w: Node = {}; if (this.take('AND')) w.condition = this.expr(); this.need('THEN');
      if (this.take('UPDATE')) { this.need('SET'); w.commandType = 'CMD_UPDATE'; w.targetList = this.assignments(); } else if (this.take('DELETE')) w.commandType = 'CMD_DELETE';
      else { this.need('INSERT'); w.commandType = 'CMD_INSERT'; if (this.is('(')) { this.i++; w.targetList = []; do { const t = this.tok; w.targetList.push({ ResTarget: { name: this.path().at(-1), location: t.at } }); } while (this.take(',')); this.need(')'); } if (this.take('DEFAULT')) this.need('VALUES'); else { this.need('VALUES'); w.values = this.rows(); } }
      s.mergeWhenClauses.push({ MergeWhenClause: w });
    }
    this.output(s); if (this.take('OPTION')) this.skip(); return { MergeStmt: s };
  }
  private where(s: Node): void {
    if (this.take('WHERE')) { if (this.take('CURRENT')) { this.need('OF'); this.i++; } else s.whereClause = this.expr(); }
    if (this.take('OPTION')) this.skip();
  }

  // -------------------------------------------------------------- batches

  ends(t = this.tok): boolean { return t.t === 'end' || t.t === 'go' || (t.t === 'op' && t.v === ';') || (t.t === 'id' && (STARTS.has(t.u) || t.u === 'END' || t.u === 'ELSE')); }
  /** Runs past a statement that touches no columns. */
  private command(): void { this.i++; while (!this.ends()) { if (this.is('(')) this.skip(); else { if (this.is('CASE')) { this.expr(); continue; } this.i++; } } }

  /** All statements of a piece of SQL found in code, in order. */
  batch(out: Node[] = [], until?: string): Node[] {
    while (this.tok.t !== 'end' && !(until && this.is(until))) { const k = this.i; this.statement(out); if (this.i === k) throw new Unknown(`unexpected "${this.tok.v}"`); }
    return out;
  }
  private statement(out: Node[]): void {
    while (this.take(';') || (this.tok.t === 'go' && ++this.i)) { /* separators */ }
    const t = this.tok; if (t.t === 'end' || this.is('END')) return;
    const after = (): void => { if (!this.ends() && !this.is(')')) throw new Unknown(`unexpected "${this.tok.v}"`); if (this.is(')')) throw new Unknown('unbalanced brackets'); };
    if (this.is('SELECT', '(')) { out.push({ SelectStmt: this.query() }); after(); return; }
    if (this.is('WITH')) {
      this.i++; const ctes: Node[] = [];
      do { const ctename = this.name(); const aliascolnames = this.columns(); this.need('AS'); this.need('('); ctes.push({ CommonTableExpr: { ctename, aliascolnames, ctequery: { SelectStmt: this.query() } } }); this.need(')'); } while (this.take(','));
      const withClause = { ctes, recursive: true };
      if (this.is('SELECT', '(')) { const q = this.query(); q.withClause = withClause; out.push({ SelectStmt: q }); } else { const c = this.change(); Object.values(c)[0].withClause = withClause; out.push(c); }
      after(); return;
    }
    if (this.is('INSERT', 'UPDATE', 'DELETE', 'MERGE')) { out.push(this.change()); after(); return; }
    if (this.take('DECLARE')) {
      do {
        this.i++; this.take('AS');
        if (this.take('TABLE')) { this.skip(); continue; }
        if (this.is('CURSOR') || this.peek(-1).t !== 'var') { while (!this.take('FOR')) { if (this.ends()) return; this.i++; } out.push({ SelectStmt: this.query() }); return; }
        this.type(); if (this.take('=')) out.push({ SelectStmt: { targetList: [{ ResTarget: { val: { all: [this.expr()] } } }] } });
      } while (this.take(','));
      after(); return;
    }
    if (this.take('SET')) {
      if (this.tok.t === 'var') { if (!/^[-+*/%&|^]?=$/.test(this.peek().v)) throw new Unknown('expected ='); this.i += 2; out.push({ SelectStmt: { targetList: [{ ResTarget: { val: { all: [this.expr()] } } }] } }); after(); return; }
      if (this.take('TRANSACTION')) { this.i += 2; this.take('READ', 'REPEATABLE'); this.i++; after(); return; }
      let k = 0; while (!this.is('ON', 'OFF')) { if (this.ends() || ++k > 6) { if (k === 2) return; throw new Unknown('unknown SET'); } this.i++; if (k === 2 && this.ends()) return; }
      this.i++; return;
    }
    if (this.take('IF', 'WHILE')) { out.push({ SelectStmt: { targetList: [{ ResTarget: { val: { all: [this.expr()] } } }] } }); this.statement(out); const at = this.i; while (this.take(';')) { /* before ELSE */ } if (this.take('ELSE')) this.statement(out); else this.i = at; return; }
    if (this.take('BEGIN')) {
      if (this.take('TRAN', 'TRANSACTION')) { if (!this.ends()) this.i++; return; }
      this.take('TRY', 'CATCH'); this.batch(out, 'END'); this.need('END'); this.take('TRY', 'CATCH'); return;
    }
    if (this.is('EXEC', 'EXECUTE')) { this.command(); this.spliced++; return; }
    if (this.is('CREATE', 'DROP') && this.peek().u === 'TABLE') { const open = this.toks.slice(this.i + 2, this.i + 5).some((x) => x.v.startsWith('#')); if (!open) throw new Unknown('a table is created here'); this.command(); return; }
    if (this.is('COMMIT', 'ROLLBACK', 'RETURN', 'PRINT', 'THROW', 'RAISERROR', 'TRUNCATE', 'BREAK', 'CONTINUE', 'OPEN', 'CLOSE', 'DEALLOCATE', 'FETCH', 'WAITFOR', 'USE', 'DBCC')) { this.command(); if (this.is('WITH') && this.peek().v !== '(') { this.i += 2; } return; }
    throw new Unknown(`unexpected "${t.v}"`);
  }
}

/** Parses the SQL of one query. `spliced` tells that some of its text is unknown. */
export function parseQuery(sql: string, keep: Keep): { stmts: Node[]; spliced: boolean } {
  const p = new Parser(sql, keep); const stmts = p.batch(); return { stmts, spliced: p.spliced > 0 };
}

// ------------------------------------------------------------------ schema scripts

/** `guard` is "exists" for the usual "only if it is not there yet" checks and "maybe" for any other condition. */
export type Guard = 'exists' | 'maybe' | null;
export interface Change { node: Node; guard: Guard; at: number }
export interface Script { changes: Change[]; unread: { at: number; what: string }[] }
const IDEMPOTENT = /\b(COL_LENGTH|OBJECT_ID|COLUMNPROPERTY|INDEXPROPERTY|TYPE_ID|SCHEMA_ID|INFORMATION_SCHEMA|sysobjects|syscolumns)\b|\bsys\s*\.|\bDB_NAME\b/i;
const ALTERS = /\balter\s+table\b[\s\S]*?\b(drop\s+column|add\s+(?!constraint\b|check\b|default\b|foreign\b|primary\b|unique\b|period\b))|\bsp_rename\b/i;
/** Text that is a script of its own and changes a table somewhere in it. */
const SCRIPT = /^\s*(?:--[^\n]*\s+|\/\*[\s\S]*?\*\/\s*)*(?:set|if|begin|declare|create|alter|drop|insert|update|delete|exec|with|merge)\b/i;
const MAKES = /\b(?:create\s+(?:or\s+alter\s+)?(?:table|view)|(?:alter|drop)\s+(?:table|view))\b|\bsp_rename\b/i;

/** Finds the statements that shape the schema. Everything else in the script is stepped over. */
export function parseScript(sql: string, keep: Keep): Script {
  const changes: Change[] = []; const unread: Script['unread'] = [];
  const run = (text: string, place: (o: number) => number, outer: Guard, depth: number): void => {
    let p: Parser;
    try { p = new Parser(text, keep); } catch (e) { unread.push({ at: place(0), what: (e as Error).message }); return; }
    const put = (node: Node, guard: Guard, at: number) => changes.push({ node: relocate(node, place), guard, at: place(at) });
    const more = (a: Guard, b: Guard): Guard => (a === 'maybe' || b === 'maybe' ? 'maybe' : a ?? b);
    const starts = (t = p.tok, prev = p.peek(-1)): boolean => t.t === 'id' && STARTS.has(t.u) && prev.u !== 'ON' && !(t.u === 'SET' && /^(DELETE|UPDATE)$/.test(prev.u)) && !(t.u === 'UPDATE' && p.toks[p.toks.indexOf(t, Math.max(0, p.i - 1)) + 1]?.v === '(') && t.u !== 'WITH';
    const ends = (): boolean => p.tok.t === 'end' || p.tok.t === 'go' || p.is(';', 'END', 'ELSE') || starts();
    /** SQL kept in a string and run with EXEC or sp_executesql. */
    const text1 = (): void => {
      const t = p.tok; let pieces = t.v; let whole = true; let k = p.i + 1;
      while (p.toks[k]?.v === '+' && p.toks[k].t === 'op') { whole = false; const n = p.toks[k + 1]; if (n.t === 'str') pieces += n.v; else { pieces += ' x '; if (p.toks[k + 2]?.v === '(') { let d = 0; k += 2; do { const q = p.toks[k]; if (q.t === 'end') break; if (q.t === 'op' && q.v === '(') d++; if (q.t === 'op' && q.v === ')') d--; k++; } while (d); continue; } } k += 2; }
      if (p.toks[p.i - 1]?.v === '+') return;
      if (whole && depth < 3 && MAKES.test(t.v) && SCRIPT.test(t.v)) { const inner = unescape(t.v); const base = t.end - 1 - t.v.length; run(inner.text, (o) => place(base + inner.at(o)), outer, depth + 1); return; }
      if (!whole && (ALTERS.test(pieces) || /^\s*create\s+(table|view)\b/i.test(pieces))) unread.push({ at: place(t.at), what: 'dynamic SQL that changes tables' });
    };
    /** Steps to the end of a statement, looking into its strings. */
    const pass = (look: boolean): void => {
      let cases = 0;
      while (p.tok.t !== 'end' && p.tok.t !== 'go' && !p.is(';')) {
        if (p.is('CASE')) cases++; else if (p.is('END')) { if (!cases) return; cases--; } else if (!cases && (p.is('ELSE') || starts())) return;
        if (look && p.tok.t === 'str') text1();
        p.i++;
      }
    };
    const body = (): void => { while (p.tok.t !== 'end' && p.tok.t !== 'go') p.i++; };
    const condition = (): Guard => { const from = p.tok.at; while (p.tok.t !== 'end' && !p.is(';') && !starts()) { if (p.is('(')) p.skip(); else p.i++; } return IDEMPOTENT.test(text.slice(from, p.tok.at)) ? 'exists' : 'maybe'; };
    const reference = (to: number, location: number): Node | null => { for (let k = p.i; k < to; k++) if (p.toks[k].u === 'REFERENCES') { const q = new Parser(text, keep, p.toks); q.i = k + 1; return { Constraint: { contype: 'CONSTR_FOREIGN', pktable: { relname: q.path().at(-1) }, location } }; } return null; };
    /** One entry of CREATE TABLE (…) or ALTER TABLE ADD. */
    const element = (inside: boolean): Node | null => {
      const t = p.tok; const start = p.i; let d = 0;
      while (p.tok.t !== 'end') { if (p.is('(')) d++; else if (p.is(')')) { if (!d) break; d--; } else if (!d && (p.is(',') || (!inside && p.i > start && ends()))) break; p.i++; }
      const end = p.i; p.i = start; const fk = reference(end, t.at); let out: Node | null = null;
      if (t.t === 'id' && (RESERVED.has(t.u) || (t.u === 'PERIOD' && p.peek().u === 'FOR'))) { if (!/^(CONSTRAINT|PRIMARY|FOREIGN|UNIQUE|CHECK|INDEX|DEFAULT|PERIOD)$/.test(t.u)) throw new Unknown(`unexpected "${t.v}"`); out = fk; }
      else { const colname = p.name(); const type = p.tok.u === 'AS' ? '' : p.tok.v.toLowerCase(); out = { ColumnDef: { colname, location: t.at, typeName: { names: [S(type)] }, ...(fk ? { constraints: [fk] } : {}) } }; }
      p.i = end; return out;
    };
    const view = (guard: Guard, at: number): void => {
      const where = p.tok.at; const rel = p.relation(p.path(), where); let aliases: Node[] | undefined; let query: Node | undefined;
      try { if (p.is('(')) { p.i++; aliases = [S(p.name())]; while (p.take(',')) aliases.push(S(p.name())); p.need(')'); } while (!p.take('AS')) { if (p.tok.t === 'end' || p.tok.t === 'go') throw new Unknown('expected AS'); p.i++; } if (p.is('WITH')) { const out: Node[] = []; const q = new Parser(text, keep, [...p.toks.slice(p.i, bodyEnd()), { t: 'end', v: '', u: '', at: text.length, end: text.length }]); q.batch(out); query = out[0]; } else query = { SelectStmt: p.query() }; } catch (e) { if (!(e instanceof Unknown)) throw e; }
      put({ ViewStmt: { view: rel, query: query?.SelectStmt?.packed ? undefined : query, aliases } }, guard, at); body();
    };
    const bodyEnd = (): number => { let k = p.i; while (p.toks[k].t !== 'end' && p.toks[k].t !== 'go') k++; return k; };
    const shape = (guard: Guard): void => {
      const first = p.tok; const verb = first.u; p.i++; if (verb === 'CREATE' && p.take('OR')) p.need('ALTER');
      if (p.is('PROC', 'PROCEDURE', 'FUNCTION', 'TRIGGER') && verb !== 'DROP') { body(); return; }
      if (p.is('VIEW') && verb !== 'DROP') { p.i++; view(guard, first.at); return; }
      if (verb === 'CREATE' && p.is('SYNONYM')) { p.i++; const at = p.tok.at; put({ CreateStmt: { relation: p.relation(p.path(), at), ofTypename: true, if_not_exists: true } }, guard, first.at); pass(false); return; }
      if (p.is('TABLE') && verb === 'CREATE') {
        p.i++; const at = p.tok.at; const relation = p.relation(p.path(), at); if (relation.open) { pass(false); return; }
        const tableElts: Node[] = []; let broken = false;
        if (p.take('(')) { do { if (p.is(')')) break; const k = p.i; try { const e = element(true); if (e) tableElts.push(e); } catch (e) { if (!(e instanceof Unknown)) throw e; broken = true; p.i = k; let d = 0; while (p.tok.t !== 'end') { if (p.is('(')) d++; else if (p.is(')')) { if (!d) break; d--; } else if (!d && p.is(',')) break; p.i++; } } } while (p.take(',')); p.take(')'); } else broken = true;
        put({ CreateStmt: { relation, tableElts, if_not_exists: guard !== null, ...(broken ? { ofTypename: true } : {}) } }, guard, first.at); pass(false); return;
      }
      if (p.is('TABLE') && verb === 'ALTER') {
        p.i++; const at = p.tok.at; const relation = p.relation(p.path(), at); if (relation.open) { pass(false); return; }
        const cmds: Node[] = []; if (p.is('WITH')) p.i += 2;
        if (p.take('ADD')) { do { const e = element(false); if (e?.ColumnDef) cmds.push({ AlterTableCmd: { subtype: 'AT_AddColumn', def: e } }); else if (e) cmds.push({ AlterTableCmd: { subtype: 'AT_AddConstraint', def: e } }); } while (p.take(',')); }
        else if (p.take('DROP')) { let column = false; do { if (p.take('COLUMN')) column = true; else if (p.take('CONSTRAINT')) column = false; if (p.is('IF')) p.i += 2; const t = p.tok; const name = p.name(); if (column) cmds.push({ AlterTableCmd: { subtype: 'AT_DropColumn', name, location: t.at } }); if (p.is('WITH')) { p.i++; p.skip(); } } while (p.take(',')); }
        if (cmds.length) put({ AlterTableStmt: { relation, cmds } }, guard, first.at); if (!ends()) pass(false); return;
      }
      if (verb === 'DROP' && p.is('TABLE', 'VIEW')) {
        const removeType = `OBJECT_${p.tok.u}`; p.i++; if (p.is('IF')) p.i += 2; const objects: Node[] = [];
        do { const at = p.tok.at; const r = p.relation(p.path(), at); if (!r.open) objects.push({ List: { items: [S(r.relname)] } }); } while (p.take(','));
        if (objects.length) put({ DropStmt: { removeType, objects } }, guard, first.at); return;
      }
      pass(false);
    };
    /** EXEC sp_rename 'dbo.Orders.Old', 'New', 'COLUMN' */
    const rename = (guard: Guard, at: number): void => {
      const args: Record<string, Tok> = {}; const order = ['objname', 'newname', 'objtype']; let k = 0;
      do { let key = order[k++]; const named: Tok = p.tok; if (named.t === 'var' && p.peek().v === '=') { key = named.v.slice(1).toLowerCase(); p.i += 2; } if (key) args[key] = p.tok; p.i++; } while (p.take(','));
      const from = args.objname as Tok | undefined, to = args.newname as Tok | undefined; if (from?.t !== 'str' || to?.t !== 'str') { unread.push({ at: place(at), what: 'dynamic SQL that changes tables' }); return; }
      const parts = new Parser(from.v, keep).path(); const type = args.objtype?.v.toUpperCase();
      if (type === 'INDEX' || type === 'USERDATATYPE') return;
      const column = type === 'COLUMN'; const rel = column ? parts.at(-2) : parts.at(-1); if (!rel) return;
      put({ RenameStmt: { renameType: column ? 'OBJECT_COLUMN' : 'OBJECT_TABLE', relation: { relname: rel, location: from.at }, ...(column ? { subname: parts.at(-1) } : {}), newname: keep(to.v.replace(/^\[|\]$/g, '')) } }, guard, at);
    };
    const statement = (guard: Guard): void => {
      const t = p.tok; const from = p.i;
      try {
        if (p.take(';') || t.t === 'go') { if (t.t === 'go') p.i++; return; }
        if (p.take('IF')) { const g = more(guard, condition()); statement(g); while (p.is(';') && p.peek().u === 'ELSE') p.i++; if (p.take('ELSE')) statement(g); return; }
        if (p.take('WHILE')) { condition(); statement('maybe'); return; }
        if (p.take('BEGIN')) { if (p.is('TRAN', 'TRANSACTION', 'DISTRIBUTED')) { pass(false); return; } p.take('TRY', 'CATCH'); while (p.tok.t !== 'end' && !p.is('END')) statement(guard); p.take('END'); p.take('TRY', 'CATCH'); return; }
        if (p.is('CREATE', 'ALTER', 'DROP')) { shape(guard); return; }
        if (p.take('EXEC', 'EXECUTE')) { const k = p.i; if (p.isName()) { const name = p.path().at(-1)!; if (name === 'sp_rename') { rename(guard, t.at); pass(false); return; } } p.i = k; pass(true); return; }
        if (p.take('GRANT', 'DENY', 'REVOKE')) { while (p.tok.t !== 'end' && p.tok.t !== 'go' && !p.is(';', 'TO')) p.i++; return; }
        if (t.u === 'SELECT' || t.u === 'WITH') {
          const q = new Parser(text, keep, p.toks); q.i = p.i; let made: Node | null = null;
          for (let k = p.i; k < p.toks.length && p.toks[k].t !== 'end' && p.toks[k].t !== 'go' && p.toks[k].v !== ';' && p.toks[k].u !== 'FROM'; k++) if (p.toks[k].u === 'INTO' && !/^[#@]/.test(p.toks[k + 1].v)) { made = {}; break; }
          if (made && t.u === 'SELECT') { try { const s = q.query(); if (s.into && !s.into.open) put({ CreateTableAsStmt: { into: { rel: s.into }, query: { SelectStmt: s } } }, guard, t.at); } catch (e) { if (!(e instanceof Unknown)) throw e; unread.push({ at: place(t.at), what: 'dynamic: SELECT INTO in a form that could not be read' }); } }
        }
        p.i++; pass(t.u === 'SET' || t.u === 'DECLARE' || t.u === 'SELECT');
      } catch (e) {
        if (!(e instanceof Unknown)) throw e;
        if (/^(CREATE|ALTER|DROP)$/.test(t.u)) { let name: string | undefined; try { const q = new Parser(text, keep, p.toks); q.i = from + 2; if (p.toks[from + 1].u === 'TABLE') name = q.path().at(-1); } catch { /* not even a name */ } if (name) put({ Broken: { relname: name, location: t.at } }, guard, t.at); else if (p.toks[from + 1].u === 'TABLE') unread.push({ at: place(t.at), what: 'dynamic: a table statement that could not be read' }); }
        p.i = Math.max(p.i, from + 1); pass(false);
      }
      if (p.i === from) p.i++;
    };
    while (p.tok.t !== 'end') statement(outer);
  };
  run(sql, (o) => o, null, 0);
  return { changes, unread };
}
/** Locations inside a nested script point back into the file that holds it. */
function relocate<T>(n: T, place: (o: number) => number): T {
  const walk = (x: any): void => { if (!x || typeof x !== 'object') return; for (const k of Object.keys(x)) if (k === 'location' && typeof x[k] === 'number') x[k] = place(x[k]); else walk(x[k]); };
  walk(n); return n;
}
function unescape(raw: string): { text: string; at(o: number): number } {
  if (!raw.includes("''")) return { text: raw, at: (o) => o };
  const cuts: number[] = []; let text = '';
  for (let i = 0; i < raw.length; i++) { text += raw[i]; if (raw[i] === "'" && raw[i + 1] === "'") { cuts.push(text.length); i++; } }
  return { text, at: (o) => { let lo = 0, hi = cuts.length; while (lo < hi) { const m = (lo + hi) >> 1; if (cuts[m] <= o) lo = m + 1; else hi = m; } return o + lo; } };
}
