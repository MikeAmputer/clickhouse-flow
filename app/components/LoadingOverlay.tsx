import { CircularProgress } from '@mui/material';

export type LoadingOverlayProps = {
	backgroundColor: string;
};

const LoadingOverlay: React.FC<LoadingOverlayProps> = ({ backgroundColor }) => (
	<div
		style={{
			position: 'absolute',
			inset: 0,
			zIndex: 5,
			display: 'flex',
			alignItems: 'center',
			justifyContent: 'center',
			backgroundColor,
		}}
	>
		<CircularProgress disableShrink aria-label="Loading database" style={{ color: '#000' }} />
	</div>
);

export default LoadingOverlay;
