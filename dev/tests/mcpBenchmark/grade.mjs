/** Compares the last line of an answer, such as `ANSWER: ["orders", "payments"]`, with the expected one. */
const databases = /^(shop_prod|shop_dev)\./;

const formats = {
	names: 'a JSON array of names without the database, such as ["first", "second"]',
	columns: 'a JSON array of columns with their table and without the database, such as ["table.column"]',
	number: 'a number',
	text: 'a JSON string',
};

export function describeFormat(answer) {
	const empty = ['names', 'columns'].includes(answer) ? ', or [] if there are none' : '';

	return `End your reply with one line that starts with "ANSWER: " and has ${formats[answer]}${empty}.`;
}

function readAnswer(reply) {
	const text = [...reply.matchAll(/^[\s*`]*ANSWER:[\s*`]*(.+?)[\s*`]*$/gm)].at(-1)?.[1];

	if (text === undefined) {
		return undefined;
	}

	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
}

function normalize(value) {
	return String(value).replaceAll('`', '').trim().replace(databases, '');
}

export function grade({ answer, expected, optional = [] }, reply) {
	const given = readAnswer(reply);

	if (given === undefined) {
		return { given: null, correct: false, missing: [expected].flat(), wrong: [] };
	}

	if (answer === 'number') {
		const correct = Number(String(given).replaceAll(',', '')) === expected;

		return { given, correct, missing: correct ? [] : [expected], wrong: correct ? [] : [given] };
	}

	const names = [...new Set([given].flat().map(normalize))];
	const wanted = [expected].flat();
	const missing = wanted.filter((name) => !names.includes(name));
	const wrong = names.filter((name) => !wanted.includes(name) && !optional.includes(name));

	return { given, correct: missing.length === 0 && wrong.length === 0, missing, wrong };
}
