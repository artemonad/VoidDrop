import { i18n } from "$lib/i18n.svelte";
/**
 * Sender Engine — All sender-side transfer logic.
 *
 * Handles: file chunking with batching, S3 multipart upload, P2P send via WebRTC.
 */

import { env } from "$env/dynamic/public";
import { TauriFile } from "../tauriFs";
import { isTauri } from "$lib/isTauri";
import type { TransferState } from "./transferState.svelte";

const READ_AHEAD_BYTES = 512 * 1024;

async function readSource(file: File | TauriFile, start: number, end: number, signal?: AbortSignal) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancel: (() => void) | undefined;
    try {
        const stalled = new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("Timed out reading " + file.name)), 90_000);
            cancel = () => reject(signal?.reason);
            signal?.addEventListener("abort", cancel, { once: true });
        });
        const read = file instanceof TauriFile
            ? file.readRange(start, end, signal!)
            : file.slice(start, end).arrayBuffer();
        return await Promise.race([read, stalled]);
    } finally {
        clearTimeout(timer);
        if (cancel) signal?.removeEventListener("abort", cancel);
    }
}

export function translatePublicOrigin(
    origin: string,
    configuredOrigin = env.PUBLIC_APP_ORIGIN,
): string {
    if (configuredOrigin) {
        return configuredOrigin.replace(/\/$/, "");
    }

    if (isTauri() || origin.startsWith("tauri:")) return "https://voiddrop.ru";

    return origin.replace(/\/$/, "");
}

/**
 * Read the next chunk(s) from selected files, batch small files together,
 * and send to the crypto worker for encryption.
 */
export async function pushNextFileChunk(s: TransferState) {
    if (s.selectedFiles.length === 0 || s.flowState !== "STREAMING") return;
    if (s.senderReadingInProgress) return;
    const epoch = s.selectionEpoch;
    s.senderReadingInProgress = true;

    let isFinal = false;
    let readingPath = "";

    try {
        if (s.webrtc) {
            const targetLimit = s.rawBytesTransferred - (s.receiverWindowBytes ?? 16 * 1024 * 1024);
            if (s.receiverReportedProgress < targetLimit) {
                await s.waitForReceiverProgress(targetLimit);
            }
        }

        if (s.selectionEpoch !== epoch || s.flowState !== "STREAMING") return;

        // All files exhausted — don't read more
        if (s.currentFileIndex >= s.selectedFiles.length) {
            return;
        }

        // === BATCHING: accumulate data from multiple small files into one chunk ===
        const parts: Uint8Array[] = [];
        let batchSize = 0;

        while (s.currentFileIndex < s.selectedFiles.length && batchSize < s.CHUNK_SIZE) {
            if (s.p2pSelectedFiles && s.p2pSelectedFiles[s.currentFileIndex] === false) {
                s.currentFileIndex++;
                s.fileOffset = 0;
                continue;
            }

            const currentFile = s.selectedFiles[s.currentFileIndex].file;
            readingPath = s.selectedFiles[s.currentFileIndex].path;
            const remaining = s.CHUNK_SIZE - batchSize;
            const start = s.fileOffset;
            const end = Math.min(start + remaining, currentFile.size);
            if (!currentFile.size && currentFile instanceof TauriFile) {
                await readSource(currentFile, 0, 0, s.transferAbort.signal);
                if (s.selectionEpoch !== epoch || s.flowState !== "STREAMING") return;
            }
            if (end > start) {
                let cached = s.senderReadAhead;
                if (!cached || cached.file !== currentFile ||
                    start < cached.start || end > cached.start + cached.bytes.length) {
                    const extraFrames = Math.max(0, Math.floor((READ_AHEAD_BYTES - remaining) / s.CHUNK_SIZE));
                    const readEnd = Math.min(currentFile.size, start + remaining + extraFrames * s.CHUNK_SIZE);
                    const bytes = new Uint8Array(await readSource(currentFile, start, readEnd, s.transferAbort?.signal));
                    if (s.selectionEpoch !== epoch || s.flowState !== "STREAMING") return;
                    if (bytes.length !== readEnd - start) {
                        throw new Error(`Source file changed while reading ${currentFile.name}`);
                    }
                    cached = { file: currentFile, start, bytes };
                    s.senderReadAhead = cached;
                }
                parts.push(cached.bytes.subarray(start - cached.start, end - cached.start));
                if (end === cached.start + cached.bytes.length) s.senderReadAhead = undefined;
                batchSize += end - start;
            }

            const isLastChunkOfFile = end >= currentFile.size;
            const isLastFile = s.currentFileIndex === s.selectedFiles.length - 1;

            s.fileOffset = end;

            if (isLastChunkOfFile) {
                if (isLastFile) {
                    isFinal = true;
                    s.currentFileIndex++; // Push past end so allFilesRead triggers
                    break;
                }
                s.currentFileIndex++;
                s.fileOffset = 0;
                // Continue loop to batch more files into this chunk
            } else {
                break; // chunk buffer is full, stop batching
            }
        }

        if (s.currentFileIndex >= s.selectedFiles.length) {
            isFinal = true;
        }

        if (batchSize === 0 && !isFinal) return;

        // Merge parts into single buffer for encryption
        let chunk: Uint8Array;
        if (parts.length === 1) {
            chunk = parts[0];
        } else {
            chunk = new Uint8Array(batchSize);
            let off = 0;
            for (const p of parts) {
                chunk.set(p, off);
                off += p.length;
            }
        }

        readingPath = "";
        s.pendingWorkerChunks++;
        const transferBuffer =
            chunk.byteOffset === 0 &&
            chunk.byteLength === chunk.buffer.byteLength &&
            chunk.buffer instanceof ArrayBuffer
                ? chunk.buffer
                : (chunk.slice().buffer as ArrayBuffer);
        s.worker!.postMessage(
            {
                id: "enc",
                type: "ENCRYPT_CHUNK",
                payload: {
                    chunk: new Uint8Array(transferBuffer),
                    isFinal,
                    seq: s.encryptSequence++,
                    useFraming: !s.webrtc,
                },
            },
            [transferBuffer],
        );
    } catch (error) {
        if (s.selectionEpoch === epoch && s.flowState === "STREAMING") {
            if (error instanceof Error && error.message.startsWith("Timed out reading")) s.showToast(i18n.t('timeout', {name: error.message.slice("Timed out reading ".length)}));
            if (readingPath) s.sourceError = readingPath;
            s.log(`Transfer stopped: ${error instanceof Error ? error.message : String(error)}`);
            s.flowState = "ERROR";
        }
        return;
    } finally {
        if (s.selectionEpoch === epoch) s.senderReadingInProgress = false;
    }

    // === PIPELINING: immediately queue next chunk if below inflight limit ===
    if (!isFinal && s.pendingWorkerChunks < s.MAX_INFLIGHT) {
        pushNextFileChunk(s);
    }
}


/**
 * Create a new P2P session as sender.
 */
export function initWebRTC(s: TransferState, setupWebRTC: (roomId: string) => void) {
    s.updateProgress(0, true);
    s.currentFileIndex = 0;
    s.fileOffset = 0;
    s.pendingWorkerChunks = 0;

    // Generate PSK
    const arr = new Uint8Array(32);
    window.crypto.getRandomValues(arr);
    const pskHex = Array.from(arr)
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");

    const roomId = crypto.randomUUID();
    const origin = translatePublicOrigin(window.location.origin);

    s.psk = new Uint8Array(
        pskHex.match(/.{1,2}/g)!.map((byte) => parseInt(byte, 16)),
    );

    s.flowState = "HANDSHAKE";
    try {
        setupWebRTC(roomId);
        s.p2pLink = `${origin}/#${roomId}:${pskHex}`;
        s.log("UI: Connecting via Signaling Server...");
    } catch (error) {
        s.p2pLink = "";
        s.log(String(error));
        s.showToast(i18n.t('webrtcError'));
        s.flowState = "ERROR";
    }
}
