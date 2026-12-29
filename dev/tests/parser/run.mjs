import { runTest } from '../shared/runTest.mjs';
import { report } from './report.mjs';

await runTest({ directory: import.meta.dirname, appPaths: ['app/schema/parser'], report });
