import { i18n } from "$lib/i18n.svelte";
/**
 * Crypto Orchestrator — Worker message handler and WebRTC frame setup.
 *
 * This is the central coordination layer between the crypto worker,
 * WebRTC connection, and the sender/receiver engines.
 */

import { encode, decode } from "cbor-x";
import type { CryptoWorkerMessage } from "$lib/worker/types";
import { WebRTCConnection } from "$lib/network/webrtc";
import { parseContainerHeader, containerFrameLimit } from "./containerHeader";
import { buildManifest, MAX_MANIFEST_BYTES } from "$lib/fileTree";
import type { TransferState } from "./transferState.svelte";
import { pushNextFileChunk } from "./senderEngine";
import { scheduleReceiverWrite, joinP2PSession } from "./receiverEngine";
import { WorkerPool } from "$lib/worker/workerPool";
import { parseP2PLink } from "./p2pLink";
import { validateManifest } from "./manifestValidation";

/**
 * Initialize the crypto worker and set up the message handler.
 * Returns a cleanup function to terminate the worker and close WebRTC.
 */
export function initCryptoOrchestrator(
    s: TransferState,
    apiBase: string,
): () => void {
    const poolSize = Math.max(1, Math.min(4, navigator.hardwareConcurrency || 4));
    let worker: WorkerPool;
    let workerRestarts = 0;
    function startWorkerPool() {
        s.workerFailed = false;
        let currentPool: WorkerPool;
        try {
            currentPool = new WorkerPool(poolSize);
        } catch (error) {
            s.isWorkerReady = false;
            s.workerFailed = true;
            s.log(String(error));
            return;
        }
        worker = currentPool;
        s.worker = currentPool;
        let workerMessageQueue = Promise.resolve();
        currentPool.onmessage = (e: MessageEvent<CryptoWorkerMessage>) => {
            const epoch = s.selectionEpoch;
            workerMessageQueue = workerMessageQueue.then(async () => {
                if (currentPool !== worker || (s.selectionEpoch !== epoch && e.data.type !== "WASM_LOADED")) return;
                if (e.data.type === "ERROR" && e.data.fatal) {
                    s.isWorkerReady = false;
                    s.log(String(e.data.payload));
                    if (s.flowState !== "IDLE" && s.flowState !== "DONE") s.flowState = "ERROR";
                    if (workerRestarts++ < 1) startWorkerPool();
                    else s.workerFailed = true;
                    return;
                }
                const { type, payload } = e.data;
                if ((s.flowState === "ERROR" || s.flowState === "DONE") && type !== "WASM_LOADED") return;

                switch (type) {
                    case "WASM_LOADED":
                        s.isWorkerReady = true;

                        joinFromFragment();
                        break;
                    case "RESULT_PQC_KEY":
                        s.webrtc?.sendFrame(0x01, encode(payload));
                        s.log("Sent Hybrid KEM Public Key");
                        break;
                    case "RESULT_PQC_CIPHERTEXT":
                        s.webrtc?.sendFrame(0x02, encode(payload));
                        const maxFrame = Math.min(32768, s.webrtc!.getDataChannelMaxMessageSize(32768));
                        if (maxFrame <= 17) throw new Error("Data channel cannot carry encrypted blocks");
                        s.CHUNK_SIZE = maxFrame - 17;
                        s.flowState = "MANIFEST";
                        s.log("Handshake complete. Preparing the file list.");

                        worker.postMessage({
                            id: "init",
                            type: "INIT_ENCRYPT_STREAM",
                            payload: {
                                psk: s.psk,
                                frameLimit: maxFrame,
                                manifest: buildManifest(
                                    s.selectedFiles,
                                    s.totalSelectionSize,
                                ),
                            },
                        });
                        break;
                    case "RESULT_PQC_STATUS":
                        s.flowState = "HANDSHAKE";
                        s.log("Handshake Secure (Receiver). Waiting for manifest...");
                        break;
                    case "RESULT_ENCRYPT_MANIFEST": {
                        const { header, manifestCiphertext, streamHeader, segBytes, mkBytes } = payload;

                        // Share derived keys with other workers in the pool
                        worker.postMessage({
                            id: "set_keys",
                            type: "SET_SESSION_KEYS",
                            payload: {
                                segBytes,
                                mkBytes,
                                streamHeader,
                                isEncrypt: true
                            }
                        });

                        const totalSize = header.length + manifestCiphertext.length + streamHeader.length;
                        const chunkedBuffer = new Uint8Array(4 + totalSize);
                        new DataView(chunkedBuffer.buffer).setUint32(0, totalSize, true);
                        chunkedBuffer.set(header, 4);
                        chunkedBuffer.set(manifestCiphertext, 4 + header.length);
                        chunkedBuffer.set(streamHeader, 4 + header.length + manifestCiphertext.length);
                        const CHUNK_LIMIT = s.CHUNK_SIZE + 16; // sendFrame adds the type byte.

                        s.log(`Sending cryptographic manifest in chunks (${totalSize} bytes)...`);
                        for (let offset = 0; offset < chunkedBuffer.length; offset += CHUNK_LIMIT) {
                            const chunk = chunkedBuffer.subarray(offset, offset + CHUNK_LIMIT);
                            s.webrtc?.sendFrame(0x09, chunk);
                        }

                        s.log(`Manifest sent. Waiting for receiver to select destination...`);
                        s.fileOffset = 0;
                        // DO NOT call pushNextFileChunk() here — wait for 0x05 RECEIVER_READY
                        break;
                    }
                    case "RESULT_DECRYPT_MANIFEST": {
                        const { segBytes, mkBytes } = payload;
                        const manifest = validateManifest(payload?.manifest);
                        s.receiverManifest = manifest;
                        s.receiverFileTotalSize = manifest.totalSize;
                        s.receiverFileIndex = 0;
                        s.receiverFileBytesWritten = 0;
                        s.p2pSelectedFiles = new Array(manifest.files.length).fill(true);

                        // Share derived keys with other workers in the pool
                        worker.postMessage({
                            id: "set_keys",
                            type: "SET_SESSION_KEYS",
                            payload: {
                                segBytes,
                                mkBytes,
                                streamHeader: s.activeStreamHeader,
                                isEncrypt: false
                            }
                        });

                        const isBundle =
                            manifest.type === "bundle" && manifest.files.length > 1;
                        s.log(
                            `Manifest Unlocked: ${isBundle ? `Bundle (${manifest.files.length} files)` : manifest.files[0].path} — ${(manifest.totalSize / 1024 / 1024).toFixed(2)} MB`,
                        );
                        s.flowState = "MANIFEST";
                        break;
                    }
                    case "RESULT_STREAM_DONE":
                        s.log("Cryptographic integrity verified: TAG_FINAL validated successfully.");
                        break;
                    case "RESULT_CHUNK": {
                        if (s.peerRole === "sender") {
                            const seq = e.data.seq ?? 0;
                            s.encryptQueue.set(seq, { payload, isFinal: !!e.data.isFinal });

                            while (s.encryptQueue.has(s.nextExpectedEncryptSeq)) {
                                const sequence = s.nextExpectedEncryptSeq;
                                const item = s.encryptQueue.get(sequence)!;
                                const connection = s.webrtc;
                                if (!connection) throw new Error("WebRTC transport is unavailable");
                                if (connection.getBufferedAmount() >= 4 * 1024 * 1024) {
                                    await connection.waitForBufferDrain(2 * 1024 * 1024);
                                }
                                if (s.webrtc !== connection || s.encryptQueue.get(sequence) !== item || s.flowState !== "STREAMING") return;

                                // Only retire the chunk after RTCDataChannel.send()
                                // succeeds. A disconnect must leave it recoverable.
                                connection.sendData(item.payload);
                                s.encryptQueue.delete(sequence);
                                s.nextExpectedEncryptSeq++;
                                s.pendingWorkerChunks--;
                                // WebRTC ciphertext has a tag byte and a 16-byte authenticator.
                                s.updateProgress(s.rawBytesTransferred + item.payload.length - 17);

                                const allFilesRead = s.currentFileIndex >= s.selectedFiles.length;
                                const isAbsolutelyFinal = allFilesRead && s.pendingWorkerChunks === 0 && item.isFinal;
                                if (isAbsolutelyFinal) {
                                    s.senderFinalSent = true;
                                    awaitReceiverCompletion(s);
                                    s.log("Data queued. Waiting for receiver to confirm...");
                                } else {
                                    // Pipeline: push more chunks if below inflight limit
                                    if (s.pendingWorkerChunks < s.MAX_INFLIGHT) {
                                        pushNextFileChunk(s);
                                    }
                                }
                            }
                        } else if (s.peerRole === "receiver") {
                            const seq = e.data.seq ?? 0;
                            s.decryptQueue.set(seq, { payload, isFinal: !!e.data.isFinal });

                            while (s.decryptQueue.has(s.nextExpectedDecryptSeq)) {
                                const item = s.decryptQueue.get(s.nextExpectedDecryptSeq)!;
                                s.decryptQueue.delete(s.nextExpectedDecryptSeq);
                                s.nextExpectedDecryptSeq++;

                                // Buffer decrypted chunk for async write — don't block decryption pipeline
                                if (item.isFinal) s.receiverFinalizing = true;
                                s.receiverWriteQueue.push({ data: item.payload, isFinal: item.isFinal });
                                scheduleReceiverWrite(s, item.isFinal);
                                if (item.isFinal) {
                                    worker.postMessage({ id: "done", type: "STREAM_DONE" });
                                }
                            }
                        }
                        break;
                    }
                    case "ERROR":
                        s.log(`Critical worker encryption error: ${payload}`);
                        if (s.flowState === "IDLE") s.showToast(i18n.t('workerError'));
                        else s.flowState = "ERROR";
                        break;
                }
            }).catch(err => {
                if (s.selectionEpoch !== epoch) return;
                console.error("Worker message processing error:", err);
                s.log(`Transfer pipeline error: ${err instanceof Error ? err.message : String(err)}`);
                if (s.flowState !== "DONE") s.flowState = "ERROR";
            });
        };
    }
    const joinFromFragment = () => {
        if (!s.isWorkerReady) return;
        const hash = window.location.hash;
        const link = parseP2PLink(hash);
        if (s.flowState !== "IDLE") {
            const current = s.receiverInvitation;
            if (link?.hashContent === current || (!hash && !current)) return;
            const active = s.flowState === "STREAMING" || s.receiverStartingDownload ||
                (s.peerRole === "sender" && s.flowState !== "DONE" && s.flowState !== "ERROR");
            if (s.committingOutput || (hash && !link) ||
                (active && !window.confirm(i18n.t('leave')))) {
                history.replaceState(history.state, "", window.location.pathname + window.location.search +
                    (current ? "#" + current : ""));
                if (hash && !link) s.showToast(i18n.t('invalid'));
                if (s.committingOutput) s.showToast(i18n.t('waitSave'));
                return;
            }
            s.resetToHome();
            if (link) history.replaceState(history.state, "", "#" + link.hashContent);
        }
        if (!hash) return;
        if (!link) return s.showToast(i18n.t('invalid'));
        s.log("Auto-joining P2P session as receiver...");
        joinP2PSession(s, link.roomId, link.pskHex, (roomId) => setupWebRTC(s, roomId, apiBase));
    };
    s.retryWorker = () => {
        if (!s.workerFailed || s.flowState !== "IDLE") return;
        workerRestarts = 0;
        startWorkerPool();
    };
    window.addEventListener("hashchange", joinFromFragment);
    startWorkerPool();

    // Return cleanup function
    return () => {
        window.removeEventListener("hashchange", joinFromFragment);
        s.selectionEpoch++;
        s.transferAbort.abort();
        s.flowState = "IDLE";
        s.releaseConnection();
        try {
            worker.postMessage({ type: "CLEANUP_SESSION" });
        } catch {}
        s.retryWorker = undefined;
        worker?.terminate();
    };
}

/**
 * Set up WebRTC connection and frame handlers.
 */
export function setupWebRTC(s: TransferState, roomId: string, apiBase: string) {
    const connection = new WebRTCConnection(roomId, s.psk, undefined, apiBase, s.peerRole ?? undefined);
    s.webrtc = connection;
    connection.onLog = (msg) => {
        if (s.webrtc === connection) s.log(msg);
    };

    if (s.connectionStatsInterval) {
        clearInterval(s.connectionStatsInterval);
    }

    s.connectionStatsInterval = setInterval(async () => {
        if (!s.webrtc) {
            if (s.connectionStatsInterval) {
                clearInterval(s.connectionStatsInterval);
                s.connectionStatsInterval = null;
            }
            s.connectionType = "unknown";
            return;
        }
        try {
            const active = s.webrtc;
            const type = await active.getConnectionType();
            if (s.webrtc !== active) return;
            s.connectionType = type;
            s.relayTransport = type === "relay" ? active.relayTransport : "";
        } catch {}
    }, 5000);

    // Accumulator variables for chunked manifest reception
    let manifestAccumulator: Uint8Array | null = null;
    let manifestAccumulatorOffset = 0;
    let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
    let senderStarted = false;
    let handshakeTimeout: ReturnType<typeof setTimeout> | undefined;
    const startHandshakeTimeout = () => setTimeout(() => {
        if (s.webrtc !== connection || s.flowState !== "HANDSHAKE") return;
        const message = s.peerRole === "sender"
            ? i18n.t('receiverLeft')
            : i18n.t('senderLeft');
        s.log(message);
        s.showToast(message);
        s.flowState = "ERROR";
    }, 60_000);
    if (s.peerRole === "receiver") handshakeTimeout = startHandshakeTimeout();
    s.transferAbort.signal.addEventListener("abort", () => {
        clearTimeout(handshakeTimeout);
        clearTimeout(recoveryTimer);
    }, { once: true });
    connection.onStateChange = (state) => {
        if (state === "PeerConnection: closed" || state === "DataChannel: CLOSED") clearTimeout(handshakeTimeout);
        if (s.webrtc !== connection) return;
        if (s.flowState === "DONE" && (state === "PeerConnection: closed" || state === "DataChannel: CLOSED")) {
            s.releaseConnection();
            return;
        }
        if (state === "WebSocket: FAILED" && s.flowState === "HANDSHAKE" && !connection.isControlChannelOpen()) {
            clearTimeout(handshakeTimeout);
            s.log("Could not connect to the signaling server. Try opening the link again.");
            s.showToast(i18n.t('signalError'));
            s.flowState = "ERROR";
            return;
        }
        if (state === "Peer selected" && s.peerRole === "sender" && !handshakeTimeout) {
            handshakeTimeout = startHandshakeTimeout();
        }
        s.log(`WebRTC: ${state}`);

        if (state === "PeerConnection: disconnected" || state === "PeerConnection: failed") {
            if ((s.flowState === "STREAMING" || s.flowState === "MANIFEST") && !s.isReconnecting && !s.receiverFinalizing) {
                s.isReconnecting = true;
                s.reconnectAttempts++;
                recoveryTimer = setTimeout(() => {
                    if (s.webrtc === connection && (s.flowState === "STREAMING" || s.flowState === "MANIFEST") && s.isReconnecting && !s.receiverFinalizing) {
                        s.log("Could not recover the WebRTC path. Start a new transfer to retry.");
                        s.flowState = "ERROR";
                    }
                }, 45_000);
            }
            return;
        }

        if (state === "PeerConnection: connected") {
            clearTimeout(recoveryTimer);
            if (s.isReconnecting) {
                // ICE can recover while the reliable SCTP association remains open.
                // Preserve both sequence counters and let SCTP deliver queued frames.
                s.isReconnecting = false;
                s.log("WebRTC path recovered. Continuing the transfer.");
            }
            return;
        }

        if (state === "DataChannel: CLOSED" || state === "PeerConnection: closed") {
            clearTimeout(recoveryTimer);
            if (!s.receiverFinalizing && (s.flowState === "STREAMING" || s.flowState === "HANDSHAKE" || s.flowState === "MANIFEST")) {
                s.log("The data channel closed. Start a new transfer to retry.");
                s.flowState = "ERROR";
            }
            return;
        }

        if (state === "DataChannel: OPEN" && s.peerRole === "receiver") {
            s.flowState = "HANDSHAKE";
            s.log("Initiating Receiver Handshake...");
            s.worker!.postMessage({ id: "hs1", type: "HANDSHAKE_PQC_GENERATE" });
        }
    };
    function decryptManifest(container: Uint8Array) {
        const manifestLen = parseContainerHeader(container, 0);
        s.CHUNK_SIZE = containerFrameLimit(container) - 17;
        if (manifestLen > MAX_MANIFEST_BYTES + 64 || container.length !== 26 + manifestLen + 24) {
            throw new Error("Invalid encrypted manifest size");
        }
        const header = container.slice(0, 26);
        const manifestCiphertext = container.slice(26, 26 + manifestLen);
        const streamHeader = container.slice(26 + manifestLen);
        s.activeStreamHeader = streamHeader;
        s.worker!.postMessage({ id: "init_dec", type: "DECRYPT_MANIFEST", payload: { header, manifestCiphertext, streamHeader } });
    }
    connection.onFrame = (type, data) => {
        try { handleFrame(type, data); }
        catch (error) {
            s.log(String(error));
            if (!s.receiverFinalizing && s.flowState !== "DONE") s.flowState = "ERROR";
        }
    };
    function handleFrame(type: number, data: Uint8Array) {
        if (s.webrtc !== connection || s.flowState === "ERROR" || s.flowState === "IDLE" || s.flowState === "DONE") return;
        if (type === 0x01 && s.peerRole === "sender") {
            s.log("Received Receiver's PK. Encapsulating...");
            s.worker!.postMessage({
                id: "hs2",
                type: "HANDSHAKE_PQC_ENCAPSULATE",
                payload: { psk: s.psk, publicKey: decode(data) },
            });
        } else if (type === 0x02 && s.peerRole === "receiver") {
            s.log("Received Sender's CT. Decapsulating...");
            s.worker!.postMessage({
                id: "hs3",
                type: "HANDSHAKE_PQC_DECAPSULATE",
                payload: { psk: s.psk, ciphertext: decode(data) },
            });
        } else if (type === 0x03 && s.peerRole === "receiver") {
            decryptManifest(data);
        } else if (type === 0x09 && s.peerRole === "receiver") {
            if (!manifestAccumulator) {
                if (data.length < 4) throw new Error("Invalid incoming manifest size");
                const size = new DataView(data.buffer, data.byteOffset, 4).getUint32(0, true);
                if (size === 0 || size > MAX_MANIFEST_BYTES + 114) {
                    throw new Error("Invalid incoming manifest size");
                }
                manifestAccumulator = new Uint8Array(size);
                manifestAccumulatorOffset = 0;
                s.log(`Receiving chunked manifest (${size} bytes)...`);
                data = data.subarray(4);
            }
            if (manifestAccumulatorOffset + data.length > manifestAccumulator.length) {
                throw new Error("Manifest chunk exceeded expected size limit");
            }
            manifestAccumulator.set(data, manifestAccumulatorOffset);
            manifestAccumulatorOffset += data.length;
            if (manifestAccumulatorOffset === manifestAccumulator.length) {
                decryptManifest(manifestAccumulator);
                manifestAccumulator = null;
            }
        } else if (type === 0x04 && s.peerRole === "receiver") {
            if (s.flowState !== "STREAMING" || data.length < 17 || data.length > s.CHUNK_SIZE + 17) {
                throw new Error("Unexpected data frame or invalid encrypted size");
            }
            s.worker!.postMessage(
                {
                    id: "dec",
                    type: "DECRYPT_CHUNK",
                    payload: {
                        chunk: data,
                        isFinal: false,
                        seq: s.decryptSeqCounter++,
                        useFraming: !s.webrtc
                    },
                },
                [data.buffer],
            );
        } else if (type === 0x05 && s.peerRole === "sender") {
            if (senderStarted) return;
            let selectedMask: unknown;
            try {
                selectedMask = decode(data);
            } catch {
                return;
            }
            if (!Array.isArray(selectedMask) || selectedMask.length !== s.selectedFiles.length ||
                selectedMask.some((selected) => typeof selected !== "boolean") ||
                !selectedMask.some(Boolean)) return;

            if (s.flowState !== "MANIFEST") return;
            senderStarted = true;
            s.flowState = "STREAMING";
            s.p2pSelectedFiles = selectedMask;
            s.totalSelectionSize = s.selectedFiles.reduce((sum, file, index) =>
                sum + (selectedMask[index] ? file.file.size : 0), 0);
            s.log(`Receiver selected ${selectedMask.filter(Boolean).length} / ${s.selectedFiles.length} files.`);
            startHeartbeat(s);
            pushNextFileChunk(s);
        } else if (type === 0x06 && s.peerRole === "receiver") {
            // Legacy: no-op. Stream end is now detected via TAG_FINAL in RESULT_CHUNK.
        } else if (type === 0x07 && s.peerRole === "sender" && s.flowState === "STREAMING" && s.senderFinalSent && data.length === 1 && (data[0] === 1 || data[0] === 2)) {
            s.browserDownloadRequested = data[0] === 2;
            s.log(s.browserDownloadRequested ? "Receiver verified the data and requested a browser download." : "P2P Transfer verified by receiver!");
            s.flowState = "DONE";
            s.releaseConnection();
        } else if (type === 0x0B && s.peerRole === "sender" && s.flowState === "STREAMING" && data.length === 0) {
            if (s.senderFinalSent) awaitReceiverCompletion(s);
            else s.noteReceiverActivity(); // A batch of empty files advanced without adding bytes.
        } else if (type === 0x08 && s.peerRole === "sender") {
            // Receiver reports exact progress (written bytes)
            if (data.byteLength !== 8) return;
            const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
            const progress = Number(view.getBigUint64(0, true));
            if (!Number.isSafeInteger(progress) || progress < s.receiverReportedProgress || progress > s.rawBytesTransferred) return;
            if (s.senderFinalSent && progress > s.receiverReportedProgress) awaitReceiverCompletion(s);
            s.recordReceiverProgress(progress);
        } else if (type === 0x0A) {
            if (data.byteLength !== 8) return;
            if (s.peerRole === "receiver") {
                // Echo pong immediately
                s.webrtc?.sendFrame(0x0A, data);
            } else if (s.peerRole === "sender") {
                // Process pong and compute RTT
                const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
                const sentTime = view.getFloat64(0, true);
                const rtt = performance.now() - sentTime;
                if (Number.isFinite(rtt) && rtt >= 0 && rtt <= 60_000) s.pingMs = rtt;

            }
        }
    }
}

function awaitReceiverCompletion(s: TransferState) {
    clearTimeout(s.completionTimer);
    s.completionTimer = setTimeout(() => {
        if (s.flowState !== "STREAMING") return;
        s.log("The receiver did not confirm the transfer before the deadline.");
        s.showToast(i18n.t('noConfirmation'));
        s.flowState = "ERROR";
    }, 120_000);
}

function startHeartbeat(s: TransferState) {
    if (s.heartbeatInterval) return;

    s.heartbeatInterval = setInterval(() => {
        if (s.flowState !== "STREAMING" || !s.webrtc) {
            if (s.heartbeatInterval) {
                clearInterval(s.heartbeatInterval);
                s.heartbeatInterval = null;
            }
            return;
        }

        if (s.isReconnecting) return;
        const pingBuf = new Uint8Array(8);
        const view = new DataView(pingBuf.buffer);
        view.setFloat64(0, performance.now(), true);
        try {
            s.webrtc.sendFrame(0x0A, pingBuf);
        } catch {
            // State-change callbacks own disconnect and recovery handling.
        }
    }, 1000);
}
