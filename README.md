# ch-flow

[![GitHub release](https://img.shields.io/github/v/release/MikeAmputer/clickhouse-flow)](https://github.com/MikeAmputer/clickhouse-flow/releases)
[![Docker](https://img.shields.io/badge/docker-ch--flow-blue?logo=docker)](https://hub.docker.com/r/mikeamputer/ch-flow)
[![GHCR](https://img.shields.io/badge/ghcr.io-ch--flow-blue?logo=github)](https://github.com/MikeAmputer/clickhouse-flow/pkgs/container/ch-flow)
[![Wiki](https://img.shields.io/badge/wiki-docs-lightgrey?logo=github)](https://github.com/MikeAmputer/clickhouse-flow/wiki)

Web service for visualizing ClickHouse data flows. It helps developers understand how data moves through their tables, views and materialized views, and how one database differs from another.

It is especially useful in local and dev environments, where the schema changes often and you want to see what a new materialized view or migration did. With secure connections and database comparison, it works for staging and production too.

> [!NOTE]
> This is an unofficial tool and is not affiliated with or endorsed by ClickHouse Inc.
> 
> "ClickHouse" is a registered trademark of ClickHouse Inc. — [clickhouse.com](https://clickhouse.com/)

<p align="center">
  <img src="docs/screenshots/data-flow.png" alt="Data flow graph of a demo shop database" width="75%"/>
</p>

- **Data flow graph.** Trace where the data of a table comes from and what depends on it as a directed acyclic graph (DAG), including joins, dictionaries and `Distributed` tables.
- **Database comparison.** See added, removed and changed tables, columns and dependencies between two databases, such as dev and prod, with a side-by-side diff of each definition. [Learn more](https://github.com/MikeAmputer/clickhouse-flow/wiki/Database-Comparison)
- **Sandbox.** Run test data through an empty copy of a data flow and see what every view does to it. Type, paste, generate or copy rows. Off by default. [Learn more](https://github.com/MikeAmputer/clickhouse-flow/wiki/Sandbox)
- **MCP server for AI agents.** Let an agent explore your schema, data lineage, table stats and differences between two databases. Read-only, and off by default. [Learn more](https://github.com/MikeAmputer/clickhouse-flow/wiki/MCP-Server)
- **Search.** Find tables and columns, fields of `Nested` columns and values of `Enum` columns with `Ctrl+F`.
- **Nested, Tuple and Enum columns.** Expand them into a row per field or value, at any depth. [Learn more](https://github.com/MikeAmputer/clickhouse-flow/wiki/Usage#nested-tuple-and-enum-columns)
- **Live table stats.** Check size, rows, parts and last modified on demand, or the refresh state of refreshable materialized views.
- **Multiple environments.** Switch between several databases, on the same or different servers.
- **Secure connections.** Connect over TLS with a public or private certificate authority, with mutual TLS, or with a client certificate login. Optional. [Learn more](https://github.com/MikeAmputer/clickhouse-flow/wiki/Secure-Connections)
- **Export.** Save the whole graph or the selected tables as `PDF` or `SVG`.

**Compare two databases**

<p align="center">
  <img src="docs/screenshots/comparison.png" alt="Two databases compared in one graph, with added, removed and changed tables marked" width="75%"/>
</p>

**Try test data in the sandbox**

<p align="center">
  <img src="docs/screenshots/sandbox.png" alt="Sandbox with test rows in the orders table below its data flow" width="75%"/>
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

## Actions

- Most actions live in the right-click context menu. Its entries differ depending on what you click (the background, a table or a stats node) and on what is selected. Among them are `Show stats`, which opens a temporary stats node next to a table (times are in UTC, hover one to see it in your browser time zone), `Export as` / `Export selected as` (PDF or SVG), `Fit view` and `Lock`, which protects edges or the whole layout from accidental changes. See the [wiki](https://github.com/MikeAmputer/clickhouse-flow/wiki/Usage#context-menu) for the full list.
- `Ctrl+F` (`Cmd+F` on macOS) searches table and column names, fields of `Nested` columns and values of `Enum` columns. Matches are highlighted and other tables are faded.
- `Enter` / `Shift+Enter` steps to the next or previous match, lineage by lineage.
- To compare two databases, open one, click `Add to comparison` next to the dropdown and pick the second. Click a count such as `12 changed` to step through those tables, and `view diff` on a table to compare its definitions.
- Hold `Shift` and click tables to select several of them, or hold `Shift` and drag over the canvas to select an area. Selected tables can be dragged together.
- `Ctrl+A` (`Cmd+A` on macOS) selects every node on the canvas.
- `Esc` clears the table selection. With nothing selected, it closes the search.

## Quick Setup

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
- **Compare prod with dev.** Click `Add to comparison` and pick `music_dev` to see what the next release would change.
- **Run test data.** Right-click `plays_queue` and choose `Open in sandbox`. Import the real `songs`, generate rows in `plays_queue`, save them and look at `top_songs`.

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

To find your way around the code, start with [One schema model, built by own ClickHouse parser](docs/adr/0001-schema-model.md): it explains how ch-flow reads a schema and where to look for what.

Before opening a PR run `npm test`, `npm run lint` and `npm run typecheck`.
