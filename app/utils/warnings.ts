/**
 * Writes a warning to the log, but the same one at most once an hour: a schema is loaded again and again. There is no
 * timer, old warnings are forgotten when the next one is written.
 */
type WarningStore = typeof globalThis & {
	[storeKey]?: Map<string, number>;
};

const storeKey: unique symbol = Symbol.for('ch-flow.warnings');
const repeatInterval: number = 60 * 60 * 1000;

export function warnOnceAnHour(warning: string): void {
	const shown: Map<string, number> = ((globalThis as WarningStore)[storeKey] ??= new Map());
	const now: number = Date.now();

	shown.forEach((time, other) => {
		if (now - time >= repeatInterval) {
			shown.delete(other);
		}
	});

	if (!shown.has(warning)) {
		shown.set(warning, now);
		console.warn(warning);
	}
}
