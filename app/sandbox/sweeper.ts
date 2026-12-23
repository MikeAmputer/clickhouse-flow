import { getConfig, type SandboxConfig } from '@/app/config';
import { SandboxSession } from './session';

const sweepInterval: number = 60 * 1000;

export async function sweepSandboxes(config: SandboxConfig): Promise<void> {
	const session = new SandboxSession(config);

	try {
		await session.sweep();
	} finally {
		await session.close();
	}
}

export function startSandboxSweeper(): void {
	const { sandboxConfig } = getConfig();

	if (!sandboxConfig.enabled) {
		return;
	}

	const sweep = (): void => {
		sweepSandboxes(sandboxConfig).catch((error: unknown) => {
			console.error('Failed to remove expired sandboxes:', error);
		});
	};

	sweep();
	setInterval(sweep, sweepInterval).unref();
}
