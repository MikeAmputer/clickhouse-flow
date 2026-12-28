# ADR 0003: Column lineage comes from our own resolver

## Problem

The schema model knows that `shop.totals` reads `shop.orders`. It does not know which column goes where:

```sql
CREATE VIEW shop.totals AS
SELECT customer_id, sum(amount) AS total FROM shop.orders WHERE status = 'paid' GROUP BY customer_id
```

People ask questions about columns: where does `total` come from, and what breaks if I change `amount`? ClickHouse has no table or function that answers them.

## Decision

1. **We resolve names ourselves**, from the syntax tree of our parser and the columns that are already loaded. This needs no more requests, rights or settings, and it works in the browser.
2. **Sources and influences are separate.** A source gives its value to one column. An influence only chooses, joins, groups or sorts rows, and belongs to the whole table.
3. **What we cannot follow is a gap.** We never guess, and a result without gaps is complete.
4. **It is not a part of `SchemaModel`.** `resolveColumnLineage(model)` is called only by a feature that needs it.
5. **A real server checks it**, with a script for developers. The app never asks the server.

For the view above:

| | Result |
|---|---|
| Edges | `orders.customer_id` → `totals.customer_id`, `copy` <br> `orders.amount` → `totals.total`, `aggregate` |
| Influences on `totals` | `orders.status`, `filter` <br> `orders.customer_id`, `group` |

Without the second rule, every column would depend on `status` and `customer_id`. In a view with 50 columns and 10 conditions, this is 500 more edges that say nothing about one column.

## How it works

```mermaid
flowchart LR
    M[SchemaModel] --> E[columnEdges.ts]
    E -- one query or expression --> R[columnLineage/]
    R -- sources, influences, gaps --> E
    E --> L[ColumnLineage]
```

### One query

`resolveQueryColumns` follows the name rules of the ClickHouse analyzer (`src/Analyzer/Resolve/`):

- A name is first an argument of a lambda, then an alias of the same `SELECT`, then a column of a table, and then something in the `SELECT` around it.
- An alias is not visible inside its own expression: in `sum(amount) AS amount`, the inner `amount` is the column.
- With `USING`, the value comes from the left table, for `RIGHT JOIN` from the right one, for `FULL JOIN` from both.
- `*` has no `MATERIALIZED`, `ALIAS` and `EPHEMERAL` columns.
- `UNION` matches columns by position and takes the names of the first `SELECT`.

A source has one of three transforms:

| Transform | Example |
|---|---|
| `copy` | `amount`, `amount AS a` |
| `derive` | `amount * 2`, `dictGet('shop.countries', 'title', id)` |
| `aggregate` | `sum(amount)`, `rank() OVER (ORDER BY amount)` |

If a value goes through several steps, the strongest transform wins: `round(sum(amount))` is `aggregate`.

### The whole schema

`resolveColumnLineage` adds what happens outside of queries. `via` names the way:

| `via` | What | How columns are matched |
|---|---|---|
| `query` | A view, or a dictionary with a `QUERY` | By name. A dictionary matches by position if the names differ |
| `write` | A materialized view and its target, `Buffer`, `Distributed`, a dictionary with a `TABLE` | By name. `MATERIALIZED` and `ALIAS` columns are never written |
| `default` | `DEFAULT` of a column | From other columns of the same table. Only possible: the insert may have its own value |
| `computed` | `MATERIALIZED`, `ALIAS`, `EPHEMERAL` | From other columns of the same table |

ClickHouse makes a name for an expression without an alias: `amount + 1` becomes `plus(amount, 1)`. We do not repeat these rules. Such a column of a view is matched by its position.

An edge between two tables exists only if the schema model has an edge between them too. So a feature can show columns inside the table lineage that it already has.

## Gaps

| Kind | Example |
|---|---|
| `missing-table` | The table is in a database that is not in the config |
| `unknown-columns` | `SELECT * FROM s3(...)` |
| `external-source` | `SELECT id FROM remote(...)`. As in the schema model, `remote` and `cluster` are not linked, because the table may be on another server |
| `unresolved-name` | A name that is not a known column |
| `unmatched-column` | A column of a view that its query does not return |
| `unsupported` | `untuple(...)`, pipes, the inner tables of `TimeSeries` |
| `unreadable` | Text that the parser could not read |

## Check against a real server

`EXPLAIN QUERY TREE` shows how ClickHouse resolved a query. `dev/check-columns.mjs` runs the queries of ClickHouse's own tests through both, and compares sources, transforms, influences and names. On ClickHouse 26.12.9, with tests that we did not look at while fixing the resolver:

| | Compared | Equal | Different, with a gap | Different, without a gap |
|---|---|---|---|---|
| Views | 1,665 | 1,637 (98.3%) | 24 | 4 |
| Other queries | 17,668 | 17,433 (98.7%) | 176 | 59 |

The last column is the one to look at. We know these reasons:

- **The server says less or more, and we are right.** `ARRAY JOIN n` of a `Nested` lists all of its columns, and a scalar subquery is replaced by its value.
- **A setting changes the rules**, such as `asterisk_include_alias_columns` or `prefer_column_name_to_alias`. We use the defaults.
- **Rare syntax**: `LIMIT 1 BY ALL`, `LATERAL` joins, `count(DISTINCT *)`, `USING` with the name of an alias from the same `SELECT`.
- **A part of a column** counts as the whole column: `payload.user` is `payload`, `derive`.

## Other options

| Option | Why not |
|---|---|
| Ask the server with `EXPLAIN QUERY TREE` | One more request per view. It runs scalar subqueries of the view, and needs rights to read the tables. Its text is made for people and changes between versions |
| Read `system.query_log` | It says which columns a query used, not where they go. It knows only queries that were run, and may be off |
| A library that parses SQL, such as `sqlglot` | A second parser, against ADR 0001. It does not know many ClickHouse functions and rules, and most of them do not run in the browser |
| Compile the analyzer of ClickHouse to WebAssembly | Very large, and it needs the storages and functions of the server |
| Only compare names of columns | Wrong for every alias and expression |
| Influences as sources of every column | Too many edges, see above |
| Column edges inside `SchemaModel` | Every load of the canvas would pay for something that it does not show |

## Where to look

| What | File |
|---|---|
| The entry for one query or expression | `app/schema/columnLineage/index.ts` |
| Types, and the meaning of every gap | `app/schema/columnLineage/types.ts` |
| Clauses, `UNION`, influences | `app/schema/columnLineage/queries.ts` |
| Items of a `SELECT`, `*` and its transformers | `app/schema/columnLineage/items.ts` |
| `FROM`, `JOIN`, table functions | `app/schema/columnLineage/relations.ts` |
| `WITH`, also `RECURSIVE` | `app/schema/columnLineage/commonTables.ts` |
| What a name means, and the names of output columns | `app/schema/columnLineage/identifiers.ts` |
| Functions, windows, lambdas, dictionaries | `app/schema/columnLineage/expressions.ts` |
| The list of aggregate functions | `app/schema/columnLineage/aggregates.ts` |
| Edges for the whole schema | `app/schema/columnEdges.ts` |
| The check against a server | `dev/check-columns.mjs` |

## Consequences

- No feature shows column lineage yet. MCP and the canvas can use the same result.
- Changes of the name rules in ClickHouse must be followed by hand. The check shows them.
- A new aggregate function that is not in the list gives `derive` instead of `aggregate`. Its sources are still right.
- A feature must show the gaps. A missing edge is no proof that a column is not used.
- We see only definitions. Columns that an application inserts or reads are not known.
