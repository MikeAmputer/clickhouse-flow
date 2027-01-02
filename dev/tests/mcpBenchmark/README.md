# MCP benchmark

Compares four ways for an AI agent to answer questions about a ClickHouse server:

| Setup     | What the agent has                                                                  |
| --------- | ----------------------------------------------------------------------------------- |
| `ch-flow` | The MCP server of ch-flow, built from this checkout                                 |
| `python`  | The official [`mcp-clickhouse`](https://github.com/ClickHouse/mcp-clickhouse) 0.9.0 |
| `both`    | Both MCP servers, in any combination                                                |
| `sql`     | `curl` to the HTTP interface of ClickHouse                                          |

It is not a part of `npm test`: it needs a Claude account, and every run uses its limits or costs tokens.

## How to use it

You need Docker, Node.js 24 and Claude Code that is signed in (`claude auth login`) or has an `ANTHROPIC_API_KEY`.

```bash
docker compose -f dev/tests/mcpBenchmark/setup/docker-compose.yml up -d --build --wait
node dev/tests/mcpBenchmark/run.mjs --only refresh-interval
node dev/tests/mcpBenchmark/run.mjs --output dev/tests/mcpBenchmark/reports/first
docker compose -f dev/tests/mcpBenchmark/setup/docker-compose.yml down -v
```

After a change of the migrations, remove the containers with `down -v` and start them again.

| Option                        | Meaning                                                                                     | Default                             |
| ----------------------------- | ------------------------------------------------------------------------------------------- | ----------------------------------- |
| `--only lineage,order-status` | Only these categories or questions                                                          | All                                 |
| `--setups ch-flow,both`       | Only these setups                                                                           | All                                 |
| `--repeat 3`                  | How many times each question is asked. Answers and times vary, so use at least 3 to compare | `1`                                 |
| `--model name`                | The model                                                                                   | `claude-sonnet-5-6`                 |
| `--effort low`                | The effort of the model                                                                     | `high`                              |
| `--claude path`               | The program of Claude Code                                                                  | `CLAUDE_CODE_EXECPATH`, or `claude` |
| `--output folder`             | Where the results go                                                                        | `reports/latest`, ignored by git    |

All questions once are 271 answers in 223 sessions: 70 questions for each setup, and 61 for `ch-flow`. 16 of the questions are in 4 chains. They run one after another, so that they do not slow each other down.

### Run only a part

`--only` takes names of questions and categories, and `--setups` the setups to compare. Both can be used together:

```bash
node dev/tests/mcpBenchmark/run.mjs --only effects,missing-currency --setups ch-flow,both --output dev/tests/mcpBenchmark/reports/effects
```

The categories are `lookup`, `usages`, `lineage`, `columns`, `effects`, `comparison`, `stats`, `data`, `investigation`, `human`, `hard` and `chain`. The name of a question in a chain runs the whole chain.

More questions or setups can be added later with the same `--output`: only the missing runs are done. The first table of the report has only the questions that all setups in this folder were asked equally often, so the averages stay comparable.

### Continue

A run that stopped, for example at a usage limit, goes on when it is started again with the same `--output`. A chain that did not reach its end is not saved, and starts again from its first question. Use a new folder after changing ch-flow, the model, the schema or the questions.

## The report

`report.md` has the result of all setups, the wrong answers, and each question with its expected answer and the tools that were used. It ends with the meaning of each number. `runs.jsonl` has every run with its calls and the full reply.

Calls and rounds are different: an agent can make several calls at the same time, and these count as one round. Rounds are what makes an answer slow, because the model has to read the results and go on after each of them.

Chains have tables of their own. Their later questions carry the whole conversation, so they would change the averages of the single questions. The tables by place in the chain show if an agent uses again what it has found.

## Results

`claude-haiku-5-5` with medium effort, `mcp-clickhouse` 0.9.0 and ClickHouse 26.12.9, on 2027-01-02. Every setup was asked all questions that it can answer. If a question was asked more than once, its average counts, and it is correct if most of its answers are.

Keep in mind when you read the numbers:

- Answers vary, so a few questions more or less do not rank the setups, and 42 of 42 does not mean always right.
- The texts of ch-flow were improved with the help of some of these questions.

### Questions about the schema

42 single questions. Average for one question:

|                           | `ch-flow`   | `both`   | `python` | `sql`      |
| ------------------------- | ----------- | -------- | -------- | ---------- |
| Correct                   | 42 of 42    | 42 of 42 | 41 of 42 | 39 of 42   |
| Time                      | **7.9 s**   | 8.5 s    | 12.1 s   | 14.8 s     |
| Estimated cost            | **$0.0020** | $0.0023  | $0.0047  | $0.0034    |
| Tool calls                | 3.1         | 4.1      | 4.0      | **3.0**    |
| Rounds of calls           | **1.7**     | 2.0      | 2.5      | 2.1        |
| SQL queries on the server | 7.4         | 9.2      | 14.7     | **3.7**    |
| Tokens                    | 29,729      | 38,496   | 45,314   | **29,301** |

`disk-space-human`, `clean-up-by-hand` and `different-columns-human` are not in this table, because `sql` was not asked their current version. The other three setups had them right.

### Questions that need rows

9 questions, which ch-flow is not asked. Average for one question:

|                | `both`      | `python` | `sql`   |
| -------------- | ----------- | -------- | ------- |
| Correct        | 9 of 9      | 9 of 9   | 9 of 9  |
| Time           | **7.6 s**   | 8.2 s    | 10.9 s  |
| Estimated cost | **$0.0018** | $0.0024  | $0.0019 |

### Chains

4 chains, 16 questions. Average for one question:

|                                          | `ch-flow`          | `both`             | `python`           | `sql`              |
| ---------------------------------------- | ------------------ | ------------------ | ------------------ | ------------------ |
| Correct                                  | 16 of 16           | 14 of 16           | 16 of 16           | 15 of 16           |
| Time                                     | 5.6 s              | **5.1 s**          | 6.2 s              | 8.4 s              |
| Estimated cost                           | **$0.0012**        | **$0.0012**        | $0.0016            | $0.0017            |
| Tool calls, from the first to the fourth | 3.3, 1.8, 0.5, 1.0 | 3.0, 1.8, 0.8, 1.3 | 3.5, 2.3, 0.8, 0.5 | 4.0, 1.5, 1.3, 0.8 |

### What they show

- **ch-flow is the cheapest and the fastest for questions about the schema.** `python` costs 2.3 times as much and takes 1.5 times as long, `sql` 1.7 and 1.9 times. This holds when the questions are resampled (95% intervals for the cost: 1.8 to 2.8 and 1.4 to 2.0). On Windows, 1 to 2 seconds of each `curl` are the start of Git Bash.
- **All setups are close in correct answers.** Of these 42 questions and the 16 in chains, `ch-flow` had 58 right, `python` 57, `both` 56 and `sql` 54.
- **Agents use again what they have found.** In a chain, the first question needs 3 to 4 calls and the last two about one.
- **Loose wording costs work, not correct answers.** In 8 pairs of an exact and a `-human` question, every setup had as many correct answers in both versions. The loose one cost 25 to 70% more, and needed 60 to 110% more rounds.

### Is it worth adding ch-flow to the official server?

**Yes, if the agent often gets questions about the schema or about what depends on what.** All 70 questions, with the official server alone and with both:

|                                                | `python` | `both`   |
| ---------------------------------------------- | -------- | -------- |
| Correct                                        | 69 of 70 | 68 of 70 |
| Cost of all questions                          | $0.26    | $0.14    |
| Time of all questions                          | 12.0 min | 8.9 min  |
| Calls that failed                              | 21       | 1        |
| Questions about the schema that queried tables | 9 of 61  | 2 of 61  |
| Tokens before the first call                   | 2,670    | 9,929    |

- **It is cheaper and faster, not more correct.** The official server alone costs 1.9 times as much (95% interval 1.5 to 2.2) and takes 1.4 times as long (1.2 to 1.5).
- **Most of this comes from questions about the schema**, where it costs 2.1 times as much. For questions that need rows, the difference is too small to be sure (0.8 to 2.0).
- **Agents choose the right server.** In 52 of 70 questions they used only ch-flow, in 14 both servers, and in 4 no tool, because an earlier question of the chain had the answer.
- **It finds links that the text of a query hides**, such as a view that reads a table through a materialized view. In `payments-readers`, `python` missed such a link in 4 of 5 runs, and `ch-flow` in none of 5.
- **It costs about 7,300 tokens more at the start of each session**, for the descriptions of its tools. Most of them come from the cache later. This is not worth it for an agent that only runs queries on tables that it already knows. Clients that load descriptions only when they are needed pay less. The benchmark turns this off.

### Is an MCP server without access to data useful?

ch-flow returns definitions, links and row counts. It never returns rows, and cannot run a query that the agent wrote. This is less than the official server can do, and has advantages of its own:

- **Rows cannot reach the model.** The database user of ch-flow needs only `SHOW COLUMNS` on the databases and `SELECT` on two system tables. In a test with exactly these rights, it saw all definitions and row counts, and ClickHouse refused to read a row, also through a view. So this does not depend on the agent, on the prompt or on ch-flow having no bugs.
- **Agents read rows that they do not need.** With the official server alone, they queried the tables in 9 of 61 questions about the schema, mostly for counts and sums. ch-flow answered all 9 without rows. In one of them, about a wrong order status, the agent read 50 rows of an audit log, with the names of employees and what they did.
- **There is nothing to misuse.** Text in a comment or in a row can try to give instructions to an agent. With ch-flow alone, such an agent can only read more definitions. It cannot change, delete or copy data.
- **An agent cannot load the server with a heavy query.** ch-flow reads only system tables.
- **It is easier to allow for production**, because the question is only who may see the schema.

What it does not give:

- **Some answers need rows.** ch-flow cannot answer 9 of the 70 questions. It cannot check if the data is really wrong either, only what would be affected.
- **Definitions can be sensitive too**: names, `Enum` values, or a customer in a `WHERE`. Set a token, because without one everyone who reaches the endpoint can read them.
- **The official server can be restricted as well.** It is read-only unless writes are turned on, and its documentation asks for a user with minimal rights. With the rights above, it could read only metadata, and the agent would have to find the links itself. The difference is that ch-flow is useful with these rights, and the official server needs more for what it is made for.

| You want                                              | Use                                                 |
| ----------------------------------------------------- | --------------------------------------------------- |
| Schema, lineage, impact of a change, dev against prod | `ch-flow`                                           |
| The same where rows must not reach a model            | `ch-flow` alone, with a user that cannot read rows  |
| Numbers from tables, and work on the schema           | `both`, with a limited user for the official server |
| Only queries on tables that the agent knows           | The official server                                 |

### What it uses

All questions once, with all setups, take about 45 minutes and cost about $0.71 at the prices of the API. On a Pro plan, this is about 4% of the 5-hour limit and 1% of the weekly limit.

## The databases

`migrations/` has an online shop in two versions, `shop_prod` and `shop_dev`, with about 65 objects each. Website, orders and payments are separate flows that meet only in the daily KPI report. They are made only for this benchmark, so a change of the dev or demo schemas does not change the results. `npm run dev:up` applies them too, and the dev config shows `shop_prod` on the canvas as `shop_prod_benchmark`.

- All dates and numbers are fixed. The answers must not depend on the day of the run.
- Some problems are there on purpose, such as a currency without a rate or a view of a dropped table. Comments in the migrations name them.
- Edit the migrations instead of adding new ones, as long as the history of these databases does not matter. A dev server that has them already needs `DROP DATABASE` for `shop_prod`, `shop_dev` and `benchmark_migrations` first.

## How it is kept fair

- Each question, or each chain, starts a new agent in an empty folder, without `CLAUDE.md`, memory, settings and other tools. This repository has the answers.
- The prompt is the same, except for one sentence that says how to reach the server.
- All setups read the same server, with read-only users. The order of the setups changes with each question.
- The query log is cleared before each run, and logs with the texts of queries are off. They would show the comments of the migrations and the work of the agents before.
- The expected answers come from the migrations and from `system.tables`, not from ch-flow.

What to keep in mind:

- The category `effects` asks which columns filter, join or multiply rows. ch-flow reports this directly, so look at this category on its own.
- Most questions are about the schema, because ch-flow is made for it. Read the results by kind of question, and not only the total.
- ch-flow never returns rows, so it is not asked the 9 questions that need them: the categories `data` and `investigation`, and 3 questions of `human` and `hard`. They are not in the first table of the report.
- The runs follow each other, so the descriptions of the tools are usually in the cache already. A single question after a long break costs more, mostly with many tools.
- On Windows each `curl` also starts a Git Bash, which takes 1 to 2 seconds.

## Questions

They are in `questions.json`. `expected` has the full answer, `optional` names that are neither required nor wrong, and `cannotAnswer` the setups that are not asked.

Two categories are about more than one kind of fact:

- `human` has questions as people type them, such as `can i drop status from orders in prod? what breaks`. The name of most of them is the name of an exact question with `-human`, so the two can be compared. `disk-space-human` asks for the size on the disk, and not for rows as `largest-tables` does. Their `optional` is longer, because a loose question can be read in more than one way.
- `hard` needs several steps, or has a wrong assumption in it, such as a view that does not show what it was made for.

### Chains

An entry with `questions` is a chain. One agent gets them one after another in the same session, and each answer is graded on its own:

```json
{
  "id": "kpi-chain",
  "category": "chain",
  "questions": [
    { "id": "kpi-interval", "answer": "number", "question": "How often is ...", "expected": 24 },
    { "id": "kpi-other-schedules", "answer": "names", "question": "Which other tables ...", "expected": ["..."] }
  ]
}
```

- A chain has at least 2 questions. `category` and `cannotAnswer` belong to the chain, and all its questions are asked.
- A later question may say `those tables`, but it must not repeat the right answer of the question before. It would correct a mistake of the agent.
- `expected` can be `[]` when nothing is the right answer.

### New questions

A new question needs one answer that can be checked. If two readings are fair, make the difference `optional` or write the question more exactly. Find the answer on a server without ch-flow, and try what would happen: change a rate, delete the orders, drop the table. Use a copy of the databases for this, because all setups read the same server.
