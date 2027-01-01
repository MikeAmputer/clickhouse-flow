# ADR 0001: One schema model, built by own ClickHouse parser

## Problem

ch-flow needs facts that ClickHouse keeps only inside the text of `CREATE` statements: what a view reads, where it writes, which table a `Distributed` table points to. Before, each feature searched this text with its own regular expressions. Every new corner case had to be fixed in several places.

## Decision

1. We parse SQL in one place, `app/schema/parser/`. It is written in TypeScript and follows the C++ parser of ClickHouse.
2. Each definition is parsed into one `ObjectDefinition`. All definitions together make one `SchemaModel`.
3. Features take facts from the model. They never search in the text of a definition.

Other options:

| Option | Why not |
|---|---|
| Regular expressions | They cannot follow nested queries, strings and comments |
| The C++ parser inside our Docker image | Hard to build for each platform, and it cannot run in the browser |
| Ask the server (`EXPLAIN AST`) | One more request per object, and the result has no positions in the text. We use the server only to test our parser |

## How the model is built

```mermaid
flowchart LR
    T[system.tables] --> M[SchemaModel]
    C[system.columns] --> M
    T -- create_table_query --> P[parser] --> D[ObjectDefinition] --> M
    M --> Canvas
    M --> Comparison
    M --> MCP
    M --> Sandbox
```

1. **Two requests**, sent at the same time: `getTables` (`app/db/tables.ts`) and `getColumns` (`app/db/columns.ts`). They read only the configured databases and skip the tables of sandboxes. Their rows are `ChTable` and `ChColumn`: the prefix `Ch` means that the type is a row read directly from ClickHouse.
2. **Parse.** `readDefinition` in `definition.ts` parses `create_table_query` of each object. `names.ts` finds every name that the statement uses. The folder `rules` says how to read each function and engine. Some of them, such as `remote`, `dictGet` or `Distributed`, get a table in their arguments, and it is read in every form that ClickHouse accepts.
3. **Connect.** `references.ts` turns these names into full table names. `SchemaModel` creates an edge when it knows both tables. If one is missing, it adds an unresolved reference.

### What is `ObjectDefinition`?

The parser returns a syntax tree: it says how a statement is written. `ObjectDefinition` says what the statement means for ch-flow. It keeps the tree and adds ready answers, so that features do not have to search the tree.

For example, this statement:

```sql
CREATE TABLE shop.orders (...) ENGINE = Distributed('main', '', 'orders_local')
```

| | Result |
|---|---|
| Syntax tree | A table with the engine `Distributed` and three string arguments |
| `ObjectDefinition` | `distributed = { cluster: 'main', localTable: 'shop.orders_local' }` |

`ObjectDefinition` knows that the second argument is a database, and that an empty one means the database of the table itself. Its other fields work in the same way: the target of a `Buffer`, the source of a dictionary, the refresh schedule, the projections. The comment at the top of `definition.ts` lists all of them.

It describes one object and knows nothing about the others. `SchemaModel` connects them.

### What the model contains

Some facts come ready from the server, so we do not parse them: columns with their types, and the sorting, primary, partition and sampling keys.

The model has five methods:

| Method | Returns |
|---|---|
| `getTables(mapper)` | Every object: its kind, its row from `system.tables`, its columns and its `ObjectDefinition` |
| `getEntries()` | The same objects by their full name, such as `shop.orders` |
| `getEdges()` | `{ source, target, type }`, where the type is `data`, `join` or `distributed` |
| `getDataFlow()` | The same, and an edge from the table behind a materialized view with `TO`, a `Buffer` or a written `Distributed` table to the readers of this object. For following data, not for drawing |
| `getUnresolvedReferences()` | Names that point to tables we did not load. A dictionary without a database is not one of them: it may come from the server config |

The schema is not cached. Each load of the canvas, each opened sandbox and each MCP call that needs the schema reads it again and builds a new model. For the canvas and the comparison, this happens in the browser. For MCP and the sandbox, it happens on the server.

## From ClickHouse C++ to TypeScript

All parser files are in `app/schema/parser/`. The comment at the top of each file explains it and shows the syntax it reads.

| File | What it does | ClickHouse source in `src/Parsers/` |
|---|---|---|
| `index.ts` | The entry: other code imports only from here | |
| `lexer.ts` | Splits text into tokens | `Lexer.cpp` |
| `Cursor.ts` | Holds the position in the tokens and moves it | |
| `statements.ts` | Reads `CREATE` statements | `ParserCreateQuery.cpp`, `ParserDictionary.cpp`, `ParserRefreshStrategy.cpp`, `ParserViewTargets.cpp` |
| `queries.ts` | Reads `SELECT` queries | `ParserSelectQuery.cpp`, `ParserTablesInSelectQuery.cpp`, `ParserWithElement.cpp`, `ParserPipeOperators.cpp` |
| `expressions.ts` | Reads expressions: names, numbers, calls | `ExpressionListParsers.cpp`, `ExpressionElementParsers.cpp` |
| `operators.ts` | Lists the operators and their priorities | `ExpressionListParsers.cpp` |
| `dataTypes.ts` | Reads data types | `ParserDataType.cpp` |
| `intervals.ts` | Lists the units of time | `parseIntervalKind.cpp` |
| `text.ts` | Removes and adds quotes | `parseComplexEscapeSequence` in `src/IO/ReadHelpers.cpp` |
| `ast.ts` | Types of the syntax tree | |
| `nodes.ts` | Small helpers for nodes | |
| `walk.ts` | Visits every expression and table in the tree | |

Only the lexer is a direct port. The other files follow the same grammar with simpler code:

| C++ | TypeScript |
|---|---|
| A parser class with `parseImpl(pos, node, expected)` | A function that takes a `Cursor` and returns a node |
| Returns `false`, and the position goes back | `fail()`, caught by `cursor.attempt()`, which moves the position back |
| `ParserKeyword`, `ParserToken`, `ParserList` | `cursor.takeKeyword()`, `cursor.takeSymbol()`, `cursor.list()` |
| `AST*` classes | Plain types in `ast.ts`. `walk.ts` visits them |

We differ from ClickHouse on purpose in three ways:

- **Positions.** Nodes have `start` and `end` in the source text, so we can replace one part and keep the rest exactly as it was.
- **Errors.** The first pass is strict. If it fails, a second pass skips what it cannot read and lists it in `unreadable`. The definition keeps these parts too.
- **No validation.** The server has already accepted the statement, so we do not check it, and we accept clauses in any order.

The parser does not know what a function means: `dictGet(d, 'title', id)` is only a call with three arguments. What they mean is in one folder, `app/schema/rules/`, and every feature reads calls through it:

| File | Rules for |
|---|---|
| `functions.ts` | Functions: which argument is a table, which names columns, what multiplies rows, which arguments only choose the value, what reaches files or services outside. `readCall` applies them to a call |
| `engines.ts` | Engines: which argument is a table, a cluster, a path, a host or a password. Also how to remove replication |
| `functionColumns.ts` | The columns that a table function returns: always the same ones, or those written in the call |
| `expressions.ts` | Lambdas, `AND`, tuples and arguments with names, which the parser also returns as calls. Also positions, as in `ORDER BY 1` |
| `tableArguments.ts` | All ways to write the name of a table in an argument |
| `possibleTables.ts` | The tables that `merge()`, `remote()`, `ENGINE = Alias` or a `dictGet()` with a computed name may read without a link |
| `aggregates.ts` | The list of aggregate functions |

To support a new function or engine, add one line to the list in `functions.ts` or `engines.ts`. The lists of those that take a table follow `src/Databases/DDLDependencyVisitor.cpp`, and the tests take their cases from them.

Some table functions read a table that they name, and get a link only if we know that it is this one:

| Function | Link | Why |
|---|---|---|
| `loop(shop.orders)`, `mergeTreeIndex('shop', 'orders')`, `timeSeriesData(shop.metrics)` | Yes | Always one table of the same server |
| `loop(view(SELECT ...))`, `viewIfPermitted(SELECT ... ELSE loop(...))` | To the tables inside | `rowsFrom` in `functions.ts` says which argument the rows come from |
| `remote('host', shop.orders)`, `cluster(...)` | No | The table may be on another server |
| `merge('shop', '^orders')` | No | It may read many tables, and others later |

`listPossibleReads` in `possibleReads.ts` finds the objects without a link that may read a table. MCP lists them as `possibleReaders`.

The name of a dictionary may also be an alias. `names.ts` follows it once, for links, comparison, the sandbox and column lineage.

A dictionary without a database that we did not load may come from the server config. The canvas and MCP do not report it as a broken link, and the sandbox does not create what reads it, because it would read real data.

The source of a dictionary may read other tables and dictionaries, in its `QUERY` or in its `WHERE`. They get links like those of a view, but a name without a database is always in `default` there, not in the database of the dictionary. `references.ts` has the rules.

A view with parameters is read like a function: `SELECT * FROM shop.recent(days = 7)`. `readViewCall` in `functions.ts` tells them apart: all arguments of such a view have names, and no function of this name is in the list. Newer versions of ClickHouse hide the values in a saved view, `shop.recent(days = '[HIDDEN]')`, so the sandbox cannot create a view that reads it. The query of a dictionary keeps them.

The parameters themselves, as in `{days:UInt32}`, are in `parameters` of the definition, with their types. The parser searches the whole statement for them, because they may stand anywhere in the query, also as the name of a column: `{column:Identifier}`.

A name after `IN` may be a table, a column or an alias. `setNames.ts` asks column lineage which one it is, so links and the sandbox follow the same order as ClickHouse.

The name of a dictionary or a table may also be computed: `dictGet(concat('shop', '.countries'), ...)`, `loop(currentDatabase(), 'orders')`. It is known only when the query runs, so there is no link. `computedNames` of the definition lists such expressions: the canvas and MCP warn about them, and the sandbox does not create such a view, unless `allowComputedNames` allows it.

A function can also reach data without naming a table, such as `file('secret.txt')` or a script. `names.ts` finds all calls, also `* APPLY(file)`, `arrayMap(file, paths)` and `arrayMap(lower | file, paths)`, where only the name is written. `app/sandbox/functions.ts` decides which of them the sandbox may create.

To support new syntax: find it in the C++ source, change the matching file, add a case to `__tests__/parser.test.ts`, then compare with a real server:

```bash
node --no-warnings dev/tests/parser/run.mjs <path to a checkout of ClickHouse>
```

## How features use the model

| Feature | Starts in | What it does with the model |
|---|---|---|
| Canvas | `app/page.tsx` | `canvas/tableProps.ts`, `columnProps.ts` and `engine.ts` prepare the text of a table. `canvas/tableLayout.ts` places tables and edges |
| Comparison | `app/canvas/comparison.ts` | `diff.ts` builds a model for each side and compares them. `canonical.ts` first removes differences that do not matter, such as spaces, quotes and the database name |
| MCP | `app/mcp/server.ts` | `lineage.ts` walks the edges. It adds `refresh` edges (`DEPENDS ON`) |
| Sandbox | `app/sandbox/actions.ts` | `selection.ts` chooses the objects, `plan.ts` writes the statements, `rewrite.ts` replaces names and engines, `functions.ts` refuses functions that reach outside, `session.ts` runs everything |

The lineage of columns is built from the finished model, see [ADR 0003](0003-column-lineage.md). The canvas shows it for one column at a time.

Every feature gets a model with all edges. Display settings only change how `join` and `distributed` edges look on the canvas and in exports.

### More requests

| Request | When | File |
|---|---|---|
| `system.tables`, `system.parts`, `system.view_refreshes` | Stats of a table, on the canvas or in MCP | `app/db/stats.ts` |
| `now()`, `errorCodeToName()` | MCP stats: the server time and the name of a refresh error | `app/db/stats.ts` |
| `system.clusters` | MCP, only when the local table of a `Distributed` table was not found: it may be on another cluster | `app/db/clusters.ts` |
| `system.databases`, `system.settings`, `system.merge_tree_settings` | Opening a sandbox: does the database exist, what does the server support | `app/sandbox/session.ts` |
| `system.tables`, `system.columns` of the sandbox | Working with a sandbox: its tables, columns, dictionaries and views | `app/sandbox/session.ts` |
| Rows of a real table | `Import` in the sandbox, if the config allows it | `app/sandbox/session.ts` |

### Helpers for text

| Need | File in `app/schema/` |
|---|---|
| Show SQL in a readable form (`sql-formatter`) | `format.ts` |
| Replace parts of a statement by position | `edits.ts` |
| Remove replication from an engine | `rules/engines.ts` |
| Names of tables that ClickHouse creates for a view or a `TimeSeries` table | `innerTables.ts` |
| Names of the columns of a view with parameters, which the server does not list | `viewColumns.ts` |
| Describe a refresh schedule | `refresh.ts` |
| Shorten long column types and list their fields or values | `nestedType.ts`, `enumType.ts` |
| Find which column a piece of text belongs to | `columnList.ts` |

## Consequences

- A parser fix helps all features at once. A parser mistake also reaches all of them, so parser changes need tests and the check against a real server.
- New ClickHouse syntax must be added by hand. Until then, only the unknown part is lost. MCP marks such an object as `partlyRead`, the sandbox does not create it, and `partlyRead.ts` writes the unknown part to the server log.
- Two searches in text stay on purpose:
  - `find_usages` in MCP looks for a word in definitions, so that it also finds names that the model does not know.
  - A comparison looks for the UUID in the names of inner tables, see [ADR 0002](0002-inner-tables.md).
