/**
 * The command line of a test that compares ch-flow with a real ClickHouse server on the queries of ClickHouse's own tests.
 * It reads the options, starts the servers, shows the progress and writes the report.
 *
 * A test gives its folder, with the reports in `reports`, and:
 *
 *   checkModule  URL of a module with `checkFile(server, job, progress)`, and maybe `prepare(server)` for a new server
 *   appPaths     the code of the app that it tests, to say in the report if it has changes
 *   summarize    makes one object from the results of all files
 *   isFailed     says if this object has an error of the app
 *   writeReport  writes it to a folder and returns the short result for the console
 *   exceptions   files that are left out, each with the reason
 *   rerunChoices what `--rerun` can choose: for each word, a function that finds the names of these files in a report
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { runPool } from './pool.mjs';
import { memoryPerServer, readDockerResources, removeAbandonedServers, removeServers } from './server.mjs';
import { findTests, testsDirectory } from './tests.mjs';

const root = path.resolve(import.meta.dirname, '../../..');
const parallelFiles = 8;
const minCoresPerServer = 2;
const usableCores = 1 / 3;
const usableMemory = 0.8;
const progressInterval = 5000;

const refuse = (message) => {
	console.error(message);
	process.exit(1);
};

const readOptions = (directory) => {
	try {
		return parseArgs({
			allowPositionals: true,
			options: {
				sample: { type: 'string', default: '1' },
				seed: { type: 'string', default: '1' },
				only: { type: 'string' },
				rerun: { type: 'string' },
				from: { type: 'string', default: path.join(directory, 'reports', 'report.json') },
				cores: { type: 'string' },
				servers: { type: 'string' },
				image: { type: 'string', default: 'clickhouse/clickhouse-server:26.12' },
				output: { type: 'string' },
				baseline: { type: 'string' },
			},
		});
	} catch (error) {
		return refuse(error.message);
	}
};

const readWords = (text) =>
	text
		.split(',')
		.map((word) => word.trim())
		.filter(Boolean);

const checkOptions = ({ values, positionals }, directory, rerunChoices) => {
	const readme = path.relative(process.cwd(), path.join(directory, 'README.md'));

	if (positionals.length !== 1) {
		refuse(`Give the path to a checkout of ClickHouse. All options are in ${readme}`);
	}

	if (!(Number(values.sample) > 0 && Number(values.sample) <= 1)) {
		refuse('--sample must be a number above 0 and up to 1');
	}

	for (const name of ['cores', 'servers']) {
		if (values[name] !== undefined && !/^[1-9]\d*$/.test(values[name])) {
			refuse(`--${name} must be a whole number above 0`);
		}
	}

	if (values.rerun !== undefined) {
		const known = Object.keys(rerunChoices);
		const words = readWords(values.rerun);

		if (words.length === 0 || words.some((word) => !known.includes(word))) {
			refuse(`--rerun must be one or more of ${known.join(', ')}, with commas between them`);
		}

		if (words.includes('new') && values.baseline === undefined) {
			refuse('--rerun new also needs --baseline: the report that the differences are new against');
		}

		if (!existsSync(values.from)) {
			refuse(`${values.from} was not found: --rerun needs the report.json of an earlier run`);
		}
	}

	if (values.baseline !== undefined && !existsSync(values.baseline)) {
		refuse(`${values.baseline} was not found: --baseline must be a report.json of an earlier run`);
	}

	if (!existsSync(path.join(positionals[0], testsDirectory))) {
		refuse(`${path.resolve(positionals[0])} is not a checkout of ClickHouse: it has no ${testsDirectory}`);
	}
};

const findRerunNames = ({ rerun, from, baseline }, rerunChoices) => {
	const report = JSON.parse(readFileSync(from, 'utf8'));

	return new Set(readWords(rerun).flatMap((word) => rerunChoices[word](report, baseline)));
};

const git = (directory, ...parameters) =>
	execFileSync('git', ['-C', directory, ...parameters], { encoding: 'utf8' }).trim();

const describeCommit = (directory, ...changedPaths) => {
	const commit = git(directory, 'log', '-1', '--format=%h of %cs');
	const isChanged = changedPaths.length > 0 && git(directory, 'status', '--porcelain', '--', ...changedPaths) !== '';

	return isChanged ? `${commit}, with changes that are not committed` : commit;
};

const divideResources = async (values, files) => {
	const docker = await readDockerResources();
	const cores = Math.min(Number(values.cores ?? Math.ceil(docker.cores * usableCores)), docker.cores);
	const fitting = Math.min(
		Math.floor((docker.memory * usableMemory) / memoryPerServer),
		Math.floor(cores / minCoresPerServer),
	);
	const servers = Math.min(Number(values.servers ?? Math.max(1, fitting)), files);

	return { cores, servers, coresPerServer: Math.round((10 * cores) / servers) / 10 };
};

const createProgress = (all, readSeconds) => {
	let shownAt = 0;

	return (done, current) => {
		if (Date.now() - shownAt < progressInterval) {
			return;
		}

		const left = all - done;
		const isEnding = current.length > 0 && left <= current.length;
		const time = done > 0 ? `about ${Math.round((readSeconds() / done) * left)} s left` : 'none is ready yet';

		shownAt = Date.now();
		console.log(`${readSeconds()} s: ${done} of ${all} files, ${isEnding ? `last ones: ${current.join(', ')}` : time}`);
	};
};

const stop = async (exitCode) => {
	await removeServers((owner) => owner === process.pid).catch(() => null);
	process.exit(exitCode);
};

export const runTest = async ({
	directory,
	checkModule,
	appPaths,
	summarize,
	isFailed,
	writeReport,
	rerunChoices,
	exceptions,
}) => {
	const options = readOptions(directory);

	checkOptions(options, directory, rerunChoices);

	const { values, positionals } = options;
	const checkout = path.resolve(positionals[0]);
	const sample = Number(values.sample);
	const names = values.rerun ? findRerunNames(values, rerunChoices) : null;
	const isPart = values.only !== undefined || names !== null;
	const output = values.output ?? path.join(directory, 'reports', isPart ? 'part' : '');
	const baseline = values.baseline ?? (names ? values.from : undefined);
	const tests = findTests(checkout, { sample, seed: values.seed, only: values.only, names, exceptions });

	if (tests.files.length === 0) {
		tests.leftOut.forEach(({ file, reason }) => console.error(`${file} is in exceptions.json. ${reason}`));
		refuse(names?.size === 0 ? `${values.from} has no such files` : 'No test files match these options');
	}

	const startedAt = Date.now();
	const readSeconds = () => Math.round((Date.now() - startedAt) / 1000);
	let version = '';

	process.on('SIGINT', () => stop(130));
	process.on('SIGTERM', () => stop(143));

	try {
		await removeAbandonedServers();

		const { cores, servers, coresPerServer } = await divideResources(values, tests.files.length);

		const leftOut = tests.leftOut.length > 0 ? `, without ${tests.leftOut.length} from exceptions.json` : '';

		console.log(
			`Checking ${tests.files.length} of ${tests.all} files on ${servers} servers with ${cores} cores in all${leftOut}`,
		);

		const found = await runPool(tests.files, {
			checkModule,
			servers,
			coresPerServer,
			parallelFiles,
			image: values.image,
			checkout,
			dataSets: tests.dataSets,
			onStart: (own) => {
				version = own;
			},
			onProgress: createProgress(tests.files.length, readSeconds),
			onLoss: ({ file, statement, failure }) =>
				console.log(`${readSeconds()} s: a server stopped (${failure}) at ${file}: ${statement.slice(0, 100)}`),
		});
		const summary = summarize(found, {
			version,
			checkout: describeCommit(checkout),
			app: describeCommit(root, ...appPaths),
			sample,
			seed: values.seed,
			only: values.only,
			rerun: values.rerun,
			seconds: readSeconds(),
			servers,
			cores,
			parallelFiles,
			chosenFiles: tests.files.length,
			allFiles: tests.all,
			leftOut: tests.leftOut,
			notRead: tests.notRead,
		});

		console.log(`\n${writeReport(summary, output, baseline)}\n`);
		console.log(`${summary.run.seconds} s. The full report is ${path.join(output, 'report.md')}`);
		await stop(isFailed(summary) ? 1 : 0);
	} catch (error) {
		console.error(error);
		await stop(1);
	}
};
