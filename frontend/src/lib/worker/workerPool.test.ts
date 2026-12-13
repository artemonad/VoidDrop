import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkerPool } from "./workerPool";
import type { CryptoWorkerMessage } from "./types";

class MockWorker {
    static instances: MockWorker[] = [];

    onmessage: ((event: MessageEvent<CryptoWorkerMessage>) => void) | null = null;
    onerror: ((event: ErrorEvent) => void) | null = null;
    onmessageerror: ((event: MessageEvent) => void) | null = null;
    postMessage = vi.fn();
    terminate = vi.fn();

    constructor() {
        MockWorker.instances.push(this);
    }

    emit(data: CryptoWorkerMessage) {
        this.onmessage?.({ data } as MessageEvent<CryptoWorkerMessage>);
    }
}

describe("WorkerPool", () => {
    beforeEach(() => {
        MockWorker.instances = [];
        vi.stubGlobal("Worker", MockWorker);
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    it("reports failed initialization immediately and ignores late workers", () => {
        const pool = new WorkerPool(2);
        pool.onmessage = vi.fn();
        MockWorker.instances[0].emit({ id: "SYSTEM", type: "ERROR", payload: "Cannot load WASM" });
        MockWorker.instances[1].emit({ id: "SYSTEM", type: "WASM_LOADED" });
        expect(pool.onmessage).toHaveBeenCalledExactlyOnceWith({
            data: expect.objectContaining({ fatal: true, type: "ERROR", payload: "Cannot load WASM" }),
        });
        for (const worker of MockWorker.instances) expect(worker.terminate).toHaveBeenCalledOnce();
    });

    it("routes STREAM_DONE to the worker that decrypted TAG_FINAL", () => {
        const pool = new WorkerPool(4);
        pool.onmessage = vi.fn();

        for (let seq = 0; seq < 3; seq++) {
            pool.postMessage({
                id: "dec",
                type: "DECRYPT_CHUNK",
                payload: { seq },
            });
        }

        MockWorker.instances[2].emit({
            id: "dec",
            type: "RESULT_CHUNK",
            payload: new Uint8Array([1]),
            seq: 2,
            isFinal: true,
        });

        for (const worker of MockWorker.instances) worker.postMessage.mockClear();
        pool.postMessage({ id: "done", type: "STREAM_DONE" });

        expect(MockWorker.instances[2].postMessage).toHaveBeenCalledWith(
            expect.objectContaining({ type: "STREAM_DONE" }),
            [],
        );
        expect(MockWorker.instances[0].postMessage).not.toHaveBeenCalled();
        pool.terminate();
    });

    it("delivers intact keys to every worker before transferring ownership", () => {
        const pool = new WorkerPool(3);
        const received: Uint8Array[] = [];
        for (const worker of MockWorker.instances) {
            worker.postMessage.mockImplementation((message, transfer = []) => {
                received.push(structuredClone(message, { transfer }).payload.segBytes);
            });
        }
        const segBytes = new Uint8Array(32).fill(7);
        pool.postMessage({
            type: "SET_SESSION_KEYS",
            payload: { segBytes, mkBytes: new Uint8Array(32), streamHeader: new Uint8Array(24), isEncrypt: true },
        }, [segBytes.buffer]);
        expect(segBytes.byteLength).toBe(0);
        expect(received).toHaveLength(3);
        for (const bytes of received) expect(bytes).toEqual(new Uint8Array(32).fill(7));
        pool.terminate();
    });

    it("clears stale final-worker routing when session keys are reset", () => {
        const pool = new WorkerPool(2);
        pool.postMessage({ id: "dec", type: "DECRYPT_CHUNK", payload: { seq: 0 } });
        pool.postMessage({ id: "dec", type: "DECRYPT_CHUNK", payload: { seq: 1 } });
        MockWorker.instances[1].emit({
            id: "dec",
            type: "RESULT_CHUNK",
            seq: 1,
            payload: new Uint8Array(),
            isFinal: true,
        });

        pool.postMessage({
            id: "keys",
            type: "SET_SESSION_KEYS",
            payload: {
                segBytes: new Uint8Array(32),
                mkBytes: new Uint8Array(32),
                streamHeader: new Uint8Array(24),
                isEncrypt: false,
            },
        });
        for (const worker of MockWorker.instances) worker.postMessage.mockClear();

        pool.postMessage({ id: "done", type: "STREAM_DONE" });
        expect(MockWorker.instances[0].postMessage).toHaveBeenCalledWith(
            expect.objectContaining({ type: "STREAM_DONE" }),
            [],
        );
        expect(MockWorker.instances[1].postMessage).not.toHaveBeenCalled();
        pool.terminate();
    });

    it("drops late chunk results from a previous reset generation", () => {
        const pool = new WorkerPool(1);
        const onmessage = vi.fn();
        pool.onmessage = onmessage;
        pool.postMessage({ id: "dec", type: "DECRYPT_CHUNK", payload: { seq: 0 } });

        const dispatched = MockWorker.instances[0].postMessage.mock.calls[0][0] as CryptoWorkerMessage;
        pool.postMessage({ id: "cleanup", type: "CLEANUP_SESSION" });
        MockWorker.instances[0].emit({
            id: "dec",
            type: "RESULT_CHUNK",
            seq: 0,
            generation: dispatched.generation,
            payload: new Uint8Array([9]),
            isFinal: true,
        });

        expect(onmessage).not.toHaveBeenCalled();
        pool.terminate();
    });

    it("reports a task timeout instead of stalling forever", async () => {
        vi.useFakeTimers();
        const pool = new WorkerPool(1, 100);
        const onmessage = vi.fn();
        pool.onmessage = onmessage;
        MockWorker.instances[0].emit({ id: "SYSTEM", type: "WASM_LOADED" });
        onmessage.mockClear();

        pool.postMessage({ id: "enc", type: "ENCRYPT_CHUNK", payload: { seq: 7 } });
        await vi.advanceTimersByTimeAsync(101);

        expect(onmessage).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({
                type: "ERROR",
                seq: 7,
                payload: expect.stringContaining("timed out"),
            }),
        }));
        pool.terminate();
    });

    it("drops a cancelled handshake result even when the next session reuses its task ID", () => {
        const pool = new WorkerPool(1);
        pool.onmessage = vi.fn();
        const worker = MockWorker.instances[0];
        pool.postMessage({ id: "hs1", type: "HANDSHAKE_PQC_GENERATE" });
        pool.postMessage({ type: "CLEANUP_SESSION" });
        pool.postMessage({ id: "hs1", type: "HANDSHAKE_PQC_GENERATE" });
        const previous = worker.postMessage.mock.calls[0][0].generation;
        const current = worker.postMessage.mock.calls[2][0].generation;

        worker.emit({ id: "hs1", type: "RESULT_PQC_KEY", generation: previous });
        expect(pool.onmessage).not.toHaveBeenCalled();
        worker.emit({ id: "hs1", type: "RESULT_PQC_KEY", generation: current });
        expect(pool.onmessage).toHaveBeenCalledTimes(1);
        pool.terminate();
    });

    it("reports a worker that never finishes initialization", async () => {
        vi.useFakeTimers();
        const pool = new WorkerPool(1, 100);
        const onmessage = vi.fn();
        pool.onmessage = onmessage;

        await vi.advanceTimersByTimeAsync(101);
        expect(onmessage).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({
                type: "ERROR",
                payload: expect.stringContaining("initialization timed out"),
            }),
        }));
        pool.terminate();
    });

    it("forwards worker crashes as transfer errors", () => {
        const pool = new WorkerPool(1);
        const onmessage = vi.fn();
        pool.onmessage = onmessage;

        MockWorker.instances[0].onerror?.({
            message: "boom",
            preventDefault: vi.fn(),
        } as unknown as ErrorEvent);

        expect(onmessage).toHaveBeenCalledWith(expect.objectContaining({
            data: expect.objectContaining({
                type: "ERROR",
                payload: expect.stringContaining("boom"),
            }),
        }));
        pool.terminate();
    });
});
