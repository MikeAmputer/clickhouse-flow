import type { ColumnRole, TraceLine } from './traceView';

export type SectionKind = TraceLine['kind'] | 'name' | 'gap';

export type SectionColors = {
	heading: string;
	bar: string;
};

export const rowColors: Record<ColumnRole, string> = {
	start: '#64b5f6',
	upstream: '#c5e1f9',
	downstream: '#c8e6c9',
	influence: '#ffe0b2',
};

export const lineColors: Record<TraceLine['kind'], string> = {
	upstream: '#1976d2',
	downstream: '#2e7d32',
	influence: '#ef6c00',
};

export const sectionColors: Record<SectionKind, SectionColors> = {
	upstream: { heading: rowColors.upstream, bar: lineColors.upstream },
	downstream: { heading: rowColors.downstream, bar: lineColors.downstream },
	influence: { heading: rowColors.influence, bar: lineColors.influence },
	name: { heading: '#e6dcf2', bar: '#7e57c2' },
	gap: { heading: '#fff09c', bar: '#b45309' },
};

export const markColor = '#4a148c';

export const influenceTextColor = '#a84300';
