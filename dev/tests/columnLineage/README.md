# Column lineage test

Checks `app/schema/columnLineage` against a real ClickHouse server, on the queries of ClickHouse's own tests. How the resolver works is in [ADR 3](../../../docs/adr/0003-column-lineage.md).

It is not a part of `npm test`: run it after changing how columns are resolved.

## What is checked

| Queries | Row in the report |
|---|---|
| Of views and materialized views, as the server stores them | Views |
| On their own | `SELECT` |
| Inside `INSERT ... SELECT`, `CREATE TABLE ... AS SELECT` and `EXPLAIN` | A row for each |

Not checked here, because `EXPLAIN QUERY TREE` only knows queries: which columns of its target table a materialized view writes, defaults of columns, and columns of dictionaries. This is the work of `app/schema/columnEdges.ts`, which has unit tests.

## How to use it

You need Docker, Node.js 24 and a checkout of the [ClickHouse repository](https://github.com/ClickHouse/ClickHouse).

```bash
node --no-warnings dev/tests/columnLineage/run.mjs <path to the checkout> --sample 0.1
```

A sample of 0.1 takes about a minute, and all tests about 9 minutes with 3 servers on 6 cores.

All options, and how to check a problem again without a full run, are in the [README of the shared code](../shared/README.md).

## The report

`report.md` is for people, and `report.json` has every difference. Each query gets one result:

| Result | Meaning |
|---|---|
| Equal | The same sources, transforms, influences and names of columns |
| Server shows only a value | The server replaced a part of the query by its value, so there is nothing to compare |
| Different, with a gap | We differ, and the resolver said that something is missing |
| Different, without a gap | We differ and did not say so. **These are the mistakes to look at** |

The exit code is 1 only if the resolver threw an error, or a file failed for a reason other than a lost server.

## Results

ClickHouse 26.12.9, with all 15,925 SQL tests, on 2027-01-01:

| Queries | Compared | Equal | Server shows only a value | Different, with a gap | Different, without a gap |
|---|---|---|---|---|---|
| Views | 1,410 | 1,403 (99.5%) | 0 | 6 | 1 |
| `SELECT` | 166,333 | 164,156 (98.7%) | 308 | 1,376 | 493 |
| `INSERT ... SELECT` | 14,392 | 14,319 (99.5%) | 0 | 69 | 4 |
| `CREATE TABLE ... AS SELECT` | 775 | 769 (99.2%) | 0 | 3 | 3 |
| `EXPLAIN SELECT` | 2,776 | 2,722 (98.1%) | 0 | 32 | 22 |
| **All** | 185,686 | 183,369 (98.8%) | 308 | 1,486 | 523 |

Update the table after a full run that changes it. A few queries more or less are normal: heavy ones sometimes reach the time limit of the server.

The table does not show everything:

- An equal query may still have a gap that it should not have. The tests in `__tests__/columnLineage.test.ts` check gaps.
- Most views with parameters are not compared: the server refuses their query without a value for each parameter.

### Known differences

- **The server says less or more, and we are right.** `ARRAY JOIN n` of a `Nested` lists all of its columns, and a scalar subquery is replaced by its value. For `2 IN (SELECT tags FROM events)` it adds an `arrayJoin` of its own, which repeats the values of the set and not the rows of the query. For `id IN goods` it shows the table without its columns. The plan of a recursive `WITH` is one step, so it does not show what later rounds add: after `UNION ALL SELECT a + 1 FROM r` it still calls `a` a copy.
- **A setting changes the rules**, such as `asterisk_include_alias_columns`, `prefer_column_name_to_alias` or `flatten_nested`. We use the defaults.
- **Rare syntax**: `SELECT *` without `FROM`, `(1).*`, the same name twice in `WITH`, `USING KEY` in a recursive `WITH`, `* APPLY(f) EXCEPT(id)`, `untuple`, also inside a function of the user, `LATERAL` and `PASTE` joins, `USING` with the name of an alias from the same `SELECT`, `ARRAY JOIN loc` when `loc` is both a `Nested` and an `ALIAS` column.
- **`dummy` in a query without `FROM`.** ClickHouse reads it from `system.one`. We report it as not found, or link it to a column `dummy` of the query around it.
- **Only the server knows the columns.** `prometheusQuery`, `merge` and `remote` have them only when the query runs, and so does `format` without a list of columns. Views with parameters are here too: the test takes columns only from `system.columns`, while ch-flow reads their names from the query.
- **A part of a column** counts as the whole column: `payload.user` is `payload`, `derive`.

To see if a change made something worse, use `--baseline`.

### Steps

The report does not count the steps of `columnLineageConfig.maxSteps`. When the default of 100,000 was chosen, no query of these tests needed more than 1,300.

## What is skipped

The server decides, and the report counts every skipped query with the reason:

- **The server refused the query.** The checkout is usually newer than the image, so some functions, settings and syntax do not exist there yet: `UNKNOWN_FUNCTION`, `UNKNOWN_SETTING`, `SYNTAX_ERROR`. Other queries need files or services that we do not have, such as S3.
- **The test says that the query must fail**, as in `-- { serverError 47 }`.
- **The statement took too long, or stopped the server**: it crashed, ran out of memory, or hangs and blocks all other statements. After three stopped servers the rest of the file is left out.
- **Our parser could not read the whole query.**

These statements are never run: `INSERT`, because `EXPLAIN QUERY TREE` needs only the tables, anything about users and access, and settings that would change the check itself, such as `enable_analyzer`. Tests in `.sh` and `.sql.j2` files are only counted.

Files that stop the server on every run are in `exceptions.json`, see [Exceptions](../shared/README.md#exceptions).

## How it works

The idea: `EXPLAIN QUERY TREE` shows how ClickHouse itself resolved every name in a query. We bring this tree and the result of our resolver to the same form, and compare them.

Choosing the files, starting the servers, what happens when a server is lost, and writing the report are the same for all tests: see [How a run works](../shared/README.md#how-a-run-works). The rest is below.

### 1. Run a file

A file gets a database of its own and is split into statements. They are taken in order:

1. **A query** is compared, see below. It can stand alone or inside `INSERT ... SELECT`, `CREATE TABLE ... AS SELECT` or `EXPLAIN`. The same query is skipped if nothing has changed since it was compared.
2. **A statement that changes the schema or the settings** is run, so later queries see the right tables. `SYSTEM SYNC REPLICA` is run too: it waits until an `ALTER` of a replicated table is done. Its text is changed a little, because only the columns of a table matter:

   | In the test | We run |
   |---|---|
   | `CREATE TABLE ... AS SELECT` | The same with `EMPTY` |
   | `CREATE MATERIALIZED VIEW ... POPULATE` | The same without `POPULATE` |
   | `disk = disk(type = s3, ...)` | `disk = 'default'` |

3. **After a new view**, its query is compared too, in the form in which the server stores it.
4. **Anything else**, such as inserting rows, is left out.

### 2. Compare a query

For `SELECT user, sum(amount) AS total FROM orders WHERE status = 'paid' GROUP BY user`:

1. The server gets `EXPLAIN QUERY TREE passes = 1` with the query. One pass resolves the names, and does not optimize the query yet.
2. `queryTree.mjs` follows each output column down to columns of tables, through subqueries, `WITH`, `UNION` and joins:

   | Output column | Made from | How |
   |---|---|---|
   | `user` | `orders.user` | `copy` |
   | `total` | `orders.amount` | `aggregate` |

   If a column is reached in several ways, the strongest one counts: `aggregate`, then `derive`, then `copy`.
3. It also collects the columns that affect the rows: `orders.status` as `filter`, and `orders.user` as `group`.
4. The resolver gets the same query, and the columns of the tables from `system.columns`.
5. `compare.mjs` compares the number of columns, their sources, how they are made, their names, and what affects the rows. Names are compared only where the resolver says that it knows the exact name. Columns of table functions, such as `numbers()`, are left out, because they belong to no table.
6. If all of this is the same, the query is equal. Otherwise it is a difference: with a gap if the resolver reported one, and without a gap if not.

## Files

| File | What it does |
|---|---|
| `run.mjs` | The starting point |
| `checkFile.mjs` | Runs one test file |
| `catalog.mjs` | Reads the columns of the tables |
| `queryTree.mjs` | Reads the answer of the server |
| `compare.mjs` | Compares one query |
| `report.mjs` | Titles and sections of the report |
| `exceptions.json` | Files that are left out, with the reasons |
| `../shared/` | The code that all tests share, see its [README](../shared/README.md) |
