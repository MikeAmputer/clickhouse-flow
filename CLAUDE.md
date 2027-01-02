# CLAUDE.md

ch-flow: a Next.js (App Router) web app that visualizes ClickHouse data flows (tables, views, materialized views) as a DAG with React Flow. Exports to PDF/SVG. Shipped as a multi-arch Docker image (`mikeamputer/ch-flow`). Unofficial tool, not affiliated with ClickHouse Inc.

## Stack

Next.js 16 (App Router, `output: 'standalone'`), React 19, TypeScript (strict), `@xyflow/react` (graph canvas; the layered layout is our own), MUI 9 + Tailwind 4, `@clickhouse/client`, `@modelcontextprotocol/server`, `znv`/`zod` (env parsing), `jspdf`/`svg2pdf.js`/`dom-to-svg` (export), `sql-formatter` (definitions), `re2js` (patterns of ClickHouse), `@faker-js/faker` (sandbox rows, loaded on demand), Jest 30 + Testing Library (jsdom).

## Commands

```bash
npm run dev           # dev server on :3000
npm run build         # production build (standalone)
npm test              # jest (tests live in __tests__/)
npm test -- <pattern> # single test file
npm run lint          # eslint . (use lint:fix to autofix)
npm run typecheck     # tsc --noEmit
npm run format        # prettier --write . (format:check to verify)
```

Local ClickHouse for dev: `docker compose -f dev/docker-compose.yml up -d` — starts ClickHouse on `localhost:44123` (user/password `developer`, db `flow_test`), with PostgreSQL and Kafka for the external tables, and applies `dev/migrations/*.up.sql` via ch-migrate. It also applies `dev/tests/mcpBenchmark/migrations/` (`shop_prod` / `shop_dev`), which belong to the MCP benchmark: its answers depend on them, so don't change them for other reasons. `dev/dev-config.json` points at it. `.devcontainer/` is a separate Codespaces demo (`music_prod` / `music_dev`, two versions of one schema to compare, with the sandbox enabled).

## Architecture

- `docs/adr/` — decisions about the architecture. Start with `0001-schema-model.md`: how the schema model is built and used, and where to look for what.
- `app/page.tsx` — single client page. Calls server actions, builds a `SchemaModel`, maps to node props, renders `FlowCanvasProvider`.
- `app/actions.ts` — `'use server'` actions: `getAvailableDatabases`, `getDatabaseInfo`, `getComparisonInfo`, `getTableStats`, `getAppSettings`. Together with `app/sandbox/actions.ts`, the only place where the client talks to ClickHouse (via server). Browser never sees connection settings.
- `app/db/` — ClickHouse client (`createClient`, `executeQuery`) and queries against `system.tables` / `system.columns` (`tables.ts`, `columns.ts`), table stats (`stats.ts`) and error messages that are safe to show (`errors.ts`).
- `app/schema/parser/` — our own parser of ClickHouse `CREATE` statements, queries, expressions and data types. **It is the only place that parses SQL.** Every node keeps its exact range in the source text. What the parser cannot read is skipped and listed in `unreadable`, and the rest of the statement is still parsed.
- `app/schema/definition.ts` — what ch-flow knows about one object, read once from its definition: the parsed statement, engine, refresh, dictionary source and the query that ClickHouse runs to load it, projections, and every name it uses (found by `names.ts`). The name of a dictionary or a `Join` table may also be an alias (`names.ts` follows it, for all features), and the name of a dictionary or a table may be computed (`computed-name`: the sandbox does not create such a view, unless `allowComputedNames` is on). All features take facts from here. Never look for them in the text of a definition with a regex: extend the parser or `ObjectDefinition` instead.
- `app/schema/rules/` — **the only place that knows how to read a function, an engine or a lambda**: `functions.ts` (which argument is a table, a set or names of columns, which table functions get a link to their table or return the rows of another function, what multiplies rows, which arguments only choose the value, what reaches files or services outside), `engines.ts` (tables, clusters, paths, hosts and keys in the arguments, replication), `functionColumns.ts` (the columns that a table function returns), `expressions.ts` (lambdas, `AND`, tuples, positions as in `ORDER BY 1`), `tableArguments.ts` (all ways to write a table in an argument), `possibleTables.ts` (tables that `merge()`, `remote()`, `ENGINE = Alias` and the like may read without a link). Never compare the name of a function, or read an argument of an engine by its position, elsewhere: add a rule here and use `readCall` or the functions of `engines.ts`. What the sandbox does with an engine, and how the canvas shows it, stays in those features.
- `app/schema/SchemaModel.ts` — builds tables/columns map with the definition of each table, and the edges between tables with their type (`data`, `join` or `distributed`). Use `getEdges` to draw and `getDataFlow` to follow data: it also links the table behind a materialized view with `TO`, a `Buffer` or a written `Distributed` table (its storage) to who reads this object (`through`). `listStorageReads` is the only rule for that. A materialized view that runs on inserts into such an object (`triggerTable` of a definition) gets only the inserted rows, so it has no such edge. `kind` of an entry says if it is a table, a view or a dictionary: never compare names of engines for that. `references.ts` turns the names of a definition into tables. `setNames.ts` decides with column lineage if a name after `IN` is a table, a column or an alias: never guess it elsewhere. `computedNames` of a definition are names of dictionaries that nobody can know before the query runs: the link is missing, and the canvas and MCP say so. `innerTables.ts` finds the owner of a table that ClickHouse created for a materialized view or a `TimeSeries` table (`createdBy`, see `docs/adr/0002-inner-tables.md`): never look for `.inner` in a name elsewhere. `viewColumns.ts` adds the names of the columns to a view with parameters, because the server does not list them: their `type` is empty, unless the view declares its columns. `parameters` of a definition are the parameters of such a view. `lineages.ts` splits the tables into connected groups, for the layout and the sandbox, and `cycles.ts` finds the cycles that `get_lineage` reports. Changes to any of them need tests.
- `app/schema/columnLineage/` — which columns each output column of a query is made from, and which ones filter, join, multiply, group or sort the rows. A source that only chooses the value, such as the condition of `if`, has `onlyChooses`. `app/schema/columnEdges.ts` uses it for the whole `SchemaModel` and adds writes, defaults and dictionaries. `app/schema/columnTrace.ts` follows one column through these edges in both directions, and `columnSummary.ts` prepares the result for both the canvas panel and MCP. See `docs/adr/0003-column-lineage.md`. What cannot be followed goes into `gaps`: never guess, and never report a missing source without a gap. A read of a materialized view with `TO` starts at its target, a read of a `Buffer` at both tables, and a `Distributed` table and its local table are shown as one link (`linkDistributed` in `traceView.ts`). The edges keep the exact path, so change how the link looks only there. An object that may use a loaded column without a link, such as a view with `merge()`, has a gap with `mayRead` or `mayWrite` (`possibleReads.ts`). A gap that can hide only some columns, such as `untuple(tuple(id, status))`, has them in `columns`. Only `traceColumn` decides which gaps count for a column. A regular expression or a `LIKE` pattern from a definition is matched only with `app/schema/patterns.ts`, which uses RE2 as ClickHouse does, never with `RegExp`. The work for one query is limited by `columnLineageConfig.maxSteps`, and `stepLimit.ts` warns in the log when a query reaches it.
- `app/schema/diff.ts` — compares the schemas of two databases, with definitions brought to a canonical form by `canonical.ts`. It and the sandbox change a definition only by replacing ranges of its text (`edits.ts`), and remove replication from an engine with `rules/engines.ts`.
- `app/components/` — `FlowCanvas` (React Flow canvas, export), `TableNode`/`TableCard`/`TableHeader`/`Engine*`/`ColumnRow` (node rendering), `SideNodeFrame` and `SideEdge` (a node next to a table and its line, used by `StatsNode` and `QueryNode`), `DiffPanel` and `ComparisonSummary` (comparison), `DatabaseSelector`, `SqlTableInfo`.
- `app/components/columnLineage/` — the column lineage tool of the canvas: `useColumnLineage.ts` holds its state, `traceView.ts` turns a trace into marked columns, lines and the steps of the panel, and `ColumnLine` is the line between two columns. The lines are added to the edges only when they are drawn, so never put them, or a faded look of other edges, into the edge state of `FlowCanvas`. A line finds its rows on the page by `data-column`.
- `app/components/edges/` — edges between tables, with ends that can be dragged. The slots of an edge are in its data: `FlowTableEdge` draws the ends from them, not from the React Flow handles, and `edgeEnds.ts` moves a dragged end to another slot or side. Code that only these edges use belongs here, not in `app/canvas/`.
- `app/canvas/` — plain code of the canvas, without React components: texts and props of a table, comparison, search, menu, layout and export.
- `app/canvas/tableLayout.ts` — table placement: each lineage is laid out on its own and stacked, tables without edges form a grid below. `layerOrder.ts` assigns columns and orders them to reduce edge crossings (a table joined by only one view stays below that view's data sources); `layerPositions.ts` sets vertical positions. Distributed tables take no column: each is stacked under its local table (`satellites.ts` finds the pairs). An edge that closes a cycle leaves the left side and enters the right side of its tables, and every edge end on a side gets its own slot (`routeEdges`, `assignHandles`).
- `app/nodes/index.ts` — React Flow custom `nodeTypes` (`ch-table`, `ch-stats`) and `edgeTypes`.
- `app/canvas/export.ts` — PDF/SVG export, with `exportLayout.ts` and `exportSvg.ts`.
- `app/mcp/` — MCP endpoint for AI agents at `/mcp` (off by default, enabled in the dev config). `route.ts` handles access, `server.ts` defines the tools, `lineage.ts` traverses the edges of `SchemaModel`, `columnLineage.ts` shapes the trace of one column and finds the direct uses of a column, `compare.ts` and `stats.ts` shape the output of those tools.
- `app/sandbox/` — test data in an empty copy of a lineage, with the real views (off by default, enabled in the dev config, database `flow_sandbox`). `selection.ts` decides which objects are copied, for both the menu and the server; `plan.ts` composes the statements, with names rewritten by `rewrite.ts` and notes and warnings written by `descriptions.ts`, and refuses an object whose definition was read only in part; `session.ts` runs them and does every read, insert, delete and drop; `actions.ts` are its server actions; `names.ts` defines the names of the copies, `viewParameters.ts` composes the call of a view with parameters, with the values as query parameters, and `timeSeries.ts` composes the copy of a `TimeSeries` table. Nothing is kept in server memory: the browser holds the sandbox id, and a marker table in the database holds its expiry. `sweeper.ts` (started by `instrumentation.ts`) drops expired ones, `close/route.ts` is called when the tab closes. The panel is in `app/components/sandbox/`, its rows come from `fakeRows.ts`. Copy and paste use only `JSONCompactEachRowWithNamesAndTypes`: ClickHouse writes and parses the values, and `transfer.ts` only checks and counts the lines. `Save` sends rows as `JSONStringsEachRow`, or as `TSKV` when a cell needs the difference between null and the word NULL. ClickHouse parses the values in both. `cellText.ts` turns values into the text of a cell. `columnTypes.ts` parses column types, `cellValues.ts` reads and writes arrays, maps and tuples, `rowDetails.ts` decides what opens below a row. `lineBreaks.ts` keeps the line breaks of a value, which browsers remove from an `input` and change in a `textarea`: every input that may hold one goes through `TextInput`, which opens `SandboxTextBox` for it. Code that only the sandbox uses belongs here, not in `app/canvas/`, `app/schema/` or `app/utils/`.
- `app/utils/` — general helpers for any part of the app, on the server and in the browser. They import nothing from the features. `warnings.ts` writes the same warning to the log at most once an hour.
- `app/config/` — config loading. `env.ts` validates `CHF_*` env vars with zod; `index.ts` merges config file + env vars + defaults. Precedence: **env var > config file > default**. A single DB can be defined purely via `CHF_DB_*` env vars and is prepended to `databaseConfigs`. Config file path: `dev/dev-config.json` when `NODE_ENV !== 'production'`, else `CHF_CONFIG_PATH` (default `/app/config/config.json`). Config is cached unless `CHF_CACHE_CONFIG=false`.

## MCP

The MCP tools are built on the same queries and `SchemaModel` as the canvas, so they are also the quickest way to check schema loading and edge detection against the dev ClickHouse, without a browser. With `npm run dev` running (if a dev server is already up on :3000, use it and don't stop it):

```bash
curl -s http://localhost:3000/mcp \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_lineage","arguments":{"connection":"flow_test","table":"long_edge_events","direction":"downstream"}}}'
```

Tools: `list_databases`, `list_tables`, `search`, `find_usages`, `get_table`, `get_lineage`, `get_table_stats`, `compare`; `"method":"tools/list"` returns their schemas. The endpoint rejects requests with an `Origin` header, so call it from a shell and not from a page.

When developing the app:

- Consider whether a change should be reflected in MCP. New object kinds, edge types or table metadata usually should; canvas-only features usually not.
- Changes to `SchemaModel`, `app/db/tables.ts` or `app/db/columns.ts` change MCP output too. Verify both.
- Display settings must not affect MCP results. Add new ones to the `display settings` tests in `__tests__/mcp.test.ts`.
- MCP exposes schema, lineage and table stats only: read-only, never table rows or connection settings. ClickHouse error messages can quote row values, so don't return them.
- Tool names, parameters and result shapes are user-facing. Update `MCP-Server.md` in the wiki when they change.

## ClickHouse

- Never change settings of a server, a user, a profile or a real table, and never turn on a setting without the user knowing. ch-flow may only send settings with its own requests, and only those that a statement of its own cannot work without. Tables that the sandbox creates may have table settings of their own.
- Settings that allow something, such as `allow_suspicious_*`, are the user's decision. They come from the config (`sandboxConfig.clickhouseSettings`), which also wins over what ch-flow sends. Every setting that ch-flow sends is listed with its reason in `Sandbox.md` in the wiki.
- `Queries-and-Permissions.md` in the wiki lists every query of every feature, the user that runs it and the rights it needs. Update it when a query is added, changed or removed. New rights of the sandbox user also go into the setup guide in `Sandbox.md`.
- Support every column type, including rare ones: integers up to 256 bits and `Decimal`s of any size without losing digits, all variants of dates, times and intervals, geo types, `UUID`, `IPv4`/`IPv6`, `JSON`, `Variant`, `Dynamic`, `QBit`, and `AggregateFunction` / `SimpleAggregateFunction`.
- Support types inside types at any depth: `Array`, `Map`, `Tuple`, `Nested` (also with `flatten_nested = 0`, inside another `Nested` and in an `Array`), `Nullable`, `LowCardinality` and `Enum`.
- Values travel as text. Never pass one through a JavaScript number if it could lose digits.
- `Table-Engines.md` in the wiki says how each table engine is handled and how far that was tested. Update it when this changes, and mark an engine as tested only after trying it on a real server.

## Sandbox

The sandbox may share a server, and even a database, with real data. Keep these rules when changing it:

- Create a view, or point a dictionary at its source, only if everything it reads is in the sandbox. A view's target and a dictionary's connection are always composed by ch-flow, never taken from the original definition.
- Every statement that writes goes through `SandboxSession` and accepts only names with the prefix of that sandbox. The browser sends table names and values, never SQL.
- A function can reach real data without naming a table: `file()`, AI functions, scripts, and SQL functions of the user inside the `QUERY` or `WHERE` of a dictionary, or the `EXPRESSION` of its attribute. `functions.ts` refuses them. It asks the server for its custom functions each time a sandbox opens, and reads the text of the SQL ones. Every kind has its own setting in `sandboxConfig`, and all are off by default. What a setting allows gets a warning that starts with `Not isolated.` on the object that makes the call. A new function that reaches outside needs a `reach` in `app/schema/rules/functions.ts`.
- Source databases are only read, and only to copy rows, which `allowRealData = false` in `sandboxConfig` forbids. The server checks it, not only the panel. Queues such as `Kafka` are never read.
- `getTables` and `getColumns` skip sandbox names, so they don't reach the canvas, comparisons or MCP.
- Let ClickHouse do the work. Data passes through real tables, materialized views and dictionaries, and defaults, computed columns, merges and refreshes come from the server. Don't calculate or imitate their results in ch-flow.
- External tables (`Kafka`, `PostgreSQL`, `S3`, `URL`, ...) in a lineage are backed by a local table, and `Distributed` tables by the copy of their local table. The copies never read from or send to an outside system.
- A `TimeSeries` table is copied as a real one only if `enable_time_series_table` is on for the sandbox user (`timeSeries.ts`): in `clickhouseSettings`, or else in the profile or the default of the server. ch-flow asks the server for the value and never sends this setting on its own. ClickHouse then creates its inner tables without the sandbox prefix: `SandboxSession` finds them by the UUID of the copy, may write only to those and replaces their temporary names in errors, and `getTables` and `getColumns` skip them. Otherwise it is replaced by a `MergeTree` table, and the panel warns about it and names the setting.
- A `Buffer` table is copied as a `Buffer` over the copy of its target, with all limits set to 0, so that it passes rows on at once. Its link counts in `findLoopingViews`, because a loop through it would never end.
- Virtual columns of external tables, such as `_timestamp` of `Kafka`, come from a fixed list per engine in `virtualColumns.ts`. A copy gets one only if its engine has it and a view reads it from that table. Don't look them up on the server: `system.columns` doesn't have them, and `DESCRIBE` would need a setting that `readonly = 1` users can't send, or a query per column that fails when the column is missing. When one is missing from the list, add it with the type from the ClickHouse source. `_shard_num` of `Distributed` goes into the copy of its local table, so `Import` must not ask the real local table for it. `_table` and `_database` of `Merge` are not added when the server reserves these names.
- Whenever the sandbox behaves differently from production, such as a replaced table or a view that is not created, the panel must warn about it and say why and what it changes.
- `Memory` and `Log` tables become `MergeTree` only so that single rows can be deleted, as `replaceMemoryTables` and `replaceLogTables` in `sandboxConfig` say. `MergeTree` tables, without replication, and `Set`, `Join` and `Null` tables always keep their engine.
- Everything local in a lineage can be opened, and so can a local table on its own if it keeps rows. External objects on their own cannot. The tests in `__tests__/sandboxSelection.test.ts` fix these rules.
- A type that a table can have must be created, copied, shown, inserted, pasted and generated without changing the value. The exceptions are listed under `Limits` in `Sandbox.md` in the wiki. Edit composite values item by item where possible, and as text otherwise. Add new types to a migration such as `030_special_types.up.sql`, and compare values with the real table after copying and after saving them from the panel.

To check a change against the dev ClickHouse, open a sandbox for tables of different kinds (`raw_input`, `dictionary_visits`, `distributed_input`, `distributed_requests`, `buffer_orders_input`, `kafka_clicks_queue`, `refresh_source`, `cyclic_orders_local`, `standalone_logs`, `special_types`, `virtual_visits`, `memory_latest`, `null_visits_input`, `sensor_readings`, `parameter_orders`) and make sure that no `chflow_sandbox_*` and `.inner*` tables are left in `flow_sandbox` after closing it.

## Wiki

User-facing docs (usage, config file format, `CHF_*` env vars) live in the GitHub wiki, a separate git repo (`https://github.com/MikeAmputer/clickhouse-flow.wiki.git`, branch `master`) cloned next to the main checkout as `clickhouse-flow.wiki/`. Pages: `Home.md`, `Usage.md`, `Config-File.md`, `Environment-Variables.md`, `Secure-Connections.md`, `Authentication.md`, `Database-Comparison.md`, `MCP-Server.md`, `Sandbox.md`, `Table-Engines.md`, `Queries-and-Permissions.md`. Clone it there if missing, request directory access if the session lacks it, and `git pull` before reading or editing. It is committed and pushed separately from this repo; a push publishes immediately, so push only when asked.

Wikis have no pull requests and only `master` is published, so review happens before the push. When a code change needs a docs update, draft it in the local clone (uncommitted or on a local branch) and show the diff alongside the code PR. Merge into `master` and push only when asked, ideally after the release containing the feature is out.

## Tests

Every second of `npm test` is paid by each developer and pipeline, so the repository holds only tests of logic. Cover behavior that could break, not every detail.

- Commit tests of logic: SQL parsing and rewriting, schema, edge detection and lineage, comparison, database queries and errors, config, MCP, sandbox rules, value parsing and formatting.
- **Never commit UI tests**, not even for a bug fix. That means anything that:
  - renders a component or a page, or uses `render`, `screen`, `fireEvent` or snapshots;
  - checks styles, colors, sizes, positions, table placement or how an export looks;
  - checks what a menu, form, dialog or other control contains, or that a click calls its handler.
- When a component holds logic worth testing, move that logic to a plain function and test the function. A hook with logic of its own may be tested with `renderHook`, as in `__tests__/useSandbox.test.tsx`.
- To check UI while working, use the browser preview or a temporary test. Name it `__tests__/tmp-<name>.test.tsx`, run only that file with `npm test -- tmp-<name>`, and delete it before finishing the task, whether it passed or not. Never commit it, and make sure that `git status` shows no `tmp-` files.
- Tests against a real ClickHouse server live in `dev/tests/`, one folder for each, with a `README.md` that says what the test is for, how it works and how to use it. What they have in common, such as the options, is in `dev/tests/shared/` with a README of its own. They start throwaway containers of their own, never use the dev server, and write to `reports/` in their folder, which git ignores. Let the server refuse a test of ClickHouse that it cannot run, and report the reason. Only a file that stops the server on every run may be left out by its name, in the `exceptions.json` of the test, with the reason.
- After changing `app/schema/parser/`, run `node --no-warnings dev/tests/parser/run.mjs <path to a checkout of ClickHouse>`. Rows `as the server writes them` matter most. ch-flow gets texts as a user wrote them only from the `QUERY` and `WHERE` of a dictionary.
- After changing `app/schema/columnLineage/`, run `node --no-warnings dev/tests/columnLineage/run.mjs <path to a checkout of ClickHouse> --sample 0.1`, or without `--sample` for all tests.
- `dev/tests/mcpBenchmark/` compares how an AI agent answers questions with the MCP server of ch-flow, the official one of ClickHouse, both, and plain SQL. Every run uses the limits of a Claude account, so start it only when asked.
- Don't raise the run time without need: no real timers or waiting, and no module reloads per test when one load is enough.

## Conventions

- Imports use the `@/` alias (maps to repo root), e.g. `@/app/db`.
- **Tabs** for indentation in ts/tsx/js/mjs; 2 spaces for json/yml. LF line endings. Prettier: single quotes, semicolons, trailing commas, printWidth 120.
- ESLint: `no-explicit-any` is off. `no-unused-vars` allows leaving a field out, as in `const { refresh, ...size } = stats`.
- Processes: never leave dev servers or other long-running processes running after a task. Start them only as tracked background tasks (or the preview tools), never detached with `&`, and confirm the port is free before finishing. `npm run down` only stops Docker containers, not `next dev`.
- Scope: keep changes limited to what was asked. Don't refactor, reformat, rename, or restyle code unrelated to the task, and don't retrofit existing code to newer conventions, unless asked. Mention such opportunities instead of acting on them. The conventions below apply to code you write or modify.
- Bugs in reading SQL: find the layer that is wrong before fixing. If the parser, `ObjectDefinition` or `SchemaModel` misreads a definition or lacks a fact, fix it there, so that all features get the fix. Fix a feature only when the facts it gets are right and it uses them wrongly.
  - Look for the whole group, not only the reported case: other ways to write the same thing, other functions and engines, other features. The C++ source of ClickHouse usually has the full rule or list.
  - A second fix of the same kind means that a shared rule is missing: stop and suggest one.
- Types: be explicit. Every function (declarations, arrow functions assigned to variables, methods, exported or not) declares parameter types and an explicit return type; inline callbacks passed to `map`/`filter`/etc. may rely on inference. Annotate variables whenever the type isn't plain from the initializer (empty arrays/objects, `null` initial values, results of untyped calls) and model data with named `type`s rather than inline shapes. Never annotate types that are trivially inferable (`const n: number = 0`, `const s: string = 'a'`, `const x: Foo = new Foo()`, default parameters like `flag: boolean = false`) — it's noise and ESLint's `no-inferrable-types` flags the primitive cases. Never use `any` as a shortcut even though the lint rule is off.
- Names: the prefix `Ch` is only for types of rows that `app/db/` reads directly from ClickHouse, such as `ChTable` and `ChColumn`. Everything that ch-flow makes from them has no prefix: `ObjectDefinition`, `TableStats`, `TableCard`.
- Comments: none inside the code. No `//` comments, and no comments on fields, types or functions: names and types should carry the meaning. The only allowed comment is one `/** ... */` block at the top of a file.
  - Write it when the file name and the types are not enough: a central type, a ClickHouse syntax or rule, an algorithm. Every file in `app/schema/parser/` has one.
  - Components need none.
  - The first sentence says what the file is for. Then only the essentials: a short example, a ClickHouse rule that is easy to miss, the meaning of values. Don't list what the code already shows.
  - A file that follows the C++ code of ClickHouse names its source and keeps the copyright line.
  - Update it together with the code, and check its examples by running them.
- Comments and ADRs are read by an international team: simple English, short sentences, common words, compact. Prefer an example or a small table to a long explanation.
- ADRs: `docs/adr/NNNN-short-name.md`, one decision per file.
  - Write one when a decision affects several features or is hard to undo. Not for a bug fix or a normal feature.
  - Sections: problem, decision, other options and why not, how it works and where to look, consequences.
  - Keep names of files, requests and types in it up to date with the code.
- Hints: a tooltip is one sentence without a period at the end. What to do about it goes after a colon, as in `Only the whole table can be copied here: press Esc to deselect the rows`. Text shown in the page itself, such as messages and dialog descriptions, keeps normal punctuation.
- Adding a new setting: add the type + default + env substitution in `app/config/index.ts`, the env var in `app/config/env.ts`, and, if the client needs it, expose it through `AppSettings` in `app/actions.ts`. `AppSettings` is sent to the browser, so server-only settings and secrets (such as `mcpConfig` and `sandboxConfig`) stay out of it. Env vars are documented in the project wiki, so note user-facing additions in the PR.
- Server-only code (config, db, ENV) must stay out of client components; reach it through server actions.

## Release

Version lives in `package.json` (`version`). `.github/workflows/release.yml` is a manual (`workflow_dispatch`) workflow: runs `npm test`, reads the version from package.json, refuses if the version tag already exists, builds multi-arch images to Docker Hub and GHCR. Bump the version with `npm version <patch|minor|major> --no-git-tag-version`, then commit.
