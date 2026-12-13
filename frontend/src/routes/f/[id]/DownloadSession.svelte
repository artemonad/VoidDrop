<script lang="ts">
	import { i18n } from "$lib/i18n.svelte";
	import { onMount, onDestroy, tick } from 'svelte';
	import { parseContainerHeader, containerFrameLimit } from '$lib/transfer/containerHeader';
	import { env } from '$env/dynamic/public';
	import { buildManifestFileTree, MAX_MANIFEST_BYTES } from '$lib/fileTree';
	import { isTauri } from '$lib/isTauri';
	import { saveFile as tauriSaveFile } from '$lib/tauriFs';
	import { validateManifest, type ValidatedManifest } from '$lib/transfer/manifestValidation';
	import { EncryptedFrameReader } from '$lib/transfer/encryptedFrameReader';
	import { WorkerPool } from '$lib/worker/workerPool';
	import Header from '$lib/components/Header.svelte';
    import TransferDashboard from '$lib/components/TransferDashboard.svelte';
    import { formatBytes } from '$lib/formatBytes';
    import FileExplorer from '$lib/components/FileExplorer.svelte';
	import JSZip from 'jszip';
	import { holdScreenAwake } from '$lib/transfer/wakeLock';
	import { openFileInDir } from '$lib/transfer/receiverEngine';

	let { fileId, hash, committingOutput = $bindable(false) }: {
		fileId: string; hash: string; committingOutput?: boolean;
	} = $props();
	let worker: WorkerPool;
	let isWorkerReady = $state(false);

	let connectionLogs: string[] = $state([]);
	let flowState: 'LOADING' | 'READY' | 'STREAMING' | 'DONE' | 'ERROR' = $state('LOADING');

	$effect(() => {
		if (flowState === 'STREAMING') return holdScreenAwake();
	});

	let bytesTransferred = $state(0);
	let fileTotalSize = $state(0);
	let fileName = $state('');
	let fileStreamWriter: any = $state(null);
	let receiverSaveLocationName = $state('');

	let toastMessage = $state('');
	let toastTimer: ReturnType<typeof setTimeout> | null = null;
	function showToast(msg: string) {
		toastMessage = msg;
		if (toastTimer) clearTimeout(toastTimer);
		toastTimer = setTimeout(() => { toastMessage = ''; }, 4000);
	}

	let psk: Uint8Array;
	let downloadUrl = "";
	let s3Offset = 0;
	let committedBodyBytes = 0;
	let containerSize = 0;
	let containerETag: string | null = null;
	let downloadAbortController: AbortController | null = null;
	let destroyed = false;
	const isCancelled = () => destroyed || downloadAbortController?.signal.aborted === true;
	function checkActive() {
		if (isCancelled()) throw new DOMException('Download stopped', 'AbortError');
	}
	let workerMessageQueue: Promise<void> = Promise.resolve();
	let pendingDecryptFrames = 0;
	let pendingDecryptBytes = 0;
	let decryptSequence = 0;
	let nextDecryptSequence = 0;
	let streamHeader: Uint8Array;
	const decryptedFrames = new Map<number, { chunk: Uint8Array; isFinal: boolean }>();
	const decryptCapacityWaiters: Array<() => void> = [];
	const MAX_DECRYPT_INFLIGHT = 16;
	const MAX_DECRYPT_BYTES = 4 * 1024 * 1024;
	let frameLimit = 0;
	const MAX_MEMORY_FALLBACK_BYTES = 512 * 1024 * 1024;
	let sawFinalTag = false;
	let activeSelection = $state.raw<boolean[]>([]);

	// Fallback: collect decrypted chunks in memory if File System Access API unavailable
	let fallbackChunks: Uint8Array[] = [];
	let fallbackBundleFiles: { path: string; chunks: Uint8Array[] }[] = [];
	let useFallback = $state(false);
	let fileMime = '';

	// Bundle state
	let receiverManifest = $state<ValidatedManifest | null>(null);
	let receiverDirHandle: any = $state(null);
	let receiverFileIndex = $state(0);
	let receiverFileBytesWritten = $state(0);
	let isBundle = $state(false);
	let selectedFilesState: boolean[] = $state([]);
	let selectedTotalSize = $derived.by(() => {
		if (isBundle && receiverManifest) {
			return receiverManifest.files.reduce((sum: number, file: any, i: number) => sum + (selectedFilesState[i] ? file.size : 0), 0);
		}
		return fileTotalSize;
	});
	let selectedFilesCount = $derived.by(() => {
		if (isBundle && selectedFilesState) {
			return selectedFilesState.filter(Boolean).length;
		}
		return 1;
	});
	let currentPage = $state(0);

	// FileExplorer view state
	let searchQuery = $state('');
	let sortMode = $state('name_asc');
	let viewMode = $state<'list' | 'tree'>('list');
	let treeOpenState = $state(new Set<string>());

	// Derived: build tree and file entries for FileExplorer
	let fileTree = $derived.by(() => {
		if (!receiverManifest?.files) return { name: 'root', path: '', isDirectory: true, children: {}, size: 0, allOriginalIndexes: [] as number[] };
		return buildManifestFileTree(receiverManifest.files);
	});

	let explorerFiles = $derived(
		(receiverManifest?.files || []).map((file: any, i: number) => ({
			path: file.path,
			size: file.size,
			originalIndex: i,
		}))
	);

	function log(msg: string) {
		connectionLogs = [...connectionLogs.slice(-199), `[${new Date().toLocaleTimeString()}] ${msg}`];
	}

	let cancelledByUser = $state(false);
	function cancelDownload() {
		if (committingOutput) return;
		cancelledByUser = true;
		failDownload("Download cancelled");
	}

	function failDownload(error: unknown) {
		if (flowState === 'ERROR' || destroyed) return;
		const message = error instanceof Error ? error.message : String(error);
		log(`Download Error: ${message}`);
		committingOutput = false;
		flowState = 'ERROR';
		downloadAbortController?.abort();
		const writer = fileStreamWriter;
		fileStreamWriter = null;
		if (writer?.abort) void writer.abort().catch(() => {});
		if (worker) worker.terminate();
		decryptedFrames.clear();
		fallbackChunks = [];
		fallbackBundleFiles = [];
		for (const wake of decryptCapacityWaiters.splice(0)) wake();
	}

	function releaseDecryptCapacity(frameBytes: number) {
		pendingDecryptFrames = Math.max(0, pendingDecryptFrames - 1);
		pendingDecryptBytes -= frameBytes;
		decryptCapacityWaiters.shift()?.();
	}

	async function waitForDecryptCapacity(frameBytes: number) {
		while (pendingDecryptFrames >= MAX_DECRYPT_INFLIGHT || pendingDecryptBytes + frameBytes > MAX_DECRYPT_BYTES) {
			if (destroyed || flowState === 'ERROR') throw new Error('Download was cancelled');
			await new Promise<void>((resolve) => decryptCapacityWaiters.push(resolve));
		}
	}

	async function waitForDecryptIdle() {
		while (pendingDecryptFrames > 0) {
			if (destroyed || flowState === 'ERROR') throw new Error('Download was cancelled');
			await new Promise<void>((resolve) => decryptCapacityWaiters.push(resolve));
		}
	}


	function delay(ms: number, signal: AbortSignal): Promise<void> {
		return new Promise((resolve, reject) => {
			if (signal.aborted) return reject(signal.reason);
			const onAbort = () => {
				clearTimeout(timer);
				reject(signal.reason);
			};
			const timer = setTimeout(() => {
				signal.removeEventListener('abort', onAbort);
				resolve();
			}, ms);
			signal.addEventListener('abort', onAbort, { once: true });
		});
	}

	function responseRange(response: Response, start: number, expectedTotal?: number) {
		const match = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(response.headers.get('content-range') ?? '');
		if (!match) throw new Error('Invalid Content-Range');
		const [first, last, total] = match.slice(1).map(Number);
		if (![first, last, total].every(Number.isSafeInteger) || first !== start || last < first || last >= total ||
		    (expectedTotal !== undefined && (total !== expectedTotal || last !== total - 1))) {
			throw new Error('The server returned a different container or range');
		}
		return { last, total };
	}

	function retryDelay(response: Response): number | null {
		if (response.status !== 429 && response.status !== 503) return null;
		const value = response.headers.get('retry-after');
		if (!value) return 1_000;
		const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
		return Number.isFinite(ms) ? Math.min(30_000, Math.max(250, ms)) : 1_000;
	}

	let scrollEl: HTMLDivElement | undefined = undefined;
	$effect(() => {
		if (connectionLogs.length && scrollEl) {
			tick().then(() => {
				if (scrollEl) {
					scrollEl.scrollTop = scrollEl.scrollHeight;
					setTimeout(() => {
						if (scrollEl) scrollEl.scrollTop = scrollEl.scrollHeight;
					}, 0);
				}
			});
		}
	});

	onDestroy(() => {
		destroyed = true;
		downloadAbortController?.abort();
		if (toastTimer) clearTimeout(toastTimer);
		for (const wake of decryptCapacityWaiters.splice(0)) wake();
		if (fileStreamWriter?.abort) void fileStreamWriter.abort().catch(() => {});
		else if (fileStreamWriter?.close) void fileStreamWriter.close().catch(() => {});
		if (worker) worker.terminate();
	});

	onMount(async () => {

		if (!hash || !fileId || !/^[A-Za-z0-9_-]{1,128}$/.test(fileId)) {
			flowState = 'ERROR';
			log("Invalid link. Missing Decryption Key or File ID.");
			return;
		}

		if (!/^[0-9a-fA-F]{64}$/.test(hash)) {
			flowState = 'ERROR';
			log("Invalid decryption key format. The link may be corrupted.");
			return;
		}
		psk = new Uint8Array(hash.match(/.{1,2}/g)!.map(byte => parseInt(byte, 16)));
		log("Link Parsed. Extracted PSK locally.");

		worker = new WorkerPool(Math.max(1, Math.min(4, navigator.hardwareConcurrency || 2)));

		worker.onmessage = (e: MessageEvent) => {
			workerMessageQueue = workerMessageQueue
				.then(() => handleWorkerMessage(e))
				.catch((error) => failDownload(error));
		};

		const handleWorkerMessage = async (e: MessageEvent) => {
			if (isCancelled()) return;
			const { type, payload } = e.data;

			if (type === 'WASM_LOADED') {
				isWorkerReady = true;
				await fetchAndDecryptManifest(fileId);
			}
			else if (type === 'RESULT_DECRYPT_MANIFEST') {
				receiverManifest = validateManifest(payload.manifest);
				worker.postMessage({ id: 'set_keys', type: 'SET_SESSION_KEYS', sessionId: fileId, payload: {
					segBytes: payload.segBytes, mkBytes: payload.mkBytes, streamHeader, isEncrypt: false,
				} });
				isBundle = receiverManifest.type === 'bundle' && receiverManifest.files.length > 1;
				fileTotalSize = receiverManifest.totalSize;
				receiverFileIndex = 0;
				receiverFileBytesWritten = 0;

				if (isBundle) {
					fileName = `${receiverManifest.files.length} files`;
					selectedFilesState = new Array(receiverManifest.files.length).fill(true);
					log(`Manifest Unlocked: Bundle (${receiverManifest.files.length} files, ${(receiverManifest.totalSize/1024/1024).toFixed(2)} MB)`);
				} else {
					fileName = receiverManifest.files[0].path.split('/').pop()!;
					fileMime = receiverManifest.files[0].mime || 'application/octet-stream';
					log(`Manifest Unlocked: ${fileName} (${(receiverManifest.totalSize/1024/1024).toFixed(2)} MB)`);
				}
				flowState = 'READY';
				log(isBundle ? "Click 'Save Files' to choose a directory." : "Click 'Save File' to begin secure download.");
			}
			else if (type === 'RESULT_CHUNK') {
				decryptedFrames.set(e.data.seq, { chunk: payload, isFinal: !!e.data.isFinal });
				while (decryptedFrames.has(nextDecryptSequence)) {
					const { chunk, isFinal } = decryptedFrames.get(nextDecryptSequence)!;
					decryptedFrames.delete(nextDecryptSequence++);
					checkActive();
					if (sawFinalTag) throw new Error('Received plaintext after the authenticated final frame');
					if (bytesTransferred + chunk.length > fileTotalSize) {
						throw new Error('Decrypted data exceeds the size declared by the manifest');
					}

					if (isBundle && receiverManifest) {
						await writeBundleChunk(chunk);
					} else if (useFallback) {
						if (chunk.length > 0) fallbackChunks.push(chunk);
						bytesTransferred += chunk.length;
					} else if (fileStreamWriter) {
						if (chunk.length > 0) await fileStreamWriter.write(chunk);
						bytesTransferred += chunk.length;
					} else {
						throw new Error('No output stream is open');
					}

					if (isFinal) sawFinalTag = true;
					releaseDecryptCapacity(chunk.length + 21); // AEAD tag, encrypted marker, and length prefix.
				}
			}
			else if (type === 'RESULT_STREAM_DONE') {
				await finalizeDownload();
			}
			else if (type === 'ERROR') {
				throw new Error(`Crypto error: ${payload}`);
			}
		};
	});

	function triggerBrowserDownload(blob: Blob, name: string) {
		const url = URL.createObjectURL(blob);
		const anchor = document.createElement('a');
		anchor.href = url;
		anchor.download = name;
		anchor.style.display = 'none';
		document.body.appendChild(anchor);
		anchor.click();
		browserDownloadRequested = true;
		setTimeout(() => {
			anchor.remove();
			URL.revokeObjectURL(url);
		}, 60_000);
	}

	function bufferBrowserWrites(writer: FileSystemWritableFileStream) {
		const buffer = new Uint8Array(512 * 1024);
		let used = 0;
		async function flush() {
			if (!used) return;
			await writer.write(buffer.subarray(0, used));
			used = 0;
		}
		return {
			async write(chunk: Uint8Array) {
				if (chunk.length > buffer.length - used) await flush();
				if (chunk.length >= buffer.length) {
					await writer.write(new Uint8Array(chunk));
					return;
				}
				buffer.set(chunk, used);
				used += chunk.length;
			},
			async close() {
				await flush();
				checkActive();
				await writer.close();
			},
			abort: () => writer.abort(),
		};
	}

	async function finalizeDownload() {
		if (!receiverManifest) throw new Error('Manifest is not available');
		if (!sawFinalTag) throw new Error('Encrypted stream ended without an authenticated final frame');
		if (bytesTransferred !== fileTotalSize) {
			throw new Error(`File size mismatch: expected ${fileTotalSize}, received ${bytesTransferred}`);
		}

		if (isBundle) {
			await writeBundleChunk(new Uint8Array(0));
			if (receiverFileIndex !== receiverManifest.files.length || receiverFileBytesWritten !== 0) {
				throw new Error('Not every manifest file reached its declared boundary');
			}
		}
		if (!useFallback && fileStreamWriter) {
			checkActive();
			committingOutput = true;
			try {
				await fileStreamWriter.close();
				if (isBundle) savedEntries++;
				fileStreamWriter = null;
			} finally {
				committingOutput = false;
			}
		}

		if (useFallback) {
			if (isBundle) {
				log('Assembling ZIP archive in RAM...');
				const zip = new JSZip();
				for (const item of fallbackBundleFiles) {
					if (item) zip.file(item.path, new Blob(item.chunks as BlobPart[]), { createFolders: false });
				}
				const zipBlob = await zip.generateAsync({ type: 'blob', streamFiles: true });
				checkActive();
				const zipName = receiverManifest.name ? `${receiverManifest.name}.zip` : 'voiddrop-bundle.zip';
				if (isTauri()) {
					await tauriSaveFile(zipName, zipBlob, downloadAbortController?.signal);
				} else {
					triggerBrowserDownload(zipBlob, zipName);
				}
				fallbackBundleFiles = [];
			} else {
				const blob = new Blob(fallbackChunks as BlobPart[], { type: fileMime });
				if (isTauri()) await tauriSaveFile(fileName, blob, downloadAbortController?.signal);
				else triggerBrowserDownload(blob, fileName);
				fallbackChunks = [];
			}
		}

		checkActive();
		committingOutput = false;
		flowState = 'DONE';
		const savedCount = activeSelection.filter(Boolean).length;
		log(browserDownloadRequested ? 'Verified. Download requested in the browser.' : isBundle ? `DOWNLOAD COMPLETE! ${savedCount} file(s) saved.` : 'DOWNLOAD COMPLETE! File verified and saved.');
	}


	function startRequest(signal: AbortSignal) {
		const request = new AbortController();
		const abort = () => request.abort(signal.reason);
		if (signal.aborted) abort();
		else signal.addEventListener('abort', abort, { once: true });
		request.signal.addEventListener('abort', () => signal.removeEventListener('abort', abort), { once: true });
		return request;
	}

	async function fetchAndDecryptManifest(fileId: string) {
		const apiBase = env.PUBLIC_API_BASE || 'https://api.voiddrop.ru';
		downloadUrl = apiBase.replace(/\/+$/, '') + '/api/download/' + fileId;
		downloadAbortController = new AbortController();
		const { signal } = downloadAbortController;
		log('Fetching encrypted manifest...');

		for (let attempt = 0; ; attempt++) {
			const request = startRequest(signal);
			let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
			let retryMs = 1000;
			let retryable = true;
			try {
				const response = await withIdleTimeout(request, () => fetch(downloadUrl, {
					headers: { Range: 'bytes=0-1048575' }, signal: request.signal,
				}));
				const retry = retryDelay(response);
				if (response.status !== 206) {
					retryable = retry !== null || response.status >= 500;
					retryMs = retry ?? retryMs;
					throw new Error('Metadata server returned HTTP ' + response.status);
				}

				retryable = false;
				const { last, total } = responseRange(response, 0);
				if (last !== Math.min(total - 1, 1048575) || !response.body) {
					throw new Error('Unexpected manifest range');
				}
				reader = response.body.getReader();
				let data = new Uint8Array(26);
				let used = 0;
				let manifestLen: number | undefined;
				while (used < data.length) {
					retryable = true;
					const { done, value } = await withIdleTimeout(request, () => reader!.read());
					if (done) throw new Error('Incomplete metadata range');
					retryable = false;
					let offset = 0;
					while (offset < value.length && used < data.length) {
						const count = Math.min(value.length - offset, data.length - used);
						data.set(value.subarray(offset, offset + count), used);
						used += count;
						offset += count;
						if (used === 26 && manifestLen === undefined) {
							manifestLen = parseContainerHeader(data, 1);
							frameLimit = containerFrameLimit(data);
							const prefixSize = 26 + manifestLen + 24;
							if (manifestLen > MAX_MANIFEST_BYTES + 64 || prefixSize > last + 1 || prefixSize >= total) {
								throw new Error('Invalid encrypted manifest size');
							}
							const prefix = new Uint8Array(prefixSize);
							prefix.set(data);
							data = prefix;
						}
					}
				}
				checkActive();
				s3Offset = data.length;
				containerSize = total;
				containerETag = response.headers.get('etag');
				streamHeader = data.slice(s3Offset - 24);
				worker.postMessage({
					id: 'init_dec', type: 'INIT_OFFLINE_DECRYPT', sessionId: fileId,
					payload: { psk, header: data.slice(0, 26), manifestCiphertext: data.slice(26, -24), streamHeader, fileId },
				});
				return;
			} catch (error) {
				request.abort();
				if (!retryable || attempt === 3 || signal.aborted) throw error;
				await delay(retryMs, signal);
			} finally {
				request.abort();
				if (reader) {
					void reader.cancel().catch(() => {});
					reader.releaseLock();
				}
			}
		}
	}

	async function withIdleTimeout<T>(request: AbortController, operation: () => Promise<T>) {
		const timer = setTimeout(() => request.abort(new Error('Download connection stopped responding')), 20_000);
		try { return await operation(); }
		finally { clearTimeout(timer); }
	}

	async function openBundleFile(rootDir: any, relativePath: string) {
		checkActive();
		const writer = await openFileInDir(rootDir, relativePath, { signal: downloadAbortController?.signal });
		return isTauri() ? writer : bufferBrowserWrites(writer);
	}

	async function finishBundleEntry() {
		// Finalize the last selected file only after the container has been verified.
		if (receiverFileIndex === lastSelectedIndex) return;
		await fileStreamWriter.close();
		fileStreamWriter = null;
		savedEntries++;
	}

	async function writeBundleChunk(data: Uint8Array) {
		if (!receiverManifest) throw new Error('Manifest is not available');

		let cursor = 0;
		while (receiverFileIndex < receiverManifest.files.length) {
			checkActive();
			const currentFile = receiverManifest.files[receiverFileIndex];
			const isSelected = activeSelection[receiverFileIndex] === true;

			if (currentFile.size === 0) {
				if (isSelected) {
					if (useFallback) {
						fallbackBundleFiles[receiverFileIndex] = { path: currentFile.path, chunks: [] };
					} else {
						if (!receiverDirHandle) throw new Error('No destination directory is open');
						const emptyWriter = await openBundleFile(receiverDirHandle, currentFile.path);
						if (isCancelled()) await emptyWriter.abort();
						checkActive();
						fileStreamWriter = emptyWriter;
						await finishBundleEntry();
						checkActive();
					}
				}
				receiverFileIndex++;
				receiverFileBytesWritten = 0;
				continue;
			}

			if (cursor >= data.length) break;
			const bytesLeft = currentFile.size - receiverFileBytesWritten;
			if (bytesLeft <= 0) throw new Error(`Invalid write boundary for ${currentFile.path}`);
			const take = Math.min(bytesLeft, data.length - cursor);
			const part = data.subarray(cursor, cursor + take);

			if (isSelected) {
				if (useFallback) {
					fallbackBundleFiles[receiverFileIndex] ??= { path: currentFile.path, chunks: [] };
					fallbackBundleFiles[receiverFileIndex].chunks.push(part.slice());
				} else {
					if (!receiverDirHandle) throw new Error('No destination directory is open');
					if (!fileStreamWriter) {
						const writer = await openBundleFile(receiverDirHandle, currentFile.path);
						if (isCancelled()) await writer.abort();
						checkActive();
						fileStreamWriter = writer;
					}
					await fileStreamWriter.write(part);
				}
			}

			checkActive();
			cursor += take;
			bytesTransferred += take;
			receiverFileBytesWritten += take;

			if (receiverFileBytesWritten === currentFile.size) {
				if (isSelected && !useFallback) {
					if (!fileStreamWriter) throw new Error(`No writer was opened for ${currentFile.path}`);
					await finishBundleEntry();
					checkActive();
				}
				receiverFileBytesWritten = 0;
				receiverFileIndex++;
			}
		}

		if (cursor !== data.length) {
			throw new Error('Received plaintext beyond the final manifest file');
		}
	}

	let browserDownloadRequested = $state(false);
	let startingDownload = $state(false);
	let savedEntries = $state(0);
	let lastSelectedIndex = -1;

	async function startDownload() {
		const isCurrent = () => !destroyed && flowState === 'READY';
		if (!receiverManifest || !isCurrent() || startingDownload) return;
		startingDownload = true;
		try {
			activeSelection = isBundle ? [...selectedFilesState] : [true];
			lastSelectedIndex = activeSelection.lastIndexOf(true);
			if (lastSelectedIndex === -1) return;
			const downloadSize = receiverManifest.files.reduce((sum, file, index) => sum + (activeSelection[index] ? file.size : 0), 0);
			bytesTransferred = 0;
			committedBodyBytes = 0;
			sawFinalTag = false;
			pendingDecryptFrames = 0;
			receiverFileIndex = 0;
			receiverFileBytesWritten = 0;
			if (isBundle) {
				const bundleFolderName = "VoidDrop_" + crypto.randomUUID();
				if (isTauri()) {
					// Tauri: use native folder picker
					const { open } = await import('@tauri-apps/plugin-dialog');
					if (!isCurrent()) return;
					const dir = await open({ directory: true, recursive: true, title: 'Choose download folder' });
					if (!isCurrent()) return;
					if (!dir) { log('Save cancelled.'); return; }
					const { join } = await import("@tauri-apps/api/path");
					const { mkdir } = await import("@tauri-apps/plugin-fs");
					const { TauriDirHandle } = await import('$lib/tauriFs');
					if (!isCurrent()) return;
					const destination = await join(dir, bundleFolderName);
					if (!isCurrent()) return;
					await mkdir(destination);
					if (!isCurrent()) return;
					receiverDirHandle = new TauriDirHandle(destination);
					useFallback = false;
					const folderName = dir.substring(Math.max(dir.lastIndexOf('/'), dir.lastIndexOf('\\')) + 1) || dir;
					receiverSaveLocationName = folderName + "/" + bundleFolderName;
					log(`Streaming bundle to directory (native)...`);
				} else if ('showDirectoryPicker' in window) {
					// Browser: use File System Access API
					try {
						const handle = await (window as any).showDirectoryPicker({ mode: 'readwrite' });
						if (!isCurrent()) return;
						receiverDirHandle = await handle.getDirectoryHandle(bundleFolderName, { create: true });
						if (!isCurrent()) return;
						useFallback = false;
						receiverSaveLocationName = receiverDirHandle.name;
						log(`Streaming bundle to directory...`);
					} catch (pickerErr: any) {
						if (!isCurrent()) return;
						if (pickerErr?.name === 'AbortError') {
							log('Save cancelled.');
							return;
						}
						console.warn("Directory picker unavailable, falling back to RAM ZIP:", pickerErr);
						if (downloadSize > MAX_MEMORY_FALLBACK_BYTES) {
							showToast(i18n.t('memoryWrite'));
                        return;
						}
						if (pickerErr?.name === 'SecurityError') {
							log("Folder access was blocked. Using a ZIP archive.");
							showToast(i18n.t('blocked'));
						} else {
							log("Browser system protection is active or access denied. Downloading as a single ZIP archive...");
						}
						useFallback = true;
						receiverSaveLocationName = receiverManifest.files.length > 1 ? i18n.t('zipRam') : i18n.t('ram');
						fallbackBundleFiles = new Array(receiverManifest.files.length);
					}
				} else {
					if (downloadSize > MAX_MEMORY_FALLBACK_BYTES) {
						showToast(i18n.t('memoryWrite'));
                        return;
					}
					log("Browser does not support folder selection. Downloading as a single ZIP archive...");
					useFallback = true;
					receiverSaveLocationName = receiverManifest.files.length > 1 ? i18n.t('zipRam') : i18n.t('ram');
					fallbackBundleFiles = new Array(receiverManifest.files.length);
				}
			} else if (isTauri()) {
				const { save } = await import('@tauri-apps/plugin-dialog');
				if (!isCurrent()) return;
				const destination = await save({ defaultPath: fileName, title: 'Save file' });
				if (!isCurrent()) return;
				if (!destination) {
					log('Save cancelled.');
					return;
				}
				const { TauriWritableFileStream } = await import('$lib/tauriFs');
				if (!isCurrent()) return;
				fileStreamWriter = new TauriWritableFileStream(destination);
				useFallback = false;
				receiverSaveLocationName = destination;
				log(`Streaming directly to native file system...`);
			} else if ('showSaveFilePicker' in window) {
				try {
					const handle = await (window as any).showSaveFilePicker({ suggestedName: fileName });
					if (!isCurrent()) return;
					const writer = await handle.createWritable();
					if (!isCurrent()) {
						await writer.abort();
						return;
					}
					fileStreamWriter = bufferBrowserWrites(writer);
					useFallback = false;
					receiverSaveLocationName = handle.name;
					log(`Streaming directly to disk...`);
				} catch (pickerErr: any) {
					if (!isCurrent()) return;
					if (pickerErr?.name === 'AbortError') {
						log('Save cancelled.');
						return;
					}
					console.warn("Save file picker unavailable, falling back to RAM:", pickerErr);
					if (fileTotalSize > MAX_MEMORY_FALLBACK_BYTES) {
						showToast(i18n.t('memoryWrite'));
                        return;
					}
					if (pickerErr?.name === 'SecurityError') {
						log("Browser blocks access to the selected file. Downloading to RAM...");
						showToast(i18n.t('fileBlocked'));
					} else {
						log("Browser system protection is active. Downloading to RAM...");
					}
					useFallback = true;
					receiverSaveLocationName = i18n.t('ram');
					fallbackChunks = [];
				}
			} else {
				if (fileTotalSize > MAX_MEMORY_FALLBACK_BYTES) {
					showToast(i18n.t('memoryWrite'));
                        return;
				}
				useFallback = true;
				receiverSaveLocationName = i18n.t('ram');
				fallbackChunks = [];
				log(`Using in-memory download (no streaming API)...`);
			}
			if (!isCurrent()) return;
			flowState = 'STREAMING';
			void startBodyStream();
		} catch (err) {
			if (!destroyed) failDownload(err);
		} finally {
			startingDownload = false;
		}
	}


	async function startBodyStream() {
		const signal = downloadAbortController?.signal;
		if (!signal) return failDownload(new Error('Download controller was not initialized'));

		for (let attempt = 0; attempt <= 5; attempt++) {
			const request = startRequest(signal);
			let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
			let retryMs = 3_000;
			let terminal = false;
			try {
				log(attempt === 0 ? 'Initiating encrypted body stream...' : 'Resuming stream (attempt ' + attempt + ')...');
				const requestStart = s3Offset + committedBodyBytes;
				const headers = new Headers({ Range: 'bytes=' + requestStart + '-' });
				if (containerETag) headers.set('If-Match', containerETag);
				const response = await withIdleTimeout(request, () => fetch(downloadUrl, { headers, signal: request.signal }));
				if (response.status !== 206) {
					const retry = retryDelay(response);
					terminal = retry === null && response.status < 500;
					if (retry !== null) retryMs = retry;
					throw new Error('Body server returned HTTP ' + response.status);
				}
				terminal = true;
				responseRange(response, requestStart, containerSize);
				if (containerETag && response.headers.get('etag') !== containerETag) {
					throw new Error('The encrypted container was replaced during the download');
				}
				if (!response.body) throw new Error('Body response has no readable stream');
				reader = response.body.getReader();
				terminal = false;
				const frames = new EncryptedFrameReader(17, frameLimit);
				while (true) {
					const { done, value } = await withIdleTimeout(request, () => reader!.read());
					if (value) {
						for (const frame of frames.read(value)) {
							await waitForDecryptCapacity(frame.byteLength);
							checkActive();
							const frameBytes = frame.byteLength;
							worker.postMessage({
								id: 'dec_chunk',
								type: 'DECRYPT_CHUNK',
								sessionId: fileId,
								payload: { chunk: frame, isFinal: false, seq: decryptSequence++ },
							}, [frame.buffer]);
							committedBodyBytes += frameBytes;
							pendingDecryptFrames++;
							pendingDecryptBytes += frameBytes;
						}
					}
					if (done) {
						if (frames.pendingBytes || s3Offset + committedBodyBytes !== containerSize) {
							throw new Error('Encrypted body ended early');
						}
						await waitForDecryptIdle();
						checkActive();
						worker.postMessage({ id: 'done', type: 'STREAM_DONE', sessionId: fileId });
						return;
					}
				}
			} catch (error) {
				request.abort();
				if (isCancelled()) return;
				if (terminal) return failDownload(error);
				try {
					await waitForDecryptIdle();
					checkActive();
					if (s3Offset + committedBodyBytes === containerSize && sawFinalTag && bytesTransferred === fileTotalSize) {
						worker.postMessage({ id: 'done', type: 'STREAM_DONE', sessionId: fileId });
						return;
					}
					if (attempt === 5 || s3Offset + committedBodyBytes === containerSize) return failDownload(error);
					log('Stream interrupted. Retrying...');
					await delay(retryMs, signal);
				} catch (recoveryError) { if (!isCancelled()) failDownload(recoveryError); return; }
			} finally {
				request.abort();
				if (reader) {
					void reader.cancel().catch(() => {});
					reader.releaseLock();
				}
			}
		}
	}

</script>

<Header disabled={committingOutput} />
<main class="container">
	<div class="glass-panel text-center">
		{#if flowState === 'LOADING'}
			<h2 class="animate-pulse">{i18n.t('loadingFile')}</h2>
			<button class="btn-download" onclick={cancelDownload}>{i18n.t('cancel')}</button>
		{:else if flowState === 'READY'}
			<h2>{i18n.t('ready')}</h2>
			<p class="file-info">{fileName}</p>
			{#if isBundle && receiverManifest}
				<p class="text-muted" style="margin-bottom: 1rem;">
					{i18n.t('httpSummary', {n: selectedFilesCount, size: formatBytes(selectedTotalSize), total: formatBytes(fileTotalSize)})}
				</p>
			{:else}
				<p class="text-muted">{formatBytes(fileTotalSize)} · {i18n.t('encryption')}</p>
			{/if}

			{#if isBundle && receiverManifest}
				<fieldset disabled={startingDownload}>
				<FileExplorer
					files={explorerFiles}
					{fileTree}
					mode="receiver"
					bind:viewMode
					bind:searchQuery
					bind:sortMode
					bind:currentPage
					bind:treeOpenState
					bind:selectedFiles={selectedFilesState}
				/>
				</fieldset>
			{/if}

			<button class="btn-download" onclick={startDownload} disabled={startingDownload || (isBundle && !selectedFilesState.some(Boolean))}>
				<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
					<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
					<polyline points="7 10 12 15 17 10"></polyline>
					<line x1="12" y1="15" x2="12" y2="3"></line>
				</svg>
				{i18n.t(isBundle ? 'saveFiles' : 'saveFile')}
			</button>
		{:else if flowState === 'STREAMING'}
			<h2 style="color: var(--color-success)">{i18n.t('active')}</h2>
			{#if committingOutput}
				<p role="status">{i18n.t('finishing')}</p>
			{:else}
				<button class="btn-download" onclick={cancelDownload}>{i18n.t('cancel')}</button>
			{/if}

			<TransferDashboard bytes={bytesTransferred} total={fileTotalSize} />

			{#if receiverManifest && receiverManifest.files}
				{@const currentFile = receiverManifest.files[receiverFileIndex]}
				{#if currentFile}
					<div class="current-transfer-info" style="margin-top: 1.2rem; font-size: 0.85rem; color: var(--color-text-muted); height: 90px; display: flex; flex-direction: column; justify-content: center; box-sizing: border-box; overflow-y: auto;">
						<p>
							{i18n.t(activeSelection[receiverFileIndex] ? 'saving' : 'skipping')} <span style="color: var(--text-primary); font-family: monospace; word-break: break-all;">{currentFile.path}</span>
                            {#if activeSelection[receiverFileIndex]}
							<span style="color: var(--color-accent); font-weight: bold;"> &rarr; </span>
							<span style="color: var(--color-text-muted);">
								{receiverSaveLocationName || '—'}
                            </span>
                            {/if}
						</p>
						<p style="margin-top: 0.25rem;">{i18n.t('fileOf', {index: receiverFileIndex+1, total: receiverManifest.files.length})}</p>
					</div>
				{/if}
			{:else}
				<div class="current-transfer-info" style="margin-top: 1.2rem; font-size: 0.85rem; color: var(--color-text-muted); height: 90px; display: flex; flex-direction: column; justify-content: center; box-sizing: border-box; overflow-y: auto;">
					<p>{i18n.t('saving')} <span style="color: var(--text-primary); font-family: monospace; word-break: break-all;">{fileName}</span>
						<span style="color: var(--color-accent); font-weight: bold;"> &rarr; </span>
						<span style="color: var(--color-text-muted);">
							{receiverSaveLocationName || '—'}
						</span>
					</p>
				</div>
			{/if}
		{:else if flowState === 'DONE'}
			<h2 style="color: var(--color-success)">{i18n.t(browserDownloadRequested ? 'downloadRequested' : 'downloadComplete')}</h2>
			<p class="text-muted">{i18n.t(browserDownloadRequested ? 'checkBrowser' : 'saved')}</p>
		{:else if flowState === 'ERROR'}
			<h2 style="color: var(--color-error)">{i18n.t('error')}</h2>
			<p class="text-muted">{i18n.t(cancelledByUser ? 'cancelled' : 'unavailable')}</p>
			{#if savedEntries}
				<p>{i18n.t('partial', {n: savedEntries, path: receiverSaveLocationName})}</p>
			{/if}
		{/if}

		<details class="mt-4">
        <summary>{i18n.t('trace')}</summary>
        <div class="logs-panel" bind:this={scrollEl}>
			{#each connectionLogs as msg}
				<div class="log-line">{msg}</div>
			{/each}
		</div>
        </details>
	</div>
</main>

{#if toastMessage}
	<div role="status" class="toast">{toastMessage}</div>
{/if}

<style>
	fieldset { border: 0; min-width: 0; margin: 0; padding: 0; }
	fieldset:disabled { opacity: 0.75; }
	:global(:root.light) .container {
		--color-text-muted: #48576b;
		--color-success: #086342;
		--color-error: #a51f32;
	}
	.container { max-width: 720px; margin: 1rem auto; padding: 2rem; }
	.glass-panel { padding: 3rem; background: rgba(255, 255, 255, 0.03); border: 1px solid rgba(255,255,255,0.05); border-radius: 12px; }
	.text-center { text-align: center; }
	.mt-4 { margin-top: 2rem; }
	h2 { margin-bottom: 0.5rem; font-weight: 600; }
	.text-muted { color: var(--color-text-muted); }
	.animate-pulse { animation: pulse 2s cubic-bezier(0.4, 0, 0.6, 1) infinite; }
	@keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: .5; } }

	.file-info {
		font-size: 1.2rem;
		font-weight: 600;
		color: var(--text-primary);
		margin: 0.5rem 0 0.25rem;
		word-break: break-all;
	}

	.btn-download {
		display: inline-flex;
		align-items: center;
		gap: 0.5rem;
		margin-top: 1.5rem;
		padding: 0.85rem 2.5rem;
		background: var(--action);
		color: white;
		border: none;
		border-radius: 10px;
		font-size: 1.05rem;
		font-weight: 600;
		cursor: pointer;
		transition: all 0.2s ease;
	}
	.btn-download:hover:not(:disabled) {
		filter: brightness(1.15);
		transform: translateY(-2px);
		box-shadow: 0 6px 20px rgba(139, 92, 246, 0.35);
	}
	.btn-download:disabled {
		opacity: 0.5;
		cursor: not-allowed;
		filter: grayscale(1);
	}

    summary { cursor: pointer; color: var(--text-secondary); padding: .65rem; font-size: .88rem; }
    @media (max-width: 600px) {
        .container { margin: 0 auto; padding: .85rem; }
        .glass-panel { padding: 1rem; }
    }
	.logs-panel { text-align: left; background: #15161a; padding: 1rem; border-radius: 8px; max-height: 200px; overflow-y: auto; font-family: monospace; font-size: 0.8rem; color: #d4d4d8; }
	.log-line { border-bottom: 1px solid rgba(255,255,255,0.02); padding: 2px 0; }

	.toast {
		position: fixed;
		top: 1rem; width: max-content; max-width: 94vw;
		left: 50%;
		transform: translateX(-50%);
		background: rgba(139, 92, 246, 0.9);
		backdrop-filter: blur(12px);
		color: #fff;
		padding: 0.75rem 1.5rem;
		border-radius: 12px;
		font-size: 0.9rem;
		font-weight: 500;
		z-index: 9999;
		animation: toastIn 0.3s ease;
		box-shadow: 0 8px 32px rgba(0, 0, 0, 0.4);
	}
	@keyframes toastIn {
		from {
			opacity: 0;
			transform: translateX(-50%) translateY(1rem);
		}
		to {
			opacity: 1;
			transform: translateX(-50%) translateY(0);
		}
	}
</style>
