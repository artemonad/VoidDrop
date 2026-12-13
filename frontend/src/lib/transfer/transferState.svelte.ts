/**
 * Transfer State — Central reactive store for the VoidDrop transfer engine.
 *
 * All shared mutable state lives here. Engines (sender, receiver, crypto orchestrator)
 * receive a reference to this object and mutate it directly.
 *
 * Uses Svelte 5 runes ($state) — must be in a .svelte.ts file.
 */

import type { WebRTCConnection } from "$lib/network/webrtc";
import type { FileWithMeta } from "$lib/fileTree";
import type { ContainerManifest } from "$lib/network/manifest";
import type { TauriDirHandle } from "$lib/tauriFs";
import type { StreamingZip } from "./streamingZip";
import type { WorkerPool } from "../worker/workerPool";

export type FlowState = "IDLE" | "HANDSHAKE" | "MANIFEST" | "STREAMING" | "DONE" | "ERROR";
export type PeerRole = "sender" | "receiver" | null;

export interface ReceiverWriteItem {
    data: Uint8Array;
    isFinal: boolean;
}

export interface SimpleStreamWriter {
    write(chunk: Uint8Array): Promise<void>;
    close(): Promise<void>;
    abort?(): Promise<void>;
}

export class TransferState {
    // --- Core state ---
    worker = $state<Worker | WorkerPool | undefined>(undefined);
    isWorkerReady = $state(false);
    webrtc = $state<WebRTCConnection | undefined>(undefined);
    peerRole = $state<PeerRole>(null);

    #flowState = $state<FlowState>("IDLE");
    get flowState() { return this.#flowState; }
    set flowState(v: FlowState) {
        this.#flowState = v;
        if (v === "ERROR" || v === "DONE" || v === "IDLE") {
            this.committingOutput = false;
            clearInterval(this.savingTimer);
            this.savingTimer = undefined;
            clearTimeout(this.completionTimer);
            this.completionTimer = undefined;
            this.rejectAllWaiters(new Error(`Flow state changed to ${v}`));
            if (v === "ERROR") {
                this.transferAbort.abort();
                this.releaseConnection();
            }
            this.fallbackChunks = [];
            this.fallbackBundleFiles = [];
            this.receiverWriteQueue = [];
            clearTimeout(this.receiverWriteTimer);
            this.receiverWriteTimer = undefined;
            this.encryptQueue.clear();
            this.decryptQueue.clear();
            this.senderReadAhead = undefined;
            this.streamingZip = undefined;
            // Successful completion must close/flush before assigning DONE. On failure
            // or reset, abort transactional writers so partial data is never committed.
            if ((v === "ERROR" || v === "IDLE") && this.fileStreamWriter) {
                const writer = this.fileStreamWriter as any;
                this.fileStreamWriter = null;
                try {
                    const p = typeof writer.abort === "function"
                        ? writer.abort()
                        : writer.close();
                    if (p && typeof p.catch === 'function') {
                        p.catch((err: any) => console.warn("Async writer cleanup error on flowState change:", err));
                    }
                } catch (closeErr) {
                    console.warn("Sync writer cleanup error on flowState change:", closeErr);
                }
            }
        }
    }
    
    connectionType = $state<"local" | "p2p" | "relay" | "unknown">("unknown");
    relayTransport = $state("");

    // --- File selection ---
    selectedFiles = $state<FileWithMeta[]>([]);
    totalSelectionSize = $state(0);
    isScanningFiles = $state(false);
    /** Invalidates async file scans when the selection/session is reset. */
    selectionEpoch = 0;
    transferAbort = new AbortController();
    completionTimer: ReturnType<typeof setTimeout> | undefined;
    senderFinalSent = $state(false);
    sourceError = $state("");
    receiverSavedCount = $state(0);
    workerFailed = $state(false);
    retryWorker?: () => void;
    browserDownloadRequested = $state(false);
    receiverFinalizing = false;
    savingTimer?: ReturnType<typeof setInterval>;
    streamingZip?: StreamingZip;

    // --- Transfer progress ---
    #bytesTransferred = $state(0);
    get bytesTransferred() { return this.#bytesTransferred; }
    set bytesTransferred(v: number) {
        this.#bytesTransferred = v;
        this.rawBytesTransferred = v;
    }
    rawBytesTransferred = 0;

    lastProgressUpdate = 0;

    #receiverReportedProgress = $state(0);
    receiverWindowBytes = 16 * 1024 * 1024;
    private progressSampleTime = 0;
    private progressSampleBytes = 0;
    get receiverReportedProgress() { return this.#receiverReportedProgress; }
    set receiverReportedProgress(v: number) {
        if (v > this.#receiverReportedProgress) this.noteReceiverActivity();
        this.#receiverReportedProgress = v;
        this.resolveProgressWaiters(v);
    }

    recordReceiverProgress(bytes: number) {
        this.receiverReportedProgress = bytes;
        const now = performance.now();
        if (this.progressSampleTime && now - this.progressSampleTime < 500) return;
        if (this.progressSampleTime && this.pingMs > 0) {
            const bytesPerMs = Math.max(0, bytes - this.progressSampleBytes) / (now - this.progressSampleTime);
            this.receiverWindowBytes = Math.min(32 * 1024 * 1024, Math.max(
                16 * 1024 * 1024, Math.round(2 * bytesPerMs * this.pingMs),
            ));
        }
        this.progressSampleTime = now;
        this.progressSampleBytes = bytes;
    }

    useZipFallback = $state(false);
    receiverSaveLocationName = $state("");

    private progressWaiters: { target: number; refresh: () => void; resolve: () => void; reject: (err: Error) => void }[] = [];

    noteReceiverActivity() {
        for (const waiter of this.progressWaiters) waiter.refresh();
    }

    rejectAllWaiters(err: Error) {
        for (const w of this.progressWaiters) {
            w.reject(err);
        }
        this.progressWaiters = [];
    }

    resolveProgressWaiters(currentProgress: number) {
        this.progressWaiters = this.progressWaiters.filter(w => {
            if (currentProgress >= w.target) {
                w.resolve();
                return false;
            }
            return true;
        });
    }

    waitForReceiverProgress(target: number): Promise<void> {
        if (this.flowState === "ERROR") {
            return Promise.reject(new Error("Transfer in ERROR state"));
        }
        if (this.receiverReportedProgress >= target) {
            return Promise.resolve();
        }
        return new Promise<void>((resolve, reject) => {
            let timeoutId: ReturnType<typeof setTimeout>;
            const expire = () => {
                this.progressWaiters = this.progressWaiters.filter(w => w.resolve !== wrappedResolve);
                this.flowState = "ERROR";
                reject(new Error("Receiver progress timeout (deadlock prevention)"));
            };
            const refresh = () => {
                clearTimeout(timeoutId);
                timeoutId = setTimeout(expire, 90_000);
            };

            const wrappedResolve = () => {
                clearTimeout(timeoutId);
                resolve();
            };
            const wrappedReject = (err: Error) => {
                clearTimeout(timeoutId);
                reject(err);
            };

            refresh();
            this.progressWaiters.push({ target, refresh, resolve: wrappedResolve, reject: wrappedReject });
        });
    }

    updateProgress(bytes: number, force = false) {
        this.rawBytesTransferred = bytes;
        const now = performance.now();
        if (force || now - this.lastProgressUpdate >= 100) { // Limit reactive updates to 10Hz (every 100ms)
            this.bytesTransferred = bytes;
            this.lastProgressUpdate = now;
            return true;
        }
        return false;
    }

    // --- Crypto ---
    psk = $state<Uint8Array>(new Uint8Array(0));
    
    // --- Analytics & Auto-Resume & Adaptive Chunks ---
    pingMs = $state<number>(-1);

    reconnectAttempts = $state<number>(0);
    isReconnecting = $state<boolean>(false);

    // --- Sender state ---
    fileOffset = 0;
    currentFileIndex = 0;
    pendingWorkerChunks = 0;
    senderReadingInProgress = false;
    senderReadAhead: { file: File; start: number; bytes: Uint8Array } | undefined;
    encryptSequence = 0;
    nextExpectedEncryptSeq = 0;
    encryptQueue = new Map<number, { payload: Uint8Array; isFinal: boolean }>();
    decryptQueue = new Map<number, { payload: Uint8Array; isFinal: boolean }>();
    decryptSeqCounter = 0;
    activeStreamHeader = null as Uint8Array | null;

    // --- P2P link ---
    p2pLink = $state("");

    // --- Receiver state ---
    nextExpectedDecryptSeq = 0;
    receiverManifest = $state<ContainerManifest | null>(null);
    receiverFileTotalSize = $state(0);
    receiverSelectedCount = 0;
    receiverFileIndex = $state(0);
    receiverFileBytesWritten = $state(0);
    receiverDirHandle = $state<FileSystemDirectoryHandle | TauriDirHandle | null>(null);
    fileStreamWriter = $state<WritableStreamDefaultWriter | SimpleStreamWriter | null>(null);
    p2pSelectedFiles = $state<boolean[]>([]);
    receiverInvitation = "";
    committingOutput = $state(false);
    receiverStartingDownload = $state(false);
    fallbackBundleFiles: { path: string; chunks: Uint8Array[] }[] = [];
    fallbackChunks: Uint8Array[] = [];

    lastProgressSent = 0;
    lastReportAt = 0;

    // --- Receiver write queue (decouples decryption from file I/O) ---
    receiverWriteQueue: ReceiverWriteItem[] = [];
    receiverWriteInProgress = false;
    receiverWriteTimer: ReturnType<typeof setTimeout> | undefined;

    // --- UI state ---
    connectionLogs = $state<string[]>([]);
    searchQuery = $state("");
    sortMode = $state("name_asc");
    viewMode = $state<"list" | "tree">("list");
    treeOpenState = $state(new Set<string>());
    currentPage = $state(0);
    pasteLinkInput = $state("");
    fileInput = $state<HTMLInputElement | undefined>(undefined);
    folderInput = $state<HTMLInputElement | undefined>(undefined);
    toastMessage = $state("");
    toastTimer: ReturnType<typeof setTimeout> | null = null;
    connectionStatsInterval: ReturnType<typeof setInterval> | null = null;
    heartbeatInterval: ReturnType<typeof setInterval> | null = null;

    // --- Constants ---
    // 32 KiB protocol frame minus one encrypted tag byte and the 16-byte
    // XChaCha20-Poly1305 authenticator. The resulting ciphertext is <= 32 KiB.
    CHUNK_SIZE = $state(32 * 1024 - 17);
    readonly MAX_INFLIGHT = 32;        // Maximum concurrent encrypt operations to saturate connection

    // --- Utility functions ---
    log(msg: string) {
        this.connectionLogs = [...this.connectionLogs.slice(-199), `[${new Date().toLocaleTimeString()}] ${msg}`];
    }

    showToast(msg: string) {
        this.toastMessage = msg;
        if (this.toastTimer) clearTimeout(this.toastTimer);
        this.toastTimer = setTimeout(() => { this.toastMessage = ""; }, 3000);
    }
    
    releaseConnection() {
        clearTimeout(this.completionTimer);
        clearInterval(this.connectionStatsInterval ?? undefined);
        clearInterval(this.heartbeatInterval ?? undefined);
        this.completionTimer = undefined;
        this.connectionStatsInterval = null;
        this.heartbeatInterval = null;
        const connection = this.webrtc;
        this.webrtc = undefined;
        connection?.close();
    }

    resetToHome() {
        if (this.committingOutput) return;
        this.receiverInvitation = "";
        this.browserDownloadRequested = false;
        this.transferAbort.abort();
        this.transferAbort = new AbortController();
        this.CHUNK_SIZE = 32 * 1024 - 17;
        this.senderFinalSent = false;
        this.sourceError = "";
        this.receiverSavedCount = 0;
        this.receiverFinalizing = false;
        // Reject first so every waiter gets a chance to clear its timeout. Clearing the
        // array before rejecting left live 90-second timers that could poison a new session.
        this.rejectAllWaiters(new Error("Transfer reset to home"));
        this.selectionEpoch++;
        this.receiverStartingDownload = false;
        try {
            this.worker?.postMessage({ type: "CLEANUP_SESSION" });
        } catch (error) {
            console.warn("Could not clean up the crypto worker session:", error);
        }
        this.releaseConnection();
        const dirHandle = this.receiverDirHandle as any;
        if (dirHandle && dirHandle._dirCache) {
            try {
                dirHandle._dirCache.clear();
                delete dirHandle._dirCache;
            } catch {}
        }
        this.receiverDirHandle = null;
        // A receiver can temporarily open an invitation over an unsent draft.
        const restoreDraft = this.peerRole === "receiver" && this.selectedFiles.length > 0;
        if (!restoreDraft) {
            this.selectedFiles = [];
            this.totalSelectionSize = 0;
        }
        this.bytesTransferred = 0;
        this.receiverReportedProgress = 0;
        this.receiverWindowBytes = 16 * 1024 * 1024;
        this.progressSampleTime = 0;
        this.progressSampleBytes = 0;
        this.useZipFallback = false;
        this.receiverSaveLocationName = "";
        this.peerRole = restoreDraft ? "sender" : null;
        this.flowState = "IDLE";
        this.connectionType = "unknown";
        this.relayTransport = "";
        this.p2pLink = "";
        this.pendingWorkerChunks = 0;
        this.currentFileIndex = 0;
        this.fileOffset = 0;
        this.encryptSequence = 0;
        this.nextExpectedEncryptSeq = 0;
        this.nextExpectedDecryptSeq = 0;
        this.decryptSeqCounter = 0;
        this.activeStreamHeader = null;
        this.senderReadingInProgress = false;
        this.receiverWriteInProgress = false;
        this.currentPage = 0;
        this.searchQuery = "";
        this.connectionLogs = [];
        this.pingMs = -1;

        this.reconnectAttempts = 0;
        this.isReconnecting = false;

        this.psk = new Uint8Array(0);
        this.p2pSelectedFiles = [];
        this.isScanningFiles = false;
        this.receiverManifest = null;
        this.receiverFileTotalSize = 0;
        this.receiverSelectedCount = 0;
        this.receiverFileIndex = 0;
        this.receiverFileBytesWritten = 0;

        this.lastProgressSent = 0;
        this.lastReportAt = 0;
        this.pasteLinkInput = "";
        this.treeOpenState.clear();
        history.replaceState(history.state, "", window.location.pathname + (window.location.search || ""));
    }
}

export function createTransferState(): TransferState {
    return new TransferState();
}
