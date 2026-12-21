import React, { useRef, type CSSProperties } from 'react';

type ChSandboxResizeHandleProps = {
	label: string;
	style?: CSSProperties;
	onResize: (cellWidth: number) => void;
	onFit: () => void;
};

const handleStyle: CSSProperties = {
	position: 'absolute',
	top: 0,
	right: 0,
	width: 7,
	height: '100%',
	cursor: 'col-resize',
	touchAction: 'none',
};

const findCell = (handle: HTMLElement): DOMRect => (handle.parentElement as HTMLElement).getBoundingClientRect();

const ChSandboxResizeHandle: React.FC<ChSandboxResizeHandleProps> = ({ label, style, onResize, onFit }) => {
	const grabOffset = useRef<number>(0);

	return (
		<div
			role="separator"
			aria-orientation="vertical"
			aria-label={label}
			title="Drag to resize, double-click to fit"
			onPointerDown={(event) => {
				grabOffset.current = findCell(event.currentTarget).right - event.clientX;
				event.currentTarget.setPointerCapture(event.pointerId);
			}}
			onPointerMove={(event) => {
				if (event.currentTarget.hasPointerCapture(event.pointerId)) {
					onResize(event.clientX + grabOffset.current - findCell(event.currentTarget).left);
				}
			}}
			onDoubleClick={onFit}
			style={{ ...handleStyle, ...style }}
		/>
	);
};

export default ChSandboxResizeHandle;
