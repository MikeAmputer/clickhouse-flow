# ch-flow

[![GitHub release](https://img.shields.io/github/v/release/MikeAmputer/clickhouse-flow)](https://github.com/MikeAmputer/clickhouse-flow/releases)
[![Docker](https://img.shields.io/badge/docker-ch--flow-blue?logo=docker)](https://hub.docker.com/r/mikeamputer/ch-flow)
[![GHCR](https://img.shields.io/badge/ghcr.io-ch--flow-blue?logo=github)](https://github.com/MikeAmputer/clickhouse-flow/pkgs/container/ch-flow)
[![Wiki](https://img.shields.io/badge/wiki-docs-lightgrey?logo=github)](https://github.com/MikeAmputer/clickhouse-flow/wiki)

Web service for visualizing ClickHouse data flows. Primarily designed for development environments, it helps developers quickly understand and explore data dependencies and transformation paths in their local or dev setups.

- Renders a directed acyclic graph of tables, views, and materialized views.
- Shows live table stats on demand: size, rows, parts and last modified, or the refresh state of refreshable materialized views.
- Supports export to `PDF` and `SVG` formats
- Supports multiple database configurations
- Supports secure connections of all kinds: TLS with a public or private certificate authority, mutual TLS, and login with a client certificate. See [Secure connections](https://github.com/MikeAmputer/clickhouse-flow/wiki/Secure-Connections).
- Compares the schemas of two databases, such as dev and prod, and shows added, removed and changed tables, columns and dependencies on the graph, with a side-by-side diff of each definition. See [Database comparison](https://github.com/MikeAmputer/clickhouse-flow/wiki/Database-Comparison).

<p align="center">
  <img src="https://github.com/user-attachments/assets/57b19456-3363-4c41-8306-2bf2ecc1e66f" alt="Example flow" width="75%"/>
</p>

> [!NOTE]
> This is an unofficial tool and is not affiliated with or endorsed by ClickHouse Inc.
> 
> "ClickHouse" is a registered trademark of ClickHouse Inc. — [clickhouse.com](https://clickhouse.com/)

## Actions

- Most actions live in the right-click context menu. Its entries differ depending on what you click (the background, a table or a stats node) and on what is selected. Among them are `Show stats`, which opens a temporary stats node next to a table (times are in UTC, hover one to see it in your browser time zone), `Export as` / `Export selected as` (PDF or SVG), `Fit view` and `Lock layout`. See the [wiki](https://github.com/MikeAmputer/clickhouse-flow/wiki/Usage) for the full list.
- `Ctrl+F` (`Cmd+F` on macOS) searches table and column names. Matches are highlighted and other tables are faded.
- `Enter` / `Shift+Enter` steps to the next or previous match, lineage by lineage.
- `Ctrl+A` (`Cmd+A` on macOS) selects every node on the canvas.
- `Esc` clears the table selection. With nothing selected, it closes the search.
- To compare two databases, open one, click `Add to comparison` next to the dropdown and pick the second. Click a count such as `12 changed` to step through those tables, and `view diff` on a table to compare its definitions.
- Hold `Shift` and click tables to select several of them, or hold `Shift` and drag over the canvas to select an area. Selected tables can be dragged together.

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

Published images on Docker Hub and GHCR are **multi-platform** (`linux/amd64`, `linux/arm64`). Docker selects the matching architecture automatically (including Apple Silicon).

Image is also available at GHCR: `ghcr.io/mikeamputer/ch-flow:latest`

## Demo

**Try it instantly in your browser using GitHub Codespaces:**

[![Open in GitHub Codespaces](https://github.com/codespaces/badge.svg)](https://codespaces.new/mikeamputer/clickhouse-flow?quickstart=1)

1. Click the link above to create a new Codespace
1. Wait a few minutes for the Codespace to initialize
1. Open **Ports** tab: `Ctrl+Shift+P` > `View: Toggle Ports`
1. Locate the forwarded port `3000` and open it in a new browser tab

## Development

```bash
npm install
npm run dev:up       # dev ClickHouse (localhost:44123, migrations applied) + app from source on http://localhost:3000
npm run local:up     # dev ClickHouse + image built from the local Dockerfile on http://localhost:3002
npm run release:up   # dev ClickHouse + published image (always pulls the newest latest) on http://localhost:3001
npm run down         # stops and removes the whole dev project: ClickHouse and any of the above containers
```

`local:up` and `release:up` use different ports, so both can run at the same time to compare. `dev:up` leaves ClickHouse running after you stop the dev server; `npm run down` removes it.

To test a specific published version, set `CH_FLOW_VERSION` first, e.g. `CH_FLOW_VERSION=0.5.0` (PowerShell: `$env:CH_FLOW_VERSION = '0.5.0'`).

Before opening a PR run `npm test`, `npm run lint` and `npm run typecheck`.
