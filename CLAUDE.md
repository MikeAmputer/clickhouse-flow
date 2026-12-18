# CLAUDE.md

ch-flow: a Next.js (App Router) web app that visualizes ClickHouse data flows (tables, views, materialized views) as a DAG with React Flow. Exports to PDF/SVG. Shipped as a multi-arch Docker image (`mikeamputer/ch-flow`). Unofficial tool, not affiliated with ClickHouse Inc.

## Stack

Next.js 15 (App Router, `output: 'standalone'`), React 19, TypeScript (strict), `@xyflow/react` (graph canvas; the layered layout is our own), MUI 7 + Tailwind 4, `@clickhouse/client`, `@modelcontextprotocol/server`, `znv`/`zod` (env parsing), `jspdf`/`svg2pdf.js`/`dom-to-svg` (export), Jest 30 + Testing Library (jsdom).

## Commands

```bash
npm run dev           # dev server on :3000
npm run build         # production build (standalone)
npm test              # jest (tests live in __tests__/)
npm test -- <pattern> # single test file
npm run lint          # next lint (use lint:fix to autofix)
npm run typecheck     # tsc --noEmit
npm run format        # prettier --write . (format:check to verify)
```

Local ClickHouse for dev: `docker compose -f dev/docker-compose.yml up -d` — starts ClickHouse on `localhost:44123` (user/password `developer`, db `flow_test`) and applies `dev/migrations/*.up.sql` via ch-migrate. `app/config/dev-config.json` points at it. `.devcontainer/` is a separate Codespaces demo (bank_demo / shop_demo).

## Architecture

- `app/page.tsx` — single client page. Calls server actions, builds a `ChModel`, maps to node props, renders `ChFlowProvider`.
- `app/actions.ts` — `'use server'` actions: `getAvailableDatabases`, `getDatabaseInfo(configName)`, `getAppSettings`. Only place the client talks to ClickHouse (via server). Browser never sees connection settings.
- `app/db/` — ClickHouse client (`createClient`, `executeQuery`) and queries against `system.tables` / `system.columns` (`tables.ts`, `columns.ts`).
- `app/schema/ChModel.ts` — builds tables/columns map and **table-to-table transitions by regex-parsing `create_table_query`** (`TO`, `FROM`, optionally `JOIN` clauses; also `extractRefreshExpression` for refreshable MVs). Edge detection is regex-based, so changes here need tests.
- `app/components/` — `ChFlow` (React Flow canvas, export), `ChTableNode`/`ChTable*`/`ChEngine*`/`ChColumn` (node rendering), `DatabaseSelector`, `SqlTableInfo`.
- `app/utils/tableLayout.ts` — table placement: each lineage is laid out on its own and stacked, tables without edges form a grid below. `layerOrder.ts` assigns columns and orders them to reduce edge crossings (a table joined by only one view stays below that view's data sources); `layerPositions.ts` sets vertical positions. Distributed tables take no column: each is stacked under its local table (`satellites.ts` finds the pairs). An edge that closes a cycle leaves the left side and enters the right side of its tables, and every edge end on a side gets its own handle slot (`routeTransitions`, `assignHandles`). `cycles.ts` finds the cycles that `get_lineage` reports.
- `app/nodes/index.ts` — React Flow custom `nodeTypes` (`ch-table`).
- `app/utils/export.ts` — PDF/SVG export.
- `app/mcp/` — MCP endpoint for AI agents at `/mcp` (off by default, enabled in the dev config). `route.ts` handles access, `server.ts` defines the tools, `lineage.ts` traverses the edges of `ChModel`, `compare.ts` and `stats.ts` shape the output of those tools.
- `app/config/` — config loading. `env.ts` validates `CHF_*` env vars with zod; `index.ts` merges config file + env vars + defaults. Precedence: **env var > config file > default**. A single DB can be defined purely via `CHF_DB_*` env vars and is prepended to `databaseConfigs`. Config file path: `app/config/dev-config.json` when `NODE_ENV !== 'production'`, else `CHF_CONFIG_PATH` (default `/app/config/config.json`). Config is cached unless `CHF_CACHE_CONFIG=false`.

## MCP

The MCP tools are built on the same queries and `ChModel` as the canvas, so they are also the quickest way to check schema loading and edge detection against the dev ClickHouse, without a browser. With `npm run dev` running (if a dev server is already up on :3000, use it and don't stop it):

```bash
curl -s http://localhost:3000/mcp \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_lineage","arguments":{"connection":"flow_test","table":"long_edge_events","direction":"downstream"}}}'
```

Tools: `list_databases`, `list_tables`, `search`, `find_usages`, `get_table`, `get_lineage`, `get_table_stats`, `compare`; `"method":"tools/list"` returns their schemas. The endpoint rejects requests with an `Origin` header, so call it from a shell and not from a page.

When developing the app:

- Consider whether a change should be reflected in MCP. New object kinds, edge types or table metadata usually should; canvas-only features usually not.
- Changes to `ChModel`, `app/db/tables.ts` or `app/db/columns.ts` change MCP output too. Verify both.
- Display settings must not affect MCP results. Add new ones to the `display settings` tests in `__tests__/mcp.test.ts`.
- MCP exposes schema, lineage and table stats only: read-only, never table rows or connection settings. ClickHouse error messages can quote row values, so don't return them.
- Tool names, parameters and result shapes are user-facing. Update `MCP-Server.md` in the wiki when they change.

## Wiki

User-facing docs (config file format, `CHF_*` env vars) live in the GitHub wiki, a separate git repo (`https://github.com/MikeAmputer/clickhouse-flow.wiki.git`, branch `master`) cloned next to the main checkout as `clickhouse-flow.wiki/`. Pages: `Home.md`, `Config-File.md`, `Environment-Variables.md`, `MCP-Server.md`. Clone it there if missing, request directory access if the session lacks it, and `git pull` before reading or editing. It is committed and pushed separately from this repo; a push publishes immediately, so push only when asked.

Wikis have no pull requests and only `master` is published, so review happens before the push. When a code change needs a docs update, draft it in the local clone (uncommitted or on a local branch) and show the diff alongside the code PR. Merge into `master` and push only when asked, ideally after the release containing the feature is out.

## Conventions

- Imports use the `@/` alias (maps to repo root), e.g. `@/app/db`.
- **Tabs** for indentation in ts/tsx/js/mjs; 2 spaces for json/yml. LF line endings. Prettier: single quotes, semicolons, trailing commas, printWidth 120.
- ESLint: `no-unused-vars` and `no-explicit-any` are off.
- Processes: never leave dev servers or other long-running processes running after a task. Start them only as tracked background tasks (or the preview tools), never detached with `&`, and confirm the port is free before finishing. `npm run down` only stops Docker containers, not `next dev`.
- Scope: keep changes limited to what was asked. Don't refactor, reformat, rename, or restyle code unrelated to the task, and don't retrofit existing code to newer conventions, unless asked. Mention such opportunities instead of acting on them. The conventions below apply to code you write or modify.
- Types: be explicit. Every function (declarations, arrow functions assigned to variables, methods, exported or not) declares parameter types and an explicit return type; inline callbacks passed to `map`/`filter`/etc. may rely on inference. Annotate variables whenever the type isn't plain from the initializer (empty arrays/objects, `null` initial values, results of untyped calls) and model data with named `type`s rather than inline shapes. Never annotate types that are trivially inferable (`const n: number = 0`, `const s: string = 'a'`, `const x: Foo = new Foo()`, default parameters like `flag: boolean = false`) — it's noise and ESLint's `no-inferrable-types` flags the primitive cases. Never use `any` as a shortcut even though the lint rule is off.
- Comments: write none by default. No `//` comments, and no one-line `/** ... */` comments on fields, types, or functions — names and types should carry the meaning. The only allowed comment is a multi-line block at the top of a file that documents an external syntax or format the file handles (e.g. the grammar of the ClickHouse clause a parser targets). Don't restate what the code does, add `@param`/`@returns` tags, or document obvious behavior.
- Adding a new setting: add the type + default + env substitution in `app/config/index.ts`, the env var in `app/config/env.ts`, and, if the client needs it, expose it through `AppSettings` in `app/actions.ts`. `AppSettings` is sent to the browser, so server-only settings and secrets (such as `mcpConfig`) stay out of it. Env vars are documented in the project wiki, so note user-facing additions in the PR.
- Server-only code (config, db, ENV) must stay out of client components; reach it through server actions.

## Release

Version lives in `package.json` (`version`). `.github/workflows/release.yml` is a manual (`workflow_dispatch`) workflow: runs `npm test`, reads the version from package.json, refuses if the version tag already exists, builds multi-arch images to Docker Hub and GHCR. Bump the version with `npm version <patch|minor|major> --no-git-tag-version`, then commit.
