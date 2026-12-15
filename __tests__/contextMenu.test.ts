import { suppressNativeContextMenu } from '@/app/utils/contextMenu';

const fire = (root: Element, target: Element = root): boolean => {
	document.body.append(root);
	document.addEventListener('contextmenu', suppressNativeContextMenu);

	const event: MouseEvent = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
	target.dispatchEvent(event);

	document.removeEventListener('contextmenu', suppressNativeContextMenu);
	root.remove();

	return event.defaultPrevented;
};

describe('suppressNativeContextMenu', () => {
	test.each(['div', 'button', 'svg'])('blocks the native menu on a %s', (tag) => {
		expect(fire(document.createElement(tag))).toBe(true);
	});

	test.each(['input', 'textarea'])('keeps the native menu on a %s so text can be pasted', (tag) => {
		expect(fire(document.createElement(tag))).toBe(false);
	});

	test('keeps the native menu inside an editable element', () => {
		const editable: HTMLDivElement = document.createElement('div');
		const child: HTMLSpanElement = document.createElement('span');
		editable.setAttribute('contenteditable', 'true');
		editable.append(child);

		expect(fire(editable, child)).toBe(false);
	});
});
