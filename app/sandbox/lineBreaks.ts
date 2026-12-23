const lineBreakRegex = /\r\n|\r|\n/g;
const unitRegex = /\r\n|[\s\S]/g;

export function hasLineBreaks(text: string): boolean {
	return /[\r\n]/.test(text);
}

export function normalizeLineBreaks(text: string): string {
	return text.replace(lineBreakRegex, '\n');
}

export function showLineBreaks(text: string): string {
	return text.replace(lineBreakRegex, '↵');
}

export function restoreLineBreaks(edited: string, original: string): string {
	if (!original.includes('\r')) {
		return edited;
	}

	const units: string[] = original.match(unitRegex) ?? [];
	const source: string = normalizeLineBreaks(original);
	const shorter: number = Math.min(source.length, edited.length);
	let start: number = 0;
	let end: number = 0;

	while (start < shorter && edited[start] === source[start]) {
		start++;
	}

	while (end < shorter - start && edited[edited.length - 1 - end] === source[source.length - 1 - end]) {
		end++;
	}

	const lineBreak: string = units.find(hasLineBreaks) ?? '\n';
	const changed: string = edited.slice(start, edited.length - end).replace(/\n/g, lineBreak);

	return [...units.slice(0, start), changed, ...units.slice(units.length - end)].join('');
}
