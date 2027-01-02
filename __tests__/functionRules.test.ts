import { findFunctionRule, functionRules, type FunctionRule } from '@/app/schema/rules/functions';

type Case = [name: string, rule: FunctionRule];

const ownNames: Case[] = functionRules.flatMap((rule) =>
	rule.names.map((name): Case => [name.replace('*', 'Other'), rule]),
);

const findRuleOf = (name: string): FunctionRule => functionRules.find(({ names }) => names.includes(name))!;

test.each(ownNames)('%s finds its own rule', (name, rule) => {
	expect(findFunctionRule(name)).toBe(rule);
});

test.each([
	['a full name wins over a name with an asterisk', 'dictGetHierarchy', 'dictGetHierarchy'],
	['the first name with an asterisk wins', 'icebergS3Cluster', '*Cluster'],
	['any case, if ClickHouse ignores it', 'COUNT', 'count'],
])('%s: %s', (_, name, expected) => {
	expect(findFunctionRule(name)).toBe(findRuleOf(expected));
});

test.each(['plus', 'DICTGET', 'constructor'])('%s has no rule', (name) => {
	expect(findFunctionRule(name)).toBeNull();
});
