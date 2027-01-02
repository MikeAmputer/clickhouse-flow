# ch-flow

[![GitHub release](https://img.shields.io/github/v/release/MikeAmputer/clickhouse-flow)](https://github.com/MikeAmputer/clickhouse-flow/releases)
[![Docker](https://img.shields.io/badge/docker-ch--flow-blue?logo=docker)](https://hub.docker.com/r/mikeamputer/ch-flow)
[![GHCR](https://img.shields.io/badge/ghcr.io-ch--flow-blue?logo=github)](https://github.com/MikeAmputer/clickhouse-flow/pkgs/container/ch-flow)
[![Wiki](https://img.shields.io/badge/wiki-docs-lightgrey?logo=github)](https://github.com/MikeAmputer/clickhouse-flow/wiki)

See how data moves through your ClickHouse database: which tables feed which views, what each column is made from, and what a change would affect.

ch-flow reads your schema and draws it as a graph. Run one Docker container and point it at your server: [Quick Setup](#quick-setup), or [try the demo](#demo) in your browser.

> [!NOTE]
> This is an unofficial tool and is not affiliated with or endorsed by ClickHouse Inc.
> 
> "ClickHouse" is a registered trademark of ClickHouse Inc. — [clickhouse.com](https://clickhouse.com/)

<p align="center">
  <img src="docs/screenshots/data-flow.png" alt="Data flow graph of a demo shop database" width="75%"/>
</p>

- **Data flow graph.** See where the data of a table comes from and what depends on it, through materialized views, joins, dictionaries and `Distributed` tables. [Learn more](https://github.com/MikeAmputer/clickhouse-flow/wiki/Usage#reading-the-graph)
- **Column lineage.** Before you change a column, see what it is made from and where it is used, with the expression of each step and the columns that filter, join, group or sort its rows. [Learn more](https://github.com/MikeAmputer/clickhouse-flow/wiki/Usage#column-lineage)
- **Sandbox.** Try your materialized views on test rows before production does. ch-flow makes an empty copy of a data flow, you type, paste, generate or copy rows, and see the result of every step. Off by default. [Learn more](https://github.com/MikeAmputer/clickhouse-flow/wiki/Sandbox)
- **Database comparison.** See on the graph what differs between two databases, such as dev and prod, with a side-by-side diff of each definition. [Learn more](https://github.com/MikeAmputer/clickhouse-flow/wiki/Database-Comparison)
- **MCP server for AI agents.** Let an agent check the lineage of a column before it changes your schema. It can also read table stats and compare databases. Read-only, and off by default. [Learn more](https://github.com/MikeAmputer/clickhouse-flow/wiki/MCP-Server)

There is also:

- [Search](https://github.com/MikeAmputer/clickhouse-flow/wiki/Usage#search) for tables, columns, fields of `Nested` columns and values of `Enum` columns
- [Table stats](https://github.com/MikeAmputer/clickhouse-flow/wiki/Usage#table-stats) on demand: size, rows, parts, last modified, and the state of refreshable materialized views
- [`Nested`, `Tuple` and `Enum` columns](https://github.com/MikeAmputer/clickhouse-flow/wiki/Usage#nested-tuple-and-enum-columns) as a row per field or value, at any depth
- [Several databases](https://github.com/MikeAmputer/clickhouse-flow/wiki/Config-File#databaseconfigs) to switch between, on the same or different servers
- [Secure connections](https://github.com/MikeAmputer/clickhouse-flow/wiki/Secure-Connections) over TLS, with mutual TLS or a client certificate login
- [Export](https://github.com/MikeAmputer/clickhouse-flow/wiki/Usage#export) of the graph, the selected tables or the lineage of a column as `PDF` or `SVG`

**Follow a column from its sources to its uses**

<p align="center">
  <img src="docs/screenshots/column-lineage.png" alt="Path of the total column of the orders table through the data flow, with a panel that lists its sources and uses" width="75%"/>
</p>

**Try test data in the sandbox**

<p align="center">
  <img src="docs/screenshots/sandbox.png" alt="Sandbox with test rows in the orders table below its data flow" width="75%"/>
</p>

**Compare two databases**

<p align="center">
  <img src="docs/screenshots/comparison.png" alt="Two databases compared in one graph, with added, removed and changed tables marked" width="75%"/>
</p>

<details>
<summary><b>More screenshots</b></summary>

**Side-by-side diff of a definition**

<p align="center">
  <img src="docs/screenshots/comparison-diff.png" alt="Diff of a materialized view between two databases" width="75%"/>
</p>

**Search**

<p align="center">
  <img src="docs/screenshots/search.png" alt="Search with matching tables and columns highlighted" width="75%"/>
</p>

**Nested and Enum columns, and the query of a view**

<p align="center">
  <img src="docs/screenshots/nested-and-enum.png" alt="Expanded Nested and Enum columns next to the query of a materialized view" width="75%"/>
</p>

**Table stats**

<p align="center">
  <img src="docs/screenshots/table-stats.png" alt="Stats of a table and of a refreshable materialized view" width="75%"/>
</p>

</details>

## Why trust it

- **Safe to point at production.** The graph, column lineage and comparisons need only the right `SHOW COLUMNS`, which gives no access to rows. Table stats and MCP never read your rows either, and none of them writes anything. Every query and the rights it needs are listed. [Learn more](https://github.com/MikeAmputer/clickhouse-flow/wiki/Queries-and-Permissions)
- **Checked against a real server.** ch-flow is tested on the SQL tests of ClickHouse itself, and the results are compared with what ClickHouse 26.12 says. Its parser reads all but 9 of 215k+ statements the same way ([results](dev/tests/parser/README.md#results)), and column lineage finds the same sources for 99.5% of the views ([results](dev/tests/columnLineage/README.md#results)).
- **Measured with AI agents.** In a benchmark with Claude Haiku 5.5, an agent answered questions about a schema about as correctly with the MCP server of ch-flow as with the official one of ClickHouse, in two thirds of the time and for less than half the cost ([results](dev/tests/mcpBenchmark/README.md#results)). ch-flow does not replace the official server, which can also query your data: they work well together.
- **Says what it does not know.** What column lineage could not follow is listed under `Uncertain`, an MCP agent gets the same notes, and the sandbox says what it replaced or left out, and why.
- **Finds links that are easy to miss.** A view or a column default can also read a table through `dictGet`, `joinGet` or `IN`, and ClickHouse creates inner tables itself. All of these are on the graph.
- **Knows more than `MergeTree`.** Refreshable materialized views, views with parameters, dictionaries, `Buffer`, `Join`, `Set`, `TimeSeries` and more. See how each [table engine](https://github.com/MikeAmputer/clickhouse-flow/wiki/Table-Engines) is handled and how far it was tested.
- **Keeps the sandbox isolated.** Views and dictionaries run on copies and never write into your tables. Functions that could reach real data, files or outside services are refused unless you allow them. [Learn more](https://github.com/MikeAmputer/clickhouse-flow/wiki/Sandbox#functions-that-reach-outside)

## Quick Setup

Replace the address, the user, the password and the database with yours, then open http://localhost:3000.

bash:
```bash
docker run -d -p 3000:3000 \
  -e CHF_DB_URL="http://clickhouse:8123" \
  -e CHF_DB_USERNAME="developer" \
  -e CHF_DB_PASSWORD="developer" \
  -e CHF_DB_NAME="my_db" \
  mikeamputer/ch-flow:latest
```

PowerShell:
```powershell
docker run -d -p 3000:3000 `
  -e CHF_DB_URL="http://clickhouse:8123" `
  -e CHF_DB_USERNAME="developer" `
  -e CHF_DB_PASSWORD="developer" `
  -e CHF_DB_NAME="my_db" `
  mikeamputer/ch-flow:latest
```

Docker Compose:
```yaml
services:
  ch-flow:
    image: mikeamputer/ch-flow:latest
    environment:
      CHF_DB_URL: "http://clickhouse:8123"
      CHF_DB_USERNAME: "developer"
      CHF_DB_PASSWORD: "developer"
      CHF_DB_NAME: "my_db"
    ports:
      - "3000:3000"
```

What to put in `CHF_DB_URL` depends on where ClickHouse runs. `localhost` does not work, because inside a container it is the container itself.

| ClickHouse runs | `CHF_DB_URL` |
| --- | --- |
| On another server | Its address, such as `https://clickhouse.example.com:8443` |
| In another container, on the same Docker network | The name of the container or the Compose service, such as `http://clickhouse:8123`. With `docker run`, add `--network <name>` to join its network |
| On the same machine, or in a container with a published port | `http://host.docker.internal:8123`, with the published port. On Linux, add `--add-host=host.docker.internal:host-gateway` |

You can customize behavior using [environment variables](https://github.com/MikeAmputer/clickhouse-flow/wiki/Environment-Variables) or mounting a custom [config file](https://github.com/MikeAmputer/clickhouse-flow/wiki/Config-File).

To let AI agents connect, set `CHF_MCP_ENABLED` to `true` and point your MCP client at `http://localhost:3000/mcp`. Set `CHF_MCP_TOKEN` as well to require a token: without it, anyone who can reach ch-flow can read your table definitions.

To run test data through your data flows, enable the [sandbox](https://github.com/MikeAmputer/clickhouse-flow/wiki/Sandbox#setting-it-up). It needs a database where ch-flow may create and drop tables, and anyone who can reach ch-flow can then use it.

Published images on Docker Hub and GHCR are **multi-platform** (`linux/amd64`, `linux/arm64`). Docker selects the matching architecture automatically (including Apple Silicon).

Image is also available at GHCR: `ghcr.io/mikeamputer/ch-flow:latest`

## Demo

**Try it instantly in your browser using GitHub Codespaces:**

[![Open in GitHub Codespaces](https://github.com/codespaces/badge.svg)](https://codespaces.new/mikeamputer/clickhouse-flow?quickstart=1)

1. Click the link above to create a new Codespace
1. Wait a few minutes for the Codespace to initialize
1. Open **Ports** tab: `Ctrl+Shift+P` > `View: Toggle Ports`
1. Locate the forwarded port `3000` and open it in a new browser tab

The demo is a small music streaming service with some test data, in two versions: `music_prod` and `music_dev`. Things to try:

- **Follow the data.** Open `music_prod` and see how plays from Kafka end up in `top_songs`.
- **Look inside a table.** Expand the `Nested` column `songs` in `playlists`, and the footer of `plays` to see its keys and a projection.
- **Follow a column.** Right-click `revenue` in `revenue_daily` and choose `Show column lineage` to see what it is made from and which payments count.
- **Compare prod with dev.** Click `Add to comparison` and pick `music_dev` to see what the next release would change.
- **Run test data.** Right-click `plays_queue` and choose `Open in sandbox`. Import the real `songs`, generate rows in `plays_queue`, save them and look at `top_songs`.

## Actions

- Most actions live in the right-click context menu. Its entries differ depending on what you click (the background, a table or a stats node) and on what is selected. Among them are `Show stats`, which opens a temporary stats node next to a table (times are in UTC, hover one to see it in your browser time zone), `Export as` / `Export selected as` (PDF or SVG), `Fit view` and `Lock`, which protects edges or the whole layout from accidental changes. See the [wiki](https://github.com/MikeAmputer/clickhouse-flow/wiki/Usage#context-menu) for the full list.
- `Ctrl+F` (`Cmd+F` on macOS) searches table and column names, fields of `Nested` columns and values of `Enum` columns. Matches are highlighted and other tables are faded.
- `Enter` / `Shift+Enter` steps to the next or previous match, lineage by lineage.
- To follow a column, right-click its row and choose `Show column lineage`. Click another column to follow that one instead, and press `Esc` to leave.
- To compare two databases, open one, click `Add to comparison` next to the dropdown and pick the second. Click a count such as `12 changed` to step through those tables, and `view diff` on a table to compare its definitions.
- Hold `Shift` and click tables to select several of them, or hold `Shift` and drag over the canvas to select an area. Selected tables can be dragged together.
- `Ctrl+A` (`Cmd+A` on macOS) selects every node on the canvas.
- `Esc` clears the table selection. With nothing selected, it closes the search.

## Development

```bash
npm install
npm run dev:up       # dev ClickHouse (localhost:44123, migrations applied) + app from source on http://localhost:3000
npm run local:up     # dev ClickHouse + image built from the local Dockerfile on http://localhost:3002
npm run release:up   # dev ClickHouse + published image (always pulls the newest latest) on http://localhost:3001
npm run down         # stops and removes the whole dev project: ClickHouse and any of the above containers
```

`local:up` and `release:up` use different ports, so both can run at the same time to compare. `dev:up` leaves ClickHouse running after you stop the dev server; `npm run down` removes it.

To test a specific published version, set `CH_FLOW_VERSION` first, e.g. `CH_FLOW_VERSION=1.0.0` (PowerShell: `$env:CH_FLOW_VERSION = '1.0.0'`).

To find your way around the code, start with [One schema model, built by own ClickHouse parser](docs/adr/0001-schema-model.md): it explains how ch-flow reads a schema and where to look for what. The tests against a real ClickHouse server are in [dev/tests](dev/tests), each with a README of its own.

Before opening a PR run `npm test`, `npm run lint` and `npm run typecheck`.

## License

[MIT](LICENSE)
