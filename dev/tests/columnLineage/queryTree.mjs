/**
 * Reads the text of EXPLAIN QUERY TREE: which columns each output column is made from and how, which columns filter, join,
 * multiply, group or sort the rows, and the names of the output columns.
 *
 * `isFolded` means that the server calculated the column while it read the query, such as `(SELECT max(id) FROM t) > 1`.
 * Then it does not say where the value comes from.
 */
const strengths = { copy: 0, derive: 1, aggregate: 2 };
const influenceSections = {
	WHERE: 'filter',
	PREWHERE: 'filter',
	HAVING: 'filter',
	QUALIFY: 'filter',
	'LIMIT BY': 'filter',
	'LIMIT AFTER': 'filter',
	'LIMIT UNTIL': 'filter',
	'GROUP BY': 'group',
	'ORDER BY': 'sort',
	'JOIN EXPRESSION': 'join',
	'JOIN EXPRESSIONS': 'join',
};

const readTree = (text) => {
	const top = { label: '', id: null, text: '', children: [], indent: -1 };
	const stack = [top];
	const byId = new Map();

	text
		.split('\n')
		.filter((line) => line.trim())
		.forEach((line) => {
			const body = line.trim();
			const match = /^([A-Z_ ]+?) id: (\d+)(?:, (.*))?$/.exec(body);
			const node = {
				label: match ? match[1] : body,
				id: match ? Number(match[2]) : null,
				text: match?.[3] ?? '',
				children: [],
				indent: line.length - line.trimStart().length,
			};

			while (stack.at(-1).indent >= node.indent) {
				stack.pop();
			}

			stack.at(-1).children.push(node);
			stack.push(node);

			if (node.id !== null && !(byId.get(node.id)?.children.length > 0)) {
				byId.set(node.id, node);
			}
		});

	return { first: top.children[0], byId };
};

export const addSources = (target, sources, transform = 'copy') => {
	sources.forEach((own, key) => {
		const next = strengths[own] > strengths[transform] ? own : transform;

		if (!target.has(key) || strengths[next] > strengths[target.get(key)]) {
			target.set(key, next);
		}
	});

	return target;
};

export const describeServerTree = (text) => {
	const { first, byId } = readTree(text);
	const known = new Map();
	const tables = new Set();
	const openJoins = new Set();
	const findSection = (node, label) => node.children.find((child) => child.label === label);
	const listItems = (node, label) => findSection(node, label)?.children[0]?.children ?? [];

	const listOutputs = (node) => {
		if (known.has(node.id)) {
			return known.get(node.id);
		}

		known.set(node.id, []);

		if (node.label === 'QUERY') {
			const names = (findSection(node, 'PROJECTION COLUMNS')?.children ?? []).map(({ label }) => label);
			const outputs = listItems(node, 'PROJECTION').map((item, index) => ({
				name: names[index] ?? '',
				sources: collect(item),
				isFolded: item.label === 'CONSTANT',
			}));

			listItems(node, 'INTERPOLATE').forEach(({ children: [target, computed] }) => {
				const name = target.label.replace(/^EXPRESSION /, '');
				const output = outputs.find((item) => item.name.startsWith(`${name} `));

				computed.children.forEach((child) => addSources(output?.sources ?? new Map(), collect(child), 'derive'));
			});
			known.set(node.id, outputs);
		} else {
			const queries = listItems(node, 'QUERIES').map((item) => listOutputs(byId.get(item.id) ?? item));
			const used = node.text.includes('union_mode: UNION') ? queries : queries.slice(0, 1);

			known.set(
				node.id,
				(queries[0] ?? []).map(({ name }, index) => ({
					name,
					sources: used.reduce((all, columns) => addSources(all, columns[index]?.sources ?? new Map()), new Map()),
				})),
			);
		}

		return known.get(node.id);
	};

	const collectColumn = (node, found) => {
		const [, name = '', sourceId] =
			/column_name: (.*?), result_type: .*?(?:, source_id: (\d+))?$/.exec(node.text) ?? [];
		const source = byId.get(Number(sourceId));

		switch (source?.label) {
			case 'TABLE': {
				const [, table] = /table_name: ([^,]*)/.exec(source.text) ?? [];

				if (!table.startsWith('_temporary_and_external_tables')) {
					tables.add(table);
					found.set(JSON.stringify([table, name]), 'copy');
				}

				break;
			}
			case 'QUERY':
			case 'UNION':
				addSources(found, listOutputs(source).find((item) => item.name.startsWith(`${name} `))?.sources ?? new Map());
				break;
			case 'ARRAY_JOIN': {
				const own = listItems(source, 'JOIN EXPRESSIONS').find(
					({ label, text: item }) => label === 'COLUMN' && item.includes(`column_name: ${name},`),
				);

				if (own && !openJoins.has(own)) {
					openJoins.add(own);
					own.children.forEach((child) => addSources(found, collect(child)));
					openJoins.delete(own);
				}

				break;
			}
			case 'JOIN': {
				const joined = node.children.reduce((all, child) => addSources(all, collect(child)), new Map());

				addSources(found, joined, joined.size > 1 ? 'derive' : 'copy');
				break;
			}
			case 'LAMBDA':
			case 'TABLE_FUNCTION':
				break;
			default:
				node.children.forEach((child) => addSources(found, collect(child)));
		}

		return found;
	};

	const collect = (node) => {
		const found = new Map();

		if (node.label === 'COLUMN') {
			return collectColumn(node, found);
		}

		if ((node.label === 'QUERY' || node.label === 'UNION') && node.id !== null) {
			listOutputs(byId.get(node.id)).forEach(({ sources }) => addSources(found, sources, 'derive'));

			return found;
		}

		const isAggregate = node.label === 'FUNCTION' && /function_type: (?:aggregate|window)/.test(node.text);
		const isDerived = node.label === 'FUNCTION' || node.label === 'CONSTANT';

		node.children.forEach((child) => {
			addSources(found, collect(child), isAggregate ? 'aggregate' : isDerived ? 'derive' : 'copy');
		});

		return found;
	};

	const columns = first ? listOutputs(first) : [];
	const influences = new Set();
	const addInfluences = (sources, kind) =>
		sources.forEach((_, key) => influences.add(JSON.stringify([...JSON.parse(key), kind])));

	byId.forEach((node) => {
		node.children.forEach((section) => {
			const kind = influenceSections[section.label];

			if (kind && ['QUERY', 'JOIN'].includes(node.label)) {
				section.children.forEach((child) => addInfluences(collect(child), kind));
			}

			if (node.label === 'ARRAY_JOIN' && section.label === 'JOIN EXPRESSIONS') {
				section.children.forEach((child) => addInfluences(collect(child), 'multiply'));
			}
		});

		if (node.label === 'FUNCTION' && node.text.startsWith('function_name: arrayJoin,')) {
			addInfluences(collect(node), 'multiply');
		}

		if (node.label === 'UNION' && !node.text.includes('union_mode: UNION')) {
			listItems(node, 'QUERIES')
				.slice(1)
				.forEach(({ id }) => listOutputs(byId.get(id)).forEach(({ sources }) => addInfluences(sources, 'filter')));
		}
	});

	return { columns, influences, tables };
};
