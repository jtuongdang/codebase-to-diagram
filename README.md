# Codebase to Diagram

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

> The package is not on npm yet. Until it is, clone this repository, run `npm ci --ignore-scripts && npm run build`, and use `node dist/cli.js` in place of `npx codebase-to-diagram`.

## What it checks

| Link | Breaks it reports |
|---|---|
| Frontend → API | No matching route, wrong method, a path that works through Vite but not through nginx |
| API → database | Missing table or column, too many values in an `INSERT`, including columns a later migration renamed or dropped |
| Containers | A host name or `depends_on` that is no service, a variable the program needs at startup and Compose does not set |

It follows the code the way it is written: request helpers, `axios.create`, props passed through components, `lazy()` imports, `MapGroup` prefixes handed across files, nginx rewrites. SQL is read by PostgreSQL's own parser.

## Can I trust it?

A checker that cries wolf gets switched off, so every link gets one of three answers:

- **Broken**: no plausible value of the unknown parts makes both sides agree.
- **Verified**: both ends were found, with file and line.
- **Not certain**: something is only known at run time. It is counted and explained, never reported as a break.

Measured on two real ASP.NET Core applications that were working at the time: 113 of 117 requests and 149 of 153 SQL statements were verified, with no false alarms. Then a sample of routes and columns was broken, one at a time, in a copy:

| Introduced break | Found |
|---|---|
| Route renamed | 38 of 38 |
| HTTP method changed | 20 of 20 |
| Column renamed | 19 of 20 |

The one it missed was a column no query names. This is a small sample of one style of codebase. Expect rough edges on yours, and please [report them](https://github.com/jtuongdang/codebase-to-diagram/issues).

## In a pull request

```yaml
- uses: actions/checkout@v4
- uses: jtuongdang/codebase-to-diagram@main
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
c2d explain <id> [path]       show the source lines behind one finding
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
| APIs | ASP.NET Core (minimal and controllers), Spring, FastAPI | Express, NestJS, Next.js, Flask, Django, Go, Rails, Laravel and others |
| Database | PostgreSQL scripts, EF Core snapshots, SQL inside C#, Java, Python, JS and TS | SQL Server, MySQL. ORM queries are not checked |
| Runtime | Docker Compose, nginx, Vite, Angular and webpack proxies | Kubernetes, Terraform |

When it meets a backend, an ORM or a SQL dialect it cannot read, it lowers its certainty instead of guessing.

## When to use something else

- **[diagram-design](https://github.com/cathrynlavery/diagram-design)** for a diagram you will publish: it makes nicer pictures of more things.
- **[Archify](https://github.com/tt-a1i/archify)** for exploring a codebase: import graphs, cycles and hotspots, in an interactive page.
- **[drawio-skill](https://github.com/Agents365-ai/drawio-skill)** for turning Terraform, Kubernetes or SQL into a diagram you can edit.

This project answers one question they do not focus on: *do the layers still fit together, and if not, where exactly?*

More detail: [how it works](docs/how-it-works.md). MIT licensed.
