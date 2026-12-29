/**
 * Gives the files out to the workers in two rounds. The first runs many files at the same time. The second runs the files
 * that were on a server when it was lost, one at a time on each server. A file that loses the server alone runs once more
 * without the statement that did it, so only this statement is missing in the result. After three such statements the rest
 * of the file is left out.
 */
import { Worker } from 'node:worker_threads';

const maxLosses = 3;

export const runPool = (files, { servers, parallelFiles, onStart, onProgress, onLoss, ...options }) =>
	new Promise((resolve, reject) => {
		const queue = files.map((file, index) => ({ file, number: index, skipped: [], isAlone: false }));
		const alone = [];
		const results = [];
		const losses = [];
		const failures = [];
		const idle = [];
		const active = new Map();
		const current = new Set();
		let running = 0;
		let finished = 0;

		const isFinished = () => finished === files.length;

		const give = (worker, job) => {
			worker.postMessage(job);

			if (job) {
				running++;
				current.add(job.file.name);
				active.set(worker, active.get(worker) + 1);
			}
		};

		const distribute = () => {
			while (idle.length > 0 && queue.length > 0) {
				give(idle.shift(), queue.shift());
			}

			if (queue.length === 0 && (running === 0 || alone.isStarted)) {
				alone.isStarted = true;

				for (const worker of new Set(idle)) {
					if (alone.length > 0 && active.get(worker) === 0) {
						idle.splice(idle.indexOf(worker), 1);
						give(worker, alone.shift());
					}
				}
			}

			if (isFinished()) {
				idle.splice(0).forEach((worker) => give(worker, null));
			}
		};

		const finish = (worker, job) => {
			running--;
			current.delete(job.file.name);
			active.set(worker, active.get(worker) - 1);
			onProgress(finished, [...current]);
		};

		const readLoss = ({ job, at, text, partial, failure }) => {
			const isGuilty = job.isAlone;

			if (isGuilty) {
				losses.push({ file: job.file.name, statement: text, failure });
				onLoss(losses.at(-1));
			}

			if (isGuilty && job.skipped.length + 1 >= maxLosses) {
				results.push({ file: job.file.name, ...partial });
				failures.push({
					file: job.file.name,
					message: `Stopped after ${maxLosses} lost servers, at: ${text}`,
					failure,
				});
				finished++;
				return;
			}

			alone.push({ ...job, isAlone: true, skipped: isGuilty ? [...job.skipped, at] : job.skipped });
		};

		const start = () => {
			const worker = new Worker(new URL('./worker.mjs', import.meta.url), {
				workerData: { ...options, parallelFiles },
			});

			active.set(worker, 0);
			worker.on('error', reject);
			worker.on('message', (message) => {
				switch (message.type) {
					case 'started':
						onStart(message.version);
						return;
					case 'ready':
						idle.push(worker);
						break;
					case 'done':
						results.push({ file: message.job.file.name, ...message.result });
						finished++;
						finish(worker, message.job);
						break;
					case 'failed':
						failures.push({ file: message.job.file.name, message: message.message });
						finished++;
						finish(worker, message.job);
						break;
					case 'lost':
						readLoss(message);
						finish(worker, message.job);
						break;
				}

				distribute();
			});

			return new Promise((done) => worker.on('exit', done));
		};

		Promise.all(Array.from({ length: servers }, start)).then(() => resolve({ results, losses, failures }));
	});
