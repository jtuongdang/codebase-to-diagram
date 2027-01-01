# How it works

```text
files ─ parse ─┬─ requests (js.ts) ──── proxies ───┐
               ├─ routes (one reader per backend) ─┼─ analyze.ts ─ findings ─┬─ report.ts
               ├─ SQL and schema (sql, tsql, orm) ─┤                         └─ draw.ts ─ scene.ts
               └─ Compose and env (compose, env) ──┘
```

Tree-sitter parses the code and `libpg-query` parses PostgreSQL. Nothing is imported, built or executed. `git ls-files` lists the files, with the one Git setting that could start a program switched off. The contents of `.env` files are never read.

## Values with unknown parts

A URL such as `"/api" + base + "/orders/" + order.id` is kept as a list of known text and unknown parts. When a part depends on a function parameter, every call site is visited in turn, through imports, component props and default values. That is how a finding can name the screen that wrote the path instead of the shared helper that sent it.

## Three answers

A request and a route are both patterns, so the question is whether they can describe the same path.

1. **Verified**: they line up when each unknown fills one path segment.
2. **Not certain**: they could line up if an unknown held more than that.
3. **Broken**: they cannot line up.

The second step needs a limit, or nothing is ever broken. A plain value like `order.id` may stand for several route *parameters*, but not for the *fixed words* of a route: `/orders/${order.id}` is not taken as a call to `/orders/{id}/cancel`. A variable named like a path (`path`, `url`, `suffix`), or one glued to a word, keeps full freedom.

A match can also line up by accident. When `/articles/:slug` is renamed, `/articles/${slug}` still fits `/articles/feed`, and the other way round. So a fixed word and a value named like an identifier (`id`, `slug`, `orderId`) standing for each other is not certain, on either side. `/orders/${tab}` against `/orders/open` is verified, because a name like that does choose between words.

More rules that keep it honest:

- **Fallbacks are not endpoints.** `MapFallback` answers with a 404 or the SPA page.
- **Catch-all routes** such as `/v1/{**path}` dispatch in code. If the module that owns one never spells a word of the requested path, that is reported as a warning.
- **A base address from configuration** is trusted only after another call through it has matched.
- **A prefix that all calls share** but no route has points to a gateway outside the repository.
- **Express** routers are followed from where they are created to where they are mounted, through `require`, factories, classes and loops over a route table. `app.get('*')` and 404 handlers are fallbacks. A mount that cannot be resolved, such as one built from a directory listing, lowers certainty for the calls it might serve.
- **Unsupported frameworks** lower certainty for the calls they might serve.

## SQL

Each statement is resolved with PostgreSQL's scoping rules: aliases, CTEs, lateral joins, correlated subqueries, `EXCLUDED`, `RETURNING`. An interpolated value is treated as a parameter. If a query is assembled at run time, or touches a table whose columns are not fully known, it counts as not certain.

**SQL Server** is read by `tsql.ts`, which produces the same tree as the PostgreSQL parser, so both share those rules. It differs where the databases do: names ignore case, `UPDATE o … FROM Orders o` changes the table behind the alias, `OUTPUT inserted.Id` is checked like `RETURNING`. It is not a full T-SQL parser. It throws on anything unknown, and the statement becomes not certain. Scripts are replayed through `GO`, `IF … IS NULL` guards, `sp_rename` and scripts kept in `EXEC N'…'`. Names are always compared without case, so a mistake in case on a case-sensitive database goes unnoticed.

The dialect comes from the scripts, and from the database driver when they would fit either. A repository that mixes dialects is not judged.

When migrations and a full dump disagree about a column, a query using it is not certain.

The schema is built by replaying the scripts in path order, except that a script altering a table waits for the one that creates it. A dropped or renamed column is remembered together with the migration that did it.

## Drawings

The layout is computed, so the same input gives the same bytes. Before an SVG is written, `problems()` checks by arithmetic that no text leaves its box, nothing overlaps and no line crosses a box it does not belong to. Text is measured with the widest of the fonts it may be shown in, with accents counted correctly. Red is used for breaks and nothing else. A drawing shows at most nine breaks, or nine boxes per column, and says what it left out.

## Known limits

- Requests made by back-end services and mobile apps are not read, so a route without callers is not called unused.
- With several databases in one repository, their tables are treated as one set. So are the routes of several back ends: if two of them answer `/health`, losing one goes unnoticed.
- Header, body and response shapes are not compared, only paths and methods.
- Environment variables are reported only when they are read unconditionally at startup.
