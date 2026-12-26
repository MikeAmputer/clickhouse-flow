/**
 * Removes replication from an engine:
 *
 *   ReplicatedReplacingMergeTree('/path', 'replica', version)   becomes   ReplacingMergeTree(version)
 *
 * SharedMergeTree of ClickHouse Cloud works in the same way.
 */
import { replaceRange, type Edit } from './edits';
import type { Expression, FunctionCall } from './parser';

export function findBaseEngine(engine: string): string | null {
	return engine.match(/^(?:Replicated|Shared)(\w*MergeTree)$/)?.[1] ?? null;
}

export function removeReplicaArguments({ name, nameRange, arguments: args, end }: FunctionCall): Edit[] {
	const [path, replica, ...others]: Expression[] = args ?? [];
	const hasReplicaArguments: boolean = path?.kind === 'string' && replica?.kind === 'string';

	if (findBaseEngine(name) === null || !args || (args.length > 0 && !hasReplicaArguments)) {
		return [];
	}

	return others.length > 0
		? [replaceRange({ start: path.start, end: others[0].start }, '')]
		: [replaceRange({ start: nameRange.end, end }, '')];
}
