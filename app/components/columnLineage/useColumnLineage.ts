import { useCallback, useMemo, useState } from 'react';
import type { ColumnRef } from '@/app/schema/columnLineage';
import { traceColumn, type ColumnFlow, type ColumnTrace } from '@/app/schema/columnTrace';
import type { ColumnLineageContextValue } from './ColumnLineageContext';
import { composeCanvasTrace, type CanvasTrace } from './traceView';

export type ColumnLineageTool = {
	isActive: boolean;
	trace: ColumnTrace | null;
	canvasTrace: CanvasTrace | null;
	contextValue: ColumnLineageContextValue;
	open: (start: ColumnRef | null) => void;
	close: () => void;
};

export function useColumnLineage(
	loadFlow: (() => ColumnFlow) | undefined,
	showsInfluences: boolean,
	sandboxStart: string | null,
): ColumnLineageTool {
	const [flow, setFlow] = useState<ColumnFlow | null>(null);
	const [isActive, setIsActive] = useState(false);
	const [start, setStart] = useState<ColumnRef | null>(null);
	const [lastSandboxStart, setLastSandboxStart] = useState<string | null>(sandboxStart);

	if (sandboxStart !== lastSandboxStart) {
		setLastSandboxStart(sandboxStart);
		setIsActive(false);
		setStart(null);
	}

	const open = useCallback(
		(column: ColumnRef | null): void => {
			if (!loadFlow) {
				return;
			}

			setFlow((current) => current ?? loadFlow());
			setIsActive(true);
			setStart(column);
		},
		[loadFlow],
	);

	const close = useCallback((): void => {
		setIsActive(false);
		setStart(null);
	}, []);

	const trace = useMemo<ColumnTrace | null>(() => (flow && start ? traceColumn(flow, start) : null), [flow, start]);

	const canvasTrace = useMemo<CanvasTrace | null>(
		() => trace && composeCanvasTrace(trace, showsInfluences),
		[trace, showsInfluences],
	);

	const contextValue = useMemo<ColumnLineageContextValue>(
		() => ({ isActive, tables: canvasTrace?.tables ?? null }),
		[isActive, canvasTrace],
	);

	return { isActive, trace, canvasTrace, contextValue, open, close };
}
