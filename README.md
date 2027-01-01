# Codebase to Diagram

[![npm version](https://img.shields.io/npm/v/codebase-to-diagram.svg?logo=npm)](https://www.npmjs.com/package/codebase-to-diagram)
[![npm downloads in the last 30 days](https://img.shields.io/npm/dm/codebase-to-diagram.svg)](https://www.npmjs.com/package/codebase-to-diagram)
[![Total npm downloads since launch](https://img.shields.io/endpoint?url=https%3A%2F%2Fraw.githubusercontent.com%2Fjtuongdang%2Fcodebase-to-diagram%2Fbadges%2Fnpm-downloads.json)](https://www.npmjs.com/package/codebase-to-diagram)
[![GitHub stars](https://img.shields.io/github/stars/jtuongdang/codebase-to-diagram.svg?style=flat&logo=github)](https://github.com/jtuongdang/codebase-to-diagram/stargazers)
[![CI status on main](https://github.com/jtuongdang/codebase-to-diagram/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/jtuongdang/codebase-to-diagram/actions/workflows/ci.yml)

**Find where your frontend, API, database and Docker Compose no longer agree. Get a picture of the break.**

[Tiếng Việt](README.vi.md)

![Three breaks in a sample shop: a query reads a renamed column, a screen calls a route that does not exist, and the API connects to a host that is not a service](docs/broken-shop.svg)

Each part of that shop compiles. Each part looks fine in review. It still fails in three places, because the two sides of each link live in different files and different languages.

```bash
npx codebase-to-diagram check .
```

```text
✕ Column orders.status does not exist  column-missing-1b9ec5a7
    expected by   api/Endpoints/OrderRoutes.cs:7
    found         renamed to state  db/migrations/002_order_state.sql:2
    reached from  GET /v1/shops/{shop:guid}/orders/  ←  web/src/Orders.tsx
    hint          It was renamed to state at db/migrations/002_order_state.sql:2.
```

It runs offline, needs no model or API key, and never executes the code it reads.

Requires Node.js 22 or later. To install the `c2d` command globally, run `npm install -g codebase-to-diagram`.

## What it checks

| Link | Breaks it reports |
|---|---|
| Frontend → API | No matching route, wrong method, a path that works through Vite but not through nginx |
| API → database | Missing table or column, too many values in an `INSERT`, including columns a later migration renamed or dropped |
| Containers | A host name or `depends_on` that is no service, a variable the program needs at startup and Compose does not set |

It follows the code the way it is written: request helpers, `axios.create`, props passed through components, `lazy()` imports, `MapGroup` prefixes and Express routers handed across files, nginx rewrites. PostgreSQL is read by its own parser, SQL Server by a small T-SQL reader that says "not certain" when it meets something it does not know.

## Can I trust it?

A checker that cries wolf gets switched off, so every link gets one of three answers:

- **Broken**: no plausible value of the unknown parts makes both sides agree.
- **Verified**: both ends were found, with file and line.
- **Not certain**: something is only known at run time. It is counted and explained, never reported as a break.

Measured on two real ASP.NET Core applications that were working at the time: 112 of 117 requests and 149 of 153 SQL statements were verified, with no false alarms. Then every route that a screen calls, and a sample of columns, was broken one at a time:

| Introduced break | Found |
|---|---|
| Route renamed | 76 of 77 |
| HTTP method changed | 80 of 81 |
| Column renamed | 19 of 20 |

The missed route and method are the same one: `/health`, which a second back end in that repository also answers. The missed column is one no query names.

A third application, Java on SQL Server, was not as healthy. Of its 784 statements 728 could be checked, and 14 missing tables and columns came up. Each was confirmed by searching the scripts separately: nothing creates them. Renaming a column in memory was noticed 39 times out of 40, and the 40th was again a column no query names.

Express was measured on two open source back ends, [node-express-boilerplate](https://github.com/hagopj13/node-express-boilerplate) and [a RealWorld example](https://github.com/gothinkster/node-express-realworld-example-app). All 34 routes were read correctly. Neither has a frontend, so the requests came from their own tests and comments. Two of those 33 requests had a mistyped path, and both were noticed. Then every fixed word and method that a request depends on was changed, one at a time: 69 of 74 came up as breaks and the other 5 as not certain.

This is a small sample of one style of codebase. Expect rough edges on yours, and please [report them](https://github.com/jtuongdang/codebase-to-diagram/issues).

## Privacy and security

The installed CLI analyzes files locally and does not upload source code. Running npx may download packages. The `explain` command shows file locations and structured evidence. Logs, JSON and SVG can still contain file paths, service names, routes and database structure. Review them before sharing.

Set `contents: read` in CI, use a disposable runner and keep deployment secrets out of the job. See the [security policy](SECURITY.md) and [third-party notices](THIRD_PARTY_NOTICES.md).

## In a pull request

```yaml
- uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803 # v6
  with: { persist-credentials: false }
- uses: jtuongdang/codebase-to-diagram@2b2e620142739c7bcc4ff6176388e851d3615538
```

Breaks appear as annotations on the lines that cause them. To adopt it in a project that already has some, run `c2d accept` and commit `c2d.baseline.json`. From then on only new breaks fail the check.

## With a coding agent

```bash
npx skills add jtuongdang/codebase-to-diagram
```

Then ask *"does our frontend still match the API?"* The agent runs the tool and explains the result. The tool decides what is broken and draws it, so the picture is the same every time.

## Commands

```text
c2d check [path]              compare the layers; exit 1 on a break
c2d draw  [path] -o out.svg   draw the breaks
c2d map   [path] -o out.svg   draw screens, API areas and tables
c2d explain <id> [path]       show file locations and structured evidence
c2d accept [path]             accept today's breaks
```

`check` also takes `--svg <file>`, `--json [file]`, `--format github`, `--strict` and `--lang vi`.

An optional `c2d.config.json`:

```json
{ "exclude": ["legacy"], "proxy": { "/api": "" }, "ignore": ["route-missing-4f0eb2fd"] }
```

Use `proxy` when something outside the repository rewrites paths.

## What it reads

| | Checked | Not checked yet |
|---|---|---|
| Clients | JavaScript and TypeScript: fetch, axios, ky, Angular `HttpClient`, jQuery, `XMLHttpRequest` | Generated clients, RTK Query, mobile apps |
| APIs | ASP.NET Core (minimal and controllers), Spring, FastAPI, Express 4 and 5 | NestJS, Next.js, Flask, Django, Go, Rails, Laravel and others |
| Database | PostgreSQL and SQL Server scripts, EF Core snapshots, SQL inside C#, Java, Python, JS and TS | MySQL, SQLite, Oracle. Stored procedure bodies and ORM queries are not checked |
| Runtime | Docker Compose, nginx, Vite, Angular and webpack proxies | Kubernetes, Terraform |

When it meets a backend, an ORM or a SQL dialect it cannot read, it lowers its certainty instead of guessing.

## When to use something else

- **[diagram-design](https://github.com/cathrynlavery/diagram-design)** for a diagram you will publish: it makes nicer pictures of more things.
- **[Archify](https://github.com/tt-a1i/archify)** for exploring a codebase: import graphs, cycles and hotspots, in an interactive page.
- **[drawio-skill](https://github.com/Agents365-ai/drawio-skill)** for turning Terraform, Kubernetes or SQL into a diagram you can edit.

This project answers one question they do not focus on: *do the layers still fit together, and if not, where exactly?*

More detail: [how it works](docs/how-it-works.md). MIT licensed.
