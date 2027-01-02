import type {
	ColumnEdge,
	DistributedReads,
	ExplainedText,
	InfluenceCondition,
	TableGap,
	TableInfluence,
} from '@/app/schema/columnEdges';
import type { ColumnRef } from '@/app/schema/columnLineage';
import { listExplanations, summarizeGaps, summarizeInfluences, summarizeUncertain } from '@/app/schema/columnSummary';
import { traceColumn, type ColumnFlow, type ColumnTrace } from '@/app/schema/columnTrace';
import {
	composeCanvasTrace,
	countColumns,
	describeInfluence,
	describeOrigin,
	describeStep,
	findOrigin,
	listInfluences,
	listSteps,
	splitCondition,
	type CanvasTrace,
	type ColumnOrigin,
} from '@/app/components/columnLineage/traceView';

const toRef = (text: string): ColumnRef => {
	const [table, column]: string[] = text.split('.');

	return { table, column };
};

const toText = ({ table, column }: { table: string; column: string | null }): string => `${table}.${column}`;

const link = (source: string, target: string, options: Partial<ColumnEdge> = {}): ColumnEdge => ({
	source: toRef(source),
	target: toRef(target),
	transform: 'copy',
	via: 'query',
	expressions: [],
	explanations: [],
	...options,
});

const plain = (text: string): ExplainedText => ({ text, nameUses: [] });

const influence = (source: string, target: string, kind: TableInfluence['kind'] = 'filter'): TableInfluence => ({
	source: toRef(source),
	target,
	kind,
	conditions: [],
});

const condition = (clause: InfluenceCondition['clause'], expression: string | null): InfluenceCondition => ({
	clause,
	expression,
	explanations: [],
	nameUses: [],
});

const composeFlow = (
	edges: ColumnEdge[],
	{
		influences = [],
		gaps = [],
		tables = [],
		distributedReads = { edges: [], gaps: [] },
	}: {
		influences?: TableInfluence[];
		gaps?: TableGap[];
		tables?: [string, string][];
		distributedReads?: DistributedReads;
	} = {},
): ColumnFlow => ({
	lineage: { edges, influences, gaps, distributedReads },
	tableEdges: tables.map(([source, target]) => ({ source, target, type: 'data' })),
	rowlessViews: new Set(),
});

const describeEdges = (edges: ColumnEdge[]): string[] =>
	edges.map(({ source, target }) => `${toText(source)} -> ${toText(target)}`);

const describeSteps = (trace: ColumnTrace, direction: 'upstream' | 'downstream'): string[] =>
	listSteps(trace, direction).map(
		({ column, depth, isRepeated }) => `${'  '.repeat(depth)}${toText(column)}${isRepeated ? ' (repeated)' : ''}`,
	);

const listRoles = ({ tables }: CanvasTrace): Record<string, string> =>
	Object.fromEntries(
		[...tables].flatMap(([table, columns]) =>
			[...columns].map(([column, { role }]): [string, string] => [`${table}.${column}`, role]),
		),
	);

const sales: ColumnEdge[] = [
	link('orders.amount', 'totals_mv.total', { transform: 'aggregate', expressions: [plain('sum(amount)')] }),
	link('orders.customer_id', 'totals_mv.customer_id'),
	link('totals_mv.total', 'totals.total', { via: 'write' }),
	link('totals_mv.customer_id', 'totals.customer_id', { via: 'write' }),
	link('totals.total', 'report.rounded', { transform: 'derive', expressions: [plain('round(total)')] }),
];

describe('traceColumn', () => {
	test('follows a column in both directions and leaves out the others', () => {
		const trace = traceColumn(composeFlow(sales), toRef('totals.total'));

		expect(describeEdges(trace.upstream.edges)).toEqual([
			'totals_mv.total -> totals.total',
			'orders.amount -> totals_mv.total',
		]);
		expect(describeEdges(trace.downstream.edges)).toEqual(['totals.total -> report.rounded']);
	});

	test('does not go back down from a source', () => {
		const edges = [link('raw.id', 'first.id'), link('raw.id', 'second.id')];
		const trace = traceColumn(composeFlow(edges), toRef('first.id'));

		expect(describeEdges(trace.upstream.edges)).toEqual(['raw.id -> first.id']);
		expect(trace.downstream.edges).toEqual([]);
	});

	test('stops at the depth limit and says so', () => {
		const flow: ColumnFlow = composeFlow([link('a.id', 'b.id'), link('b.id', 'c.id'), link('c.id', 'a.id')], {
			influences: [influence('b.id', 'x'), influence('c.id', 'y')],
			gaps: [{ table: 'z', kind: 'unsupported', name: 'untuple(id)' }],
			tables: [['c', 'z']],
		});
		const trace = (depth: number): [string[], string[], number, boolean] => {
			const { edges, influences, gaps, isTruncated } = traceColumn(flow, toRef('a.id'), depth).downstream;

			return [
				edges.map(({ target }) => toText(target)),
				influences.map(({ target }) => target),
				gaps.length,
				isTruncated,
			];
		};

		expect(trace(1)).toEqual([['b.id'], ['x'], 0, true]);
		expect(trace(2)).toEqual([['b.id', 'c.id'], ['x', 'y'], 1, false]);
		expect(trace(3)).toEqual([['b.id', 'c.id', 'a.id'], ['x', 'y'], 1, false]);
	});

	test('ends in a cycle', () => {
		const edges = [link('a.id', 'b.id'), link('b.id', 'a.id'), link('a.id', 'a.id')];
		const trace = traceColumn(composeFlow(edges), toRef('a.id'));

		expect(trace.upstream.edges).toHaveLength(3);
		expect(trace.downstream.edges).toHaveLength(3);
	});

	test('influences are upstream for the rows of the path, and downstream for the use of the column', () => {
		const influences = [
			influence('orders.status', 'totals_mv'),
			influence('totals.total', 'top_customers', 'sort'),
			influence('orders.amount', 'large_orders'),
		];
		const flow = composeFlow(sales, { influences });

		const total = traceColumn(flow, toRef('totals.total'));
		expect(total.upstream.influences).toEqual([influences[0]]);
		expect(total.downstream.influences).toEqual([influences[1]]);

		const status = traceColumn(flow, toRef('orders.status'));
		expect(status.upstream.influences).toEqual([]);
		expect(status.downstream).toMatchObject({ edges: [], influences: [influences[0]] });
	});

	test('gaps of the tables on the way to the column are upstream', () => {
		const gaps: TableGap[] = [
			{ table: 'totals_mv', kind: 'external-source', name: 's3()' },
			{ table: 'totals_mv', kind: 'unmatched-column', name: 'total' },
			{ table: 'totals_mv', kind: 'unmatched-column', name: 'other' },
			{ table: 'unrelated', kind: 'unreadable', name: '???' },
		];

		expect(traceColumn(composeFlow(sales, { gaps }), toRef('totals.total')).upstream.gaps).toEqual(gaps.slice(0, 2));
	});

	test('downstream, a gap counts in every table that reads the path, if it may hide a use of the column', () => {
		const gaps: TableGap[] = [
			{ table: 'pivot', kind: 'unresolved-name', name: 'x' },
			{ table: 'pivot', kind: 'external-source', name: 's3()' },
			{ table: 'unrelated', kind: 'unresolved-name', name: 'x' },
		];
		const flow = composeFlow(sales, {
			gaps,
			tables: [
				['report', 'pivot'],
				['raw', 'unrelated'],
			],
		});

		expect(traceColumn(flow, toRef('totals.total')).downstream.gaps).toEqual([gaps[0]]);
	});

	test('downstream, a gap that knows its columns counts only for them', () => {
		const known: TableGap = {
			table: 'pivot',
			kind: 'unsupported',
			name: 'untuple(tuple(id))',
			columns: [toRef('orders.id')],
		};
		const flow = composeFlow([], { gaps: [known], tables: [['orders', 'pivot']] });

		expect(traceColumn(flow, toRef('orders.id')).downstream.gaps).toEqual([known]);
		expect(traceColumn(flow, toRef('orders.amount')).downstream.gaps).toEqual([]);
		expect(traceColumn(flow, toRef('pivot.a')).upstream.gaps).toEqual([known]);
	});

	test('a condition counts once if the named object and the table behind it are both on the path', () => {
		const flow: ColumnFlow = composeFlow(
			[link('buffer.id', 'orders.id', { via: 'write' }), link('buffer.id', 'view.id')],
			{
				influences: [influence('buffer.id', 'view'), { ...influence('orders.id', 'view'), repeats: 'buffer' }],
			},
		);
		const listDown = (start: string): string[] =>
			traceColumn(flow, toRef(start)).downstream.influences.map(({ source }) => source.table);

		expect(listDown('buffer.id')).toEqual(['buffer']);
		expect(listDown('orders.id')).toEqual(['orders']);
		expect(traceColumn(flow, toRef('view.id')).upstream.influences.map(({ source }) => source.table)).toEqual([
			'buffer',
		]);
	});

	test('a table without a link counts for the columns that it may read or write', () => {
		const isTotal = ({ table, column }: ColumnRef): boolean => `${table}.${column}` === 'totals.total';
		const read: TableGap = {
			table: 'all',
			kind: 'external-source',
			name: 'merge()',
			mayRead: isTotal,
		};
		const written: TableGap = { ...read, name: 'other()', mayWrite: isTotal };
		const flow = composeFlow(sales, { gaps: [read, written] });
		const listGaps = (start: string): Record<'upstream' | 'downstream', TableGap[]> => {
			const { upstream, downstream } = traceColumn(flow, toRef(start));

			return { upstream: upstream.gaps, downstream: downstream.gaps };
		};

		expect(listGaps('totals.total')).toEqual({ upstream: [written], downstream: [read, written] });
		expect(listGaps('orders.amount')).toEqual({ upstream: [], downstream: [read, written] });
		expect(listGaps('orders.status')).toEqual({ upstream: [], downstream: [] });
	});
});

test('a column that a subquery may use counts only for this column', () => {
	const flow: ColumnFlow = composeFlow([], {
		tables: [['orders', 'v']],
		gaps: [
			{ table: 'v', kind: 'ambiguous-name', name: 'status', columns: [toRef('orders.status')], from: ['merge()'] },
		],
	});

	expect(traceColumn(flow, toRef('orders.status')).downstream.gaps).toHaveLength(1);
	expect(traceColumn(flow, toRef('orders.amount')).downstream.gaps).toEqual([]);
});

describe('tables that are not loaded', () => {
	const trace = (gap: TableGap, start: string): Record<'upstream' | 'downstream', TableGap[]> => {
		const { upstream, downstream } = traceColumn(composeFlow(sales, { gaps: [gap] }), toRef(start));

		return { upstream: upstream.gaps, downstream: downstream.gaps };
	};

	test('a missing target counts downstream, for the table that writes to it', () => {
		const gap: TableGap = { table: 'totals_mv', kind: 'missing-target', name: 'lost' };

		expect(trace(gap, 'orders.amount')).toEqual({ upstream: [], downstream: [gap] });
		expect(trace(gap, 'totals_mv.total')).toEqual({ upstream: [], downstream: [gap] });
		expect(trace(gap, 'totals.total')).toEqual({ upstream: [], downstream: [] });
	});

	test('a missing local table counts upstream', () => {
		const gap: TableGap = { table: 'orders', kind: 'missing-local-table', name: 'lost' };

		expect(trace(gap, 'totals.total')).toEqual({ upstream: [gap], downstream: [] });
		expect(trace(gap, 'orders.amount')).toEqual({ upstream: [gap], downstream: [] });
	});
});

describe('findOrigin', () => {
	test('takes the strongest transform with its expression', () => {
		const edges = [
			link('a.x', 'b.x'),
			link('a.y', 'b.x', { transform: 'aggregate', expressions: [plain('max(y)')] }),
			link('a.z', 'b.x', { transform: 'derive', expressions: [plain('z + 1')] }),
		];

		expect(findOrigin(edges, toRef('b.x'))).toEqual({
			transform: 'aggregate',
			expressions: [plain('max(y)')],
			isDefault: false,
		});
		expect(findOrigin(edges, toRef('a.x'))).toBeNull();
	});

	test('DEFAULT counts only if nothing else fills the column', () => {
		const byDefault = link('b.day', 'b.month', {
			transform: 'derive',
			via: 'default',
			expressions: [plain('toMonth(day)')],
		});

		expect(findOrigin([byDefault], toRef('b.month'))).toEqual({
			transform: 'derive',
			expressions: [plain('toMonth(day)')],
			isDefault: true,
		});
		expect(findOrigin([byDefault, link('mv.month', 'b.month', { via: 'write' })], toRef('b.month'))).toEqual({
			transform: 'copy',
			expressions: [],
			isDefault: false,
		});
	});
});

describe('text of an origin', () => {
	const compose = (options: Partial<ColumnOrigin>): ColumnOrigin => ({
		transform: 'derive',
		expressions: [plain('p + item.sku')],
		isDefault: false,
		...options,
	});
	const p = { name: 'p', text: 'price * 2' };
	const item = { name: 'item', text: 'ARRAY JOIN items' };

	const listTexts = (origin: ColumnOrigin): string[] =>
		describeOrigin(origin).map((parts) => parts.map(({ text }) => text).join(''));

	test('DEFAULT and the later SELECTs of a UNION are marked', () => {
		expect(listTexts(compose({}))).toEqual(['p + item.sku']);
		expect(listTexts(compose({ isDefault: true }))).toEqual(['DEFAULT p + item.sku']);
		expect(listTexts(compose({ expressions: [plain('p'), plain('q + 1')] }))).toEqual(['p', 'UNION q + 1']);
		expect(listTexts(compose({ expressions: [] }))).toEqual([]);
	});

	test('the names that have an explanation are cut out', () => {
		const nameUses = [
			{ start: 0, end: 1, explanations: [p] },
			{ start: 4, end: 8, explanations: [item] },
		];
		const parts = [
			{ text: ' + ', explanations: [] },
			{ text: 'item', explanations: [item] },
			{ text: '.sku', explanations: [] },
		];
		const text = 'p + item.sku';

		expect(describeOrigin(compose({}))).toEqual([[{ text, explanations: [] }]]);
		expect(
			describeOrigin(
				compose({
					expressions: [
						{ text, nameUses },
						{ text, nameUses },
					],
				}),
			),
		).toEqual([
			[{ text: 'p', explanations: [p] }, ...parts],
			[{ text: 'UNION ', explanations: [] }, { text: 'p', explanations: [p] }, ...parts],
		]);
	});
});

describe('composeCanvasTrace', () => {
	const flow = composeFlow(sales, {
		influences: [influence('orders.status', 'totals_mv'), influence('totals.total', 'top_customers', 'sort')],
	});
	const trace = traceColumn(flow, toRef('totals.total'));

	test('gives every column of the path a role, and draws one line per edge', () => {
		const canvas = composeCanvasTrace(trace, false);

		expect(listRoles(canvas)).toEqual({
			'totals.total': 'start',
			'totals_mv.total': 'upstream',
			'orders.amount': 'upstream',
			'report.rounded': 'downstream',
		});
		expect(canvas.lines.map(({ kind, source, target }) => `${kind} ${toText(source)} ${toText(target)}`)).toEqual([
			'upstream totals_mv.total totals.total',
			'upstream orders.amount totals_mv.total',
			'downstream totals.total report.rounded',
		]);
	});

	test('influences lead to the whole table, and only if they are asked for', () => {
		const canvas = composeCanvasTrace(trace, true);

		expect(listRoles(canvas)).toMatchObject({ 'orders.status': 'influence', 'totals.total': 'start' });
		expect(canvas.tables.get('top_customers')?.size).toBe(0);
		expect(canvas.lines.filter(({ kind }) => kind === 'influence').map(({ target }) => target)).toEqual([
			{ table: 'totals_mv', column: null },
			{ table: 'top_customers', column: null },
		]);
	});

	test('a pair of columns has one line, which is a default only if nothing else links them', () => {
		const twice = [link('a.x', 'b.x', { via: 'default' }), link('a.x', 'b.x', { via: 'write' })];
		const canvas = composeCanvasTrace(traceColumn(composeFlow(twice), toRef('b.x')), false);

		expect(canvas.lines).toMatchObject([{ isDefault: false }]);
	});
});

describe('listSteps', () => {
	test('lists the path as a tree', () => {
		const trace = traceColumn(composeFlow(sales), toRef('orders.amount'));

		expect(describeSteps(trace, 'downstream')).toEqual(['totals_mv.total', '  totals.total', '    report.rounded']);
		expect(describeSteps(trace, 'upstream')).toEqual([]);
	});

	test('opens a column once', () => {
		const edges = [
			link('raw.id', 'left.id'),
			link('raw.id', 'right.id'),
			link('left.id', 'joined.id'),
			link('right.id', 'joined.id'),
			link('joined.id', 'last.id'),
		];

		expect(describeSteps(traceColumn(composeFlow(edges), toRef('raw.id')), 'downstream')).toEqual([
			'left.id',
			'  joined.id',
			'    last.id',
			'right.id',
			'  joined.id (repeated)',
		]);
	});

	test('a level stays open until its last column', () => {
		const edges = [
			link('raw.id', 'view.a'),
			link('view.a', 'table.a'),
			link('table.a', 'last.a'),
			link('view.a', 'table.b'),
			link('table.b', 'last.b'),
			link('raw.id', 'view.b'),
		];
		const steps = listSteps(traceColumn(composeFlow(edges), toRef('raw.id')), 'downstream');

		expect(steps.map(({ column, hasNext, openLevels }) => [toText(column), hasNext, openLevels])).toEqual([
			['view.a', true, []],
			['table.a', true, [0]],
			['last.a', false, [0]],
			['table.b', true, []],
			['last.b', false, []],
			['view.b', false, []],
		]);
	});

	describe('a Distributed table that is written', () => {
		const edges = [
			link('input.id', 'all.id', { via: 'write' }),
			link('all.id', 'local.id', { via: 'distributed', localTable: 'local' }),
			link('other.id', 'local.id', { via: 'write' }),
			link('all.id', 'report.id'),
			link('local.id', 'report.id', { through: 'all', distributed: 'all' }),
			link('time.day', 'local.day'),
			link('all.day', 'report.day'),
			link('local.day', 'report.day', { through: 'all', distributed: 'all' }),
		];
		const flow: ColumnFlow = composeFlow(edges, {
			distributedReads: {
				edges: [
					link('local.id', 'all.id', { via: 'distributed', localTable: 'local' }),
					link('local.day', 'all.day', { via: 'distributed', localTable: 'local' }),
				],
				gaps: [{ table: 'all', kind: 'missing-local-table', name: 'lost' }],
			},
		});
		const stepsOf = (start: string, direction: 'upstream' | 'downstream'): string[] =>
			listSteps(traceColumn(flow, toRef(start)), direction).map(
				({ column, depth, through }) => `${depth} ${toText(column)}${through ? ` through ${through}` : ''}`,
			);

		test.each<[string, 'upstream' | 'downstream', string[]]>([
			['report.id', 'upstream', ['0 all.id', '1 input.id', '1 local.id', '2 other.id']],
			['report.day', 'upstream', ['0 all.day', '1 local.day', '2 time.day']],
			['all.id', 'upstream', ['0 input.id', '0 local.id', '1 other.id']],
			['all.day', 'upstream', ['0 local.day', '1 time.day']],
			['local.id', 'upstream', ['0 all.id', '1 input.id', '0 other.id']],
			['input.id', 'downstream', ['0 all.id', '1 local.id', '1 report.id']],
			['other.id', 'downstream', ['0 local.id', '1 all.id', '2 report.id']],
			['all.id', 'downstream', ['0 local.id', '0 report.id']],
			['local.id', 'downstream', ['0 all.id', '1 report.id']],
		])('is one step with its local table: %s %s', (start, direction, expected) => {
			expect(stepsOf(start, direction)).toEqual(expected);
		});

		test.each<[string, 'upstream' | 'downstream', string]>([
			['all.id', 'upstream', 'local: Local table of db.all'],
			['all.id', 'downstream', 'local: Local table of db.all'],
			['local.id', 'upstream', 'all: Distributed over db.local'],
			['local.id', 'downstream', 'all: Distributed over db.local'],
			['report.id', 'upstream', 'local: Local table of db.all'],
			['other.id', 'downstream', 'all: Distributed over db.local'],
		])('says how the two tables belong together: %s %s', (start, direction, expected) => {
			const notes: string[] = listSteps(traceColumn(flow, toRef(start)), direction).flatMap((step) => {
				return describeStep(step, direction, (table) => `db.${table}`).map((note) => `${step.column.table}: ${note}`);
			});

			expect(notes).toEqual([expected]);
		});

		test('has one link to its local table, and no line from there to a reader', () => {
			const linesOf = (start: string): string[] =>
				composeCanvasTrace(traceColumn(flow, toRef(start)), false).lines.map(
					({ source, target, isLink }) => `${source.table} ${isLink ? '-' : '>'} ${target.table}`,
				);

			expect(linesOf('report.id').sort()).toEqual(['all > report', 'input > all', 'local - all', 'other > local']);
			expect(linesOf('all.id').sort()).toEqual(['all > report', 'input > all', 'local - all', 'other > local']);
		});

		describe('influences', () => {
			const local = { through: 'all', distributed: 'all', repeats: 'all' };
			const describeLines = (trace: ColumnTrace): string[] =>
				composeCanvasTrace(trace, true)
					.lines.map(({ source, target, isLink }) => `${toText(source)} ${isLink ? '-' : '>'} ${toText(target)}`)
					.sort();
			const describeInfluences = (trace: ColumnTrace, direction: 'upstream' | 'downstream'): string[] =>
				listInfluences(trace, direction).map(({ source, target }) => `${toText(source)} ${target}`);

			test.each<[string, 'upstream' | 'downstream']>([
				['all.id', 'downstream'],
				['local.id', 'downstream'],
				['other.id', 'downstream'],
				['report.id', 'upstream'],
			])('start at the Distributed table, once: %s', (start, direction) => {
				const trace = traceColumn(
					composeFlow(edges, {
						influences: [influence('all.id', 'report'), { ...influence('local.id', 'report'), ...local }],
					}),
					toRef(start),
				);

				expect(describeInfluences(trace, direction)).toEqual(['all.id report']);
				expect(describeLines(trace).filter((line) => line.endsWith('null'))).toEqual(['all.id > report.null']);
			});

			test('link the local table to the Distributed table if no value is read', () => {
				const trace = traceColumn(
					composeFlow([], {
						influences: [influence('all.id', 'total'), { ...influence('local.id', 'total'), ...local }],
					}),
					toRef('local.id'),
				);

				expect(describeSteps(trace, 'downstream')).toEqual(['all.id']);
				expect(describeLines(trace)).toEqual(['all.id > total.null', 'local.id - all.id']);
			});

			test('start at both tables if the reader names both', () => {
				const trace = traceColumn(
					composeFlow([], {
						influences: [
							influence('local.id', 'pairs', 'join'),
							influence('all.id', 'pairs', 'join'),
							{ ...influence('local.id', 'pairs', 'join'), ...local },
						],
					}),
					toRef('local.id'),
				);

				expect(describeInfluences(trace, 'downstream')).toEqual(['local.id pairs', 'all.id pairs']);
			});
		});

		test('has a gap if its local table is not loaded, but a materialized view on its inserts has none', () => {
			const gapsOf = (start: string): string[] => traceColumn(flow, toRef(start)).upstream.gaps.map(({ kind }) => kind);

			expect(gapsOf('all.id')).toEqual(['missing-local-table']);
			expect(gapsOf('report.id')).toEqual([]);
		});
	});

	test('a table that is read through another object names this object', () => {
		const edges = [link('mv.id', 'report.id'), link('orders.id', 'report.id', { through: 'mv' })];
		const describeThrough = (start: string, direction: 'upstream' | 'downstream'): unknown[] =>
			listSteps(traceColumn(composeFlow(edges), toRef(start)), direction).map((step) => [
				step.column.table,
				...describeStep(step, direction, (table) => table),
			]);

		expect(describeThrough('report.id', 'upstream')).toEqual([['mv'], ['orders', 'Read through mv']]);
		expect(describeThrough('orders.id', 'downstream')).toEqual([['report', 'Reads it through mv']]);
	});

	describe('a column that only chooses the value', () => {
		const edges = [
			link('orders.paid', 'totals.total', { onlyChooses: true }),
			link('orders.price', 'totals.total'),
			link('raw.flag', 'orders.paid'),
			link('totals.total', 'report.total'),
		];
		const notesOf = (all: ColumnEdge[], start: string, direction: 'upstream' | 'downstream'): string[] =>
			listSteps(traceColumn(composeFlow(all), toRef(start)), direction).map((step) =>
				[toText(step.column), ...describeStep(step, direction, (table) => table)].join(', '),
			);
		const describeLines = (all: ColumnEdge[]): string[] =>
			composeCanvasTrace(traceColumn(composeFlow(all), toRef('totals.total')), false).lines.map(
				({ source, onlyChooses }) => `${toText(source)} ${onlyChooses ? 'chooses' : 'gives'}`,
			);

		test('comes after the others, says so, and is followed further', () => {
			expect(notesOf(edges, 'totals.total', 'upstream')).toEqual([
				'orders.price',
				'orders.paid, Chooses the value',
				'raw.flag',
			]);
			expect(notesOf(edges, 'raw.flag', 'downstream')).toEqual([
				'orders.paid',
				'totals.total, It chooses the value',
				'report.total',
			]);
		});

		test('has a line of its own kind', () => {
			expect(describeLines(edges).sort()).toEqual([
				'orders.paid chooses',
				'orders.price gives',
				'raw.flag gives',
				'totals.total gives',
			]);
		});

		test.each([[false], [true]])('is a normal source if it also gives the value', (isReversed) => {
			const both = [
				link('orders.paid', 'totals.total', { onlyChooses: true }),
				link('orders.paid', 'totals.total', { via: 'computed' }),
			];
			const all: ColumnEdge[] = isReversed ? both.toReversed() : both;

			expect(describeLines(all)).toEqual(['orders.paid gives']);
			expect(notesOf(all, 'totals.total', 'upstream')).toEqual(['orders.paid']);
		});

		test('names the object that it is read through too', () => {
			const read = link('orders.paid', 'report.total', { onlyChooses: true, through: 'mv' });

			expect(notesOf([read], 'report.total', 'upstream')).toEqual(['orders.paid, Chooses the value, Read through mv']);
		});
	});

	test('a cycle ends at the start', () => {
		const edges = [link('a.id', 'b.id'), link('b.id', 'a.id')];

		expect(describeSteps(traceColumn(composeFlow(edges), toRef('a.id')), 'upstream')).toEqual([
			'b.id',
			'  a.id (repeated)',
		]);
	});

	test('a column that is listed twice counts once, and the picked column does not count', () => {
		const count = (edges: ColumnEdge[], start: string): number => {
			const trace: ColumnTrace = traceColumn(composeFlow(edges), toRef(start));

			return countColumns(listSteps(trace, 'downstream'), trace.start);
		};

		expect(
			count(
				[link('buffer.id', 'total.id'), link('buffer.id', 'orders.id'), link('orders.id', 'total.id')],
				'buffer.id',
			),
		).toBe(2);
		expect(count([link('a.id', 'b.id'), link('b.id', 'a.id')], 'a.id')).toBe(1);
	});
});

describe('influences in the panel', () => {
	test('a column is listed once per table with all kinds', () => {
		const influences = [
			influence('orders.status', 'totals'),
			influence('orders.status', 'totals', 'group'),
			influence('orders.status', 'totals', 'group'),
			influence('orders.status', 'report', 'join'),
		];

		expect(summarizeInfluences(influences).map(({ target, kinds }) => [target, kinds])).toEqual([
			['totals', ['filter', 'group']],
			['report', ['join']],
		]);
	});

	test('a table is read through an object only if it is never read directly', () => {
		const direct = influence('orders.id', 'report');
		const indirect = { ...influence('orders.id', 'report', 'join'), through: 'queue' };
		const throughOf = (influences: TableInfluence[]): (string | undefined)[] =>
			summarizeInfluences(influences).map(({ through }) => through);

		expect(throughOf([indirect, indirect])).toEqual(['queue']);
		expect(throughOf([direct, indirect])).toEqual([undefined]);
		expect(throughOf([indirect, direct, indirect])).toEqual([undefined]);
	});

	test('a condition is listed once, with the names that have an explanation', () => {
		const paid = condition('WHERE', "status = 'paid'");
		const explanations = [{ name: 's', text: 'lower(status)' }];
		const group = { ...condition('GROUP BY', 's'), nameUses: [{ start: 0, end: 1, explanations }] };
		const [summary] = summarizeInfluences([
			{ ...influence('orders.status', 'totals'), conditions: [paid] },
			{ ...influence('orders.status', 'totals', 'group'), conditions: [group, paid] },
		]);

		expect(summary.conditions).toEqual([paid, group]);
		expect(summary.conditions.map(splitCondition)).toEqual([
			[{ text: "WHERE status = 'paid'", explanations: [] }],
			[
				{ text: 'GROUP BY ', explanations: [] },
				{ text: 's', explanations },
			],
		]);
		expect(splitCondition(condition(null, 'arrayJoin(tags)'))).toEqual([{ text: 'arrayJoin(tags)', explanations: [] }]);
		expect(splitCondition(condition('NATURAL JOIN', null))).toEqual([{ text: 'NATURAL JOIN', explanations: [] }]);
	});

	test('kinds are joined into a phrase', () => {
		expect(describeInfluence(['join'])).toBe('joins rows in');
		expect(describeInfluence(['filter', 'group', 'sort'])).toBe('filters, groups and sorts rows in');
	});
});

test('a gap is listed once per table', () => {
	const gap: TableGap = { table: 'report', kind: 'missing-table', name: 'lost' };

	expect(summarizeGaps([gap, { ...gap }, { ...gap, table: 'pivot' }], 'upstream')).toEqual([
		{ table: 'report', reason: 'reads lost, which is not loaded' },
		{ table: 'pivot', reason: 'reads lost, which is not loaded' },
	]);
});

test('a function that may read a loaded table is not called outside of the schema', () => {
	const describe = (gap: Omit<TableGap, 'table'>): string[] =>
		(['downstream', 'upstream'] as const).map(
			(direction) => summarizeGaps([{ table: 'v', ...gap }], direction)[0].reason,
		);
	const mayRead = (): boolean => true;

	expect(describe({ kind: 'external-source', name: 'merge()', mayRead })).toEqual([
		'may read it through merge()',
		'reads merge(), which may read loaded tables',
	]);
	expect(describe({ kind: 'external-source', name: 's3()' })[1]).toBe(
		'reads s3(), which is outside of the loaded schema',
	);
	expect(describe({ kind: 'unresolved-name', name: 'amount', from: ['merge()', 's3()'], mayRead })[0]).toBe(
		'uses amount, which may come from merge() or s3()',
	);
	expect(describe({ kind: 'ambiguous-name', name: 'amount', from: ['merge()'] })[0]).toBe(
		'may use amount in a subquery, if merge() has no such column',
	);
	expect(describe({ kind: 'computed-name', name: 'concat(a, b)', mayRead })).toEqual([
		'may read it through a computed name: concat(a, b)',
		'reads a dictionary or a table through a computed name: concat(a, b)',
	]);
});

test('uses of exactly this column are kept apart from what could not be followed', () => {
	const flow: ColumnFlow = composeFlow([link('raw.amount', 'orders.amount'), link('orders.amount', 'totals.total')], {
		tables: [
			['raw', 'orders'],
			['orders', 'totals'],
			['totals', 'report'],
			['orders', 'pivot'],
			['orders', 'broken'],
		],
		gaps: [
			{ table: 'every', kind: 'external-source', name: 'merge()', mayRead: ({ column }) => column === 'amount' },
			{ table: 'other', kind: 'external-source', name: 'merge()', mayRead: () => false },
			{ table: 'report', kind: 'ambiguous-name', name: 'total', columns: [toRef('totals.total')], from: ['s3()'] },
			{ table: 'pivot', kind: 'unsupported', name: 'untuple(t)', columns: [toRef('orders.status')] },
			{ table: 'broken', kind: 'unreadable', name: '???' },
			{ table: 'orders', kind: 'unresolved-name', name: 'lost' },
			{ table: 'orders', kind: 'missing-target', name: 'archive' },
			{ table: 'totals', kind: 'computed-name', name: 'concat(a, b)', mayRead: () => false },
		],
	});

	expect(summarizeUncertain(traceColumn(flow, toRef('orders.amount')))).toEqual({
		possibleUses: [
			{ table: 'every', reason: 'may read it through merge()' },
			{ table: 'report', reason: 'may use total in a subquery, if s3() has no such column' },
		],
		notFollowed: [
			{ table: 'orders', reason: 'uses lost, which is not a known column' },
			{ table: 'broken', reason: 'has a part that could not be read: ???' },
			{ table: 'orders', reason: 'writes to archive, which is not loaded' },
		],
	});
});

test('a gap of both directions is listed once', () => {
	const flow: ColumnFlow = composeFlow([link('orders.amount', 'orders.total')], {
		tables: [['orders', 'orders']],
		gaps: [{ table: 'orders', kind: 'unreadable', name: '???' }],
	});

	expect(summarizeUncertain(traceColumn(flow, toRef('orders.amount')))).toEqual({
		possibleUses: [],
		notFollowed: [{ table: 'orders', reason: 'has a part that could not be read: ???' }],
	});
});

test('names in expressions are listed once per view', () => {
	const item = { name: 'item', text: 'ARRAY JOIN items' };
	const total = { name: 't.total', text: 'sum(price)' };
	const edges = [
		link('orders.items', 'items_mv.sku', { transform: 'derive', explanations: [item] }),
		link('orders.items', 'items_mv.size', { transform: 'derive', explanations: [item, total] }),
		link('orders.items', 'report.sku', { transform: 'derive', explanations: [item] }),
		link('orders.items', 'copy.items', { explanations: [total] }),
	];

	const influences = [
		{
			...influence('orders.items', 'report'),
			conditions: [{ ...condition('HAVING', 't.total > 1'), explanations: [total] }],
		},
	];

	const { upstream, downstream }: ColumnTrace = traceColumn(composeFlow(edges, { influences }), toRef('orders.items'));

	expect(listExplanations([upstream, downstream])).toEqual([
		{ table: 'items_mv', explanations: [item, total] },
		{ table: 'report', explanations: [item, total] },
	]);
});
