import { defineConfig, globalIgnores } from 'eslint/config';
import nextVitals from 'eslint-config-next/core-web-vitals';
import nextTs from 'eslint-config-next/typescript';
import prettier from 'eslint-config-prettier/flat';

export default defineConfig([
	...nextVitals,
	...nextTs,
	prettier,
	{
		rules: {
			'@typescript-eslint/no-unused-vars': ['error', { ignoreRestSiblings: true }],
			'@typescript-eslint/no-explicit-any': 'off',
			'@typescript-eslint/no-inferrable-types': 'error',
		},
	},
	globalIgnores(['.next/**', 'out/**', 'build/**', 'next-env.d.ts', '.swc/**', '.claude/**']),
]);
