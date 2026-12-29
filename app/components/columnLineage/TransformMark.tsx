import React from 'react';
import { markColor } from './colors';
import { transformMarks, type ColumnOrigin } from './traceView';

export type TransformMarkProps = {
	origin: ColumnOrigin | null;
};

const TransformMark: React.FC<TransformMarkProps> = ({ origin }) => {
	const mark: string | null = origin && transformMarks[origin.transform];

	return mark && <span style={{ marginLeft: 6, color: markColor, fontWeight: 700 }}>{mark}</span>;
};

export default TransformMark;
