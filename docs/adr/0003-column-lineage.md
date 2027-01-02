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
2. **Sources and influences are separate.** A source gives its value to one column, or chooses this value. An influence chooses, joins, multiplies, groups or sorts rows, and belongs to the whole table.
3. **What we cannot follow is a gap.** We never guess, and a result without gaps is complete.
4. **It is not a part of `SchemaModel`.** `resolveColumnLineage(model)` is called only by a feature that needs it.
5. **A real server checks it**, with a script for developers. The app never asks the server.

For the view above:

| | Result |
|---|---|
| Edges | `orders.customer_id` → `totals.customer_id`, `copy` <br> `orders.amount` → `totals.total`, `aggregate` |
| Influences on `totals` | `orders.status`, `filter`: `WHERE status = 'paid'` <br> `orders.customer_id`, `group`: `GROUP BY customer_id` |

Without the second rule, every column would depend on `status` and `customer_id`. In a view with 50 columns and 10 conditions, this is 500 more edges that say nothing about one column.

An influence has one of five kinds:

| Kind | What it does | Comes from |
|---|---|---|
| `filter` | Chooses rows | `WHERE`, also of the source of a dictionary, `PREWHERE`, `HAVING`, `QUALIFY`, `LIMIT` with `BY`, `AFTER` or `UNTIL`, `DISTINCT ON`, the right side of `EXCEPT` and `INTERSECT`, and the arguments of a table function or a view with parameters |
| `join` | Matches rows of two tables | `ON`, `USING`, `NATURAL JOIN` |
| `multiply` | Repeats a row for every item of an array | `ARRAY JOIN tags`, `arrayJoin(tags)`, `unnest(tags)` |
| `group` | Puts rows together | `GROUP BY` |
| `sort` | Orders rows | `ORDER BY` |

With `arrayJoin(tags)` and `unnest(tags)`, `tags` is a source of one column and also an influence on the whole table.

The `WATERMARK` of a `STREAM` is not an influence: it adds a time to each row and keeps all rows.

An influence comes with its conditions. A condition is split at `AND`, so that a column has only the part that uses it. `ARRAY JOIN parcels AS parcel` keeps its alias, because the next `ARRAY JOIN parcel.items` may use it.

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
- Inside one `SELECT`, an alias sees the names of the place where it is written. In `id + 1 AS a, arrayMap(id -> id + a, prices)`, the `id` in `a` is the column, not the argument. An alias inside a lambda is not visible outside of it. Older versions of ClickHouse take the argument.
- An argument that must be a function may be only its name, as in `arrayMap(lower, names)` or `arrayMap(negate | abs, prices)`. An alias or a column with this name comes first. Otherwise it is a function: no source and no gap. In `arrayMap(plus(_, id), prices)`, `_` is the argument of a lambda, and so are `_1` and `_2`. `isFunctionAt` in `rules/functions.ts` says which arguments these are.
- An alias of an outer `SELECT` is resolved in the `SELECT` that uses it. In `WITH amount > 5 AS big SELECT id FROM orders WHERE id IN (SELECT id FROM refunds WHERE big)`, `amount` is a column of `refunds`.
- After `IN`, a name is first an expression, then something in `FROM`, then a name from `WITH`, and then a table. `id IN goods` uses all columns of `goods`. The links between tables and the sandbox take this answer from here too, through `setNames.ts`.
- An alias is not visible inside its own expression: in `sum(amount) AS amount`, the inner `amount` is the column. The same holds for a subquery: in `WITH (SELECT day FROM days) AS day`, the inner `day` is the column.
- With `USING`, the value comes from the left table, for `RIGHT JOIN` from the right one, for `FULL JOIN` from both. `USING (id AS customer)` joins `id` of the left table with `customer` of the right one.
- A part of a column counts as the whole column: `payload.user` is `payload`, `derive`. The name may be in one pair of quotes, as in `` `payload.user` ``.
- A whole number in `GROUP BY`, `ORDER BY`, `LIMIT BY` or `DISTINCT ON` is the position of an item: in `SELECT status, count() FROM orders GROUP BY 1` it is `status`. `ALL` stands for all items without an aggregate function.
- A list of names after a subquery renames its columns: `(SELECT id FROM orders) AS o(x)` has `x`. After a table or a function, ClickHouse ignores the list.
- The columns of a table function are known if they are always the same, as in `numbers(10)`, or written in the call, as in `url('https://example.com', 'CSV', 'id UInt64')`. They have no sources: the lineage starts there.
- The arguments of a table function or of a view with parameters must be constants, but a subquery is one too. `FROM numbers((SELECT max(id) FROM orders))` and `FROM recent(days = (SELECT max(days) FROM settings))` read a column that decides which rows there are, so it is a `filter` with the clause `FROM`. The columns of the `SELECT` are not visible there. A name that is not an alias, such as `my_collection` in `s3(my_collection)`, means something to the function: no source and no gap. The same rule is used for `values` and `format`, although their arguments are the rows themselves. This is simpler on purpose: the link is there, only less exact. `FROM (EXPLAIN SELECT id FROM orders)` reads nothing: it only prints the plan.
- `INTERPOLATE (total AS total + step)` computes `total` in the rows that `WITH FILL` adds, so `step` is a source of `total`, always with `derive`. The inner `total` is the value of the row before.
- `*` has no `MATERIALIZED`, `ALIAS` and `EPHEMERAL` columns. `COLUMNS('^price')`, `* LIKE 'price%'` and `* ILIKE 'price%'` do find `MATERIALIZED` and `ALIAS` columns.
- Patterns are matched with RE2, as in ClickHouse, and never with `RegExp`: JavaScript reads some of them differently, such as `[[:alpha:]]`, and can be very slow on others.
- `UNION` matches columns by position and takes the names of the first `SELECT`.
- `WITH` of the first `SELECT` of a `UNION` is copied into the others, unless they have the same name in their own `WITH`. In `WITH id + 1 AS next SELECT next FROM orders UNION ALL SELECT next FROM refunds`, the second `next` uses `refunds.id`.

A source has one of three transforms:

| Transform | Example |
|---|---|
| `copy` | `amount`, `amount AS a` |
| `derive` | `amount * 2`, `dictGet('shop.countries', 'title', id)` |
| `aggregate` | `sum(amount)`, `rank() OVER (ORDER BY amount)` |

If a value goes through several steps, the strongest transform wins: `round(sum(amount))` is `aggregate`.

Some sources only choose the value, and their own value never gets into the result. They have `onlyChooses`:

| Expression | Only chooses | Gives the value |
|---|---|---|
| `if(paid, price, 0)`, `paid ? price : 0`, `multiIf`, `CASE` | `paid` | `price` |
| `sumIf(price, paid)`, `sum(price) FILTER (WHERE paid)` | `paid` | `price` |
| `argMax(price, day)` | `day` | `price` |
| `dictGet('shop.countries', 'title', id)`, `joinGet` | `id`, and the key of the dictionary | `title` of the dictionary |
| `sum(price) OVER (PARTITION BY shop ORDER BY day)` | `shop`, `day` | `price` |
| `nullIf(price, limit)`, `transform(id, [1], [price], 0)` | `limit`, `id` | `price` |
| `prices[n]`, `arraySlice(prices, n)`, `arrayExcept(prices, n)`, `mapRemove(prices, n)` | `n` | `prices` |
| `arrayFilter(x -> x > n, prices)`, `arrayFirst`, `arraySort`, `mapFilter` | `n` | `prices` |
| `topKWeighted(3)(price, n)`, `quantileExactWeighted(0.5)(price, n)`, `groupArrayInsertAt(price, n)` | `n` | `price` |
| `lagInFrame(price, n) OVER ()`, `nth_value(price, n) OVER ()` | `n` | `price` |
| `dictGetKeys('shop.countries', 'title', name)` | `name`, and `title` of the dictionary | The key of the dictionary |
| `dictGetChildren('shop.regions', id)`, `dictGetDescendants` | `id`, and the `HIERARCHICAL` attribute | The key of the dictionary |

- They are not influences: they change one column, and every row stays.
- A column that does both is a normal source: `price` in `if(price > 0, price, 0)`.
- In `price > 5 AS is_big`, the condition is the value itself, so `price` is a normal source.
- A lookup never names the key of the dictionary or the `Join` table, but the key decides which row it finds, as in `JOIN ... ON d.id = o.customer_id`. The `RANGE` columns of a dictionary are part of the key. `dictHas`, `dictIsIn`, `dictGetHierarchy` and `dictGetRoot` return no attribute: their value is made from the key, and in a hierarchy also from the `HIERARCHICAL` attribute.
- Through several steps, a source only chooses if it does so in one of them: `paid` in `round(sumIf(price, paid))`.
- A column that is a part of a calculation is a normal source, also if it is a weight or a length: `n` in `avgWeighted(price, n)`, `quantileInterpolatedWeighted(0.5)(price, n)` and `substring(title, n)`.
- A function that ch-flow does not know has only normal sources.
- The arguments of a lambda with a name are normal sources too: `flag` in `WITH (x -> if(x, price, 0)) AS f SELECT f(flag)`.

An expression is kept as it is written, so it may use names that mean nothing without the rest of the query. Each output column and each condition has `explanations` for them:

| Expression | Explanation |
|---|---|
| `item.sku` | `item = ARRAY JOIN items` |
| `p + 1` | `p = price * 2`, an alias of the same `SELECT` |
| `t.total` | `t.total = sum(price)`, a column of a subquery or of `WITH` |
| `rank() OVER w` | `w = (ORDER BY price)`, a named window |
| `total` | `total = INTERPOLATE total + step`, how `WITH FILL` computes it in the added rows |

Each `SELECT` of a `UNION` computes a column in its own way, so a column has a list of `expressions`. For `SELECT amount AS change ... UNION ALL SELECT -amount ...` the panel shows `amount` and `UNION -amount`. If a subquery has the `UNION`, its column has one explanation for each part.

We do not put the explanation into the expression: the result would be a query that nobody wrote, and `item` is one element of `items`, not the whole array. The panel lists the names once for each view, because many columns use the same ones. `nameUses` are the places of the names in the expression, so that each can be underlined and explained where it stands. They come from the parsed query, not from a search in the text: in `arrayMap(item -> item.sku, items)`, `item` is only an argument. `findName` is the only place that decides what a name means, for the sources and for the explanations.

### The whole schema

`resolveColumnLineage` adds what happens outside of queries. `via` names the way:

| `via` | What | How columns are matched |
|---|---|---|
| `query` | A view, a dictionary with a `QUERY`, or `EXPRESSION` of an attribute | By name. A dictionary matches by position if the names differ |
| `write` | A materialized view and its target, `Buffer`, the other attributes of a dictionary with a `TABLE` | By name. `MATERIALIZED` and `ALIAS` columns are never written |
| `distributed` | A `Distributed` table and its local table. The edge starts at the `Distributed` table if something writes there | By name |
| `default` | `DEFAULT` of a column | From other columns of the same table. Only possible: the insert may have its own value |
| `computed` | `MATERIALIZED`, `ALIAS`, `EPHEMERAL` | From other columns of the same table |

ClickHouse makes a name for an expression without an alias: `amount + 1` becomes `plus(amount, 1)`. We do not repeat these rules. Such a column of a view is matched by its position.

For a dictionary with a `TABLE`, ClickHouse writes the query itself. We compose the same text in `definition.ts` and resolve it like any other query:

```sql
-- id UInt64, big UInt64 EXPRESSION amount * 2 ... TABLE 'orders' WHERE 'big > 5'
SELECT `id`, (amount * 2) AS `big` FROM `shop`.`orders` WHERE big > 5
```

So `big` in `WHERE` is the attribute, and an attribute may use another one. `EXPRESSION` may also be a string with SQL in it. The links between tables and the sandbox read the same query.

Some objects only pass their rows on to a table behind them, their storage: a materialized view with `TO`, a `Buffer`, and a `Distributed` table that is written. Who reads such an object gets all rows of its storage, also those that something else has written there:

```sql
CREATE MATERIALIZED VIEW shop.online_mv TO shop.payments AS SELECT id FROM shop.online;
CREATE MATERIALIZED VIEW shop.store_mv TO shop.payments AS SELECT id FROM shop.store;
CREATE VIEW shop.total AS SELECT count() FROM shop.online_mv; -- also counts the rows of shop.store
```

An edge shows where the rows really come from. So the kinds differ, and `through` names the object in the query:

| Object | Edges to the reader | Why |
|---|---|---|
| Materialized view with `TO` | Only from its target, with `through` | The view keeps no rows |
| `Buffer` | From the `Buffer`, and from its target with `through` | It also returns the rows that are still in memory |
| `Distributed` | From the `Distributed` table | It is made to read its local tables. See the link below |

The edge from the object itself stays if the storage is not loaded or does not have the column. This is only about columns: the lineage of tables keeps the edge to every object that a definition names.

`listStorageReads` of `SchemaModel` decides which reader gets the rows of a storage:

| Reader | Rows |
|---|---|
| A view, a refreshable materialized view, a `JOIN` in any view | All rows of the storage |
| A materialized view that inserts into this object run | Only the inserted rows, so it has no edge from the storage |

`triggerTable` of a definition is the table whose inserts run the view. If this is a `Distributed` table, something must write there, even if we do not know what.

There is no edge from the storage back to the object. It would also be right, but then almost every table would be a source of the view that fills it, every such pair would look like a cycle, and a trace would need a rule to stop before a materialized view. If something reads a materialized view or a `Buffer` in this way, the panel and MCP say which rows a read of it returns.

A `Distributed` table and its local table are the same data in two places. The canvas draws a link between the two columns, without an arrow and in `distributedEdgeStyle`, as it does between the tables. The panel lists the local table below the `Distributed` table and says `Local table of visits`, or `Distributed over visits_local` in the other direction. `localTable` of the edge says which of the two is local, because the edge can start at either one. This is only the view of a path: `linkDistributed` in `traceView.ts` replaces an edge `visits_local > report` that has `distributed`. A trace itself keeps this edge, because a path from `other_mv` must reach `report`, but not a materialized view that inserts into `visits` run:

```
events_mv > visits > report
              |
other_mv > visits_local
```

If a `Distributed` table is picked, its local table is upstream too. Only this first step uses `distributedReads`.

An influence is shown in the same way. In `SELECT count() FROM visits WHERE country = 'DE'`, the trace of `visits_local.country` keeps an influence of its own, with `through` and `distributed`. The canvas and the panel start it at `visits.country`, and the link leads there from the local table.

A materialized view on another materialized view is an exception that we do not follow: ClickHouse does not run it for the rows that the other one writes, but we still show the source that its definition names.

A view with parameters is read like a function: `SELECT * FROM shop.recent(days = 7)`. It is an ordinary view for the lineage. ClickHouse does not list its columns, so `viewColumns.ts` takes their names from its query. Their types stay empty.

An edge between two tables exists only if the schema model has an edge between them too. So a feature can show columns inside the table lineage that it already has.

## Gaps

| Kind | Example |
|---|---|
| `missing-table` | A view or a dictionary reads a table in a database that is not in the config |
| `missing-target` | A materialized view, a `Buffer` or a `Distributed` table writes to a table that is not loaded |
| `missing-local-table` | The local table of a `Distributed` table is not loaded. It may be on another server |
| `unknown-columns` | `SELECT * FROM s3('https://example.com/a.csv')`, without a list of columns |
| `external-source` | `SELECT id FROM remote(...)`, also if it only filters or joins the rows. As in the schema model, `remote` and `cluster` are not linked, because the table may be on another server. |
| `other-server` | A dictionary with `HOST`, `ENGINE = Remote` |
| `unresolved-name` | A name that is not a known column, or that may come from several table functions |
| `ambiguous-name` | A name in a subquery that may be a column of the function there, or of the `SELECT` around it. See [below](#columns-of-the-select-around-a-subquery) |
| `unmatched-column` | A column of a view that its query does not return |
| `computed-name` | `dictGet(concat('shop', '.countries'), 'title', id)`, `joinGet`. See [below](#columns-that-may-be-read) |
| `unsupported` | `untuple(...)`, `naiveBayesClassifier('shop.words', text)`, pipes, `timeAttribute()` and `windowStart()` of a `STREAM`, the inner tables of `TimeSeries`, `ENGINE = Merge` and `ENGINE = Alias` |
| `unreadable` | Text that the parser could not read |
| `too-complex` | A query that needs more steps than `maxSteps` in `columnLineageConfig` |

### Columns that a gap may hide

A gap may hide the use of any column of the tables that the object reads. Sometimes we know more. In `untuple(tuple(id, status)) AS t` we do not know which column became `t.1`, but only `id` and `status` go in. Such a gap has `columns`, and does not count for `amount`. The same goes for `unmatched-column`: the missing column must be one that the query returns and the view does not have. If there are too few of those, the gap may hide any column.

Two kinds of gaps explain a missing column, so it does not count for the other tables:

- `unknown-columns`: in `SELECT o.id, l.* FROM shop.orders AS o JOIN other.lost AS l`, the missing columns come from `lost`. `orders.amount` is not used.
- `too-complex`: the resolver stopped and returned no columns, so there is no `unmatched-column` at all.

`naiveBayesClassifier('shop.words', text)` may use any column of `shop.words`, so its gap has all of them. There is no list of such functions: a function gets this gap if its rule in `functions.ts` says that it reads a dictionary or a `Join` table, but not which columns. An `unsupported` gap with `columns` has a text for each side: `depends on ..., which ch-flow cannot follow` for what the view returns, and `may read it through ...` for a column that goes in.

### Columns of the `SELECT` around a subquery

```sql
SELECT (SELECT max(id) FROM merge('shop', '^src') WHERE id = status) FROM shop.orders
```

ClickHouse looks for `status` in `merge()` first, and then in `orders`. If we know the columns inside, we do the same and make an edge. Here we do not know them, so there is no edge to either side. The function has a gap with `mayRead`, and `orders.status` has an `ambiguous-name` with `columns`. Without it, `status` would look unused, although the view may fail when it is dropped.

Most subqueries only use their own columns, so there is no such gap if:

- the subquery is in `IN`, `FROM` or `JOIN`. ClickHouse refuses columns from outside there, except after `JOIN LATERAL`. So in `FROM orders AS t JOIN (SELECT t.status FROM s3(...))`, `t` is a column of `s3()`.
- the function certainly reads a loaded table that has the column, as `merge('shop', '^src')` does. Then the function has it too. A computed name, as in `merge(concat('sh', 'op'), '^src')`, is not certain, and `mergeTreeIndex('shop', 'src')` returns other columns than the table.
- the function is `remote`, `cluster`, or one such as `s3Cluster`. It sends work to other servers, and ClickHouse refuses columns from outside next to it. So the name is always a column of the function.
- the query certainly uses the column in another place. The view depends on it anyway.
- the subquery reads a name from `WITH` that was read before in `FROM`, `JOIN` or `IN`, as in `SELECT (SELECT m FROM q) FROM orders JOIN q`. ClickHouse refuses the whole query if the function does not have the column there. So the function has it, and it comes first in the other place too.

For a name from `WITH`, it matters where the name is used, and not where it is declared. With `q AS (SELECT max(status) AS m FROM s3(...))`, `orders.status` is possible in `SELECT (SELECT m FROM q) FROM orders`, but not in `FROM orders JOIN q` or `id IN q`. If a `SELECT` between the two places has the same name again, ClickHouse takes that one. We take the outer one, because queries like this are rare, and following them would need much more work.

The rule for `IN`, `FROM` and `JOIN` is the same when all columns are known. A view may still have such a name, because ClickHouse keeps the view when a column that it reads is dropped:

```sql
SELECT s.total FROM orders AS o JOIN (SELECT id, amount AS total FROM refunds) AS s ON s.id = o.id
```

If `refunds` has no `amount`, this is an `unresolved-name`, and not `orders.amount`: the view does not work. Only aliases of the outer `SELECT` are visible in such a subquery, except those of `ARRAY JOIN`.

### Columns that may be read

Some objects read a loaded table without a link: `merge('shop', '^orders')`, `remote('host', shop.orders)`, `ENGINE = Alias`, a dictionary from another server. A gap at the object itself is not enough. Someone who wants to drop `orders.amount` looks at `orders` and must see it there.

So such a gap has `mayRead`, a test for one column. A column passes if its table is possible and the object reads this name. If a view writes to such a table, the gap has the same test as `mayWrite`. These are not edges, because the table may be another one, or one of many.

It is a test and not a list, because `merge('shop', '')` may read every table. A trace only tests the columns on its path.

`dictGet(concat('shop', '.countries'), 'title', id)` has such a gap too. We do not know the name, but `dictGet` can only read a dictionary, `joinGet` only a `Join` table, and both name the columns. So `title` and the key of every dictionary that has a `title` pass, and nothing else.

The resolver returns `outsideReads`: each table function that the query reads, with the columns that it takes from it. Two calls of the same function are kept apart. In `merge('shop', '^orders$') AS o JOIN merge('shop', '^refunds$') AS r`, a column of `o` cannot be one of `refunds`.

Four cases need more care:

| Query | What counts |
|---|---|
| `SELECT amount FROM merge('shop', '^orders$') AS o JOIN merge('shop', '^refunds$') AS r ON ...` | `amount` of both tables. We do not know which one it is, so the gap has the reads of both functions |
| `remote('host', view(SELECT amount FROM shop.orders WHERE status = 'paid'))` | `amount` and `status`. The query is resolved on its own, and everything that it reads counts, also if the outer query only counts the rows. It has no edges, because it runs on another server |
| `SELECT (SELECT max(amount) FROM merge('shop', '^refunds$')) FROM orders` | `amount` of `refunds`. ClickHouse looks into the inner `SELECT` first, and `refunds` has `amount`, so we do not take `orders.amount`. A name from the outer `WITH` keeps its meaning, and the function counts too |
| `mergeTreeIndex('shop', 'orders')` | The table has a link, but the function returns other columns. So the columns with the same names count, and there are no edges |

`loop(shop.orders)` returns the columns of the table, so it has normal edges. `loop(view(SELECT ...))` is read as the query inside, and in `viewIfPermitted(SELECT ... ELSE loop(shop.orders))` a column may come from both parts.

## How much work

MCP resolves the whole schema in one go, and the server answers nothing else meanwhile. So one query must not take long:

```sql
WITH a AS x0, x0 + x0 AS x1, x1 + x1 AS x2, ... SELECT arrayMap(v -> v + x40, prices) FROM shop.orders
```

Every alias is used twice, so without care the work doubles 40 times. ClickHouse refuses such a view (`max_expanded_ast_elements`). But it does not check the `QUERY` of a dictionary when it creates one, so such a query can be in a schema.

- **Results are kept.** Each `SELECT` and each lambda keeps the result of every expression that was resolved in it. An alias is resolved again only in another place, where its names may mean something else. A query in `WITH` is resolved once if it uses no name from outside, and otherwise again for each place that sees other columns.
- **The number of steps is limited.** A step is one expression, one `SELECT` or one column that `*` or `COLUMNS` looks at. Some queries still double, for example `x0 + (SELECT x0) AS x1`, because an alias of an outer `SELECT` is resolved again in every subquery. So does a `WITH` in a `WITH` if the innermost query uses an alias from the outermost one. A chain such as `w1 AS (SELECT * FROM w0 AS a JOIN w0 AS b USING (id))` doubles the columns in every query, so they are counted before `*` builds them. After `maxSteps` the resolver stops, reports `too-complex` and writes a warning to the log. MCP writes it on the server, the canvas in the console of the browser.

The default is 100,000 steps for one query or one default expression, which takes one or two seconds at most. This is far more than the queries in ClickHouse's own tests need.

## One column

`traceColumn` follows the edges of one column to its sources and to its uses. All columns at once would be hundreds of lines, so the canvas shows only this path. The panel always lists the influences. The canvas draws them only if `influenceEdgeStyle` says so, because they are many and say less about the column. A source that only chooses the value has a dashed line. In the panel it is below the sources that give one.

| | To the sources | To the uses |
|---|---|---|
| Influences | Of the tables on the path: they choose the rows of the value | Of the columns on the path: they choose rows somewhere else |
| Gaps | Of the tables on the path, but not their missing targets, and the gaps that may write a column on the path | Of the tables that read from the path, if the gap may hide a use, the missing targets of the tables on the path, and the gaps that may read a column on the path |

The panel shows all gaps in one last list, `Uncertain`, with two groups. `May be used in` has the `possibleUses` of the trace: gaps with `columns` or a passing `mayRead`, so they are about this column. `Not followed` has the others, from both directions. A new kind of gap goes into one of them and never gets a list of its own. MCP does not split them.

### In MCP

`get_lineage` with a `column` returns the same trace as the panel, with the same names: `rowsAffectedBy`, `affectsRowsOf`, `mayBeIncomplete` and `namesInExpressions`. There is one difference: MCP already has `unresolvedReferences` for tables that are not loaded. A table that is listed there is not repeated in `mayBeIncomplete`. A local table on another cluster is not a broken reference, so it stays in `mayBeIncomplete`.

`find_usages` for `orders.amount` uses the edges and influences of this column, one step far. A search for the word `amount` also finds the columns of other tables. But the resolver keeps only what gets into the result: in `SELECT ref FROM (SELECT id, ref FROM orders)`, `id` has no edge, and the view still breaks without it. So no mention is dropped:

| Object | In the answer |
|---|---|
| Uses the column, also with `SELECT *` | A match that says how |
| Reads from or writes to the table, or may read it by a computed name, and contains the word, but no use was found | A match with `uncertain` |
| Has a gap that may hide a use of the column | A match with `uncertain` |
| Contains the word and is not linked to the table | Only its name, in `otherMentions` |

The gaps are those of `traceColumn` with a depth of 0, so there is one rule for `find_usages`, `get_lineage` and the panel. A match gives the reasons in `mayBeIncomplete`, also if it certainly uses the column.

One case has neither the word nor a gap: `SELECT id FROM (SELECT * FROM orders UNION ALL SELECT * FROM old_orders)`. Without `amount` in one of the tables, the `SELECT`s have different numbers of columns and the query fails. The resolver drops `amount`, because it does not get into the result.

## Check against a real server

`EXPLAIN QUERY TREE` shows how ClickHouse resolved a query. The test in `dev/tests/columnLineage/` runs the queries of ClickHouse's own tests through both, and compares sources, transforms, influences and names.

The results, and the reasons for the known differences, are in the [README of the test](../../dev/tests/columnLineage/README.md#results).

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
| Clauses and `UNION` | `app/schema/columnLineage/queries.ts` |
| Influences and their conditions | `app/schema/columnLineage/influences.ts` |
| Items of a `SELECT`, `*` and its transformers | `app/schema/columnLineage/items.ts` |
| `FROM`, `JOIN`, `ARRAY JOIN`, table functions | `app/schema/columnLineage/relations.ts` |
| The columns of a table function | `app/schema/rules/functionColumns.ts` |
| Which names are visible in the arguments of a table function | `app/schema/columnLineage/constants.ts` |
| The columns of a view with parameters | `app/schema/viewColumns.ts` |
| `WITH`, also `RECURSIVE` | `app/schema/columnLineage/commonTables.ts` |
| What a name means, and the names of output columns | `app/schema/columnLineage/identifiers.ts` |
| Sources of an expression, and which results are kept | `app/schema/columnLineage/expressions.ts` |
| Lambdas, and which names are visible in them | `app/schema/columnLineage/lambdas.ts` |
| What the names in an expression stand for | `app/schema/columnLineage/explanations.ts` |
| How to read a function: `dictGet`, `IN`, `arrayJoin`, aggregate functions, which arguments only choose the value | `app/schema/rules/functions.ts`, `app/schema/rules/aggregates.ts` |
| Edges for the whole schema | `app/schema/columnEdges.ts` |
| The query of a dictionary with a `TABLE` | `app/schema/definition.ts` |
| Which columns an object may read without a link | `app/schema/possibleReads.ts`, `app/schema/rules/possibleTables.ts` |
| The warning about too many steps | `app/schema/stepLimit.ts` |
| The path of one column in both directions | `app/schema/columnTrace.ts` |
| Which table a read of a `Buffer` or a materialized view really reads | `listStorageReads` in `app/schema/SchemaModel.ts`, `addStorageReads` in `app/schema/columnEdges.ts` |
| How a `Distributed` table and its local table are shown | `linkDistributed` in `app/components/columnLineage/traceView.ts` |
| The table whose inserts run a materialized view | `app/schema/triggerTable.ts` |
| What the panel and MCP share: gaps as sentences, influences and names listed once | `app/schema/columnSummary.ts` |
| The tool on the canvas | `app/components/columnLineage/` |
| `get_lineage` with a column, and the uses for `find_usages` | `app/mcp/columnLineage.ts` |
| The check against a server | `dev/tests/columnLineage/` |

## Consequences

- The canvas and MCP show the lineage of one column at a time, from the same result.
- Changes of the name rules in ClickHouse must be followed by hand. The check shows them.
- A new aggregate function that is not in the list gives `derive` instead of `aggregate`. Its sources are still right.
- A feature must show the gaps. A missing edge is no proof that a column is not used.
- We see only definitions. Columns that an application inserts or reads are not known.
