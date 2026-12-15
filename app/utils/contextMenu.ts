const editableSelector: string = 'input, textarea, [contenteditable]:not([contenteditable="false"])';

export function suppressNativeContextMenu(event: MouseEvent): void {
	if (event.target instanceof Element && event.target.closest(editableSelector)) {
		return;
	}

	event.preventDefault();
}
