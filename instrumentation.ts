export async function register(): Promise<void> {
	if (process.env.NEXT_RUNTIME === 'nodejs') {
		const { startSandboxSweeper } = await import('@/app/sandbox/sweeper');

		startSandboxSweeper();
	}
}
