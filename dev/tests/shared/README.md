# Shared code of the tests

The tests in `dev/tests/` compare a part of ch-flow with a real ClickHouse server, on the statements of ClickHouse's own tests. Each has a README of its own:

| Test | What it compares |
|---|---|
| [`parser`](../parser/README.md) | How `app/schema/parser` reads a statement |
| [`columnLineage`](../columnLineage/README.md) | How `app/schema/columnLineage` resolves the columns of a query |

This file says what is the same for all of them. The examples use the parser test.

## Options

You need Docker, Node.js 24 and a checkout of the [ClickHouse repository](https://github.com/ClickHouse/ClickHouse).

```bash
node --no-warnings dev/tests/parser/run.mjs <path to the checkout> --sample 0.1
```

| Option | Meaning | Default |
|---|---|---|
| `--sample 0.1` | Part of the test files, from 0 to 1 | `1`, all files |
| `--seed 2` | Another seed gives another sample. The same seed always gives the same files | `1` |
| `--only 04312,rename` | Only files with one of these texts in their name | |
| `--rerun unfinished` | Only files that had a problem in an earlier report, see below. Several words with commas between them are possible | |
| `--from file` | The `report.json` that `--rerun` reads | `reports/report.json` |
| `--cores 4` | How many processor cores the servers may use together. Fewer cores make the run slower, and leave more for other work. The test itself needs about one more | A third of the cores of Docker |
| `--servers 2` | How many servers run at the same time and share these cores | As many as the memory and the cores allow |
| `--image name` | Image of the server | `clickhouse/clickhouse-server:26.12` |
| `--output folder` | Where the report goes | `reports` in the folder of the test, ignored by git. With `--only` or `--rerun`, `reports/part`, so that the full report stays |
| `--baseline file` | A `report.json` of an earlier run: the report then lists what changed | |

To see what a change does, run the same sample before and after it:

```bash
node --no-warnings dev/tests/parser/run.mjs <checkout> --sample 0.1 --output before
node --no-warnings dev/tests/parser/run.mjs <checkout> --sample 0.1 --baseline before/report.json
```

### Check a problem again

There is no need to repeat a full run to see if a problem is real. `--rerun` takes the files from the last report:

| Word | Files |
|---|---|
| `unfinished` | Not finished, or without a statement that stopped the server or took too long |
| `new` | With differences that are not in the `--baseline` |
| `different` | With a difference that we did not report, or an error in our code |

```bash
node --no-warnings dev/tests/parser/run.mjs <checkout> --rerun unfinished
node --no-warnings dev/tests/parser/run.mjs <checkout> --rerun new --baseline before/report.json
```

The last lines compare it with the baseline, or with the earlier report if there is no `--baseline`:

| Result | Meaning |
|---|---|
| The file is finished now, or the difference is gone | It came from the server or from timing. If the code has changed since then, it may also be fixed |
| `Not finished` again | The server cannot run this file. The report says at which statement it stopped |
| The difference is new or the same again | It is stable, so look at the query: our code, or a known reason from the README or the ADR of the test |

## Exceptions

A few files stop the server on every run, and each time it has to be replaced. They are in the `exceptions.json` of the test with the reason, and are left out. The report lists them.

- Add a file only if `--rerun unfinished` cannot finish it either. Files that the server only refuses are cheap, and a newer server may know them, so they do not belong there.
- After moving to a newer image, try them again and remove those that work. A file runs if `--only` has its full name:

```bash
node --no-warnings dev/tests/columnLineage/run.mjs <checkout> --only 06134_explain_pretty_shared_dag_nodes
```

## How a run works

### 1. Choose the files

All `.sql` files of the test suites in `tests/queries` are listed. For a sample, each file gets a number from 0 to 1, made from the seed and its name, and files below `--sample` are taken. So a larger sample contains all files of a smaller one with the same seed.

### 2. Start the servers

- Each server is a ClickHouse container with 3 GB of memory. By default there are as many as fit into 80% of the memory of Docker and have at least 2 cores each.
- The test never uses another server. It removes its containers at the end, also after `Ctrl+C`, and the next run removes those of a run that was killed.
- The servers cannot look up hosts outside, and `server.xml` and `users.xml` turn off long retries.
- The tables of ClickHouse's own data sets, such as `test.hits`, are created without rows.
- Each server checks 8 files at the same time.

### 3. When something goes wrong

| What happens | What the test does |
|---|---|
| The server refuses a statement | Counts it as skipped, with the error |
| A statement takes longer than about 5 seconds | The server stops it, and the file goes on |
| A statement does not end by itself | It is stopped after 12 seconds, and the file goes on in a new session |
| A file takes longer than 3 minutes | The rest of it is left out, and the report says so |
| It cannot be stopped, or the server crashes or runs out of memory | The server is lost and gets replaced |

All files that were running on a lost server are repeated at the end, one at a time on each server. If the server is lost again, we know which statement did it: it is reported, and the file runs once more without it. After three such statements the rest of the file is left out.

### 4. Write the report

The results of all files are put together. Differences are grouped by their kind and by file, with one example for each file. With `--baseline`, the report also lists the differences that are new or gone, in the files that both runs have.

## Add a test

Create a folder with these files. `runTest.mjs` does the rest:

| File | What it has |
|---|---|
| `run.mjs` | Calls `runTest` with the folder, the parts of the app that it checks and the report |
| `checkFile.mjs` | Exports `checkFile(server, job, progress)`: runs one file and adds a result for each statement to `progress.partial` |
| `report.mjs` | Calls `createReport` with the titles and sections |
| `exceptions.json` | Files that are left out, `[]` at first |
| `README.md` | What the test is for, how it works and how to use it |

## Files

| File | What it does |
|---|---|
| `runTest.mjs` | Options, progress and the end of a run |
| `report.mjs` | Writes the report, and chooses the files for `--rerun` |
| `tests.mjs`, `statements.mjs` | Find the tests and split them into statements |
| `pool.mjs`, `worker.mjs` | Give the files out to the servers, and repeat them after a loss |
| `server.mjs`, `server.xml`, `users.xml` | One server and its settings |
| `source.mjs` | Loads the TypeScript code of ch-flow |
