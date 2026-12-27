# ADR 0002: An inner table belongs to its owner

## Problem

A materialized view without `TO`, and a `TimeSeries` table, keep their rows in other tables. ClickHouse creates these inner tables itself and puts the UUID of the owner in their names:

```sql
CREATE MATERIALIZED VIEW shop.daily ENGINE = MergeTree ORDER BY id AS SELECT id FROM shop.orders
-- creates shop.`.inner_id.fb9ea748-47f3-4ce5-a565-96528d5357b8`
```

Two things follow from this:

- The UUID is different on every server. So the same schema has different names in production and in development, and a comparison must not report this as a change.
- The name does not say whose table it is. A person or an AI agent sees a table that nobody created.

Before, three features looked for such names, each with its own rule, and none of them knew the inner tables of `TimeSeries`.

## Decision

1. **The model knows the owner.** `SchemaModel` finds it once, and every table has `createdBy`: the full name of its owner, or `null`.
2. **An inner table is an object of its own.** It is shown on the canvas with its real name and an edge from its owner, and it can be opened in the sandbox.
3. **A comparison replaces the UUID by the name of the owner**, and only there: `.inner_id.<uuid>` becomes `.inner_id.daily`. The kind of a `TimeSeries` table stays: `.inner_id.samples.metrics`.
4. **The UUID is replaced in the finished text** of a definition, wherever it is.
5. **MCP keeps the real name**, because an agent may use it in a query, and adds `createdBy`.

## How we find the owner

ClickHouse 26.12 tells it in the new column `owner_table` of `system.tables`. Older servers do not have it, so we follow the rule that ClickHouse uses to fill it:

| Owner | Name of the inner table | In an `Ordinary` database, where tables have no UUID |
|---|---|---|
| Materialized view without `TO` | `.inner_id.<uuid>` | `.inner.<view>` |
| `TimeSeries` table | `.inner_id.<kind>.<uuid>` | `.inner.<kind>.<table>` |

- The UUID is the one of the owner, not of the inner table. `system.tables` has it for every table, and renaming the owner does not change it.
- The owner is always in the same database.
- There is no list of kinds. ClickHouse 26.3 has `data`, `tags` and `metrics`, 26.11 has `samples`, `recentsamples`, `tags`, `metricfamilies` and `timeranges`, and 26.12 has no `timeranges`.
- Anyone can create a table named `.inner_id.fake`. Without a matching owner it is a normal table.
- `.tmp.inner_id.<uuid>` exists only while a view refreshes. The model leaves it out.

This needs no more requests, rights or settings.

## Why replace the UUID in the text

ADR 0001 says that features never search in the text of a definition, because a word can have many meanings. `.inner_id.<uuid>` has only one, so here the search is safe.

It is also simpler. The name can be in a query, in the arguments of an engine, in a comment, or in a replication path, where ClickHouse writes it itself when the path has `{table}`. We tried to replace it place by place, and each new place was missed until somebody reported it.

The search is only for the comparison. Edges come from parsed names: a UUID in a comment does not mean that a table is read.

## The copy in the sandbox

The copy of a view writes into the copy of its inner table, which ch-flow creates as any other table.

`TimeSeries` is different: since version 10 of the table, ClickHouse does not let us choose the inner tables. So we create a real `TimeSeries` table, let ClickHouse create its inner tables, and find them by the UUID of the copy. This has four effects:

| Problem | Solution |
|---|---|
| Their names have no sandbox prefix, and the sandbox may write only to its own tables | `SandboxSession` also accepts an inner table whose owner has the prefix. It asks the server for them in every request |
| They could appear on the canvas, when the sandbox shares a database with real data | `getTables` and `getColumns` skip them by their owner |
| The browser knows only the names of the real inner tables | The copy keeps them in its comment: `shop..inner_id.*.<uuid of the real owner>` |
| Errors of ClickHouse contain the names of the copies, which are different in every sandbox | `describeSandboxError` shows the name of the real inner table. A missing right is named for the whole sandbox database: `ON flow_sandbox.*` |

ClickHouse must allow it with `enable_time_series_table`. ch-flow never turns this setting on by itself. It asks the server which value the sandbox user has. Each line wins over the ones above it:

1. The default of ClickHouse, which is off in 26.12.
2. The profile or the settings of the user.
3. `clickhouseSettings` in the config of ch-flow. `0` there turns the real copy off.

If the setting is off, the table is replaced by a `MergeTree` table, with a warning that names the setting.

## Other options

| Option | Why not |
|---|---|
| Keep the UUIDs in a comparison | Every inner table is shown as one added and one removed table |
| Replace every UUID by the same word | A table that now uses the inner table of another view would look the same |
| Replace the names before parsing | We would parse a text that the server never had. A view named `it's` broke it |
| Show an inner table as a part of its owner | It can be changed on its own, with `ALTER`, and the definition of its owner does not show this |
| Read `target_table` or `owner_table` from `system.tables` | Older versions do not have these columns, and `target_table` is empty for `TimeSeries` |
| Ask for `INNER UUID` in the `CREATE` statement | It needs a setting that a user with `readonly = 1` cannot send |

## Where to look

| What | File |
|---|---|
| Names of inner tables, and replacing the UUID | `app/schema/innerTables.ts` |
| `createdBy` and the edge from the owner | `app/schema/SchemaModel.ts` |
| Matching the tables of two databases | `prepareSide` in `app/schema/diff.ts` |
| Replacing the UUID in definitions | `ownerNames` in `app/schema/canonical.ts` |
| `createdBy` in the results of MCP tools | `describeCreation` in `app/mcp/server.ts` |
| The copy of a `TimeSeries` table | `app/sandbox/timeSeries.ts` |
| Finding its inner tables in the sandbox | `findInnerTables` in `app/sandbox/session.ts` |
| Hiding them from the canvas | `app/db/sandboxFilter.ts` |
| The rule in ClickHouse | `src/Storages/tryGetOwnerTable.cpp` |

## Consequences

- Some changes are shown twice. When the `ORDER BY` of a view changes, its inner table changes too.
- An `Ordinary` database compared with an `Atomic` one shows inner tables as added and removed, because `.inner.` and `.inner_id.` differ. `Ordinary` is deprecated, so we accept this.
- Two `TimeSeries` tables of different versions can have different kinds. A comparison shows them as added and removed, which is true.
- A `TimeSeries` table of version 9 or older can use tables that a person created instead of inner ones. They are not linked to it.
- `WindowView` is not supported. It was removed from ClickHouse, and its inner tables are normal tables for us.
- `TimeSeries` tables of version 6 and older are replaced by a `MergeTree` table in the sandbox even if the setting is on: we cannot turn their caches off.
