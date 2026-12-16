import { normalizeDdl, type DdlNormalization } from '@/app/classes/ChDdl';

export type DiffSegment = {
	text: string;
	changed: boolean;
};

export type DiffLine = {
	number: number;
	segments: DiffSegment[];
};

export type DiffRow =
	| { status: 'same' | 'changed'; base: DiffLine; target: DiffLine }
	| { status: 'added'; base: null; target: DiffLine }
	| { status: 'removed'; base: DiffLine; target: null };

type SourceLine = {
	number: number;
	text: string;
	key: string;
};

type IndexPair = [baseIndex: number, targetIndex: number];

const verbatim: DdlNormalization = {
	databases: new Set(),
	objectNames: new Map(),
	maskEnvironment: false,
	ignoreReplication: false,
};

const wordRegex = /\s+|[\p{L}\p{N}_$]+|./gu;
const minimumSimilarity = 0.5;

export function diffLines(base: string | null, target: string | null): DiffRow[] {
	const baseLines: SourceLine[] = splitLines(base);
	const targetLines: SourceLine[] = splitLines(target);
	const unchanged: IndexPair[] = matchInOrder(baseLines, targetLines, (a, b) => a.key === b.key);

	const rows: DiffRow[] = [];
	let baseStart: number = 0;
	let targetStart: number = 0;

	const addDifferingLines = (baseEnd: number, targetEnd: number): void => {
		rows.push(...alignDiffering(baseLines.slice(baseStart, baseEnd), targetLines.slice(targetStart, targetEnd)));
	};

	unchanged.forEach(([baseIndex, targetIndex]) => {
		addDifferingLines(baseIndex, targetIndex);
		rows.push({ status: 'same', base: plain(baseLines[baseIndex]), target: plain(targetLines[targetIndex]) });
		baseStart = baseIndex + 1;
		targetStart = targetIndex + 1;
	});

	addDifferingLines(baseLines.length, targetLines.length);

	return rows;
}

function splitLines(text: string | null): SourceLine[] {
	if (!text) {
		return [];
	}

	return text.split('\n').map((line, index) => ({
		number: index + 1,
		text: line,
		key: normalizeDdl(line.replace(/,\s*$/, ''), verbatim),
	}));
}

function plain(line: SourceLine): DiffLine {
	return { number: line.number, segments: [{ text: line.text, changed: false }] };
}

function alignDiffering(base: SourceLine[], target: SourceLine[]): DiffRow[] {
	const rows: DiffRow[] = [];
	let baseStart: number = 0;
	let targetStart: number = 0;

	const addUnpaired = (baseEnd: number, targetEnd: number): void => {
		base.slice(baseStart, baseEnd).forEach((line) => {
			rows.push({ status: 'removed', base: plain(line), target: null });
		});
		target.slice(targetStart, targetEnd).forEach((line) => {
			rows.push({ status: 'added', base: null, target: plain(line) });
		});
	};

	matchInOrder(base, target, areVersionsOfOneLine).forEach(([baseIndex, targetIndex]) => {
		addUnpaired(baseIndex, targetIndex);
		rows.push(diffWords(base[baseIndex], target[targetIndex]));
		baseStart = baseIndex + 1;
		targetStart = targetIndex + 1;
	});

	addUnpaired(base.length, target.length);

	return rows;
}

function areVersionsOfOneLine(base: SourceLine, target: SourceLine): boolean {
	const baseWords: string[] = base.key.split(' ');
	const targetWords: string[] = target.key.split(' ');

	if (baseWords[0] === targetWords[0]) {
		return true;
	}

	const shared: number = matchInOrder(baseWords, targetWords, (a, b) => a === b).length;

	return shared / Math.max(baseWords.length, targetWords.length) >= minimumSimilarity;
}

function diffWords(base: SourceLine, target: SourceLine): DiffRow {
	const baseWords: string[] = base.text.match(wordRegex) ?? [];
	const targetWords: string[] = target.text.match(wordRegex) ?? [];
	const common: IndexPair[] = matchInOrder(baseWords, targetWords, (a, b) => a === b);

	return {
		status: 'changed',
		base: { number: base.number, segments: toSegments(baseWords, new Set(common.map(([index]) => index))) },
		target: { number: target.number, segments: toSegments(targetWords, new Set(common.map(([, index]) => index))) },
	};
}

function toSegments(words: string[], common: Set<number>): DiffSegment[] {
	const segments: DiffSegment[] = [];

	words.forEach((word, index) => {
		const changed: boolean = !common.has(index);
		const last: DiffSegment | undefined = segments.at(-1);

		if (last?.changed === changed) {
			last.text += word;
		} else {
			segments.push({ text: word, changed });
		}
	});

	return segments;
}

function matchInOrder<T>(base: T[], target: T[], matches: (base: T, target: T) => boolean): IndexPair[] {
	const lengths: Uint32Array[] = Array.from({ length: base.length + 1 }, () => new Uint32Array(target.length + 1));

	for (let i = base.length - 1; i >= 0; i--) {
		for (let j = target.length - 1; j >= 0; j--) {
			lengths[i][j] = matches(base[i], target[j])
				? lengths[i + 1][j + 1] + 1
				: Math.max(lengths[i + 1][j], lengths[i][j + 1]);
		}
	}

	const pairs: IndexPair[] = [];
	let i: number = 0;
	let j: number = 0;

	while (i < base.length && j < target.length) {
		if (matches(base[i], target[j])) {
			pairs.push([i, j]);
			i++;
			j++;
		} else if (lengths[i + 1][j] >= lengths[i][j + 1]) {
			i++;
		} else {
			j++;
		}
	}

	return pairs;
}
