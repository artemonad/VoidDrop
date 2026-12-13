import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { initCryptoOrchestrator } from "./cryptoOrchestrator";
import { TransferState } from "./transferState.svelte";

vi.mock("../worker/workerPool", () => ({
    WorkerPool: class {
        postMessage = vi.fn();
        terminate = vi.fn();
    },
}));

let s: TransferState;
let cleanup: () => void;
const sendData = vi.fn();
const sendFrame = vi.fn();

beforeEach(() => {
    vi.stubGlobal("window", new EventTarget());
    vi.stubGlobal("navigator", { hardwareConcurrency: 2 });
    s = new TransferState();
    cleanup = initCryptoOrchestrator(s, "http://localhost");
    s.webrtc = {
        sendData, sendFrame, getBufferedAmount: () => 0,
        getDataChannelMaxMessageSize: () => 16384,
        close: vi.fn(),
    } as unknown as typeof s.webrtc;
    s.flowState = "STREAMING";
});

afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
});

function emit(data: object) {
    const worker = s.worker as Worker;
    worker.onmessage!(new MessageEvent("message", { data }));
}

function block(seq: number, isFinal = false) {
    const length = s.peerRole === "sender" ? 18 : 1;
    emit({ type: "RESULT_CHUNK", seq, isFinal, payload: new Uint8Array(length).fill(seq) });
}

it("sends worker output in order and waits for the real final block", async () => {
    s.peerRole = "sender";
    s.pendingWorkerChunks = 4;
    block(1);
    block(3, true);
    block(0);
    await vi.waitFor(() => expect(sendData).toHaveBeenCalledTimes(2));
    expect(s.senderFinalSent).toBe(false);
    block(2);
    await vi.waitFor(() => expect(s.senderFinalSent).toBe(true));
    expect(sendData.mock.calls.map(([bytes]) => bytes[0])).toEqual([0, 1, 2, 3]);
    expect(s.rawBytesTransferred).toBe(4);
    expect(s.encryptQueue.size).toBe(0);
});

it("writes ordered plaintext and acknowledges after close", async () => {
    s.peerRole = "receiver";
    const written: number[] = [];
    const close = vi.fn(async () => {});
    s.receiverManifest = { type: "single", totalSize: 3, files: [{ path: "file", size: 3 }] };
    s.receiverSelectedCount = 1;
    s.receiverFileTotalSize = 3;
    s.p2pSelectedFiles = [true];
    s.fileStreamWriter = { write: async (chunk: Uint8Array) => { written.push(...chunk); }, close };
    block(2, true);
    block(0);
    block(1);
    await vi.waitFor(() => expect(s.flowState).toBe("DONE"));
    expect(written).toEqual([0, 1, 2]);
    expect(close).toHaveBeenCalledOnce();
    expect(sendFrame).toHaveBeenLastCalledWith(7, new Uint8Array([1]));
    expect(s.savingTimer).toBeUndefined();
});

it("keeps the sender informed while a previous write is pending and aborts on unmount", async () => {
    vi.useFakeTimers();
    s.peerRole = "receiver";
    s.receiverWriteInProgress = true;
    const abort = vi.fn(async () => {});
    s.fileStreamWriter = { write: vi.fn(), close: vi.fn(), abort };
    block(0, true);
    await vi.advanceTimersByTimeAsync(15_001);
    expect(sendFrame).toHaveBeenCalledTimes(2);
    expect(sendFrame).toHaveBeenCalledWith(11, new Uint8Array());
    cleanup();
    expect(abort).toHaveBeenCalledOnce();
    expect(s.savingTimer).toBeUndefined();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sendFrame).toHaveBeenCalledTimes(2);
});

it("uses the negotiated 16 KiB limit for the sender and manifest fragments", async () => {
    s.peerRole = "sender";
    s.flowState = "HANDSHAKE";
    emit({ type: "RESULT_PQC_CIPHERTEXT", payload: {} });
    emit({ type: "RESULT_ENCRYPT_MANIFEST", payload: {
        header: new Uint8Array(26), manifestCiphertext: new Uint8Array(40_000), streamHeader: new Uint8Array(24),
    } });
    await vi.waitFor(() => expect(sendFrame).toHaveBeenCalledTimes(4));
    expect(s.flowState).toBe("MANIFEST");
    expect(s.CHUNK_SIZE).toBe(16_384 - 17);
    for (const [, bytes] of sendFrame.mock.calls) expect(bytes.length + 1).toBeLessThanOrEqual(16_384);
});

it("drops queued results after leaving the transfer", async () => {
    s.peerRole = "sender";
    block(0);
    cleanup();
    await Promise.resolve();
    expect(sendData).not.toHaveBeenCalled();
    expect(s.encryptQueue.size).toBe(0);
});
