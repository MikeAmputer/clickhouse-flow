/**
 * Names of sandbox objects. Many sandboxes and real tables can share one database:
 *
 *   chflow_sandbox_<created>_<random>_<kind>_<database:table>
 *
 * The sandbox id is <created>_<random>, where <created> is the Unix time on the ClickHouse server.
 * The original name follows with every dot written as a colon, because ClickHouse does not accept a name with
 * more than one dot inside dictGet('database.dictionary') and joinGet('database.table'). Characters that would
 * need escaping in SQL are percent-encoded, so a sandbox name can be put between any quotes as it is.
 */
export const sandboxPrefix = 'chflow_sandbox_';

const sandboxKinds = ['table', 'view', 'dictionary', 'source', 'marker'] as const;

export type SandboxKind = (typeof sandboxKinds)[number];

export type SandboxName = {
	id: string;
	kind: SandboxKind;
	original: string;
};

const idPattern = '\\d{1,12}_[0-9a-f]{8}';
const idRegex = new RegExp(`^${idPattern}$`);
const nameRegex = new RegExp(`^${sandboxPrefix}(${idPattern})_(${sandboxKinds.join('|')})_(.*)$`, 's');
const mentionRegex = new RegExp(
	`(?:(?:\`[^\`]*\`|\\w+)\\.)?(?:\`(${sandboxPrefix}[^\`]*)\`|(${sandboxPrefix}[^\\s\`'",()]*[^\\s\`'",().:;]))`,
	'g',
);
const grantTargetRegex = new RegExp(
	`( ON (?:\`[^\`]*\`|\\w+)\\.)(?:\`${sandboxPrefix}[^\`]*\`|${sandboxPrefix}\\w*)`,
	'g',
);
const encodedCharacterRegex = /[%:'"`\\\x00-\x1f]/g;

export function isSandboxId(value: unknown): value is string {
	return typeof value === 'string' && idRegex.test(value);
}

export function composeSandboxId(createdAt: number, random: string): string {
	return `${createdAt}_${random}`;
}

export function sandboxCreatedAt(id: string): number {
	return Number(id.slice(0, id.indexOf('_')));
}

export function sandboxNamePrefix(id: string): string {
	return `${sandboxPrefix}${id}_`;
}

export function composeSandboxName(id: string, kind: SandboxKind, original: string): string {
	return `${sandboxNamePrefix(id)}${kind}_${encodeName(original)}`;
}

export function parseSandboxName(name: string): SandboxName | null {
	const match = name.match(nameRegex);

	return match ? { id: match[1], kind: match[2] as SandboxKind, original: decodeName(match[3]) } : null;
}

export function restoreOriginalNames(text: string): string {
	return text.replace(
		mentionRegex,
		(mention: string, quoted: string | undefined, plain: string | undefined) =>
			parseSandboxName(quoted ?? plain ?? '')?.original ?? mention,
	);
}

export function widenGrantTargets(text: string): string {
	return text.replace(grantTargetRegex, '$1*');
}

function encodeName(original: string): string {
	return original
		.replace(
			encodedCharacterRegex,
			(character) => `%${character.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`,
		)
		.replaceAll('.', ':');
}

function decodeName(encoded: string): string {
	return encoded
		.replaceAll(':', '.')
		.replace(/%([0-9A-F]{2})/g, (_, code: string) => String.fromCharCode(parseInt(code, 16)));
}
