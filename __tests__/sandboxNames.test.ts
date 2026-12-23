import {
	composeSandboxName,
	isSandboxId,
	parseSandboxName,
	restoreOriginalNames,
	sandboxCreatedAt,
} from '../app/sandbox/names';

const id = '1797781524_91ade9cf';

describe('sandbox ids', () => {
	test('accept only a time and a random part', () => {
		expect(isSandboxId(id)).toBe(true);
		expect(sandboxCreatedAt(id)).toBe(1797781524);
	});

	test.each(['', '1797781524', '1797781524_91ADE9CF', `${id}_`, `x${id}`, "1_aaaaaaaa'; DROP", null, 5])(
		'reject %p',
		(value) => {
			expect(isSandboxId(value)).toBe(false);
		},
	);
});

describe('sandbox names', () => {
	test.each([
		'flow.events',
		'flow..inner_id.822939b3-0bfb-4df2-b287-33e1f9497a6b',
		'flow.with:colon',
		'flow.100%',
		'flow.it\'s "odd" `name` \\ here',
		'flow.имя',
	])('keep the original name of %s', (original) => {
		const name = composeSandboxName(id, 'table', original);

		expect(parseSandboxName(name)).toEqual({ id, kind: 'table', original });
		expect(name).not.toMatch(/[.'"`\\]/);
	});

	test('differ for names that only differ in separators', () => {
		expect(composeSandboxName(id, 'table', 'a.b:c')).not.toBe(composeSandboxName(id, 'table', 'a:b.c'));
	});

	test.each(['events', 'chflow_sandbox_events', `chflow_sandbox_${id}_unknown_flow:events`])(
		'%s is not a sandbox name',
		(name) => {
			expect(parseSandboxName(name)).toBeNull();
		},
	);
});

describe('restoreOriginalNames', () => {
	const table = composeSandboxName(id, 'table', 'flow.events');

	test.each([
		[`while pushing to view sandbox.\`${composeSandboxName(id, 'view', 'flow.mv')}\`: bad`, 'flow.mv'],
		[`No such column in sandbox.\`${table}\`.`, 'flow.events'],
		[`Cannot read \`${table}\``, 'flow.events'],
		[`Dictionary ('sandbox.${table}') not found`, 'flow.events'],
	])('shows the original name in: %s', (message, original) => {
		const restored = restoreOriginalNames(message);

		expect(restored).toContain(original);
		expect(restored).not.toContain('sandbox');
	});

	test('leaves other text alone', () => {
		expect(restoreOriginalNames('Unknown column `id` in flow.events')).toBe('Unknown column `id` in flow.events');
	});
});
