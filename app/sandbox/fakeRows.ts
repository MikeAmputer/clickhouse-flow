/**
 * Rows with fake values for a sandbox table, chosen by the name and the type of each column. A value that cannot be
 * composed is left out, so the column gets its default.
 *
 * Native histograms of TimeSeries tables stay empty: ClickHouse rejects a histogram whose buckets do not match its counts.
 * They are tuples with the field `counter_reset_hint`.
 */
import type { Faker } from '@faker-js/faker';
import { parseTupleField, parseType, type ParsedType, type TupleField } from './columnTypes';
import type { SandboxCell, SandboxColumn, SandboxInputRow } from './session';
import { listEnumNames } from './cellValues';
import { toCell } from './cellText';

type NamedValue = {
	name: RegExp;
	compose: (faker: Faker) => string;
};

type Coordinates = [number, number];

const referenceCount = 20;
const recentDays = 30;
const nullProbability = 0.1;
const histogramField = 'counter_reset_hint';

const idNameRegex = /^id$|_id$|[a-z]I[dD]$/;
const flagNameRegex = /^(?:is|has|can|was)_|^(?:is|has|can|was)[A-Z]|_flag$|deleted$|enabled$|active$/;
const integerTypeRegex = /^(U?)Int(\d+)$/;
const decimalTypeRegex = /^Decimal(\d*)$/;
const floatTypeRegex = /^B?Float\d+$/;
const intervalTypeRegex = /^Interval\w+$/;
const mixedTypeRegex = /^(?:Map|Tuple|Variant|Dynamic)$/;

const geometries: Readonly<Record<string, (faker: Faker) => unknown>> = {
	Point: composePoint,
	MultiPoint: composePoints,
	LineString: composePoints,
	Ring: composeSquare,
	MultiLineString: (faker) => [composePoints(faker), composePoints(faker)],
	Polygon: (faker) => [composeSquare(faker)],
	MultiPolygon: (faker) => [[composeSquare(faker)], [composeSquare(faker)]],
	Geometry: (faker) => `(${composePoint(faker).join(',')})`,
};

const textValues: readonly NamedValue[] = [
	{ name: /e_?mail/, compose: (faker) => faker.internet.exampleEmail().toLowerCase() },
	{ name: /first_?name/, compose: (faker) => faker.person.firstName() },
	{ name: /last_?name|surname/, compose: (faker) => faker.person.lastName() },
	{ name: /user_?name|login|nick/, compose: (faker) => faker.internet.username().toLowerCase() },
	{ name: /product|item|sku/, compose: (faker) => faker.commerce.productName() },
	{ name: /categor|department/, compose: (faker) => faker.commerce.department() },
	{ name: /company|vendor|supplier|merchant|brand/, compose: (faker) => faker.company.name() },
	{ name: /phone|mobile/, compose: (faker) => faker.phone.number({ style: 'international' }) },
	{ name: /country_?code|^country$/, compose: (faker) => faker.location.countryCode() },
	{ name: /country/, compose: (faker) => faker.location.country() },
	{ name: /city|town/, compose: (faker) => faker.location.city() },
	{ name: /state|region|province/, compose: (faker) => faker.location.state() },
	{ name: /street|address/, compose: (faker) => faker.location.streetAddress() },
	{ name: /zip|post_?code|postal/, compose: (faker) => faker.location.zipCode() },
	{ name: /currency/, compose: (faker) => faker.finance.currencyCode() },
	{ name: /user_?agent/, compose: (faker) => faker.internet.userAgent() },
	{ name: /url|uri|link|referr?er|page/, compose: (faker) => faker.internet.url() },
	{ name: /domain|host/, compose: (faker) => faker.internet.domainName() },
	{ name: /(?:^|_)ip(?:$|_|v)/, compose: (faker) => faker.internet.ipv4() },
	{ name: /uuid|guid/, compose: (faker) => faker.string.uuid() },
	{ name: /status/, compose: (faker) => faker.helpers.arrayElement(['new', 'active', 'done', 'failed']) },
	{ name: /event|action|type|kind/, compose: (faker) => faker.helpers.arrayElement(['view', 'click', 'purchase']) },
	{ name: /device|platform/, compose: (faker) => faker.helpers.arrayElement(['desktop', 'mobile', 'tablet']) },
	{ name: /browser/, compose: (faker) => faker.helpers.arrayElement(['Chrome', 'Firefox', 'Safari', 'Edge']) },
	{ name: /lang|locale/, compose: (faker) => faker.helpers.arrayElement(['en', 'de', 'fr', 'es', 'ja']) },
	{ name: /colou?r/, compose: (faker) => faker.color.human() },
	{ name: /json|payload|properties|params/, compose: (faker) => JSON.stringify({ key: faker.lorem.word() }) },
	{ name: /name|author|customer/, compose: (faker) => faker.person.fullName() },
	{ name: /title|subject/, compose: (faker) => faker.lorem.words(3) },
	{ name: /text|description|comment|message|body|content|note/, compose: (faker) => faker.lorem.sentence() },
];

export async function loadFaker(): Promise<Faker> {
	const { faker } = await import('@faker-js/faker/locale/en');

	return faker;
}

export function composeFakeRows(
	faker: Faker,
	columns: readonly SandboxColumn[],
	count: number,
	firstId: number,
): SandboxInputRow[] {
	const filled: SandboxColumn[] = columns.filter(
		(column) => column.editable && (column.kind === '' || column.kind === 'EPHEMERAL'),
	);
	const keyColumn: SandboxColumn | undefined = filled.find((column) => idNameRegex.test(column.name));

	return Array.from({ length: count }, (_, index) => {
		const nestedLength: number = composeLength(faker);

		return Object.fromEntries(
			filled.flatMap((column): [string, SandboxCell][] => {
				const id: number = column === keyColumn ? firstId + index : composeReference(faker);
				const value: unknown = column.name.includes('.')
					? composeNestedField(faker, column, nestedLength)
					: composeValue(faker, column.name, column.type, id);

				return value === undefined ? [] : [[column.name, toCell(value, column.type)]];
			}),
		);
	});
}

function composeNestedField(faker: Faker, { name, type }: SandboxColumn, length: number): unknown {
	const fieldName: string = name.slice(name.lastIndexOf('.') + 1);
	const parsed: ParsedType = parseType(type);

	return parsed.name === 'Array'
		? composeArray(faker, fieldName, parsed.args[0], length)
		: composeValue(faker, fieldName, type, composeReference(faker));
}

function composeArray(faker: Faker, name: string, itemType: string, length: number): unknown[] {
	const items: unknown[] = Array.from({ length }, () => composeValue(faker, name, itemType, composeReference(faker)));

	return items.includes(undefined) ? [] : items;
}

function composeReference(faker: Faker): number {
	return faker.number.int({ min: 1, max: referenceCount });
}

function composeLength(faker: Faker): number {
	return faker.number.int({ min: 1, max: 3 });
}

function composeValue(faker: Faker, name: string, type: string, id: number): unknown {
	const parsed: ParsedType = parseType(type);
	const isId: boolean = idNameRegex.test(name);

	if (parsed.isNullable && !isId && faker.datatype.boolean({ probability: nullProbability })) {
		return null;
	}

	if (isId) {
		return composeId(faker, parsed, id);
	}

	const enumNames: string[] | null = listEnumNames(type);

	if (enumNames) {
		return faker.helpers.arrayElement(enumNames);
	}

	return geometries[type]?.(faker) ?? composeByType(faker, name, parsed);
}

function composeId(faker: Faker, parsed: ParsedType, id: number): unknown {
	const digits = String(id);

	switch (parsed.name) {
		case 'UUID':
			return `00000000-0000-4000-8000-${digits.padStart(12, '0')}`;
		case 'String':
			return digits;
		case 'FixedString':
			return digits.padStart(Number(parsed.args[0]), '0');
		default:
			return integerTypeRegex.test(parsed.name) ? id : composeByType(faker, 'id', parsed);
	}
}

function composeByType(faker: Faker, name: string, { name: type, args }: ParsedType): unknown {
	const nested = (itemName: string, itemType: string): unknown =>
		composeValue(faker, itemName, itemType, composeReference(faker));

	if (integerTypeRegex.test(type)) {
		return composeInteger(faker, name, type);
	}

	if (floatTypeRegex.test(type)) {
		return faker.number.float({ min: 0, max: 1000, fractionDigits: 2 });
	}

	if (decimalTypeRegex.test(type)) {
		return composeDecimal(faker, args);
	}

	if (intervalTypeRegex.test(type)) {
		return faker.number.int({ min: 1, max: 60 });
	}

	switch (type) {
		case 'String':
			return composeText(faker, name);
		case 'FixedString':
			return faker.string.alphanumeric(Number(args[0]));
		case 'Bool':
			return faker.datatype.boolean();
		case 'UUID':
			return faker.string.uuid();
		case 'IPv4':
			return faker.internet.ipv4();
		case 'IPv6':
			return faker.internet.ipv6();
		case 'Date':
		case 'Date32':
			return composeDate(faker, name).slice(0, 10);
		case 'DateTime':
			return composeDate(faker, name).slice(0, 19);
		case 'DateTime64':
			return composeDate(faker, name);
		case 'Time':
			return composeDate(faker, name).slice(11, 19);
		case 'Time64':
			return composeDate(faker, name).slice(11);
		case 'JSON':
			return { key: faker.lorem.word() };
		case 'Dynamic':
			return composeText(faker, name);
		case 'Variant': {
			const types: string[] = args.filter((arg) => !mixedTypeRegex.test(parseType(arg).name));

			return types.length > 0 ? nested(name, faker.helpers.arrayElement(types)) : undefined;
		}
		case 'QBit':
			return Array.from({ length: Number(args[1]) }, () => faker.number.float({ min: -1, max: 1, fractionDigits: 3 }));
		case 'Array':
			return composeArray(faker, name, args[0], composeLength(faker));
		case 'Map':
			return Object.fromEntries(
				Array.from({ length: composeLength(faker) }, () => [nested('key', args[0]), nested('', args[1])]),
			);
		case 'Tuple': {
			const fields: TupleField[] = args.map(parseTupleField);
			const isHistogram: boolean = fields.some((field) => field.name === histogramField);
			const values: unknown[] = isHistogram ? [undefined] : fields.map((field) => nested(field.name ?? '', field.type));

			return values.includes(undefined) ? undefined : values;
		}
		default:
			return undefined;
	}
}

function composePoint(faker: Faker): Coordinates {
	return [
		faker.number.float({ min: -170, max: 170, fractionDigits: 3 }),
		faker.number.float({ min: -80, max: 80, fractionDigits: 3 }),
	];
}

function composePoints(faker: Faker): Coordinates[] {
	return Array.from({ length: 3 }, () => composePoint(faker));
}

function composeSquare(faker: Faker): Coordinates[] {
	const [left, bottom] = composePoint(faker).map(Math.round);
	const size: number = faker.number.int({ min: 1, max: 5 });

	return [
		[left, bottom],
		[left + size, bottom],
		[left + size, bottom + size],
		[left, bottom + size],
	];
}

function composeInteger(faker: Faker, name: string, type: string): number {
	const [, unsigned, bits] = integerTypeRegex.exec(type) as RegExpExecArray;
	const largest: number = bits === '8' ? (unsigned ? 255 : 127) : Number.MAX_SAFE_INTEGER;
	const lowerName: string = name.toLowerCase();

	if (lowerName === 'sign') {
		return 1;
	}

	if (flagNameRegex.test(name)) {
		return faker.number.int({ min: 0, max: 1 });
	}

	if (/(?:^|_)age$/.test(lowerName)) {
		return faker.number.int({ min: 18, max: 80 });
	}

	if (/year$/.test(lowerName) && largest > 255) {
		return faker.number.int({ min: 2000, max: 2030 });
	}

	if (/(?:^|_)(?:ts|timestamp|time)$/.test(lowerName) && largest > 255 && bits !== '16') {
		return Math.floor(faker.date.recent({ days: recentDays }).getTime() / 1000);
	}

	return faker.number.int({
		min: 1,
		max: /qty|quantity|count|number|rating|score|level/.test(lowerName) ? 10 : Math.min(largest, 1000),
	});
}

function composeDecimal(faker: Faker, args: readonly string[]): string {
	const scale = Number(args[args.length - 1] ?? 0);
	const wholeDigits: number = args.length > 1 ? Number(args[0]) - scale : 3;
	const whole: number = faker.number.int({ min: 0, max: 10 ** Math.min(3, wholeDigits) - 1 });

	return scale > 0 ? `${whole}.${faker.string.numeric(Math.min(2, scale))}` : String(whole);
}

function composeText(faker: Faker, name: string): string {
	const lowerName: string = name.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase();
	const known: NamedValue | undefined = textValues.find((value) => value.name.test(lowerName));

	return known ? known.compose(faker) : faker.lorem.word();
}

function composeDate(faker: Faker, name: string): string {
	const date: Date = /birth|dob/i.test(name)
		? faker.date.birthdate({ mode: 'year', min: 1970, max: 2005 })
		: faker.date.recent({ days: recentDays });

	return date.toISOString().replace('T', ' ').replace('Z', '');
}
