/**
 * Finds the SQL tests in a checkout of ClickHouse. Files in the subfolders of a suite are data for tests, not tests.
 *
 * A sample is a part of the files, chosen by a hash of the name: the same seed always gives the same files, and a larger
 * sample contains all files of a smaller one.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';

export const testsDirectory = 'tests/queries';
const dataSets = 'tests/docker_scripts/create.sql';

const hash = (text) => createHash('md5').update(text).digest().readUInt32BE() / 2 ** 32;

export const findTests = (checkout, { sample, seed, only }) => {
	const base = path.join(checkout, testsDirectory);
	const names = readdirSync(base, { recursive: true }).map((name) => name.replaceAll('\\', '/'));
	const countFiles = (extension) => names.filter((name) => name.endsWith(extension)).length;
	const all = names.filter((name) => name.endsWith('.sql') && name.split('/').length === 2);
	const places = new Map(all.map((name) => [name, hash(`${seed} ${path.basename(name)}`)]));
	const chosen = all
		.filter((name) => places.get(name) < sample && (!only || name.includes(only)))
		.sort((first, second) => places.get(first) - places.get(second));

	return {
		files: chosen.map((name) => ({ name: path.basename(name, '.sql'), path: path.join(base, name) })),
		all: all.length,
		notRead: { sh: countFiles('.sh'), 'sql.j2': countFiles('.sql.j2') },
		dataSets: existsSync(path.join(checkout, dataSets)) ? path.join(checkout, dataSets) : null,
	};
};
