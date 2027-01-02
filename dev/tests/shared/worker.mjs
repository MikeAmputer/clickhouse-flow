/**
 * One thread with one server. It asks the main thread for files and checks several of them at the same time.
 *
 * When the server is lost, every file that was running is returned as `lost`, and the server is replaced. The main thread
 * gives these files out again later with `isAlone`: if the server is lost then too, it was this file, at `at`.
 */
import { parentPort, workerData } from 'node:worker_threads';

import { createServer, ServerLostError } from './server.mjs';

const { checkModule, parallelFiles, ...options } = workerData;
const { checkFile, prepare } = await import(checkModule);
const server = createServer(options);
const waiting = [];
let renewal = null;
let generation = 0;
let lastFailure = '';

const renew = async () => {
	await server.renew();
	await prepare?.(server);
};

const replaceLostServer = async (lostGeneration) => {
	if (lostGeneration === generation) {
		renewal ??= (async () => {
			lastFailure = await server.readFailure();
			await renew();
			generation++;
			renewal = null;
		})();

		await renewal;
	}

	return lastFailure;
};

const nextJob = () =>
	new Promise((resolve) => {
		waiting.push(resolve);
		parentPort.postMessage({ type: 'ready' });
	});

const runJob = async (job) => {
	const ownGeneration = generation;
	const progress = { at: 0, text: '', partial: { checks: [], blocked: [], statements: 0 } };

	try {
		parentPort.postMessage({ type: 'done', job, result: await checkFile(server, job, progress) });
	} catch (error) {
		if (!(error instanceof ServerLostError)) {
			parentPort.postMessage({ type: 'failed', job, message: String(error.stack).slice(0, 600) });
			return;
		}

		parentPort.postMessage({ type: 'lost', job, ...progress, failure: await replaceLostServer(ownGeneration) });
	}
};

const runLane = async () => {
	for (let job = await nextJob(); job; job = await nextJob()) {
		await runJob(job);
	}
};

parentPort.on('message', (job) => waiting.shift()(job));

await renew();
parentPort.postMessage({ type: 'started', version: (await server.send('SELECT version()')).trim() });
await Promise.all(Array.from({ length: parallelFiles }, runLane));
await server.remove();
parentPort.close();
