import { i18n } from "$lib/i18n.svelte";
/**
 * Receiver Engine — All receiver-side transfer logic.
 *
 * Handles: file writing, bundle chunk slicing, write queue draining, P2P download initiation.
 */

import type { TransferState } from "./transferState.svelte";
import { isTauri } from "../isTauri";
import {
    TauriDirHandle,
    TauriWritableFileStream,
    sanitizeRelativePath,
    saveFile,
} from "../tauriFs";
import JSZip from "jszip";
import { encode } from "cbor-x";
import { StreamingZip } from "./streamingZip";

export const MAX_RAM_DOWNLOAD = 512 * 1024 * 1024; // 512MB max for in-memory downloads
const WRITE_BATCH_BYTES = 512 * 1024;
const WRITE_BATCH_DELAY_MS = 8;

function checkRamLimit(s: TransferState): boolean {
    if (s.receiverFileTotalSize > MAX_RAM_DOWNLOAD) {
        s.log(`⛔ File too large for in-memory download (${(s.receiverFileTotalSize / 1024 / 1024).toFixed(2)} MB). ` +
              `Maximum allowed for RAM download: ${(MAX_RAM_DOWNLOAD / 1024 / 1024).toFixed(0)} MB. ` +
              `Please use Tauri desktop app or a browser that supports File System API (Chrome, Edge, Opera) to stream directly to disk.`);
        s.showToast(i18n.t('memoryDisk'));
        return false;
    }
    return true;
}

/**
 * Open (or create) a file for writing inside a directory handle, creating subdirs as needed.
 */
export async function openFileInDir(
    rootDir: any,
    relativePath: string,
    options?: { keepExistingData?: boolean; seekOffset?: number; signal?: AbortSignal },
): Promise<any> {
    if (!rootDir) {
        throw new Error("Cannot open file in directory: rootDir handle is null or undefined.");
    }
    const sanitizedPath = sanitizeRelativePath(relativePath);
    if (!sanitizedPath) throw new Error("Empty destination path");
    const parts = sanitizedPath.split("/");
    let dirHandle = rootDir;

    if (!rootDir._dirCache) {
        rootDir._dirCache = new Map();
    }
    const cache = rootDir._dirCache;
    let currentPath = "";
    for (let i = 0; i < parts.length - 1; i++) {
        options?.signal?.throwIfAborted();
        const part = parts[i];
        currentPath = currentPath ? `${currentPath}/${part}` : part;
        if (cache.has(currentPath)) {
            dirHandle = cache.get(currentPath);
        } else {
            dirHandle = await dirHandle.getDirectoryHandle(part, {
                create: true,
            });
            cache.set(currentPath, dirHandle);
        }
    }

    const nameToTry = parts[parts.length - 1];
    const fresh = !options?.keepExistingData && !(rootDir instanceof TauriDirHandle);
    if (fresh) {
        // Probe the actual filesystem before creating a fresh bundle entry.
        try {
            await dirHandle.getFileHandle(nameToTry, { create: false });
            throw new Error("Refusing to overwrite existing bundle entry: " + sanitizedPath);
        } catch (error) {
            if ((error as Error).name !== "NotFoundError") throw error;
        }
    }
    options?.signal?.throwIfAborted();
    const fileHandle = await dirHandle.getFileHandle(nameToTry, { create: true });
    // Browser create:true publishes a zero-byte entry before the transaction starts.
    // Only clean up this exact, unchanged placeholder in our isolated bundle directory.
    let placeholder: File | undefined;
    async function removePlaceholder() {
        if (!placeholder) return;
        try {
            const current = await dirHandle.getFileHandle(nameToTry, { create: false });
            if (!await fileHandle.isSameEntry(current)) return;
            const file = await current.getFile();
            if (file.size === 0 && file.lastModified === placeholder.lastModified) {
                await dirHandle.removeEntry(nameToTry);
            }
        } catch (error) {
            if ((error as Error).name !== 'NotFoundError') console.warn("Could not remove empty entry", error);
        }
    }
    let writer: any;
    try {
        if (fresh && fileHandle.getFile && fileHandle.isSameEntry && dirHandle.removeEntry) {
            const initial = await fileHandle.getFile();
            if (initial.size !== 0) throw new Error("Destination already contains data");
            placeholder = initial;
        }
        options?.signal?.throwIfAborted();
        writer = await fileHandle.createWritable({
            keepExistingData: options?.keepExistingData,
            seekOffset: options?.seekOffset,
        });
        if (options?.seekOffset && writer.seek) await writer.seek(options.seekOffset);
    } catch (error) {
        if (writer) await writer.abort().catch(() => {});
        await removePlaceholder();
        throw error;
    }
    if (!placeholder) return writer;
    let closing = false;
    return {
        write: (data: Uint8Array) => writer.write(data),
        async close() {
            closing = true;
            try { await writer.close(); }
            catch (error) { await removePlaceholder(); throw error; }
        },
        async abort() {
            if (closing) return;
            try { await writer.abort(); }
            finally { await removePlaceholder(); }
        },
    };
}

/**
 * P2P receiver: user confirmed download after reviewing manifest.
 * Opens file picker and signals sender to begin streaming.
 */
export async function startP2PDownload(s: TransferState, forceZip = false) {
    const manifest = s.receiverManifest;
    const connection = s.webrtc;
    if (!manifest || !connection || s.flowState !== "MANIFEST" || s.receiverStartingDownload) return;
    const selectedFiles = [...s.p2pSelectedFiles];
    const epoch = s.selectionEpoch;
    const isCurrent = () => s.selectionEpoch === epoch && s.webrtc === connection && s.flowState === "MANIFEST";
    const acceptWriter = async (writer: any) => {
        if (!isCurrent()) {
            await writer.abort();
            return false;
        }
        s.fileStreamWriter = writer;
        return true;
    };
    if (selectedFiles.length !== manifest.files.length) {
        s.log("Cannot start download: file selection does not match the manifest");
        s.flowState = "ERROR";
        return;
    }
    let selectedCount = 0;
    let selectedBytes = 0;
    for (let index = 0; index < selectedFiles.length; index++) {
        if (!selectedFiles[index]) continue;
        selectedCount++;
        selectedBytes += manifest.files[index].size;
    }
    if (selectedCount === 0) return;
    const mask = encode(selectedFiles);
    if (mask.length + 1 > (connection.getDataChannelMaxMessageSize?.(32768) ?? 32768)) {
        s.showToast(i18n.t('channelLimit'));
        return;
    }
    const isBundle = manifest.type === "bundle" && manifest.files.length > 1;
    if (forceZip && isBundle && !StreamingZip.fits(manifest.files.filter((_, i) => selectedFiles[i]))) {
        s.showToast(i18n.t('zipError'));
        return;
    }
    s.receiverStartingDownload = true;
    s.receiverFileTotalSize = selectedBytes;
    s.receiverSelectedCount = selectedCount;
    s.receiverSavedCount = 0;

    s.useZipFallback = forceZip;
    s.streamingZip = undefined;
    s.fallbackBundleFiles = [];
    s.fallbackChunks = [];

    try {
        if (isBundle) {
            if (forceZip) {
                if (!isTauri() && 'showSaveFilePicker' in window) {
                    try {
                        const handle = await (window as any).showSaveFilePicker({ suggestedName: 'voiddrop-bundle.zip' });
                        if (!isCurrent() || !await acceptWriter(await handle.createWritable()) || !isCurrent()) return;
                        s.receiverSaveLocationName = handle.name;
                    } catch (error) {
                        if (!isCurrent()) return;
                        if (error instanceof DOMException && error.name === 'AbortError') return;
                        s.log('Could not open the ZIP destination. Using browser download.');
                    }
                }
                if (s.fileStreamWriter) {
                    s.streamingZip = new StreamingZip(s.fileStreamWriter);
                } else {
                    if (!checkRamLimit(s)) return;
                    s.receiverSaveLocationName = i18n.t('zipRam');
                    s.fallbackBundleFiles = new Array(manifest.files.length);
                }
            } else if (isTauri()) {
                const { open } = await import('@tauri-apps/plugin-dialog');
                if (!isCurrent()) return;
                const dir = await open({
                    directory: true,
                    recursive: true,
                    title: 'Choose download folder',
                });
                if (!isCurrent()) return;
                if (!dir) { s.log('Save cancelled.'); return; }

                const now = new Date();
                const pad = (n: number) => String(n).padStart(2, '0');
                const folderSuffix = `${now.getFullYear()}.${pad(now.getMonth() + 1)}.${pad(now.getDate())}_${pad(now.getHours())}.${pad(now.getMinutes())}.${pad(now.getSeconds())}`;
                const autoSubfolderName = "VoidDrop_" + folderSuffix + "_" + crypto.randomUUID();

                const { join } = await import('@tauri-apps/api/path');
                const subPath = await join(dir, autoSubfolderName);
                const { mkdir } = await import('@tauri-apps/plugin-fs');
                if (!isCurrent()) return;
                await mkdir(subPath, { recursive: true });
                if (!isCurrent()) return;

                s.receiverDirHandle = new TauriDirHandle(subPath);
                s.fileStreamWriter = null;
                const folderName = dir.substring(Math.max(dir.lastIndexOf('/'), dir.lastIndexOf('\\')) + 1) || dir;
                s.receiverSaveLocationName = `${folderName}/${autoSubfolderName}`;
                s.log(`Created isolated folder "${autoSubfolderName}" to prevent file overwriting.`);
            } else if ('showDirectoryPicker' in window) {
                try {
                    const selectedDirHandle = await (window as any).showDirectoryPicker({
                        mode: "readwrite",
                    });

                    const now = new Date();
                    const pad = (n: number) => String(n).padStart(2, '0');
                    const folderSuffix = `${now.getFullYear()}.${pad(now.getMonth() + 1)}.${pad(now.getDate())}_${pad(now.getHours())}.${pad(now.getMinutes())}.${pad(now.getSeconds())}`;
                    const autoSubfolderName = "VoidDrop_" + folderSuffix + "_" + crypto.randomUUID();

                    if (!isCurrent()) return;
                    const subDirHandle = await selectedDirHandle.getDirectoryHandle(autoSubfolderName, { create: true });
                    if (!isCurrent()) return;
                    s.receiverDirHandle = subDirHandle;
                    s.fileStreamWriter = null; // Open dynamically during streaming
                    const parentName = selectedDirHandle.name || 'Local Folder';
                    s.receiverSaveLocationName = `${parentName}/${autoSubfolderName}`;
                    s.log(`Created isolated folder "${autoSubfolderName}" to prevent file overwriting.`);
                } catch (pickerErr: any) {
                    if (!isCurrent()) return;
                    if (pickerErr?.name === 'AbortError') {
                        s.log("Save cancelled.");
                        return;
                    }
                    console.warn("Directory picker error, falling back to RAM ZIP:", pickerErr);
                    if (!checkRamLimit(s)) return;
                    if (!isCurrent()) return;
                    if (pickerErr?.name === 'SecurityError') {
                        s.log("Folder access was blocked. Using a ZIP archive.");
                        s.showToast(i18n.t('blocked'));
                    } else {
                        s.log("Browser system protection is active or access was denied. Download will begin as a single ZIP archive...");
                    }
                    s.useZipFallback = true;
                    s.receiverSaveLocationName = i18n.t('zipRam');
                    s.fallbackBundleFiles = new Array(manifest.files.length);
                }
            } else {
                if (!checkRamLimit(s)) return;
                s.log("The browser does not support folder selection. Download will begin as a single ZIP archive...");
                s.useZipFallback = true;
                s.receiverSaveLocationName = i18n.t('zipRam');
                s.fallbackBundleFiles = new Array(manifest.files.length);
            }
        } else {
            if (forceZip) {
                if (!checkRamLimit(s)) return;
                s.log("Forced diskless mode started (RAM fallback)...");
                s.useZipFallback = true;
                s.receiverSaveLocationName = i18n.t('ram');
                s.fallbackChunks = [];
            } else if (isTauri()) {
                try {
                    const { save } = await import('@tauri-apps/plugin-dialog');
                    const fileName = manifest.files[0].path;
                    let safeName = fileName;
                    const lastSlash = Math.max(fileName.lastIndexOf('/'), fileName.lastIndexOf('\\'));
                    if (lastSlash !== -1) {
                        safeName = fileName.substring(lastSlash + 1);
                    }
                    if (!isCurrent()) return;
                    const path = await save({
                        defaultPath: safeName,
                        filters: [{
                            name: 'All Files',
                            extensions: ['*'],
                        }],
                    });
                    if (!isCurrent()) return;
                    if (!path) {
                        s.log("Save cancelled.");
                        return;
                    }
                    s.fileStreamWriter = new TauriWritableFileStream(path);
                    s.useZipFallback = false;
                    s.receiverSaveLocationName = path;
                    s.log(`Save location prepared: ${path}. Signaling sender to begin...`);
                } catch (dialogErr) {
                    if (!isCurrent()) return;
                    console.warn("Tauri save file dialog error, falling back to RAM:", dialogErr);
                    if (!checkRamLimit(s)) return;
                    s.useZipFallback = true;
                    s.fallbackChunks = [];
                    s.receiverSaveLocationName = i18n.t('ram');
                }
            } else if ('showSaveFilePicker' in window) {
                try {
                    const handle = await (window as any).showSaveFilePicker({
                        suggestedName: manifest.files[0].path.split('/').pop(),
                    });
                    if (!isCurrent() || !await acceptWriter(await handle.createWritable()) || !isCurrent()) return;
                    s.receiverSaveLocationName = handle.name || i18n.t('localFile');
                    s.log(`Save location selected. Signaling sender to begin...`);
                } catch (pickerErr: any) {
                    if (!isCurrent()) return;
                    if (pickerErr?.name === 'AbortError') {
                        s.log("Save cancelled.");
                        return;
                    }
                    console.warn("Save file picker error, falling back to RAM:", pickerErr);
                    if (!checkRamLimit(s)) return;
                    if (!isCurrent()) return;
                    if (pickerErr?.name === 'SecurityError') {
                        s.log("The browser is blocking access to the selected file. Download will begin into RAM...");
                        s.showToast(i18n.t('fileBlocked'));
                    } else {
                        s.log("Browser system protection is active. Downloading to RAM...");
                    }
                    s.useZipFallback = true;
                    s.receiverSaveLocationName = i18n.t('ram');
                    s.fallbackChunks = [];
                }
            } else {
                if (!checkRamLimit(s)) return;
                s.useZipFallback = true;
                s.receiverSaveLocationName = i18n.t('ram');
                s.fallbackChunks = [];
                s.log(`Using in-memory download (no streaming API)...`);
            }
        }

        if (!isCurrent()) return;
        s.p2pSelectedFiles = selectedFiles;
        s.flowState = "STREAMING";
        connection.sendFrame(0x05, mask);
    } catch (err) {
        if (s.selectionEpoch !== epoch || s.webrtc !== connection) return;
        s.log("Could not start the download: " + String(err));
        s.flowState = "ERROR";
    } finally {
        if (s.selectionEpoch === epoch) s.receiverStartingDownload = false;
    }
}

export function scheduleReceiverWrite(s: TransferState, isFinal: boolean) {
    if (isFinal && !s.savingTimer && s.webrtc) {
        // The final authenticated frame may be queued behind slow writes.
        const connection = s.webrtc;
        let since = performance.now();
        let lastBytes = s.rawBytesTransferred;
        let lastFile = s.receiverFileIndex;
        const notifySaving = () => {
            if (s.webrtc !== connection || s.flowState !== "STREAMING") return;
            if (lastBytes !== s.rawBytesTransferred || lastFile !== s.receiverFileIndex) {
                lastBytes = s.rawBytesTransferred;
                lastFile = s.receiverFileIndex;
                since = performance.now();
            } else if (!s.committingOutput && performance.now() - since >= 600_000) {
                s.log("No save progress for ten minutes.");
                s.flowState = "ERROR";
                return;
            }
            try { connection.sendFrame(0x0B, new Uint8Array()); }
            catch { /* Saving can finish locally after a disconnect. */ }
        };
        notifySaving();
        s.savingTimer = setInterval(notifySaving, 15_000);
    }
    if (s.receiverWriteInProgress) return;
    if (isFinal || s.receiverWriteQueue.length >= 16) {
        void drainReceiverWriteQueue(s);
    } else if (!s.receiverWriteTimer) {
        s.receiverWriteTimer = setTimeout(() => void drainReceiverWriteQueue(s), WRITE_BATCH_DELAY_MS);
    }
}

// A single write batch can span hundreds of slow file opens and closes.
async function reportProgress(s: TransferState, epoch: number, final = false, emptyFile = false) {
    if (!s.webrtc) return;
    const bytes = s.rawBytesTransferred;
    const delta = bytes - s.lastProgressSent;
    const native = s.fileStreamWriter instanceof TauriWritableFileStream ? s.fileStreamWriter : undefined;
    const threshold = native ? 4 * 1024 * 1024 : 512 * 1024;
    const due = performance.now() - s.lastReportAt >= 1_000;
    // The last file can stay open while we wait for a separate final frame.
    const allBytesWritten = delta > 0 && bytes === s.receiverFileTotalSize;
    if (!final && !allBytesWritten && delta < threshold && !due && (native || s.lastProgressSent || !delta)) return;
    if (!delta && !emptyFile && !final) return;
    if (native) await native.flush();
    if (s.selectionEpoch !== epoch || s.transferAbort?.signal.aborted) return;
    s.lastReportAt = performance.now();
    s.lastProgressSent = bytes;
    try {
        if (!delta && emptyFile) {
            s.webrtc.sendFrame(0x0B, new Uint8Array());
        } else {
            const data = new Uint8Array(8);
            new DataView(data.buffer).setBigUint64(0, BigInt(bytes), true);
            s.webrtc.sendFrame(0x08, data);
        }
    } catch (error) {
        if (!s.receiverFinalizing) throw error;
    }
}

export async function drainReceiverWriteQueue(s: TransferState) {
    clearTimeout(s.receiverWriteTimer);
    s.receiverWriteTimer = undefined;
    if (s.flowState === "DONE" || s.flowState === "ERROR") return;
    if (s.receiverWriteInProgress) return;
    const epoch = s.selectionEpoch;
    s.receiverWriteInProgress = true;


    try {
        while (s.receiverWriteQueue.length > 0) {
            if (s.flowState === "IDLE") return;
            let count = 0;
            let size = 0;
            let isFinal = false;
            while (count < s.receiverWriteQueue.length) {
                const item = s.receiverWriteQueue[count];
                if (count && size + item.data.length > WRITE_BATCH_BYTES) break;
                size += item.data.length;
                count++;
                isFinal = item.isFinal;
                if (isFinal) break;
            }
            const batch = s.receiverWriteQueue.splice(0, count);
            if (isFinal) s.receiverFinalizing = true;
            let data = batch[0].data;
            if (batch.length > 1) {
                data = new Uint8Array(size);
                let offset = 0;
                for (const item of batch) {
                    data.set(item.data, offset);
                    offset += item.data.length;
                }
            }
            await writeReceiverChunk(s, data, epoch);
            if (s.selectionEpoch !== epoch || s.transferAbort?.signal.aborted) return;
            await reportProgress(s, epoch, isFinal);
            if (s.selectionEpoch !== epoch || s.transferAbort?.signal.aborted) return;

            if (isFinal) {
                if (s.receiverWriteQueue.length > 0) {
                    throw new Error("Received data after the authenticated final frame");
                }
                const connection = s.webrtc;
                const browserDownload = s.useZipFallback && !s.streamingZip && !isTauri();
                const { selectedBytes, selectedCount } = await finalizeReceiverOutput(s, epoch);
                if (s.selectionEpoch !== epoch || s.transferAbort?.signal.aborted) return;
                s.updateProgress(selectedBytes, true);
                s.browserDownloadRequested = browserDownload;
                s.flowState = "DONE";
                try {
                    connection?.sendFrame(0x07, new Uint8Array([browserDownload ? 2 : 1]));
                } catch {
                    s.log("The sender could not be notified of completion.");
                }
                if (connection) s.completionTimer = setTimeout(() => {
                    if (s.webrtc === connection) s.releaseConnection();
                }, 5_000);
                s.log(browserDownload
                    ? 'Files verified. Browser download requested.'
                    : 'DOWNLOAD COMPLETE! ' + selectedCount + ' file(s) saved.');
            }
        }
    } catch (err) {
        if (s.selectionEpoch !== epoch || s.transferAbort?.signal.aborted) return;
        console.error("Error draining receiver write queue:", err);
        s.log(`Error writing files: ${err instanceof Error ? err.message : err}`);
        s.receiverWriteQueue = [];
        await abandonCurrentWriter(s);
        if (s.selectionEpoch !== epoch || s.transferAbort?.signal.aborted) return;
        s.flowState = "ERROR";
    } finally {
        if (s.selectionEpoch === epoch) {
            s.receiverWriteInProgress = false;
            s.receiverFinalizing = false;
        }
    }
}

async function closeCurrentWriter(s: TransferState, finalOutput = false): Promise<void> {
    const writer = s.fileStreamWriter;
    if (!writer) return;
    const directory = s.receiverDirHandle;
    // Hold the last entry until the final marker and all file boundaries are verified.
    if (!finalOutput && s.receiverSavedCount + 1 === s.receiverSelectedCount) return;
    if (finalOutput) s.committingOutput = true;
    await writer.close();
    if (s.fileStreamWriter === writer) {
        s.fileStreamWriter = null;
        if (directory) s.receiverSavedCount++;
    }
}

async function abandonCurrentWriter(s: TransferState): Promise<void> {
    const writer = s.fileStreamWriter as any;
    s.fileStreamWriter = null;
    if (!writer) return;
    try {
        if (typeof writer.abort === "function") await writer.abort();
        else await writer.close();
    } catch (closeErr) {
        console.warn("Failed to abandon partial output:", closeErr);
    }
}

function appendFallbackChunk(s: TransferState, fileIndex: number, chunk: Uint8Array): void {
    if (!s.receiverManifest) throw new Error("Receiver manifest is unavailable");
    if (s.receiverManifest.files.length > 1) {
        const file = s.receiverManifest.files[fileIndex];
        if (!s.fallbackBundleFiles[fileIndex]) {
            s.fallbackBundleFiles[fileIndex] = {
                path: sanitizeRelativePath(file.path),
                chunks: [],
            };
        }
        s.fallbackBundleFiles[fileIndex].chunks.push(chunk);
    } else {
        s.fallbackChunks.push(chunk);
    }
}

async function advanceNonDataFiles(s: TransferState, epoch: number): Promise<void> {
    if (!s.receiverManifest) throw new Error("Receiver manifest is unavailable");
    while (s.receiverFileIndex < s.receiverManifest.files.length) {
        if (s.selectionEpoch !== epoch || s.transferAbort?.signal.aborted) return;
        const index = s.receiverFileIndex;
        const file = s.receiverManifest.files[index];
        const selected = s.p2pSelectedFiles[index] !== false;

        if (!selected) {
            s.receiverFileBytesWritten = 0;
            s.receiverFileIndex++;
            continue;
        }
        if (file.size !== 0) break;

        if (s.streamingZip) {
            await s.streamingZip.open(sanitizeRelativePath(file.path));
            if (s.selectionEpoch !== epoch || s.transferAbort?.signal.aborted) return;
            await s.streamingZip.closeEntry();
        } else if (s.useZipFallback) {
            if (s.receiverManifest.files.length > 1) {
                s.fallbackBundleFiles[index] = {
                    path: sanitizeRelativePath(file.path),
                    chunks: [],
                };
            }
            // A single zero-byte file is represented by the existing empty chunk list.
        } else if (s.receiverDirHandle) {
            const writer = await openFileInDir(s.receiverDirHandle, file.path, { signal: s.transferAbort?.signal });
            if (s.selectionEpoch !== epoch || s.transferAbort?.signal.aborted) {
                await writer.abort();
                return;
            }
            s.fileStreamWriter = writer;
            await closeCurrentWriter(s);
        } else if (!s.fileStreamWriter) {
            throw new Error(`No output writer is available for "${file.path}"`);
        }

        if (s.selectionEpoch !== epoch || s.transferAbort?.signal.aborted) return;
        s.receiverFileBytesWritten = 0;
        s.receiverFileIndex++;
        await reportProgress(s, epoch, false, true);
    }
}

function blobFromChunks(chunks: Uint8Array[], type?: string): Blob {
    const parts: BlobPart[] = chunks.map((chunk) => chunk.buffer instanceof ArrayBuffer
        ? chunk as Uint8Array<ArrayBuffer>
        : new Uint8Array(chunk));
    return new Blob(parts, type ? { type } : undefined);
}

async function finalizeReceiverOutput(
    s: TransferState,
    epoch: number,
): Promise<{ selectedBytes: number; selectedCount: number }> {
    if (!s.receiverManifest) throw new Error("Receiver manifest is unavailable");
    await advanceNonDataFiles(s, epoch);
    if (s.selectionEpoch !== epoch || s.transferAbort?.signal.aborted) throw new Error('Transfer was reset');

    const result = { selectedBytes: s.receiverFileTotalSize, selectedCount: s.receiverSelectedCount };
    if (s.rawBytesTransferred !== result.selectedBytes) {
        throw new Error(
            `Incomplete transfer: received ${s.rawBytesTransferred} of ${result.selectedBytes} bytes`,
        );
    }
    if (
        s.receiverFileIndex !== s.receiverManifest.files.length ||
        s.receiverFileBytesWritten !== 0
    ) {
        throw new Error("Authenticated stream ended before every selected file was complete");
    }
    if (s.fileStreamWriter && !s.useZipFallback) {
        await closeCurrentWriter(s, true);
    }

    if (s.streamingZip) {
        await s.streamingZip.finish();
        if (s.selectionEpoch !== epoch || s.transferAbort?.signal.aborted) return result;
        await closeCurrentWriter(s, true);
        if (s.selectionEpoch === epoch) s.streamingZip = undefined;
    } else if (s.useZipFallback) {
        const beginCommit = () => { s.committingOutput = true; };
        if (s.receiverManifest.files.length > 1) {
            s.log("Assembling ZIP archive in RAM (diskless mode)...");
            const zip = new JSZip();
            for (let index = 0; index < s.receiverManifest.files.length; index++) {
                if (s.p2pSelectedFiles[index] === false) continue;
                const expected = s.receiverManifest.files[index];
                const buffered = s.fallbackBundleFiles[index];
                if (!buffered) throw new Error(`Missing buffered output for "${expected.path}"`);
                const actualSize = buffered.chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
                if (actualSize !== expected.size) {
                    throw new Error(
                        `Buffered file "${expected.path}" has ${actualSize} of ${expected.size} bytes`,
                    );
                }
                zip.file(buffered.path, blobFromChunks(buffered.chunks), { createFolders: false });
            }
            s.fallbackBundleFiles = [];
            const zipBlob = await zip.generateAsync({ type: "blob", streamFiles: true });
            if (s.selectionEpoch !== epoch || s.transferAbort?.signal.aborted) return result;
            await saveFile("voiddrop-bundle.zip", zipBlob, s.transferAbort?.signal, beginCommit);
        } else {
            const expected = s.receiverManifest.files[0];
            const actualSize = s.fallbackChunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
            if (actualSize !== expected.size) {
                throw new Error(
                    `Buffered file "${expected.path}" has ${actualSize} of ${expected.size} bytes`,
                );
            }
            await saveFile(
                expected.path,
                blobFromChunks(s.fallbackChunks, expected.mime || "application/octet-stream"),
                s.transferAbort?.signal,
                beginCommit,
            );
            if (s.selectionEpoch !== epoch || s.transferAbort?.signal.aborted) return result;
            s.fallbackChunks = [];
        }
        if (s.selectionEpoch === epoch) s.useZipFallback = false;
    }

    return result;
}

/**
 * Receiver: write decrypted chunk, slicing across file boundaries for bundles.
 */
async function writeReceiverChunk(s: TransferState, data: Uint8Array, epoch: number) {
    if (!s.receiverManifest) throw new Error("Receiver manifest is unavailable");
    await advanceNonDataFiles(s, epoch);

    let cursor = 0;
    while (cursor < data.byteLength) {
        if (s.selectionEpoch !== epoch || s.transferAbort?.signal.aborted) return;
        if (s.receiverFileIndex >= s.receiverManifest.files.length) {
            throw new Error(
                `Received ${data.byteLength - cursor} plaintext bytes beyond the declared manifest`,
            );
        }

        const index = s.receiverFileIndex;
        const currentFile = s.receiverManifest.files[index];
        if (s.p2pSelectedFiles[index] === false || currentFile.size === 0) {
            // advanceNonDataFiles should have consumed these entries.
            throw new Error("Receiver file cursor is inconsistent with the selection");
        }

        if (!s.useZipFallback && !s.fileStreamWriter) {
            if (!s.receiverDirHandle) {
                throw new Error(`No output writer is available for "${currentFile.path}"`);
            }
            const writer = await openFileInDir(
                s.receiverDirHandle,
                currentFile.path,
                {
                    signal: s.transferAbort?.signal,
                    keepExistingData: s.receiverFileBytesWritten > 0,
                    seekOffset: s.receiverFileBytesWritten,
                },
            );
            if (s.selectionEpoch !== epoch || s.transferAbort?.signal.aborted) {
                if (typeof writer.abort === "function") await writer.abort();
                else await writer.close();
                return;
            }
            s.fileStreamWriter = writer;
        }

        const bytesLeft = currentFile.size - s.receiverFileBytesWritten;
        if (bytesLeft <= 0) throw new Error(`Invalid write offset for "${currentFile.path}"`);
        const take = Math.min(bytesLeft, data.byteLength - cursor);
        const chunk = data.subarray(cursor, cursor + take);

        if (s.streamingZip) {
            if (s.receiverFileBytesWritten === 0) await s.streamingZip.open(sanitizeRelativePath(currentFile.path));
            if (s.selectionEpoch !== epoch || s.transferAbort?.signal.aborted) return;
            await s.streamingZip.append(chunk);
        } else if (s.useZipFallback) appendFallbackChunk(s, index, chunk);
        else await s.fileStreamWriter!.write(chunk);
        if (s.selectionEpoch !== epoch || s.transferAbort?.signal.aborted) return;

        cursor += take;
        s.receiverFileBytesWritten += take;
        s.updateProgress(s.rawBytesTransferred + take);

        if (s.receiverFileBytesWritten === currentFile.size) {
            if (s.streamingZip) await s.streamingZip.closeEntry();
            else if (!s.useZipFallback && s.receiverManifest.files.length > 1) await closeCurrentWriter(s);
            if (s.selectionEpoch !== epoch || s.transferAbort?.signal.aborted) return;
            s.receiverFileBytesWritten = 0;
            s.receiverFileIndex++;
            if (s.receiverDirHandle) await reportProgress(s, epoch);
            if (s.selectionEpoch !== epoch || s.transferAbort?.signal.aborted) return;
            await advanceNonDataFiles(s, epoch);
        }
    }
}

/**
 * Join an existing P2P session as receiver.
 */
export function joinP2PSession(
    s: TransferState,
    roomId: string,
    pskHex: string,
    setupWebRTC: (roomId: string) => void,
) {
    if (!pskHex || pskHex.length !== 64 || !/^[0-9a-fA-F]+$/.test(pskHex)) {
        s.log("UI Error: Invalid PSK format.");
        return;
    }
    s.updateProgress(0, true);
    s.receiverInvitation = roomId.toLowerCase() + ":" + pskHex.toLowerCase();
    s.peerRole = "receiver";
    s.flowState = "HANDSHAKE";
    s.psk = new Uint8Array(
        pskHex.match(/.{1,2}/g)!.map((byte) => parseInt(byte, 16)),
    );

    try {
        setupWebRTC(roomId);
        s.log("UI: Joining P2P session...");
    } catch (error) {
        s.log(String(error));
        s.showToast(i18n.t('webrtcError'));
        s.flowState = "ERROR";
    }
}
