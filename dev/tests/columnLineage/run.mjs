import { readFileSync } from 'node:fs';

import { runTest } from '../shared/runTest.mjs';
import { isFailed, rerunChoices, summarize, writeReport } from './report.mjs';

await runTest({
	directory: import.meta.dirname,
	checkModule: new URL('./checkFile.mjs', import.meta.url).href,
	appPaths: ['app/schema'],
	summarize,
	isFailed,
	writeReport,
	rerunChoices,
	exceptions: JSON.parse(readFileSync(new URL('./exceptions.json', import.meta.url), 'utf8')),
});
