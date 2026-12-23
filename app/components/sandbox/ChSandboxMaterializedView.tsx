import React from 'react';
import ArrowForwardIcon from '@mui/icons-material/ArrowForward';
import PlayArrowIcon from '@mui/icons-material/PlayArrow';
import { refreshSandboxView } from '../../sandbox/actions';
import { composeOutcome, type RunInSandbox, type SandboxMessage } from './ChSandboxTable';
import { PanelButton } from './ChSandboxToolbar';

export type ChSandboxMaterializedViewProps = {
	id: string;
	view: string;
	isRefreshable: boolean;
	target: string;
	targetTitle: string;
	isBusy: boolean;
	run: RunInSandbox;
	onSelect: (table: string) => void;
	onMessage: (...messages: SandboxMessage[]) => void;
};

const ChSandboxMaterializedView: React.FC<ChSandboxMaterializedViewProps> = (props) => {
	const { id, view, isRefreshable, target, targetTitle, isBusy, run, onSelect, onMessage } = props;

	const refresh = async (): Promise<void> => {
		const result = await run(() => refreshSandboxView(id, view));

		if (result) {
			onMessage(...composeOutcome(`The view ran. Its result is in ${targetTitle}.`, result.reloadFailures));
		}
	};

	return (
		<>
			<div
				role="toolbar"
				aria-label="sandbox-actions"
				style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 2, padding: '4px 8px', flexShrink: 0 }}
			>
				{isRefreshable && (
					<PanelButton
						label="Refresh"
						icon={PlayArrowIcon}
						disabled={isBusy}
						hint="Run this view now, because it does not run on its schedule in the sandbox"
						onClick={refresh}
					/>
				)}
				<PanelButton label={`Show ${targetTitle}`} icon={ArrowForwardIcon} onClick={() => onSelect(target)} />
			</div>

			<div
				style={{
					flex: 1,
					display: 'flex',
					alignItems: 'center',
					justifyContent: 'center',
					padding: 16,
					fontSize: 14,
					textAlign: 'center',
				}}
			>
				{isRefreshable
					? `A refreshable view keeps no rows of its own. Each time it runs, it writes its result into ${targetTitle}. In the sandbox it does not run on its schedule: choose Refresh to run it.`
					: `A materialized view keeps no rows of its own. It writes the rows it makes from each insert into ${targetTitle}.`}
			</div>
		</>
	);
};

export default ChSandboxMaterializedView;
