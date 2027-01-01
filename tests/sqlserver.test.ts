import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rules, scan, type Files } from './repo.ts';

const SCHEMA = `SET NOCOUNT ON;
IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'Customers')
CREATE TABLE [dbo].[Customers] ([Id] INT IDENTITY(1,1) NOT NULL, [Name] NVARCHAR(100) NOT NULL DEFAULT (N''), Note NVARCHAR(MAX), CONSTRAINT [PK_Customers] PRIMARY KEY CLUSTERED ([Id] ASC) WITH (FILLFACTOR = 90) ON [PRIMARY]) ON [PRIMARY]
GO
CREATE TABLE dbo.Orders (
  Id INT PRIMARY KEY, CustomerId INT NOT NULL REFERENCES dbo.Customers(Id) ON DELETE CASCADE, State VARCHAR(20) CHECK (State IN ('OPEN','DONE')),
  Total DECIMAL(18,2) CONSTRAINT DF_Total DEFAULT 0, Payload NVARCHAR(MAX), PlacedAt DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(), Tax AS (Total * 0.1) PERSISTED, INDEX IX_State (State))
GO
CREATE OR ALTER VIEW dbo.OpenOrders AS SELECT Id, Total AS Amount FROM dbo.Orders WHERE State = 'OPEN';
GO`;
const run = (sql: string, more: Files = {}) => scan({ 'db.sql': SCHEMA, 'A.java': `class A { void x() { jdbc.query("""\n${sql}\n""", p); } }`, ...more });

for (const [name, sql] of Object.entries({
  'names in any case, brackets and schemas': `SELECT o.ID, [o].[total], dbo.Orders.state FROM DBO.orders o, [Shop].[dbo].[Anything] x, dbo.Orders WHERE o.Id = ? ORDER BY o.PLACEDAT DESC`,
  'TOP, aliases written first, CASE and functions': `SELECT TOP (10) WITH TIES Label = c.Name, CASE WHEN o.Total > 0 THEN 'x' ELSE N'y' END kind, ISNULL(o.Total, 0) AS 'sum', CONVERT(varchar(10), o.PlacedAt, 23) d, TRY_CAST(o.State AS int), LEFT(c.Name, 3), DATEADD(day, 1, o.PlacedAt), IIF(o.Id IS NOT NULL, 1, 0) FROM Orders AS o INNER JOIN Customers c ON c.Id = o.CustomerId ORDER BY kind, d`,
  'table hints, paging and options': `SELECT Id FROM dbo.Orders WITH (NOLOCK, INDEX(IX_State)) WHERE State LIKE N'%x%' ESCAPE '!' ORDER BY Id OFFSET ? ROWS FETCH NEXT ? ROWS ONLY OPTION (RECOMPILE)`,
  'apply, window functions and string_agg': `SELECT c.Name, last.PlacedAt, n.pos FROM Customers c OUTER APPLY (SELECT TOP 1 o.PlacedAt FROM Orders o WHERE o.CustomerId = c.Id ORDER BY o.Id) last CROSS APPLY (SELECT CHARINDEX(N'-', c.Name) AS pos) n WHERE EXISTS (SELECT STRING_AGG(State, ',') WITHIN GROUP (ORDER BY Id), SUM(Total) OVER (PARTITION BY State ORDER BY Id ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) FROM Orders)`,
  'common table expressions, also as the target': `WITH ranked (RowId, Rn) AS (SELECT Id, ROW_NUMBER() OVER (ORDER BY PlacedAt) FROM Orders), tree AS (SELECT Id, 1 AS lvl FROM Customers UNION ALL SELECT t.Id, t.lvl + 1 FROM tree t WHERE t.lvl < 3) SELECT r.RowId, tree.lvl FROM ranked r JOIN tree ON tree.Id = r.Rn`,
  'update through an alias, with OUTPUT': `UPDATE o SET o.State = 'DONE', Total += 1 OUTPUT inserted.Id, deleted.State INTO @changed (a, b) FROM dbo.Orders o WITH (UPDLOCK) JOIN Customers c ON c.Id = o.CustomerId WHERE c.Name = @name`,
  'delete through a CTE': `WITH old AS (SELECT TOP 5 Id, State FROM Orders ORDER BY Id) DELETE FROM old WHERE State = 'DONE'`,
  'merge': `MERGE INTO dbo.Customers WITH (HOLDLOCK) AS t USING (VALUES (?, ?)) AS s (Id, Name) ON t.Id = s.Id WHEN MATCHED AND t.Name <> s.Name THEN UPDATE SET Name = s.Name WHEN NOT MATCHED BY TARGET THEN INSERT (Name) VALUES (s.Name) WHEN NOT MATCHED BY SOURCE THEN DELETE OUTPUT $action, inserted.Id;`,
  'a batch with variables, table variables and temp tables': `SET NOCOUNT ON; DECLARE @id INT = ?, @rows TABLE (Id INT, Extra INT); INSERT INTO dbo.Orders (CustomerId, State) OUTPUT INSERTED.Id INTO @rows (Id) VALUES (?, 'OPEN'); SELECT Extra, Id FROM @rows; SELECT Id, Total INTO #t FROM Orders; SELECT Whatever FROM #t; IF @id IS NULL BEGIN SET @id = SCOPE_IDENTITY() END ELSE SELECT @id = MAX(Id) FROM Orders; DROP TABLE #t`,
  'openjson, string_split and xml': `SELECT j.sku, s.value, STUFF((SELECT ',' + c.Name FROM Customers c FOR XML PATH(''), TYPE).value('.', 'nvarchar(max)'), 1, 1, '') FROM Orders o CROSS APPLY OPENJSON(o.Payload, '$.items') WITH (sku VARCHAR(20) '$.sku', qty INT) j CROSS APPLY STRING_SPLIT(o.State, ',') s`,
  'views, computed columns and system views': `SELECT v.Amount, o.Tax, t.name FROM OpenOrders v JOIN Orders o ON o.Id = v.Id JOIN sys.tables t ON t.object_id = 1`,
  'statements that do not end in semicolons': `INSERT INTO Customers (Name) VALUES (?) SELECT SCOPE_IDENTITY() AS id`,
  'insert and delete without the optional words': `INSERT Customers (Name) VALUES (?); DELETE o FROM Orders o JOIN Customers c ON c.Id = o.CustomerId WHERE c.Name = ?`,
  'pivot': `SELECT p.[OPEN], p.[DONE] FROM (SELECT State, Total FROM Orders) src PIVOT (SUM(Total) FOR State IN ([OPEN], [DONE])) p`,
  'text with braces, colons and doubled quotes': `SELECT 'it''s {x}:y ? @z' s, Total FROM Orders /* FROM nowhere /* nested */ */ WHERE State <> 'a:b' -- AND nope = 1`,
})) test(`accepts ${name}`, async () => { const m = await run(sql); assert.deepEqual(rules(m), []); assert.equal(m.coverage.queries, 1, 'the query was read'); assert.doesNotMatch(m.queries[0].unsure ?? '', /assembled|added/); });

for (const [name, sql, want] of [
  ['a missing column', `SELECT Status FROM Orders`, ['column-missing:Orders.Status']],
  ['a missing column behind an alias', `SELECT c.Nmae FROM Orders o LEFT JOIN Customers c ON c.Id = o.CustomerId`, ['column-missing:Customers.Nmae']],
  ['a missing column inside a function', `SELECT ISNULL(CONVERT(varchar(10), o.Placed, 23), '') FROM Orders o`, ['column-missing:Orders.Placed']],
  ['a missing column in APPLY', `SELECT x.n FROM Customers c OUTER APPLY (SELECT COUNT(*) n FROM Orders o WHERE o.Customer = c.Id) x`, ['column-missing:Orders.Customer']],
  ['a missing table', `SELECT Id FROM dbo.OrderItems`, ['table-missing:OrderItems']],
  ['a missing insert column', `INSERT INTO Orders (CustomerId, Status) VALUES (?, 'x')`, ['column-missing:Orders.Status']],
  ['a missing column in OUTPUT', `INSERT INTO Orders (CustomerId) OUTPUT inserted.OrderId VALUES (?)`, ['column-missing:Orders.OrderId']],
  ['a missing column set through an alias', `UPDATE o SET Status = 'x' FROM dbo.Orders o WHERE o.Id = ?`, ['column-missing:Orders.Status']],
  ['a missing column in MERGE', `MERGE Customers t USING (SELECT 1 AS Id) s ON t.Id = s.Id WHEN MATCHED THEN UPDATE SET Title = 'x';`, ['column-missing:Customers.Title']],
  ['a missing column after other statements', `DECLARE @a INT = 1; IF @a = 1 UPDATE Orders SET Total = 0 WHERE Ref = @a`, ['column-missing:Orders.Ref']],
  ['a column the view does not pass on', `SELECT Total FROM OpenOrders`, ['column-missing:OpenOrders.Total']],
  ['too many values', `INSERT INTO Customers VALUES (?, ?, ?, ?, ?)`, ['insert-width:Customers']],
] as const) test(`reports ${name}`, async () => assert.deepEqual(rules(await run(sql)), [...want]));

test('migrations: guards, sp_rename, drops and nested scripts are replayed', async () => {
  const m = await scan({
    'm/V1__a.sql': `CREATE TABLE dbo.T (Old INT, Tmp INT, Back INT, Keep INT)\nGO\nCREATE TABLE dbo.Gone (a INT)`,
    'm/V2__b.sql': `IF COL_LENGTH('dbo.T', 'Fresh') IS NULL\n  EXEC sp_rename 'dbo.T.Old', 'Fresh', 'COLUMN';\nIF EXISTS (SELECT 1 FROM sys.columns WHERE name = 'Tmp') BEGIN ALTER TABLE dbo.T DROP CONSTRAINT DF_x; ALTER TABLE dbo.T DROP COLUMN Tmp, Back END\nDROP TABLE IF EXISTS dbo.Gone;`,
    'm/V10__c.sql': `BEGIN TRY\nEXEC sp_executesql N'ALTER TABLE dbo.T ADD Back NVARCHAR(10) NULL CONSTRAINT DF_b DEFAULT N''it''''s'', More INT'\nEXEC(N'CREATE INDEX i ON dbo.T(Keep) WHERE Keep = ''x'';\nALTER TABLE dbo.T ADD Last INT;')\nEND TRY BEGIN CATCH THROW; END CATCH`,
    'A.cs': `class A { void X(Db db) { db.Query("select Fresh, Back, More, Keep, Last from T"); db.Query("select old from T"); db.Query("select Tmp from T"); db.Query("select a from Gone"); } }`,
  });
  assert.deepEqual(rules(m), ['column-missing:T.Old', 'column-missing:T.Tmp', 'table-missing:Gone']);
  const old = m.findings.find((f) => f.data.name === 'Old')!; assert.equal(old.hint, 'Fresh'); assert.deepEqual(old.has[0].at, { file: 'm/V2__b.sql', line: 2 });
});

test('schema changes that cannot be followed lower certainty', async () => {
  const q = { 'A.cs': `class A { void X(Db db) => db.Query("select nope from T"); }` }; const base = 'CREATE TABLE dbo.T (a INT)\nGO\n';
  assert.deepEqual(rules(await scan({ ...q, 's.sql': base })), ['column-missing:T.nope']);
  for (const more of [`DECLARE @s NVARCHAR(MAX) = N'ALTER TABLE T ADD ' + @col + N' INT'; EXEC (@s)`, 'CREATE TABLE T2 (a INT); ALTER TABLE dbo.T ADD SELECT 1']) assert.deepEqual(rules(await scan({ ...q, 's.sql': base + more })), [], more);
  assert.deepEqual(rules(await scan({ 's.sql': base + 'IF @x = 1 ALTER TABLE T DROP COLUMN a', 'A.cs': `class A { void X(Db db) => db.Query("select a from T"); }` })), []);
});

test('an unknown glued to a name does not invent one', async () => {
  const code = (sql: string) => ({ 'A.java': `class A { void x(String w, int id) { jdbc.query(${sql}, p); } }` });
  for (const sql of [`"SELECT Id FROM dbo.Orders" + w`, `"SELECT Id FROM dbo.Orders WHERE CustomerId = Id" + w + " ORDER BY Id"`, `"SELECT x.Id, Extra FROM Orders x " + w + " WHERE x.Id = 1"`]) { const m = await scan({ 'db.sql': SCHEMA, ...code(sql) }); assert.deepEqual(rules(m), [], sql); assert.equal(m.coverage.unsureQueries, 1, sql); }
  assert.deepEqual(rules(await scan({ 'db.sql': SCHEMA, ...code(`"SELECT Status FROM Orders WHERE Id = 1 " + w + " ORDER BY Id"`) })), ['column-missing:Orders.Status'], 'the known part is still checked');
  assert.deepEqual(rules(await scan({ 'db.sql': 'create table orders(id int, state jsonb);', ...code(`"select id from orders" + w`) })), [], 'PostgreSQL too');
});

test('the same table name in two schemas, and a dump beside the migrations', async () => {
  const q = { 'A.cs': `class A { void X(Db db) { db.Query("select a from hr.T"); db.Query("select b from sales.T"); db.Query("select c from sales.T"); } }` };
  assert.deepEqual(rules(await scan({ ...q, 's.sql': 'CREATE TABLE [hr].[T] ([a] [int] NOT NULL)\nGO\nCREATE TABLE [sales].[T] ([b] [int] NULL)\nGO' })), ['column-missing:T.c']);
  assert.deepEqual(rules(await scan({ ...q, 'm/1.sql': 'CREATE TABLE dbo.T (a INT, b INT, c INT)', 'old/dump.sql': 'CREATE TABLE dbo.T (a INT)\nGO' })), []);
  const m = await scan({ 'A.cs': `class A { void X(Db db) { db.Query("select a from T"); db.Query("select b from T"); } }`, 'm/1.sql': 'CREATE TABLE dbo.T (a INT, c INT)', 'old/dump.sql': 'CREATE TABLE dbo.T (a INT, b INT)\nGO' });
  assert.deepEqual(m.queries.map((q) => !!q.unsure), [false, true], 'two accounts that disagree are not certain');
});

test('scripts that fit any database follow the driver, and mixed dialects are not judged', async () => {
  const q = { 'a.js': "const sql = require('mssql'); pool.request().query(`SELECT TOP 5 Id, Nope FROM Orders WHERE Id = @id`);", 'db.sql': 'create table orders (id int);' };
  assert.deepEqual(rules(await scan({ ...q, 'package.json': '{"dependencies":{"mssql":"^11"}}' })), ['column-missing:orders.Nope']);
  const m = await scan({ ...q, 'pg/x.sql': 'create table t(a jsonb);', 'ms/y.sql': 'CREATE TABLE dbo.U (a NVARCHAR(5))' });
  assert.deepEqual(rules(m), []); assert.equal(m.queries[0].unsure, 'the repository mixes SQL dialects'); assert.equal(m.notes[0].kind, 'dialect');
});

test('scripts saved as UTF-16 by Management Studio are read', async () => {
  const { writeFileSync } = await import('node:fs'); const { repo } = await import('./repo.ts'); const { analyze } = await import('../src/analyze.ts');
  const dir = repo({ 'A.cs': `class A { void X(Db db) => db.Query("select a, b from T"); }` }); writeFileSync(`${dir}/s.sql`, Buffer.from('\uFEFFCREATE TABLE [dbo].[T] ([a] [int])\r\nGO\r\n', 'utf16le'));
  assert.deepEqual(rules(await analyze(dir)), ['column-missing:T.b']);
});

test('a script cut off anywhere neither stops the scan nor hides the tables before the cut', async () => {
  const text = SCHEMA + `\nIF COL_LENGTH('dbo.Orders', 'X') IS NULL BEGIN EXEC sp_rename 'dbo.Orders.Tax', 'Vat', 'COLUMN' END\nDECLARE @s NVARCHAR(9) = N'a' + @b; ALTER TABLE dbo.Orders ADD X INT, CONSTRAINT c CHECK (X > 0);`;
  const { parseScript, parseQuery, Unknown } = await import('../src/tsql.ts'); const key = (s: string) => s.toLowerCase();
  for (let i = 0; i <= text.length; i++) { parseScript(text.slice(0, i), key); try { parseQuery(text.slice(i), key); } catch (e) { assert.ok(e instanceof Unknown, `${i}: ${(e as Error).message}`); } }
  assert.deepEqual(rules(await scan({ 's.sql': SCHEMA + '\nIF OBJECT_ID(', 'A.cs': `class A { void X(Db db) => db.Query("select nope from Orders"); }` })), ['column-missing:Orders.nope']);
});
