import { ChModel, type TableEntry } from '@/app/schema/ChModel';
import {
	findBufferTarget,
	findDictionarySource,
	findDistributedLocalTable,
	loadsFromAnotherServer,
} from '@/app/schema/ChReferences';
import { groupLineages } from '@/app/utils/tableLayout';

export type SandboxRole =
	'table' | 'buffer' | 'stand-in' | 'dictionary' | 'view' | 'materialized-view' | 'refreshable-view';

export type SandboxLink = {
	source: string;
	target: string;
	isJoin: boolean;
};

export type SandboxSelection = {
	roles: ReadonlyMap<string, SandboxRole>;
	redirects: ReadonlyMap<string, string>;
	links: readonly SandboxLink[];
	lineages: ReadonlyMap<string, readonly string[]>;
};

const storingEngineRegex = /MergeTree$|^(?:Memory|Log|TinyLog|StripeLog|Null|Set|Join)$/;
const queueEngineRegex = /^(?:Kafka|RabbitMQ|NATS|FileLog|\w*Queue)$/;
const viewRoles: ReadonlySet<SandboxRole> = new Set(['view', 'materialized-view', 'refreshable-view']);

export function selectSandboxObjects(model: ChModel): SandboxSelection {
	const entries: Map<string, TableEntry> = new Map(
		model.getTables((entry): [string, TableEntry] => [entry.fullName, entry]),
	);
	const joins: Set<string> = new Set(model.getJoinTransitions().map((transition) => JSON.stringify(transition)));
	const transitions: SandboxLink[] = model.getTransitions().map(([source, target]) => ({
		source,
		target,
		isJoin: joins.has(JSON.stringify([source, target])),
	}));

	const redirects: Map<string, string> = findRedirects(entries);
	const remoteDictionaries: Set<string> = new Set(
		Array.from(entries)
			.filter(([, entry]) => isDictionary(entry) && loadsFromAnotherServer(entry.table))
			.map(([name]) => name),
	);
	const links: SandboxLink[] = transitions
		.map((link) => ({
			source: redirects.get(link.source) ?? link.source,
			target: redirects.get(link.target) ?? link.target,
			isJoin: link.isJoin,
		}))
		.filter((link) => link.source !== link.target && !remoteDictionaries.has(link.target));
	const roles: Map<string, SandboxRole> = new Map();
	const lineages: Map<string, readonly string[]> = new Map();

	groupLineages(Array.from(entries.keys()), transitions).forEach((group) => {
		group.forEach((name) => {
			const role: SandboxRole | null = redirects.has(name)
				? null
				: findRole(entries.get(name) as TableEntry, group.length > 1, entries, redirects);

			lineages.set(name, group);

			if (role) {
				roles.set(name, role);
			}
		});
	});

	return { roles, redirects, links, lineages };
}

export function findSandboxObject(selection: SandboxSelection, name: string): string | null {
	const object: string = selection.redirects.get(name) ?? name;

	return selection.roles.has(object) ? object : null;
}

export function findViewTarget(selection: SandboxSelection, view: string): string | null {
	const reader = (name: string): boolean => {
		const role: SandboxRole | undefined = selection.roles.get(name);

		return role === 'dictionary' || isViewRole(role);
	};

	return selection.links.find((link) => link.source === view && !reader(link.target))?.target ?? null;
}

export function listSandboxTables(selection: SandboxSelection): Set<string> {
	return new Set(Array.from(selection.lineages.keys()).filter((name) => findSandboxObject(selection, name) !== null));
}

export function findDownstream(selection: SandboxSelection, start: string): string[] {
	const found: Set<string> = new Set([start]);

	for (const name of found) {
		selection.links
			.filter((link) => link.source === name && !link.isJoin && selection.roles.has(link.target))
			.forEach((link) => found.add(link.target));
	}

	return Array.from(found);
}

export function storesRows(engine: string): boolean {
	return storingEngineRegex.test(engine);
}

export function canCopyRows(engine: string): boolean {
	return !isQueueEngine(engine);
}

export function isQueueEngine(engine: string): boolean {
	return queueEngineRegex.test(engine);
}

export function isViewRole(role: SandboxRole | undefined): boolean {
	return role !== undefined && viewRoles.has(role);
}

function findRedirects(entries: ReadonlyMap<string, TableEntry>): Map<string, string> {
	const direct: Map<string, string> = new Map();

	entries.forEach((entry, name) => {
		const target: string | null = findRedirect(entry);

		if (target !== null && target !== name && entries.has(target)) {
			direct.set(name, target);
		}
	});

	const redirects: Map<string, string> = new Map();

	direct.forEach((first, name) => {
		const visited: Set<string> = new Set([name]);
		let target: string = first;

		while (direct.has(target) && !visited.has(target)) {
			visited.add(target);
			target = direct.get(target) as string;
		}

		if (!visited.has(target)) {
			redirects.set(name, target);
		}
	});

	return redirects;
}

function findRedirect({ table }: TableEntry): string | null {
	return table.engine === 'Distributed' ? findDistributedLocalTable(table) : null;
}

function findRole(
	entry: TableEntry,
	isInLineage: boolean,
	entries: ReadonlyMap<string, TableEntry>,
	redirects: ReadonlyMap<string, string>,
): SandboxRole | null {
	const { engine } = entry.table;

	if (hasOwnRows(engine)) {
		return 'table';
	}

	if (!isInLineage || isUnsupportedView(entry)) {
		return null;
	}

	if (isDictionary(entry)) {
		return 'dictionary';
	}

	if (storesRows(engine) || readsDictionary(entry, entries)) {
		return 'table';
	}

	if (passesRowsOn(entry, entries, redirects)) {
		return 'buffer';
	}

	return findViewRole(entry) ?? 'stand-in';
}

function passesRowsOn(
	entry: TableEntry,
	entries: ReadonlyMap<string, TableEntry>,
	redirects: ReadonlyMap<string, string>,
): boolean {
	const findNext = ({ table }: TableEntry): TableEntry | undefined => {
		const target: string | null = findBufferTarget(table);

		return target === null ? undefined : entries.get(redirects.get(target) ?? target);
	};

	const target: TableEntry | undefined = findNext(entry);
	const following: Set<TableEntry> = new Set();

	for (let next = target; next && !following.has(next); next = findNext(next)) {
		following.add(next);
	}

	return target !== undefined && !following.has(entry) && !isUnsupportedView(target);
}

function hasOwnRows(engine: string): boolean {
	return storesRows(engine) && engine !== 'Null';
}

function readsDictionary({ table }: TableEntry, entries: ReadonlyMap<string, TableEntry>): boolean {
	const dictionary: TableEntry | undefined =
		table.engine === 'Dictionary' ? entries.get(findDictionarySource(table) ?? '') : undefined;

	return dictionary !== undefined && isDictionary(dictionary);
}

function findViewRole(entry: TableEntry): SandboxRole | null {
	if (entry.kind !== 'table') {
		return entry.kind === 'materialized-view' ? 'materialized-view' : 'refreshable-view';
	}

	return entry.table.engine === 'View' ? 'view' : null;
}

function isDictionary({ table }: TableEntry): boolean {
	return table.engine === 'Dictionary' && !table.engineFull;
}

function isUnsupportedView({ table }: TableEntry): boolean {
	return table.engine === 'LiveView' || table.engine === 'WindowView';
}
