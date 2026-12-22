export async function writeClipboard(text: string): Promise<void> {
	if (navigator.clipboard) {
		await navigator.clipboard.writeText(text);
		return;
	}

	const onCopy = (event: ClipboardEvent): void => {
		event.clipboardData?.setData('text/plain', text);
		event.preventDefault();
	};

	document.addEventListener('copy', onCopy);

	try {
		if (!document.execCommand('copy')) {
			throw new Error('The browser did not allow copying.');
		}
	} finally {
		document.removeEventListener('copy', onCopy);
	}
}
