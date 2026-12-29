# Column lineage test

Checks `app/schema/columnLineage` against a real ClickHouse server, on the queries of ClickHouse's own tests. `docs/adr/0003-column-lineage.md` says which differences are expected.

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
