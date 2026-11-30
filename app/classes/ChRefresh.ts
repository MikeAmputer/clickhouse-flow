/**
 * Parsing of the REFRESH clause of refreshable materialized views.
 *
 * ClickHouse syntax (the part we care about):
 *
 *   CREATE MATERIALIZED VIEW [db.]name [ON CLUSTER c]
 *   REFRESH EVERY|AFTER interval [OFFSET interval]
 *   [RANDOMIZE FOR interval]
 *   [DEPENDS ON [db.]name [, ...]]
 *   [SETTINGS name = value [, ...]]
 *   [APPEND [INCREMENTAL]]
 *   [TO [db.]name] ...
 *   AS SELECT ...
 */

export const intervalUnits = [
	'NANOSECOND',
	'MICROSECOND',
	'MILLISECOND',
	'SECOND',
	'MINUTE',
	'HOUR',
	'DAY',
	'WEEK',
	'MONTH',
	'QUARTER',
	'YEAR',
] as const;

export type IntervalUnit = (typeof intervalUnits)[number];

export type IntervalPart = { value: number; unit: IntervalUnit };

export type RefreshInterval = IntervalPart[];

export type RefreshMode = 'replace' | 'append' | 'append incremental';

export type RefreshStrategy = {
	schedule: { kind: 'every' | 'after'; interval: RefreshInterval } | null;
	offset: RefreshInterval | null;
	randomizeFor: RefreshInterval | null;
	dependsOn: string[];
	mode: RefreshMode;
};

const unitSet = new Set<string>(intervalUnits);

type Token = {
	kind: 'word' | 'ident' | 'number' | 'string' | 'punct';
	text: string;
	upper: string;
};

const tokenRegex =
	/`((?:[^`\\]|\\.|``)*)`|"((?:[^"\\]|\\.|"")*)"|'((?:[^'\\]|\\.|'')*)'|(\d+(?:\.\d+)?)|([A-Za-z_][A-Za-z0-9_]*)|(\S)/g;

function tokenize(sql: string): Token[] {
	const tokens: Token[] = [];

	for (const m of sql.matchAll(tokenRegex)) {
		if (m[1] !== undefined || m[2] !== undefined) {
			const text = m[1] ?? m[2];
			tokens.push({ kind: 'ident', text, upper: text.toUpperCase() });
		} else if (m[3] !== undefined) {
			tokens.push({ kind: 'string', text: m[3], upper: m[3].toUpperCase() });
		} else if (m[4] !== undefined) {
			tokens.push({ kind: 'number', text: m[4], upper: m[4] });
		} else if (m[5] !== undefined) {
			tokens.push({ kind: 'word', text: m[5], upper: m[5].toUpperCase() });
		} else {
			tokens.push({ kind: 'punct', text: m[6], upper: m[6] });
		}
	}

	return tokens;
}

export function parseRefreshStrategy(createCommand: string, defaultDatabase: string): RefreshStrategy | null {
	const bodyStart = createCommand.search(/\bAS\s+(?:SELECT|WITH|\()/i);
	const header = bodyStart === -1 ? createCommand : createCommand.slice(0, bodyStart);

	const tokens = tokenize(header);

	const start = tokens.findIndex(
		(t, i) =>
			t.kind === 'word' &&
			t.upper === 'REFRESH' &&
			['EVERY', 'AFTER', 'DEPENDS'].includes(tokens[i + 1]?.kind === 'word' ? tokens[i + 1].upper : ''),
	);
	if (start === -1) return null;

	const result: RefreshStrategy = {
		schedule: null,
		offset: null,
		randomizeFor: null,
		dependsOn: [],
		mode: 'replace',
	};

	let i = start + 1;

	const isWord = (offset: number, word: string): boolean => {
		const t = tokens[i + offset];
		return t?.kind === 'word' && t.upper === word;
	};

	const parseInterval = (): RefreshInterval | null => {
		const parts: RefreshInterval = [];

		while (tokens[i]?.kind === 'number' && tokens[i + 1]?.kind === 'word') {
			const value = Number(tokens[i].text);
			const rawUnit = tokens[i + 1].upper;
			const unit = rawUnit.endsWith('S') ? rawUnit.slice(0, -1) : rawUnit;

			if (!Number.isInteger(value) || !unitSet.has(unit)) break;

			parts.push({ value, unit: unit as IntervalUnit });
			i += 2;
		}

		return parts.length > 0 ? parts : null;
	};

	const parseName = (): string | null => {
		const first = tokens[i];
		if (!first || (first.kind !== 'word' && first.kind !== 'ident')) return null;
		i++;

		if (tokens[i]?.text === '.' && (tokens[i + 1]?.kind === 'word' || tokens[i + 1]?.kind === 'ident')) {
			const name = `${first.text}.${tokens[i + 1].text}`;
			i += 2;
			return name;
		}

		return `${defaultDatabase}.${first.text}`;
	};

	const skipSettings = (): void => {
		while (tokens[i]?.kind === 'word' && tokens[i + 1]?.text === '=') {
			i += 3;
			if (tokens[i]?.text === ',') i++;
			else break;
		}
	};

	loop: while (i < tokens.length) {
		if (isWord(0, 'EVERY') || isWord(0, 'AFTER')) {
			const kind = isWord(0, 'EVERY') ? 'every' : 'after';
			i++;
			const interval = parseInterval();
			result.schedule = interval ? { kind, interval } : null;
		} else if (isWord(0, 'OFFSET')) {
			i++;
			result.offset = parseInterval();
		} else if (isWord(0, 'RANDOMIZE') && isWord(1, 'FOR')) {
			i += 2;
			result.randomizeFor = parseInterval();
		} else if (isWord(0, 'DEPENDS') && isWord(1, 'ON')) {
			i += 2;
			while (true) {
				const name = parseName();
				if (name) result.dependsOn.push(name);
				if (name && tokens[i]?.text === ',') i++;
				else break;
			}
		} else if (isWord(0, 'SETTINGS')) {
			i++;
			skipSettings();
		} else if (isWord(0, 'APPEND')) {
			const incremental = isWord(1, 'INCREMENTAL');
			result.mode = incremental ? 'append incremental' : 'append';
			i += incremental ? 2 : 1;
		} else {
			break loop;
		}
	}

	return result;
}

export function formatInterval(interval: RefreshInterval): string {
	return interval.map((p) => `${p.value} ${p.unit}${p.value === 1 ? '' : 'S'}`).join(' ');
}

export function formatRefreshStrategy(strategy: RefreshStrategy): string {
	const schedule: string[] = [];

	if (strategy.schedule) {
		schedule.push(strategy.schedule.kind === 'every' ? 'EVERY' : 'AFTER', formatInterval(strategy.schedule.interval));
	}
	if (strategy.offset) schedule.push('OFFSET', formatInterval(strategy.offset));
	if (strategy.randomizeFor) schedule.push('RANDOMIZE FOR', formatInterval(strategy.randomizeFor));

	const lines: string[] = [];

	if (schedule.length > 0) lines.push(schedule.join(' '));
	if (strategy.dependsOn.length > 0) lines.push(`DEPENDS ON ${strategy.dependsOn.join(', ')}`);
	if (strategy.mode !== 'replace') lines.push(strategy.mode.toUpperCase());

	const [first = '', ...rest] = lines;

	return [`REFRESH ${first}`.trim(), ...rest].join('\n');
}
