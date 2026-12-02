// Saving files the user asked for (backups, annotated PDF copies, config files).
// Chromium has a save picker that writes straight to disk as the data streams, into
// any folder (a OneDrive or network folder too). Firefox and Safari have none: the
// file is built in memory and saved as a download.

interface SaveOpts {
	suggestedName: string;
	types: { description: string; accept: Record<string, string[]> }[];
}

type SavePicker = (o: SaveOpts) => Promise<FileSystemFileHandle>;

const picker = () => (window as unknown as { showSaveFilePicker?: SavePicker }).showSaveFilePicker;

export function hasSavePicker(): boolean {
	return typeof picker() === 'function';
}

/** Ask where to save (call it straight from a keypress or click). Null when cancelled. */
export async function pickSaveFile(name: string, description: string, mime: string, ext: string): Promise<FileSystemFileHandle | null> {
	try {
		return await picker()!({ suggestedName: name, types: [{ description, accept: { [mime]: [ext] } }] });
	} catch (e) {
		if (e instanceof DOMException && e.name === 'AbortError') return null;
		throw e;
	}
}

/** Save a Blob as a download (no picker). */
export function download(blob: Blob, name: string) {
	const url = URL.createObjectURL(blob);
	const a = document.createElement('a');
	a.href = url;
	a.download = name;
	a.rel = 'noopener';
	document.body.append(a);
	a.click();
	a.remove();
	// Revoking at once can cancel the download in some browsers.
	setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export interface SaveTarget {
	name: string;
	write(data: Blob | ReadableStream<Uint8Array>): Promise<void>;
}

/**
 * Where to save: chosen in the picker where there is one (ask first, straight from the
 * keypress: the picker needs it, and the data may take a while to make), a download
 * otherwise. Null if cancelled.
 */
export async function chooseSaveTarget(name: string, description: string, mime: string, ext: string): Promise<SaveTarget | null> {
	if (hasSavePicker()) {
		const h = await pickSaveFile(name, description, mime, ext);
		if (!h) return null;
		return {
			name: h.name,
			async write(data) {
				const w = await h.createWritable();
				if (data instanceof Blob) {
					await w.write(data);
					await w.close();
				} else await data.pipeTo(w);
			},
		};
	}
	return {
		name,
		async write(data) {
			download(data instanceof Blob ? data : await new Response(data).blob(), name);
		},
	};
}
