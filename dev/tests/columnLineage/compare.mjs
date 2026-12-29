/**
 * Compares what the resolver of the app says about one query with what the server says.
 *
 *   equal      the same sources, transforms, influences and names
 *   folded     only columns differ that the server had already replaced by their value
 *   flagged    a difference in a query where the resolver reported a gap
 *   silent     a difference without a gap. These are the mistakes
 *   notParsed  the parser of the app could not read the whole query
 *   crashed    the resolver threw an error
 */
import { parseSelectQuery } from '../shared/source.mjs';
import { addSources, describeServerTree } from './queryTree.mjs';

const { resolveQueryColumns } = await import('@/app/schema/columnLineage');

const describeOurs = ({ columns, influences }, tables) => {
	const isComparable = ({ table }) => tables.has(table) && !table.endsWith('()');

	return {
		columns: columns.map(({ name, isNameExact, sources }) => ({
			name,
			isNameExact,
			sources: sources
				.filter(isComparable)
				.map(({ table, column, transform }) => [JSON.stringify([table, column]), transform]),
		})),
		influences: influences.filter(isComparable).map(({ table, column, kind }) => JSON.stringify([table, column, kind])),
	};
};

const describeTheirs = ({ columns, influences }, catalog) => {
	const findOwner = (table, column) => {
		const names = catalog(table)?.map(({ name }) => name) ?? [];
		const parts = column.replaceAll('`', '').split('.');

		return parts.map((_, index) => parts.slice(0, parts.length - index).join('.')).find((name) => names.includes(name));
	};

	return {
		columns: columns.map(({ name, sources, isFolded }) => {
			const owners = new Map();

			sources.forEach((transform, key) => {
				const [table, column] = JSON.parse(key);
				const owner = findOwner(table, column) ?? column;
				const isPart = owner !== column.replaceAll('`', '');

				addSources(owners, new Map([[JSON.stringify([table, owner]), transform]]), isPart ? 'derive' : 'copy');
			});

			return { name, sources: [...owners], isFolded };
		}),
		influences: [
			...new Set(
				[...influences].map((key) => {
					const [table, column, kind] = JSON.parse(key);

					return JSON.stringify([table, findOwner(table, column) ?? column, kind]);
				}),
			),
		],
	};
};

const isSame = (first, second) => JSON.stringify(first.toSorted()) === JSON.stringify(second.toSorted());

const listNames = (sources) => sources.map(([name]) => name);

const compareColumn = ({ name, sources, isFolded }, own) => {
	const hasSources = own !== undefined && isSame(listNames(sources), listNames(own.sources));
	const hasName =
		own !== undefined && (!own.isNameExact || name.replaceAll('`', '').startsWith(`${own.name.replaceAll('`', '')} `));

	return {
		hasSources,
		hasTransforms: hasSources && isSame(sources, own.sources),
		hasName,
		isFolded: isFolded && sources.length === 0 && hasName,
		server: { name, sources },
		app: own && { name: own.name, sources: own.sources },
	};
};

const nameDifference = (hasAllColumns, wrong) => {
	if (!hasAllColumns) {
		return 'number of columns';
	}

	if (!wrong) {
		return 'influences';
	}

	return wrong.hasTransforms ? 'names' : wrong.hasSources ? 'transforms' : 'sources';
};

export const compareQuery = (sql, treeText, catalog, databases) => {
	const parsed = parseSelectQuery(sql);

	if (!parsed || parsed.unreadable.length > 0) {
		return { status: 'notParsed' };
	}

	const expected = describeServerTree(treeText);

	if (expected.columns.length === 0) {
		return { status: 'refused', reason: 'EMPTY_TREE' };
	}

	let found;

	try {
		found = resolveQueryColumns(sql, parsed.value, catalog, databases);
	} catch (error) {
		return { status: 'crashed', reason: String(error.stack).slice(0, 600) };
	}

	const ours = describeOurs(found, expected.tables);
	const theirs = describeTheirs(expected, catalog);
	const checks = theirs.columns.map((column, index) => compareColumn(column, ours.columns[index]));
	const wrong = checks.filter(({ hasTransforms, hasName }) => !hasTransforms || !hasName);
	const hasInfluences = isSame(theirs.influences, ours.influences);
	const hasAllColumns = ours.columns.length === theirs.columns.length;
	const isRight = hasInfluences && hasAllColumns;

	if (isRight && wrong.length === 0) {
		return { status: 'equal' };
	}

	const difference = nameDifference(hasAllColumns, wrong[0]);

	return {
		status:
			isRight && wrong.every(({ isFolded }) => isFolded) ? 'folded' : found.gaps.length > 0 ? 'flagged' : 'silent',
		difference,
		columns: { server: theirs.columns.length, app: ours.columns.length },
		wrong: wrong[0] && { server: wrong[0].server, app: wrong[0].app },
		influences: hasInfluences ? undefined : { server: theirs.influences, app: ours.influences },
		gaps: found.gaps,
	};
};
