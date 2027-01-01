import assert from 'node:assert/strict';
import { test } from 'node:test';
import { api, rules, scan, type Files } from './repo.ts';

const SCHEMA = `create table customers(id uuid primary key, name text);
create table orders(id uuid primary key, customer_id uuid references customers, state text, total numeric, payload jsonb, placed_at timestamptz);
create view open_orders as select id, total amount from orders where state = 'OPEN';`;
const run = (sql: string, extra: Files = {}) => scan({ 'db/001.sql': SCHEMA, 'a.cs': `class A { Task X(Db db, Guid id, string s) => db.Query($"""\n${sql}\n"""); }`, ...extra });

for (const [name, sql] of Object.entries({
  'aliases, joins and functions': `select o.id, c.name, coalesce(o.total, 0) t from orders o left join customers c on c.id = o.customer_id where o.state = {s} order by t desc, o.placed_at`,
  'common table expressions': `with recent as (select id, total from orders), top(oid, amount) as (select * from recent) select r.total, t.amount from recent r join top t on t.oid = r.id`,
  'recursive queries': `with recursive n(i) as (select 1 union all select i + 1 from n where i < 5) select i from n`,
  'correlated and lateral subqueries': `select c.name, x.last from customers c, lateral (select max(placed_at) last from orders where customer_id = c.id) x where exists (select 1 from orders o where o.customer_id = c.id and name is not null)`,
  'upserts with excluded and returning': `insert into orders as o(id, state) values ({id}, 'OPEN') on conflict (id) do update set state = excluded.state where o.state <> excluded.state returning id, total`,
  'update from, delete using': `update orders o set total = c.n from (select id, 1 n from customers) c where c.id = o.customer_id`,
  'data-modifying CTE': `with gone as (delete from orders where id = {id} returning customer_id, total) select c.name, gone.total from gone join customers c on c.id = gone.customer_id`,
  'json operators and casts': `select payload->>'missing_key' k, (payload->'a'->>'b')::int from orders where payload ? 'form' and payload @> {s}::jsonb`,
  'whole rows, system columns, windows': `select row_to_json(o), o.ctid, row_number() over (partition by o.state order by o.total) from orders o`,
  'set-returning functions': `select x.key, item->>'q' from orders, jsonb_each(payload) x, jsonb_array_elements(payload->'items') item, unnest(array[1,2]) with ordinality u(v, i)`,
  'views and their renamed columns': `select amount from open_orders`,
  'unions and values': `select id from orders union select id from customers order by id`,
  'catalog tables': `select relname from pg_class where relkind = 'r'`,
  'using joins': `select id from orders join (select id, name from customers) c using (id)`,
  'text that contains braces and colons': `select '{{x}}:y ? @z' s, total from orders where state <> 'a:b'`,
  'order by an output name, group by an expression': `select date_trunc('day', placed_at) as day, count(*) n from orders group by day order by n`,
})) test(`accepts ${name}`, async () => { const m = await run(sql); assert.deepEqual(rules(m), []); assert.equal(m.coverage.queries, 1, 'the query was read'); });

for (const [name, sql, want] of [
  ['a missing column', `select status from orders`, ['column-missing:orders.status']],
  ['a missing qualified column inside a join', `select c.nmae from orders o join customers c on c.id = o.customer_id`, ['column-missing:customers.nmae']],
  ['a missing column in a condition', `select id from orders where id = {id} and stat = 'x'`, ['column-missing:orders.stat']],
  ['a missing table', `select id from order_items`, ['table-missing:order_items']],
  ['a missing insert column', `insert into orders(id, status) values ({id}, 'x')`, ['column-missing:orders.status']],
  ['a missing update target', `update orders set status = 'x' where id = {id}`, ['column-missing:orders.status']],
  ['a missing conflict target', `insert into orders(id) values ({id}) on conflict (code) do nothing`, ['column-missing:orders.code']],
  ['a missing returning column', `delete from orders where id = {id} returning code`, ['column-missing:orders.code']],
  ['a column that only the base table has', `select total from open_orders`, ['column-missing:open_orders.total']],
  ['a column lost inside a subquery', `select x.total from (select id from orders) x`, ['column-missing:total']],
  ['too many values', `insert into customers values ({id}, {s}, 1)`, ['insert-width:customers']],
  ['a break inside a correlated subquery', `select 1 from customers c where exists (select 1 from orders o where o.customer = c.id)`, ['column-missing:orders.customer']],
] as const) test(`reports ${name}`, async () => assert.deepEqual(rules(await run(sql)), [...want]));

test('points at the exact line, also after accented text', async () => {
  const m = await run(`select 'Đã xác nhận ✓ đơn hàng' note,\n       o.total,\n       o.status\nfrom orders o`);
  assert.deepEqual(m.findings[0].wants[0].at, { file: 'a.cs', line: 4 });
});

test('migrations: drops, renames and re-adds are followed in order', async () => {
  const q = { 'a.cs': `class A { Task X(Db db) => db.Query("select old, tmp, back from t"); }` };
  const m = await scan({ ...q, 'm/1_a.sql': 'create table t(old int, tmp int, back int);', 'm/2_b.sql': 'alter table t rename column old to fresh; alter table t drop column tmp; alter table t drop column back;', 'm/10_c.sql': 'alter table t add column back text;' });
  assert.deepEqual(rules(m), ['column-missing:t.old', 'column-missing:t.tmp']);
  assert.equal(m.findings.find((f) => f.data.name === 'old')!.hint, 'fresh'); assert.deepEqual(m.findings.find((f) => f.data.name === 'tmp')!.has[0], { at: { file: 'm/2_b.sql', line: 1 }, text: 'DROP COLUMN tmp' });
});

test('only the forward half of a migration counts', async () => {
  const q = { 'a.cs': `class A { Task X(Db db) => db.Query("select a from t"); }` };
  assert.deepEqual(rules(await scan({ ...q, 'm/1.sql': '-- +goose Up\ncreate table t(a int);\n-- +goose Down\ndrop table t;', 'm/1.down.sql': 'drop table t;' })), []);
});

test('scripts that change a table wait for the one that creates it', async () => {
  const m = await scan({ 'infra/upgrade.sql': 'alter table t add column b int;', 'schema.sql': 'create table t(a int);', 'a.cs': `class A { Task X(Db db) => db.Query("select a, b, c from t"); }` });
  assert.deepEqual(rules(m), ['column-missing:t.c']);
});

test('psql commands, COPY data, functions and DO blocks do not hide the schema', async () => {
  const m = await scan({
    's.sql': `\\set ON_ERROR_STOP on\nCREATE TABLE t(a int, "Mixed" text);\nCOPY t (a) FROM stdin;\n1;drop table t;\n\\.\nCREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.a := 1; RETURN NEW; END $$;\nDO $$ BEGIN IF true THEN ALTER TABLE t ADD COLUMN b int; END IF; END $$;\nINSERT INTO t VALUES (:v, :'name');\nCREATE TABLE u(x int);`,
    'a.cs': `class A { Task X(Db db) => db.Query("select a, b, \\"Mixed\\" from t"); Task Y(Db db) => db.Query("select y from u"); }`,
  });
  assert.deepEqual(rules(m), ['column-missing:u.y']);
});

test('SQL assembled at run time is admitted as unknown', async () => {
  const m = await scan({ 'db.sql': SCHEMA, 'a.cs': `class A { Task X(Db db, string t, string w, string j) { db.Query("select nope from " + t); db.Query("select o.id from orders o " + j + " where zzz = 1"); db.Query($"select id from orders where {w}"); return db.Query("select id from orders where " + w + " and total > 1"); } }` });
  assert.deepEqual(rules(m), []); assert.ok(m.coverage.unsureQueries >= 2);
});

test('a constant table name is filled in, a constant value is not', async () => {
  const m = await scan({ 'db.sql': SCHEMA, 'a.cs': `class A { const string T = "orders"; const string Kind = "some-kind"; Task X(Db db) => db.Query($"select status from {T} where state = {Kind}"); }` });
  assert.deepEqual(rules(m), ['column-missing:orders.status']);
});

test('sentences and other languages are not mistaken for SQL', async () => {
  const m = await scan({ 'db.sql': SCHEMA, 'a.cs': `class A { string M = "Select a file from the list"; void L() { log.Info("Update orders from the queue"); throw new Exception("delete from cart failed"); } }`, 'w.ts': `const t = 'Select items from menu'; alert("insert into slot");` });
  assert.deepEqual(rules(m), []);
});

test('TypeScript and Python queries, with their own placeholders', async () => {
  const m = await scan({
    'db.sql': SCHEMA,
    'a.ts': 'export const f = (id: string) => pool.query(`select status from orders where id = $1`, [id]); export const g = (id: string) => sql`select name from customers where id = ${id}`;',
    'b.py': `import os\ndef f(cur, i):\n    cur.execute("select nmae from customers where id = %s and name = %(n)s", (i,))\n    cur.execute(f"select id from orders where id = {i}")\n    cur.execute("select id from orders where state = :state")\n`,
    'C.java': `class C { void f() { jdbc.query("select total from orders where id = ? and stat = ?", x); } }`,
  });
  assert.deepEqual(rules(m), ['column-missing:customers.nmae', 'column-missing:orders.stat', 'column-missing:orders.status']);
});

test('tables created from code and declared through an ORM count as existing', async () => {
  const m = await scan({
    'db.sql': SCHEMA, 'boot.cs': `class B { void X(Db db) { db.Exec("create table if not exists receipts(id int, hash text)"); db.Query("select hash, nope from receipts"); db.Query("select anything from tickets"); } }`,
    'Ticket.cs': `[Table("tickets")] public class Ticket { public int Id { get; set; } }`,
  });
  assert.deepEqual(rules(m), ['column-missing:receipts.nope']);
});

test('the EF Core snapshot is read as a schema', async () => {
  const m = await scan({
    'M/AppModelSnapshot.cs': `// <auto-generated />\npartial class S : ModelSnapshot { protected override void BuildModel(ModelBuilder modelBuilder) { modelBuilder.Entity("App.Order", b => { b.Property<Guid>("Id").HasColumnName("id"); b.Property<string>("State").IsRequired().HasColumnName("state"); b.HasKey("Id"); b.ToTable("orders", (string)null); }); } }`,
    'a.cs': `class A { Task X(Db db) => db.Database.SqlQuery<int>($"select state, status from orders"); }`,
  });
  assert.deepEqual(rules(m), ['column-missing:orders.status']);
});

test('another SQL dialect is declined, not misjudged', async () => {
  const m = await scan({ 'db.sql': 'CREATE TABLE Orders (id INT AUTO_INCREMENT PRIMARY KEY, note VARCHAR(50)) ENGINE=InnoDB;', 'a.cs': `class A { Task X(Db db) => db.Query("select nope from Orders"); }` });
  assert.deepEqual(rules(m), []); assert.equal(m.queries[0].unsure, 'the database is neither PostgreSQL nor SQL Server');
});

test('a broken column is traced back to the routes and screens that reach it', async () => {
  const m = await scan({
    'db.sql': SCHEMA, 'Program.cs': api('Orders.Map(app.MapGroup("/api"));'),
    'Orders.cs': `static class Orders { public static void Map(RouteGroupBuilder g) { g.MapGet("/orders", All); g.MapGet("/other", () => 1); } static async Task<int> All(Store store) => await store.Load(); }`,
    'Store.cs': `class Store { public Task<int> Load() => db.Query("select status from orders"); }`, 'web/List.tsx': `fetch('/api/orders');`, 'web/Other.tsx': `fetch('/api/other');`,
  });
  assert.deepEqual([m.findings[0].routes, m.findings[0].screens], [['GET /api/orders'], ['web/List.tsx']]);
});
