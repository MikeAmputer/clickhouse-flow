/**
 * Reads `questions.json` as sessions. An entry with `questions` is a chain: one agent gets its questions one after
 * another and remembers the answers before. Any other entry is a session with one question.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const chainFields = ['id', 'category', 'questions', 'cannotAnswer'];
const questionFields = ['id', 'answer', 'question', 'expected', 'optional'];
const requiredFields = ['id', 'answer', 'question', 'expected'];

function checkFields(entry, allowed, place) {
	const unknown = Object.keys(entry).find((field) => !allowed.includes(field));
	const missing = requiredFields.find((field) => allowed.includes(field) && entry[field] === undefined);

	if (unknown !== undefined || missing !== undefined) {
		throw new Error(`questions.json: ${place} ${unknown ? `cannot have the field ${unknown}` : `has no ${missing}`}`);
	}
}

function createSession(entry) {
	const { id, category, questions, cannotAnswer = [] } = entry;

	if (questions === undefined) {
		checkFields(entry, [...questionFields, 'category', 'cannotAnswer'], `question ${id}`);

		return { id, category, cannotAnswer, isChain: false, questions: [entry] };
	}

	checkFields(entry, chainFields, `chain ${id}`);
	questions.forEach((question) => checkFields(question, questionFields, `question ${question.id} of the chain ${id}`));

	if (questions.length < 2) {
		throw new Error(`questions.json: chain ${id} needs at least 2 questions`);
	}

	return { id, category, cannotAnswer, isChain: true, questions };
}

export function createSessions(entries) {
	const sessions = entries.map(createSession);
	const ids = sessions.flatMap(({ id, isChain, questions }) => [
		...(isChain ? [id] : []),
		...questions.map((question) => question.id),
	]);
	const repeated = ids.find((id, index) => ids.indexOf(id) !== index);

	if (repeated !== undefined) {
		throw new Error(`questions.json: the name ${repeated} is used twice`);
	}

	return sessions;
}

export async function readSessions() {
	return createSessions(JSON.parse(await readFile(path.join(import.meta.dirname, 'questions.json'), 'utf8')));
}
