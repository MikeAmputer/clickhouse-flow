/**
 * Icons for the headings of the panel, drawn on a grid of 16 pixels: their thin lines fill whole pixels when they are
 * shown at 16px. MUI icons are drawn for 24px and get blurry at this size.
 */
import React from 'react';
import { SvgIcon, type SvgIconProps } from '@mui/material';

export const InfoIcon: React.FC<SvgIconProps> = (props) => (
	<SvgIcon {...props} viewBox="0 0 16 16">
		<circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" />
		<path d="M7 4h2v2H7zM7 7h2v5H7z" />
	</SvgIcon>
);

export const WarningIcon: React.FC<SvgIconProps> = (props) => (
	<SvgIcon {...props} viewBox="0 0 16 16">
		<path
			d="M8 2L14.5 13.25h-13z"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.5"
			strokeLinecap="round"
			strokeLinejoin="round"
		/>
		<path d="M7 6h2v4H7zM7 11h2v1.5H7z" />
	</SvgIcon>
);
