import React from 'react';
import { TableCell, TableRow } from '@mui/material';
import { styled } from '@mui/material/styles';
import { HighlightedText } from './SearchPanel';

const backgroundColor = '#ebebeb';

const StyledTableRow = styled(TableRow)(() => ({
	backgroundColor: backgroundColor,
}));

const StyledTableCell = styled(TableCell)(() => ({
	whiteSpace: 'pre-wrap',
	fontFamily: 'var(--font-jb-mono-regular)',
	fontSize: '13px',
	lineHeight: '1.3',
	border: 0,
	paddingTop: 7,
	paddingBottom: 7,
}));

export type SqlTableInfoProps = {
	sqlText: string;
	highlight?: string | null;
};

const SqlTableInfo: React.FC<SqlTableInfoProps> = (props) => {
	return (
		<StyledTableRow export-trim="true">
			<StyledTableCell export-trim="true" sql-text="true">
				<HighlightedText text={props.sqlText} query={props.highlight ?? null} />
			</StyledTableCell>
		</StyledTableRow>
	);
};

export default SqlTableInfo;
