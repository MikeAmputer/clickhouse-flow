import { useCallback, useEffect, useRef, useState } from 'react';
import { closeSandbox, openSandbox, type OpenSandboxResult } from './actions';
import type { SandboxObject } from './session';

export type ActiveSandbox = {
	start: string;
	selected: string;
	id: string | null;
	objects: ReadonlyMap<string, SandboxObject>;
	error: string | null;
};

export type SandboxControls = {
	sandbox: ActiveSandbox | null;
	open: (configName: string, start: string, selected?: string) => void;
	select: (table: string) => void;
	close: () => void;
};

const closeUrl = '/sandbox/close';

export function useSandbox(): SandboxControls {
	const [sandbox, setSandbox] = useState<ActiveSandbox | null>(null);
	const latestRequest = useRef<number>(0);
	const openId = useRef<string | null>(null);

	useEffect(() => {
		const dropOnLeave = (): void => {
			if (openId.current !== null) {
				navigator.sendBeacon(closeUrl, openId.current);
			}
		};

		window.addEventListener('pagehide', dropOnLeave);

		return () => window.removeEventListener('pagehide', dropOnLeave);
	}, []);

	const drop = useCallback((id: string | null): void => {
		if (id !== null) {
			closeSandbox(id).catch((error: unknown) => {
				console.error(`Failed to close the sandbox "${id}":`, error);
			});
		}
	}, []);

	const close = useCallback((): void => {
		latestRequest.current++;
		drop(openId.current);
		openId.current = null;
		setSandbox(null);
	}, [drop]);

	const open = useCallback(
		async (configName: string, start: string, selected: string = start): Promise<void> => {
			const request: number = ++latestRequest.current;

			drop(openId.current);
			openId.current = null;
			setSandbox({ start, selected, id: null, objects: new Map(), error: null });

			const result = await openSandbox(configName, start).catch((error: unknown): OpenSandboxResult => {
				console.error(`Failed to open a sandbox for "${start}":`, error);

				return { ok: false, error: 'An unexpected error occurred.', gone: false };
			});

			if (request !== latestRequest.current) {
				drop(result.ok ? result.sandbox.id : null);
				return;
			}

			if (!result.ok) {
				setSandbox((current) => current && { ...current, error: result.error });
				return;
			}

			const { id, objects } = result.sandbox;

			openId.current = id;
			setSandbox(
				(current) =>
					current && {
						...current,
						id,
						objects: new Map(objects.map((object): [string, SandboxObject] => [object.name, object])),
					},
			);
		},
		[drop],
	);

	const select = useCallback((table: string): void => {
		setSandbox((current) => current && { ...current, selected: table });
	}, []);

	return { sandbox, open, select, close };
}
