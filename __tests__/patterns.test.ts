import { createLikeTest, createRegexTest } from '@/app/schema/patterns';

describe('createRegexTest', () => {
	it.each([
		['ric', 'price', true],
		['^ric', 'price', false],
		['(?i)^PRICE$', 'price', true],
		['(?i:PR)ice', 'price', true],
		['(?i:PR)ice', 'priCE', false],
		['^[[:alpha:]]+$', 'price', true],
		['^\\pL+$', 'цена', true],
		['\\Aprice\\z', 'price', true],
		['(?P<part>pr)ice', 'price', true],
		['(?s)a.b', 'a\nb', true],
		['a.b', 'a\nb', false],
	])('matches %s with %s as RE2: %s', (pattern, text, expected) => {
		expect(createRegexTest(pattern)?.(text)).toBe(expected);
	});

	it.each(['(', '(?=price)', '(a)\\1'])('does not read %s', (pattern) => {
		expect(createRegexTest(pattern)).toBeNull();
	});
});

describe('createLikeTest', () => {
	it.each([
		['price%', 'price_vat', true],
		['price%', 'old_price', false],
		['%price', 'old_price', true],
		['%price', 'price_vat', false],
		['%%price%%', 'old_price_vat', true],
		['price', 'price_vat', false],
		['price_', 'prices', true],
		['price_', 'price', false],
		['price\\_%', 'prices_all', false],
		['price\\%', 'price%', true],
		['a\\\\b', 'a\\b', true],
		['a\\b', 'a\\b', true],
		['a.c', 'abc', false],
		['a*(b)[c]{d}+?|^$', 'a*(b)[c]{d}+?|^$', true],
		['Price', 'price', false],
		['', '', true],
		['', 'price', false],
		['%', '', true],
	])('matches %s with %s: %s', (pattern, text, expected) => {
		expect(createLikeTest(pattern, false)?.(text)).toBe(expected);
	});

	it('ignores case', () => {
		expect(createLikeTest('PRICE_%', true)?.('price_vat')).toBe(true);
	});

	it('does not read a pattern that ends with a backslash', () => {
		expect(createLikeTest('price\\', false)).toBeNull();
	});
});
