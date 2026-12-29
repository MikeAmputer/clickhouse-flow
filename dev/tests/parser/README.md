# Parser test

Checks `app/schema/parser` against the parser of a real ClickHouse server, on the statements of ClickHouse's own tests.

It is not a part of `npm test`: run it after changing the parser, or to see what a new version of ClickHouse brings.

## What is checked

`CREATE` of tables, views, materialized views, dictionaries and SQL functions, and queries: `SELECT`, `INSERT ... SELECT`, `EXPLAIN SELECT` and the query of `REPLACE ... AS SELECT`. Each statement is checked in two forms, with a row in the report for each:

| Form | Why |
|---|---|
| As the server writes it | ch-flow reads definitions from `system.tables`, where the server has already written them in its own way. **A mistake here is a mistake in the app** |
| As written in the test | Shows more syntax: other spellings, comments, short forms. ch-flow gets such texts only from the `QUERY` and `WHERE` of a dictionary, which the server keeps as the user wrote them |

These facts have to be the same:

| Facts | Of |
|---|---|
| Kind and name | All objects |
| Columns with their types and kinds of defaults, engine, `ORDER BY` and other clauses of the storage, names of settings, the table after `AS` | Tables |
| Target and `REFRESH` | Materialized views |
| Key, source and layout | Dictionaries |
| Tables with aliases, names in `WITH`, clauses such as `WHERE`, names of columns, aliases and functions | Everything, also expressions of columns and storage |

Not checked: values of literals and settings, the order and nesting of expressions, and arguments of sources of dictionaries.

## How to use it

You need Docker, Node.js 24 and a checkout of the [ClickHouse repository](https://github.com/ClickHouse/ClickHouse).

```bash
node --no-warnings dev/tests/parser/run.mjs <path to the checkout> --sample 0.1
```

All tests take about a minute and a half with 3 servers on 6 cores, so a sample is rarely needed. The image has to be ClickHouse 26.4 or newer, which has `parseQueryToJSON`.

All options, and how to check a problem again without a full run, are in the [README of the shared code](../shared/README.md).

## The report

`report.md` is for people, and `report.json` has every difference. Each statement gets one result:

| Result | Meaning |
|---|---|
| Equal | The same facts |
| Not read completely | The parser could not read a part of the text, and said so in `unreadable`, or it returned nothing |
| Read differently | The parser says that it has read everything, but a fact differs. **These are the mistakes to look at** |

Only the first fact that differs is shown for a statement.

The exit code is 1 only if the parser threw an error, or a file failed for a reason other than a lost server.

## Results

ClickHouse 26.12.9, with all 15,925 SQL tests, on 2026-12-30. The numbers are statements that differ, of all that were compared:

| Statements | As the server writes them | As written in the test |
|---|---|---|
| Tables | 6 of 27,017 | 15 of 27,019 |
| Views | 0 of 933 | 0 of 934 |
| Materialized views | 0 of 683 | 0 of 683 |
| Dictionaries | 0 of 985 | 0 of 985 |
| Functions | 0 of 141 | 0 of 141 |
| `SELECT` | 3 of 170,545 | 9 of 170,545 |
| `INSERT ... SELECT` | 0 of 12,889 | 0 of 12,889 |
| `EXPLAIN SELECT` | 0 of 2,335 | 0 of 2,335 |
| `REPLACE ... AS SELECT` | 0 of 7 | 0 of 7 |
| **All** | 9 of 215,535 | 24 of 215,538 |

One of them was not read completely, and the others were read differently. Update the table after a full run that changes it.

### Known differences

| Statement | What we do |
|---|---|
| `CREATE TABLE ... SETTINGS a = 1 SETTINGS b = 2` | Leave out the second `SETTINGS`, which belongs to the query and not to the table |
| `WITH RECURSIVE r USING KEY (x) AS ...` | Leave out the key. The tables and columns are still read |
| `SETTINGS param_x = 1` in `CREATE TABLE` | Read it as a setting. The server takes it as a query parameter |
| Names with broken UTF-8, such as `\xFF` | Show another character |
| A column named `codec` without quotes, as in `codec Nullable(String)` | Read it as a `CODEC` of the table. The server writes the name with quotes |
| `foreign key(a) references t(b)` in `CREATE TABLE` | Read `a` as a name that is used. The server leaves the key out |
| `dateAdd(day, 1, x, y)` with an argument too many | Read `y`. The server leaves it out |
| `LIMIT a FETCH FIRST 3 ROWS ONLY` | Read both. The server keeps only the last one |
| `id AUTO_INCREMENT` without a type | Give no type. The server adds `INT` |
| `ARRAY(INTEGER)` as a type | Keep the word as it is written. The server writes `Array` |
| `1 ? 2 : 3 ? 4 : 5 : 6` | Do not read it. It is a mistake of ClickHouse 26.12 to accept it, and newer versions refuse it |

To see if a change made something worse, use `--baseline`.

## What is skipped

The server decides, and the report counts every skipped statement with the reason:

- **The server refused the statement**: `SYNTAX_ERROR` for syntax that this version does not have yet, or `BAD_ARGUMENTS` if it can parse a text but `parseQueryToJSON` cannot show its tree.
- **The test says that the statement must fail**, as in `-- { clientError SYNTAX_ERROR }`, and the server cannot parse it.
- **The statement took too long, or stopped the server.**

The parser of ch-flow does not read other statements, such as `ALTER` or `CREATE USER`, or functions in WebAssembly, so they are left out. Tests in `.sh` and `.sql.j2` files are only counted.

Files that stop the server on every run are in `exceptions.json`, see [Exceptions](../shared/README.md#exceptions).

## How it works

The idea: `parseQueryToJSON` shows how ClickHouse itself reads a text. We make a list of facts from its tree and from ours, and compare the lists.

Choosing the files, starting the servers, what happens when a server is lost, and writing the report are the same for all tests: see [How a run works](../shared/README.md#how-a-run-works). The rest is below.

### 1. Read a file

1. The file is split into statements. The data of `INSERT`, `FORMAT` and `INTO OUTFILE` are left out, because only a client uses them.
2. The statements listed above are taken, and each text only once for a file.
3. The server gets up to 200 of them in one request. Nothing is created: the server only parses the texts, so the order of the statements and missing tables do not matter.

   | Function | Result |
   |---|---|
   | `parseQueryToJSON(text)` | The tree of the text |
   | `formatQuerySingleLine(text)` | The text as the server writes it. It goes through `parseQueryToJSON` too |

4. If the server refuses a request, it is split in two, until each refused statement is alone.

### 2. Compare a statement

For `CREATE TABLE orders (id UInt64, day Date DEFAULT today()) ENGINE = MergeTree ORDER BY id`:

1. Our parser reads the same text. If it returns nothing, or `unreadable` is not empty, the statement is `Not read completely`.
2. `facts.mjs` makes the lists from both trees:

   | Fact | List |
   |---|---|
   | `name` | `orders` |
   | `columns` | `id UInt64`, `day Date DEFAULT` |
   | `engine` | `MergeTree` |
   | `storage` | `ORDER BY` |
   | `names` | `id` |
   | `functions` | `today` |

3. The two trees may show the same thing in different ways. `facts.mjs` brings them together first:

   | In our tree | In the tree of the server |
   |---|---|
   | `x BETWEEN 1 AND 2` is `between` | `and`, `greaterOrEquals`, `lessOrEquals` |
   | `INTERVAL 1 DAY` is `interval` | `toIntervalDay` |
   | `CASE` is `case` | `multiIf` or `caseWithExpression` |
   | `count() FILTER (WHERE x)` is `count` with a filter | `countIf` |

   Add a pair here only if both sides mean the same. If our parser is wrong, fix the parser.

   The server also replaces some calls by quite different ones: `EXTRACT(YEAR FROM x)` becomes `toYear(x)`, and `x < ANY (SELECT ...)` becomes `x < (SELECT max(...) ...)`. `compare.mjs` does not compare the names of functions for a text with such a call.
4. `compare.mjs` compares the lists.

## Files

| File | What it does |
|---|---|
| `run.mjs` | The starting point |
| `checkFile.mjs` | Checks the statements of one test file |
| `compare.mjs` | Compares one statement |
| `facts.mjs` | Makes the facts from both trees |
| `report.mjs` | Titles and sections of the report |
| `exceptions.json` | Files that are left out, with the reasons |
| `../shared/` | The code that all tests share, see its [README](../shared/README.md) |
