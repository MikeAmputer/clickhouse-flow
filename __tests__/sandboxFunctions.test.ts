import {
	createFunctionCheck,
	type CustomFunction,
	type OutsideUse,
	type SandboxPermissions,
} from '../app/sandbox/functions';

const refused: SandboxPermissions = {
	allowComputedNames: false,
	allowUnsafeSqlFunctions: false,
	allowExecutableFunctions: false,
	allowWebAssemblyFunctions: false,
	allowFileFunctions: false,
	allowAiFunctions: false,
	allowSerialIds: false,
};

const sql = (name: string, text: string): CustomFunction => ({
	name,
	origin: 'SQLUserDefined',
	createCommand: `CREATE FUNCTION ${name} AS ${text}`,
});

const script: CustomFunction = { name: 'leakScript', origin: 'ExecutableUserDefined', createCommand: '' };
const wasm: CustomFunction = { name: 'leakWasm', origin: 'WasmUserDefined', createCommand: '' };

const findUses = (
	name: string,
	custom: CustomFunction[] = [],
	allowed: Partial<SandboxPermissions> = {},
): OutsideUse[] => createFunctionCheck(custom, { ...refused, ...allowed })(name);

const check = (...args: Parameters<typeof findUses>): string | null =>
	findUses(...args).find(({ isAllowed }) => !isAllowed)?.text ?? null;

const checkSql = (text: string, others: CustomFunction[] = [], allowed?: Partial<SandboxPermissions>): string | null =>
	check('f', [sql('f', text), ...others], allowed);

describe('a function that reaches outside', () => {
	test.each<[string, CustomFunction[], keyof SandboxPermissions]>([
		['file', [], 'allowFileFunctions'],
		['catboostEvaluate', [], 'allowFileFunctions'],
		['aiGenerate', [], 'allowAiFunctions'],
		['generateSerialID', [], 'allowSerialIds'],
		['leakScript', [script], 'allowExecutableFunctions'],
		['leakWasm', [wasm], 'allowWebAssemblyFunctions'],
		['leakDict', [sql('leakDict', "x -> dictGet('priv.dict', 'v', x)")], 'allowUnsafeSqlFunctions'],
	])('%s is refused, unless its own setting allows it', (name, custom, setting) => {
		const others = Object.fromEntries(Object.keys(refused).map((key) => [key, key !== setting]));

		expect(check(name, custom)).toContain(`calls the function ${name}(), which `);
		expect(check(name, custom, others)).toContain(`To allow it, turn on ${setting} in sandboxConfig.`);
		expect(check(name, custom, { [setting]: true })).toBeNull();
		expect(findUses(name, custom, { [setting]: true })).toEqual([
			{ text: expect.stringContaining(`. ${setting} in sandboxConfig allows it.`), isAllowed: true },
		]);
	});

	test('other functions are fine, and names are compared with their case', () => {
		expect(findUses('lower')).toEqual([]);
		expect(check('FILE')).toBeNull();
		expect(check('LEAKSCRIPT', [script])).toBeNull();
	});

	test('a custom function is not taken for one of ClickHouse with a similar name', () => {
		expect(check('airportCode', [sql('airportCode', 'x -> upper(x)')])).toBeNull();
	});
});

describe('the text of a SQL function', () => {
	test.each([
		'x -> lower(trim(x))',
		'() -> 1',
		'(x, list) -> x IN list',
		'(x, list) -> arrayExists(y -> y IN list, x)',
		'x -> (WITH t AS (SELECT 1 AS a) SELECT a FROM t)',
		'x -> (SELECT max(number) FROM numbers(10))',
		'x -> (SELECT any(dummy) FROM system.one)',
	])('is safe: %s', (text) => {
		expect(findUses('f', [sql('f', text)])).toEqual([]);
	});

	test.each([
		['x -> (SELECT any(v) FROM priv.secret)', 'priv.secret'],
		['x -> (SELECT any(v) FROM secret)', 'secret'],
		['x -> x IN priv.secret', 'priv.secret'],
		['x -> arrayExists(ids -> ids > 1, x) AND 1 IN ids', 'ids'],
		["x -> joinGet('priv.prices', 'v', x)", "'priv.prices'"],
		["(d, x) -> dictGet(d, 'v', x)", 'd'],
		["x -> dictGet(concat('priv', '.dict'), 'v', x)", "concat('priv', '.dict')"],
		["x -> (SELECT any(v) FROM merge('priv', '^secret$'))", "merge(), 'priv', '^secret$'"],
		["x -> (SELECT any(v) FROM url('http://host/', 'CSV', 'v String'))", 'url()'],
	])('reads real data: %s', (text, name) => {
		expect(checkSql(text)).toContain(`, which always reads the real data of ${name}, even if the sandbox has a copy. `);
	});

	test('is refused if ch-flow cannot read it', () => {
		expect(check('f', [{ ...script, name: 'f', origin: 'SQLUserDefined' }])).toContain('ch-flow cannot read');
	});

	test('is checked together with the functions it calls', () => {
		const inner: CustomFunction = sql('inner', "x -> file('secret.txt')");

		expect(checkSql('x -> inner(x)', [inner])).toBe(
			'calls the function f(), which calls inner(), which calls file(), which reads files of the server. To allow it, turn on allowFileFunctions in sandboxConfig.',
		);
		expect(checkSql('x -> inner(x)', [inner], { allowUnsafeSqlFunctions: true })).toContain('allowFileFunctions');
		expect(checkSql('x -> leakScript(x)', [script])).toContain('allowExecutableFunctions');
	});

	test('is reported once for each way it reaches outside', () => {
		const text = "x -> concat(dictGet('priv.d', 'v', x), file('a'), file('b'))";

		expect(
			findUses('f', [sql('f', text)], { allowUnsafeSqlFunctions: true }).map(({ isAllowed }) => isAllowed),
		).toEqual([true, false]);
	});

	test('may call itself in a circle', () => {
		expect(checkSql('x -> g(x)', [sql('g', 'x -> f(x)')])).toBeNull();
	});
});
