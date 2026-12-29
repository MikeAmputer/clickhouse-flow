import { act, renderHook } from '@testing-library/react';
import { closeSandbox, openSandbox, type OpenSandboxResult } from '../app/sandbox/actions';
import { useSandbox } from '../app/sandbox/useSandbox';

jest.mock('../app/sandbox/actions', () => ({ openSandbox: jest.fn(), closeSandbox: jest.fn() }));

const opened = (id: string): OpenSandboxResult => ({
	ok: true,
	sandbox: { id, objects: [{ name: 'd.a', problem: null, warning: null, note: null, isLooping: false, engine: null }] },
});

const sendBeacon = jest.fn();

const run = async (action: () => void): Promise<void> => {
	await act(async () => {
		action();
	});
};

beforeEach(() => {
	jest.mocked(closeSandbox).mockResolvedValue({ ok: true });
	Object.defineProperty(navigator, 'sendBeacon', { value: sendBeacon, configurable: true });
});

test('a sandbox opens with its first table selected', async () => {
	jest.mocked(openSandbox).mockResolvedValue(opened('one'));

	const { result } = renderHook(() => useSandbox());

	await run(() => result.current.open('shown', 'd.a'));

	expect(openSandbox).toHaveBeenCalledWith('shown', 'd.a');
	expect(result.current.sandbox).toMatchObject({ start: 'd.a', selected: 'd.a', id: 'one', error: null });
	expect(result.current.sandbox?.objects.get('d.a')?.problem).toBeNull();

	act(() => result.current.select('d.b'));

	expect(result.current.sandbox).toMatchObject({ start: 'd.a', selected: 'd.b', id: 'one' });
});

test('closing removes the sandbox', async () => {
	jest.mocked(openSandbox).mockResolvedValue(opened('one'));

	const { result } = renderHook(() => useSandbox());

	await run(() => result.current.open('shown', 'd.a'));
	act(() => result.current.close());

	expect(closeSandbox).toHaveBeenCalledWith('one');
	expect(result.current.sandbox).toBeNull();
});

test('a sandbox that is ready only after it was closed is removed as well', async () => {
	let finish: (result: OpenSandboxResult) => void = () => {};
	jest.mocked(openSandbox).mockReturnValue(new Promise((resolve) => (finish = resolve)));

	const { result } = renderHook(() => useSandbox());

	await run(() => result.current.open('shown', 'd.a'));
	act(() => result.current.close());

	expect(closeSandbox).not.toHaveBeenCalled();

	await act(async () => finish(opened('late')));

	expect(closeSandbox).toHaveBeenCalledWith('late');
	expect(result.current.sandbox).toBeNull();
});

test('opening a new one removes the previous one', async () => {
	jest.mocked(openSandbox).mockResolvedValueOnce(opened('one')).mockResolvedValueOnce(opened('two'));

	const { result } = renderHook(() => useSandbox());

	await run(() => result.current.open('shown', 'd.a'));
	await run(() => result.current.open('shown', 'd.a', 'd.b'));

	expect(closeSandbox).toHaveBeenCalledTimes(1);
	expect(closeSandbox).toHaveBeenCalledWith('one');
	expect(result.current.sandbox).toMatchObject({ start: 'd.a', selected: 'd.b', id: 'two' });
});

test('the reason is kept when it cannot be opened', async () => {
	jest.mocked(openSandbox).mockResolvedValue({ ok: false, error: 'Not enough privileges.', gone: false });

	const { result } = renderHook(() => useSandbox());

	await run(() => result.current.open('shown', 'd.a'));

	expect(result.current.sandbox).toMatchObject({ id: null, error: 'Not enough privileges.' });
});

test('leaving the page removes an open sandbox', async () => {
	jest.mocked(openSandbox).mockResolvedValue(opened('one'));

	const { result } = renderHook(() => useSandbox());

	window.dispatchEvent(new Event('pagehide'));
	expect(sendBeacon).not.toHaveBeenCalled();

	await run(() => result.current.open('shown', 'd.a'));
	window.dispatchEvent(new Event('pagehide'));

	expect(sendBeacon).toHaveBeenCalledWith('/sandbox/close', 'one');
});
