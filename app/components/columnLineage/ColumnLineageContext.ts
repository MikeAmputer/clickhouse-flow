import { createContext } from 'react';
import type { CanvasTrace } from './traceView';

export type ColumnLineageContextValue = {
	isActive: boolean;
	tables: CanvasTrace['tables'] | null;
};

export const ColumnLineageContext = createContext<ColumnLineageContextValue>({ isActive: false, tables: null });
