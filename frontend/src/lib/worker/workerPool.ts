/**
 * Worker Pool — manages multiple Web Workers for parallel cryptography.
 *
 * Chunk jobs are distributed round-robin. Stateful setup/reset messages are
 * broadcast, while handshake and manifest work stays on worker 0.
 */

import type { CryptoWorkerMessage, WorkerMessageType } from "./types";

interface PendingTask {
    message: CryptoWorkerMessage;
    deadline: number;
}

const TRACKED_TASK_TYPES = new Set<WorkerMessageType>([
    "HANDSHAKE_PQC_GENERATE",
    "HANDSHAKE_PQC_ENCAPSULATE",
    "HANDSHAKE_PQC_DECAPSULATE",
    "INIT_ENCRYPT_STREAM",
    "INIT_OFFLINE_ENCRYPT",
    "INIT_OFFLINE_DECRYPT",
    "DECRYPT_MANIFEST",
    "ENCRYPT_CHUNK",
    "DECRYPT_CHUNK",
    "STREAM_DONE",
]);

export class WorkerPool {
    private workers: Worker[] = [];
    private nextWorkerIndex = 0;
    private readonly size: number;
    private readonly taskTimeoutMs: number;
    private readonly pendingTasks = new Map<number, Map<string, PendingTask>>();
    private readonly taskTimers = new Map<number, ReturnType<typeof setTimeout>>();
    private readonly workerReadyTimers = new Map<number, ReturnType<typeof setTimeout>>();
    private readonly readyWorkers = new Set<number>();
    private finalDecryptWorkerIndex: number | null = null;
    private generation = 0;
    private terminated = false;

    public onmessage?: (e: MessageEvent<CryptoWorkerMessage>) => void;

    constructor(size: number, taskTimeoutMs = 60_000) {
        if (!Number.isInteger(size) || size < 1) {
            throw new Error("WorkerPool size must be at least 1");
        }

        this.size = size;
        this.taskTimeoutMs = taskTimeoutMs;

        for (let i = 0; i < size; i++) {
            let worker: Worker;
            try {
                worker = new Worker(
                    new URL("./crypto.worker.ts", import.meta.url),
                    { type: "module" },
                );
            } catch (error) {
                this.terminate();
                throw error;
            }

            worker.onmessage = (event: MessageEvent<CryptoWorkerMessage>) => {
                this.handleWorkerMessage(i, event);
            };
            worker.onerror = (event: ErrorEvent) => {
                event.preventDefault?.();
                this.handleWorkerFailure(
                    `Worker ${i} crashed: ${event.message || "unknown worker error"}`,
                );
            };
            worker.onmessageerror = () => {
                this.handleWorkerFailure(
                    `Worker ${i} returned an unreadable message`,
                );
            };

            this.pendingTasks.set(i, new Map());
            this.workers.push(worker);
            this.workerReadyTimers.set(i, setTimeout(() => {
                this.handleWorkerFailure(`Crypto worker ${i} initialization timed out`);
            }, this.taskTimeoutMs));
        }
    }

    public postMessage(message: CryptoWorkerMessage, transfer?: Transferable[]) {
        if (this.terminated) {
            throw new Error("WorkerPool is terminated");
        }

        const { type } = message;

        if (type === "ENCRYPT_CHUNK" || type === "DECRYPT_CHUNK") {
            const workerIndex = this.nextWorkerIndex;
            this.nextWorkerIndex = (this.nextWorkerIndex + 1) % this.workers.length;
            this.postToWorker(
                workerIndex,
                { ...message, generation: this.generation },
                transfer,
            );
            return;
        }

        if (type === "SET_SESSION_KEYS" || type === "CLEANUP_SESSION") {
            // A reset starts a fresh sequence epoch. Never let a final tag from
            // the previous epoch satisfy STREAM_DONE in the new one.
            this.advanceGeneration();
            this.finalDecryptWorkerIndex = null;
            this.nextWorkerIndex = 0;

            // postMessage clones synchronously. Transfer the original buffers last.
            for (let i = 1; i < this.workers.length; i++) {
                this.workers[i].postMessage(message);
            }
            this.workers[0].postMessage(message, transfer || []);
            return;
        }

        if (type === "STREAM_DONE") {
            // TAG_FINAL is worker-local. Validate on the worker that actually
            // decrypted the final chunk, not unconditionally on worker 0.
            this.postToWorker(
                this.finalDecryptWorkerIndex ?? 0,
                { ...message, generation: this.generation },
                transfer,
            );
            return;
        }

        // Handshake and manifest operations are routed exclusively to worker 0.
        this.postToWorker(0, { ...message, generation: this.generation }, transfer);
    }

    public terminate() {
        if (this.terminated) return;
        this.terminated = true;

        for (const timer of this.taskTimers.values()) clearTimeout(timer);
        this.taskTimers.clear();
        this.pendingTasks.clear();
        for (const timer of this.workerReadyTimers.values()) clearTimeout(timer);
        this.workerReadyTimers.clear();
        for (const worker of this.workers) worker.terminate();

        this.workers = [];
        this.finalDecryptWorkerIndex = null;
    }

    private postToWorker(
        workerIndex: number,
        message: CryptoWorkerMessage,
        transfer?: Transferable[],
    ) {
        const worker = this.workers[workerIndex];
        if (!worker) throw new Error(`Crypto worker ${workerIndex} is unavailable`);

        if (TRACKED_TASK_TYPES.has(message.type)) {
            this.trackTask(workerIndex, message);
        }

        try {
            worker.postMessage(message, transfer || []);
        } catch (error) {
            this.clearTask(workerIndex, message);
            throw error;
        }
    }

    private handleWorkerMessage(
        workerIndex: number,
        event: MessageEvent<CryptoWorkerMessage>,
    ) {
        if (this.terminated) return;
        const { type, isFinal } = event.data;
        if (type === "ERROR" && event.data.id === "SYSTEM" && !this.readyWorkers.has(workerIndex)) {
            this.handleWorkerFailure(String(event.data.payload));
            return;
        }
        const completedType = this.clearTask(workerIndex, event.data);

        // Results from jobs queued before a key reset belong to a stale
        // sequence epoch and must never collide with freshly restarted seq=0.
        if (
            event.data.generation !== undefined &&
            event.data.generation !== this.generation
        ) {
            return;
        }

        if (
            type === "RESULT_CHUNK" &&
            isFinal === true &&
            completedType === "DECRYPT_CHUNK"
        ) {
            this.finalDecryptWorkerIndex = workerIndex;
        }

        if (type === "WASM_LOADED") {
            if (this.readyWorkers.has(workerIndex)) return;
            this.readyWorkers.add(workerIndex);
            const readyTimer = this.workerReadyTimers.get(workerIndex);
            if (readyTimer) clearTimeout(readyTimer);
            this.workerReadyTimers.delete(workerIndex);
            if (this.readyWorkers.size === this.size) this.onmessage?.(event);
            return;
        }

        this.onmessage?.(event);
    }

    private handleWorkerFailure(message: string, task?: CryptoWorkerMessage) {
        if (this.terminated) return;
        this.terminate();
        this.emitError(message, task);
    }

    private trackTask(workerIndex: number, message: CryptoWorkerMessage) {
        const tasks = this.pendingTasks.get(workerIndex)!;
        const key = this.taskKey(message);
        tasks.set(key, {
            deadline: Date.now() + this.taskTimeoutMs,
            message: { id: message.id, type: message.type, sessionId: message.sessionId,
                generation: message.generation,
                seq: message.seq ?? message.payload?.seq },
        });
        this.scheduleTaskTimer(workerIndex);
    }

    private scheduleTaskTimer(workerIndex: number) {
        if (this.terminated || this.taskTimers.has(workerIndex)) return;
        const tasks = this.pendingTasks.get(workerIndex);
        if (!tasks?.size) return;
        let deadline = Infinity;
        for (const task of tasks.values()) deadline = Math.min(deadline, task.deadline);
        this.taskTimers.set(workerIndex, setTimeout(() => {
            this.taskTimers.delete(workerIndex);
            const now = Date.now();
            for (const task of tasks.values()) {
                if (task.deadline > now) continue;
                this.handleWorkerFailure(`Crypto worker ${workerIndex} timed out while processing ${task.message.type}`, task.message);
                return;
            }
            this.scheduleTaskTimer(workerIndex);
        }, Math.max(0, deadline - Date.now())));
    }

    private stopTaskTimer(workerIndex: number) {
        clearTimeout(this.taskTimers.get(workerIndex));
        this.taskTimers.delete(workerIndex);
    }

    private clearTask(
        workerIndex: number,
        message: CryptoWorkerMessage,
    ): WorkerMessageType | undefined {
        const tasks = this.pendingTasks.get(workerIndex);
        const key = this.taskKey(message);
        const task = tasks?.get(key);
        if (!task) return undefined;

        tasks!.delete(key);
        if (!tasks!.size) this.stopTaskTimer(workerIndex);
        return task.message.type;
    }

    private taskKey(message: CryptoWorkerMessage): string {
        const seq = message.seq ?? message.payload?.seq ?? "";
        const generation = message.generation ?? this.generation;
        return `${generation}:${message.sessionId || "default"}:${message.id || message.type}:${seq}`;
    }

    private advanceGeneration() {
        this.generation++;
        for (const [workerIndex, tasks] of this.pendingTasks) {
            tasks.clear();
            this.stopTaskTimer(workerIndex);
        }
    }

    private emitError(message: string, task?: CryptoWorkerMessage) {
        this.onmessage?.({
            data: {
                id: task?.id || "WORKER_POOL",
                type: "ERROR",
                fatal: true,
                payload: message,
                sessionId: task?.sessionId,
                generation: task?.generation,
                seq: task?.seq ?? task?.payload?.seq,
            },
        } as MessageEvent<CryptoWorkerMessage>);
    }

}
