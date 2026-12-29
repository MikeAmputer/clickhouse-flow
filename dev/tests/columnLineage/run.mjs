import { runTest } from '../shared/runTest.mjs';
import { isFailed, summarize, writeReport } from './report.mjs';

await runTest({
	directory: import.meta.dirname,
	checkModule: new URL('./checkFile.mjs', import.meta.url).href,
	appPaths: ['app/schema'],
	summarize,
	isFailed,
	writeReport,
});
