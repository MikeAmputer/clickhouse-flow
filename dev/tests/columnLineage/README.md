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

A sample of 0.1 takes about a minute, and all tests about 6 minutes (3 servers, 16 cores).

| Option | Meaning | Default |
|---|---|---|
| `--sample 0.1` | Part of the test files, from 0 to 1 | `1`, all files |
| `--seed 2` | Another seed gives another sample. The same seed always gives the same files | `1` |
| `--only text` | Only files with this text in their name | |
| `--servers 2` | How many servers run at the same time | As many as the memory and cores of Docker allow |
| `--image name` | Image of the server | `clickhouse/clickhouse-server:26.12` |
| `--output folder` | Where the report goes | `reports` in this folder, ignored by git |
| `--baseline file` | A `report.json` of an earlier run: the report then lists what changed | |

To see what a change does, run the same sample before and after it:

```bash
node --no-warnings dev/tests/columnLineage/run.mjs <checkout> --sample 0.1 --output before
node --no-warnings dev/tests/columnLineage/run.mjs <checkout> --sample 0.1 --baseline before/report.json
```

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

No test is skipped by its name. The server decides, and the report counts every skipped query with the reason:

- **The server refused the query.** The checkout is usually newer than the image, so some functions, settings and syntax do not exist there yet: `UNKNOWN_FUNCTION`, `UNKNOWN_SETTING`, `SYNTAX_ERROR`. Other queries need files or services that we do not have, such as S3.
- **The test says that the query must fail**, as in `-- { serverError 47 }`.
- **The statement took too long, or stopped the server**: it crashed, ran out of memory, or hangs and blocks all other statements. After three stopped servers the rest of the file is left out.
- **Our parser could not read the whole query.**

These statements are never run: `INSERT`, because `EXPLAIN QUERY TREE` needs only the tables, anything about users and access, and settings that would change the check itself, such as `enable_analyzer`. Tests in `.sh` and `.sql.j2` files are only counted.

## How it works

The idea: `EXPLAIN QUERY TREE` shows how ClickHouse itself resolved every name in a query. We bring this tree and the result of our resolver to the same form, and compare them.

### 1. Choose the files

All `.sql` files of the test suites in `tests/queries` are listed. For a sample, each file gets a number from 0 to 1, made from the seed and its name, and files below `--sample` are taken. So a larger sample contains all files of a smaller one with the same seed.

### 2. Start the servers

- Each server is a ClickHouse container with 3 GB of memory. By default there are as many as fit into 80% of the memory of Docker, with 4 cores for each.
- The test never uses another server. It removes its containers at the end, also after `Ctrl+C`, and the next run removes those of a run that was killed.
- The servers cannot look up hosts outside, and `server.xml` and `users.xml` in `../shared/` turn off long retries.
- The tables of ClickHouse's own data sets, such as `test.hits`, are created without rows.

### 3. Run a file

Each server checks 8 files at the same time. A file gets a database of its own and is split into statements. They are taken in order:

1. **A query** is compared, see below. It can stand alone or inside `INSERT ... SELECT`, `CREATE TABLE ... AS SELECT` or `EXPLAIN`. The same query is skipped if nothing has changed since it was compared.
2. **A statement that changes the schema or the settings** is run, so later queries see the right tables. Its text is changed a little, because only the columns of a table matter:

   | In the test | We run |
   |---|---|
   | `CREATE TABLE ... AS SELECT` | The same with `EMPTY` |
   | `CREATE MATERIALIZED VIEW ... POPULATE` | The same without `POPULATE` |
   | `disk = disk(type = s3, ...)` | `disk = 'default'` |

3. **After a new view**, its query is compared too, in the form in which the server stores it.
4. **Anything else**, such as inserting rows, is left out.

### 4. Compare a query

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

### 5. When something goes wrong

| What happens | What the test does |
|---|---|
| The server refuses a query | Counts it as skipped, with the error |
| A statement takes longer than about 5 seconds | The server stops it, and the file goes on |
| A statement does not end by itself | It is stopped after 12 seconds, and the file goes on in a new session |
| A file takes longer than 3 minutes | The rest of it is left out, and the report says so |
| It cannot be stopped, or the server crashes or runs out of memory | The server is lost and gets replaced |

All files that were running on a lost server are repeated at the end, one at a time on each server. If the server is lost again, we know which statement did it: it is reported, and the file runs once more without it. After three such statements the rest of the file is left out.

### 6. Write the report

The results of all files are put together. Differences are grouped by their kind and by file, with one example for each file. With `--baseline`, the report also lists the differences that are new or gone, in the files that both runs have.

## Files

| File | What it does |
|---|---|
| `run.mjs` | The starting point |
| `checkFile.mjs` | Runs one test file |
| `catalog.mjs` | Reads the columns of the tables |
| `queryTree.mjs` | Reads the answer of the server |
| `compare.mjs` | Compares one query |
| `report.mjs` | Writes the report |
| `../shared/runTest.mjs` | Options, progress and the end of a run |
| `../shared/tests.mjs`, `statements.mjs` | Find the tests and split them into statements |
| `../shared/pool.mjs`, `worker.mjs` | Give the files out to the servers, and repeat them after a loss |
| `../shared/server.mjs`, `server.xml`, `users.xml` | One server and its settings |
