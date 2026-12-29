/**
 * Loads the code of the app from its TypeScript files, without a build. A module that imports this file first can then use
 * `await import('@/app/...')`.
 */
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '../../..');

registerHooks({
	resolve: (specifier, context, next) => {
		const isAlias = specifier.startsWith('@/');

		if (!isAlias && !(specifier.startsWith('.') && !path.extname(specifier))) {
			return next(specifier, context);
		}

		const base = isAlias
			? path.join(root, specifier.slice(2))
			: path.resolve(path.dirname(fileURLToPath(context.parentURL)), specifier);
		const file = [`${base}.ts`, path.join(base, 'index.ts')].find(existsSync) ?? base;

		return next(pathToFileURL(file).href, context);
	},
});

export const { parseCreate, parseCreateFunction, parseSelectQuery, tokenize } = await import('@/app/schema/parser');
