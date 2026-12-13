import { describe, it, expect, vi } from 'vitest';
import {
    drainReceiverWriteQueue,
    scheduleReceiverWrite,
    openFileInDir,
    joinP2PSession,
    startP2PDownload,
} from './receiverEngine';
import { TransferState } from './transferState.svelte';

it.each(["", "a".repeat(63), "a".repeat(65), "z".repeat(64)])("rejects malformed session keys (%#)", key => {
    const state = new TransferState();
    const connect = vi.fn();
    joinP2PSession(state, "room", key, connect);
    expect(connect).not.toHaveBeenCalled();
    expect(state.flowState).toBe("IDLE");
});

it("joins a session with a mixed-case key", () => {
    const state = new TransferState();
    const connect = vi.fn();
    joinP2PSession(state, "room", "aB".repeat(32), connect);
    expect(connect).toHaveBeenCalledWith("room");
    expect(state.psk).toEqual(new Uint8Array(32).fill(0xab));
});

it('releases buffered file data while the transfer error is still displayed', () => {
    const state = new TransferState();
    state.flowState = 'STREAMING';
    const payload = new Uint8Array(1024);
    state.fallbackChunks = [payload];
    state.fallbackBundleFiles = [{ path: 'example.bin', chunks: [payload] }];
    state.receiverWriteQueue = [{ data: payload, isFinal: false }];
    state.decryptQueue.set(1, { payload, isFinal: false });
    state.log('download interrupted');

    state.flowState = 'ERROR';

    expect(state.fallbackChunks).toHaveLength(0);
    expect(state.fallbackBundleFiles).toHaveLength(0);
    expect(state.receiverWriteQueue).toHaveLength(0);
    expect(state.decryptQueue.size).toBe(0);
    expect(state.connectionLogs.at(-1)).toContain('download interrupted');
});

it('aborts a file writer returned by the picker after the transfer was reset', async () => {
    let finishOpening!: (writer: { abort: () => Promise<void> }) => void;
    const opening = new Promise<{ abort: () => Promise<void> }>((resolve) => {
        finishOpening = resolve;
    });
    const createWritable = vi.fn(() => opening);
    const picker = vi.fn(async () => ({ name: 'file.bin', createWritable }));
    const abort = vi.fn(async () => {});
    const sendFrame = vi.fn();
    const state = {
        receiverManifest: { type: 'single', totalSize: 1, files: [{ path: 'file.bin', size: 1 }] },
        p2pSelectedFiles: [true],
        webrtc: { sendFrame },
        flowState: 'MANIFEST',
        selectionEpoch: 0,
        receiverStartingDownload: false,
        fileStreamWriter: null,
    } as unknown as TransferState;
    vi.stubGlobal('window', { showSaveFilePicker: picker });
    try {
        const transfer = startP2PDownload(state);
        await vi.waitFor(() => expect(createWritable).toHaveBeenCalledOnce());
        await startP2PDownload(state);
        expect(picker).toHaveBeenCalledOnce();
        state.selectionEpoch++;
        state.flowState = 'IDLE';
        finishOpening({ abort });
        await transfer;
        expect(abort).toHaveBeenCalledOnce();
        expect(sendFrame).not.toHaveBeenCalled();
        expect(state.fileStreamWriter).toBeNull();
        expect(state.flowState).toBe('IDLE');
    } finally {
        vi.unstubAllGlobals();
    }
});

function createReceiverState(manifest: { files: { path: string; size: number }[] }, selectedFiles?: boolean[]) {
    const writtenFiles = new Map<string, Uint8Array[]>();
    const state = new TransferState();
    state.flowState = 'STREAMING';
    const totalSize = manifest.files.reduce((sum, file) => sum + file.size, 0);
    state.receiverManifest = { type: manifest.files.length === 1 ? 'single' : 'bundle', totalSize, files: manifest.files };
    state.p2pSelectedFiles = selectedFiles ?? manifest.files.map(() => true);
    state.receiverFileTotalSize = manifest.files.reduce((sum, file, i) => sum + (state.p2pSelectedFiles[i] ? file.size : 0), 0);
    state.receiverSelectedCount = state.p2pSelectedFiles.filter(Boolean).length;
    state.receiverDirHandle = {
        getFileHandle: async (path: string, { create }: { create: boolean }) => {
            if (!create && !writtenFiles.has(path)) throw new DOMException("Missing", "NotFoundError");
            return ({
            createWritable: async () => {
                const chunks: Uint8Array[] = [];
                writtenFiles.set(path, chunks);
                return { write: async (chunk: Uint8Array) => { chunks.push(chunk.slice()); }, close: async () => {} };
            },
        }); },
    } as unknown as FileSystemDirectoryHandle;
    return Object.assign(state, { writtenFiles });
}

async function receiveChunk(state: TransferState, data: Uint8Array) {
    state.receiverWriteQueue.push({ data, isFinal: false });
    await drainReceiverWriteQueue(state);
}

/** Helper: merge all written chunks for a file into one Uint8Array */
function getFileData(s: ReturnType<typeof createReceiverState>, path: string): Uint8Array {
    const chunks = s.writtenFiles.get(path) ?? [];
    const totalLen = chunks.reduce((sum, c) => sum + c.length, 0);
    const result = new Uint8Array(totalLen);
    let off = 0;
    for (const c of chunks) {
        result.set(c, off);
        off += c.length;
    }
    return result;
}

// ═══════════════════════════════════════════════════════
// Receiver Chunk Slicing
// ═══════════════════════════════════════════════════════
describe('Receiver Engine — Chunk Slicing', () => {
    it('single file, single chunk', async () => {
        const s = createReceiverState({
            files: [{ path: 'single.txt', size: 10 }],
        });

        await receiveChunk(s, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]));

        expect(s.rawBytesTransferred).toBe(10);
        const data = getFileData(s, 'single.txt');
        expect(data).toEqual(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]));
    });

    it('single file, multiple chunks', async () => {
        const s = createReceiverState({
            files: [{ path: 'multi.bin', size: 6 }],
        });

        await receiveChunk(s, new Uint8Array([1, 2, 3]));
        await receiveChunk(s, new Uint8Array([4, 5, 6]));

        expect(s.rawBytesTransferred).toBe(6);
        expect(getFileData(s, 'multi.bin')).toEqual(new Uint8Array([1, 2, 3, 4, 5, 6]));
    });

    it('bundle: chunk splits across file boundary', async () => {
        const s = createReceiverState({
            files: [
                { path: 'a.txt', size: 3 },
                { path: 'b.txt', size: 5 },
                { path: 'c.txt', size: 2 },
            ],
        });

        await receiveChunk(s, new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]));

        expect(getFileData(s, 'a.txt')).toEqual(new Uint8Array([0, 1, 2]));
        expect(getFileData(s, 'b.txt')).toEqual(new Uint8Array([3, 4, 5, 6, 7]));
        expect(getFileData(s, 'c.txt')).toEqual(new Uint8Array([8, 9]));
        expect(s.rawBytesTransferred).toBe(10);
    });

    it('bundle: small chunk delivery (byte-by-byte)', async () => {
        const s = createReceiverState({
            files: [
                { path: 'x.bin', size: 3 },
                { path: 'y.bin', size: 2 },
            ],
        });

        for (const byte of [10, 20, 30, 40, 50]) {
            await receiveChunk(s, new Uint8Array([byte]));
        }

        expect(getFileData(s, 'x.bin')).toEqual(new Uint8Array([10, 20, 30]));
        expect(getFileData(s, 'y.bin')).toEqual(new Uint8Array([40, 50]));
    });

    it.each([
        { sizes: [0] },
        { sizes: [0, 0, 0] },
        { sizes: [2, 0] },
        { sizes: [0, 2, 0, 0, 3, 0] },
        { sizes: Array.from({ length: 200 }, (_, index) => index % 2) },
    ])('creates all selected outputs including empty files ($sizes.length entries)', async ({ sizes }) => {
        const files = sizes.map((size, index) => ({ size, path: index + '.bin' }));
        const state = createReceiverState({ files });
        const data = Uint8Array.from({ length: state.receiverFileTotalSize }, (_, i) => i);
        state.receiverWriteQueue.push({ data, isFinal: true });
        await drainReceiverWriteQueue(state);
        expect(state.flowState).toBe('DONE');
        expect(state.writtenFiles.size).toBe(files.length);
        let offset = 0;
        for (const file of files) {
            expect(getFileData(state, file.path)).toEqual(data.slice(offset, offset + file.size));
            offset += file.size;
        }
    });

    it('skips zero-byte files in the middle', async () => {
        const s = createReceiverState({
            files: [
                { path: 'first.txt', size: 2 },
                { path: 'empty1.txt', size: 0 },
                { path: 'empty2.txt', size: 0 },
                { path: 'last.txt', size: 3 },
            ],
        });

        await receiveChunk(s, new Uint8Array([1, 2, 3, 4, 5]));

        expect(getFileData(s, 'first.txt')).toEqual(new Uint8Array([1, 2]));
        expect(getFileData(s, 'last.txt')).toEqual(new Uint8Array([3, 4, 5]));
        expect(s.rawBytesTransferred).toBe(5);
    });

    it('skips leading zero-byte files', async () => {
        const s = createReceiverState({
            files: [
                { path: 'empty.txt', size: 0 },
                { path: 'data.txt', size: 3 },
            ],
        });

        await receiveChunk(s, new Uint8Array([7, 8, 9]));

        expect(getFileData(s, 'data.txt')).toEqual(new Uint8Array([7, 8, 9]));
    });

    it('data integrity: large bundle reassembly', async () => {
        const sizes = [100, 200, 300, 150, 250];
        const files = sizes.map((size, i) => ({
            path: `file_${i}.dat`,
            size,
        }));
        const totalSize = sizes.reduce((a, b) => a + b, 0);

        const s = createReceiverState({ files });

        // Create a stream with known pattern
        const fullStream = new Uint8Array(totalSize);
        for (let i = 0; i < totalSize; i++) fullStream[i] = i & 0xFF;

        // Deliver in irregular chunk sizes (simulating network)
        const chunkSizes = [73, 127, 91, 200, 300, 209];
        let offset = 0;
        for (const cs of chunkSizes) {
            const end = Math.min(offset + cs, totalSize);
            if (end > offset) {
                await receiveChunk(s, fullStream.slice(offset, end));
            }
            offset = end;
        }

        expect(s.rawBytesTransferred).toBe(totalSize);

        // Verify each file has correct content
        let streamOffset = 0;
        for (let i = 0; i < files.length; i++) {
            const fileData = getFileData(s, files[i].path);
            expect(fileData.length).toBe(sizes[i]);
            expect(fileData).toEqual(fullStream.slice(streamOffset, streamOffset + sizes[i]));
            streamOffset += sizes[i];
        }
    });

    it('skips deselected files in the bundle', async () => {
        // Files: a.txt (size 3, selected), b.txt (size 5, DESELECTED), c.txt (size 2, selected)
        const s = createReceiverState({
            files: [
                { path: 'a.txt', size: 3 },
                { path: 'b.txt', size: 5 },
                { path: 'c.txt', size: 2 },
            ],
        }, [true, false, true]);

        // The sender skips b.txt's 5 bytes entirely.
        // It only sends a.txt's 3 bytes and c.txt's 2 bytes concatenated.
        await receiveChunk(s, new Uint8Array([1, 2, 3, 8, 9]));

        // a.txt should have [1, 2, 3]
        expect(getFileData(s, 'a.txt')).toEqual(new Uint8Array([1, 2, 3]));
        // b.txt should not have any written data (empty or absent in writtenFiles)
        expect(s.writtenFiles.has('b.txt')).toBe(false);
        // c.txt should have [8, 9]
        expect(getFileData(s, 'c.txt')).toEqual(new Uint8Array([8, 9]));
        // Total bytes transferred must be exactly the selected bytes: 3 + 2 = 5
        expect(s.rawBytesTransferred).toBe(5);
    });

    it('skips leading and trailing deselected files', async () => {
        // Files: a.txt (deselected, size 2), b.txt (selected, size 3), c.txt (deselected, size 4)
        const s = createReceiverState({
            files: [
                { path: 'a.txt', size: 2 },
                { path: 'b.txt', size: 3 },
                { path: 'c.txt', size: 4 },
            ],
        }, [false, true, false]);

        // Sender skips a.txt and c.txt, only sends b.txt's 3 bytes
        await receiveChunk(s, new Uint8Array([10, 20, 30]));

        expect(s.writtenFiles.has('a.txt')).toBe(false);
        expect(s.writtenFiles.has('c.txt')).toBe(false);
        expect(getFileData(s, 'b.txt')).toEqual(new Uint8Array([10, 20, 30]));
        expect(s.rawBytesTransferred).toBe(3);
    });
});

// ═══════════════════════════════════════════════════════
// Receiver Write Queue
// ═══════════════════════════════════════════════════════
describe('Receiver Engine — Write Queue', () => {
    it('drainReceiverWriteQueue processes all items in order', async () => {
        const s = createReceiverState({
            files: [{ path: 'queued.bin', size: 6 }],
        });

        s.receiverWriteQueue = [
            { data: new Uint8Array([1, 2, 3]), isFinal: false },
            { data: new Uint8Array([4, 5, 6]), isFinal: true },
        ];

        await drainReceiverWriteQueue(s);

        expect(s.flowState).toBe('DONE');
        expect(s.rawBytesTransferred).toBe(6);
        expect(getFileData(s, 'queued.bin')).toEqual(new Uint8Array([1, 2, 3, 4, 5, 6]));
        expect(s.receiverWriteQueue.length).toBe(0);
    });

    it('write queue prevents re-entrant processing', async () => {
        const s = createReceiverState({
            files: [{ path: 'test.bin', size: 3 }],
        });

        s.receiverWriteInProgress = true;
        s.receiverWriteQueue = [
            { data: new Uint8Array([1, 2, 3]), isFinal: true },
        ];

        await drainReceiverWriteQueue(s);

        // Should not process because receiverWriteInProgress is true
        expect(s.receiverWriteQueue.length).toBe(1);
        expect(s.rawBytesTransferred).toBe(0);
    });

    it('resets receiverWriteInProgress after drain', async () => {
        const s = createReceiverState({
            files: [{ path: 'test.bin', size: 1 }],
        });

        s.receiverWriteQueue = [
            { data: new Uint8Array([1]), isFinal: true },
        ];

        await drainReceiverWriteQueue(s);

        expect(s.receiverWriteInProgress).toBe(false);
    });

    it('empty queue → no-op', async () => {
        const s = createReceiverState({
            files: [{ path: 'test.bin', size: 1 }],
        });

        await drainReceiverWriteQueue(s);

        expect(s.flowState).toBe('STREAMING');
        expect(s.rawBytesTransferred).toBe(0);
    });
});

describe('Receiver Engine — production completion checks', () => {
    function realState(size: number, data: Uint8Array, writer: any) {
        const sendFrame = vi.fn();
        const state = {
            flowState: 'STREAMING',
            receiverWriteInProgress: false,
            receiverWriteQueue: [{ data, isFinal: true }],
            receiverChunksProcessed: 0,
            receiverManifest: {
                type: 'single',
                totalSize: size,
                files: [{ path: 'result.bin', size }],
            },
            p2pSelectedFiles: [true],
            receiverFileIndex: 0,
            receiverFileBytesWritten: 0,
            receiverFileTotalSize: size,
            receiverSelectedCount: 1,
            receiverDirHandle: null,
            fileStreamWriter: writer,
            useZipFallback: false,
            fallbackBundleFiles: [],
            fallbackChunks: [],
            rawBytesTransferred: 0,
            lastProgressSent: 0,
            webrtc: { sendFrame },
            releaseConnection: vi.fn(),
            log: vi.fn(),
            updateProgress(this: any, bytes: number) {
                this.rawBytesTransferred = bytes;
            },
        } as unknown as TransferState;
        return { state, sendFrame };
    }

    it('does not ACK an authenticated final frame when bytes are missing', async () => {
        const writer = {
            write: vi.fn().mockResolvedValue(undefined),
            close: vi.fn().mockResolvedValue(undefined),
        };
        const { state, sendFrame } = realState(3, new Uint8Array([1, 2]), writer);

        await drainReceiverWriteQueue(state);

        expect(state.flowState).toBe('ERROR');
        expect(sendFrame).not.toHaveBeenCalledWith(0x07, expect.anything());
    });

    it('ACKs only after the exact file is written and successfully closed', async () => {
        const order: string[] = [];
        const writer = {
            write: vi.fn(async () => { order.push('write'); }),
            close: vi.fn(async () => { order.push('close'); }),
        };
        const { state, sendFrame } = realState(3, new Uint8Array([1, 2, 3]), writer);
        sendFrame.mockImplementation((type: number) => {
            if (type === 0x07) order.push('ack');
        });

        await drainReceiverWriteQueue(state);

        expect(state.flowState).toBe('DONE');
        expect(order).toEqual(['write', 'close', 'ack']);
    });

    it('keeps the saved result when the completion acknowledgment cannot be sent', async () => {
        const writer = { write: vi.fn().mockResolvedValue(undefined), close: vi.fn().mockResolvedValue(undefined) };
        const { state, sendFrame } = realState(1, new Uint8Array([7]), writer);
        sendFrame.mockImplementation(() => { throw new Error('Connection closed'); });
        await drainReceiverWriteQueue(state);
        expect(writer.close).toHaveBeenCalledOnce();
        expect(state.flowState).toBe('DONE');
    });

    it('keeps a reset while a failed writer is aborting', async () => {
        let finishAbort!: () => void;
        const abort = vi.fn(() => new Promise<void>((resolve) => { finishAbort = resolve; }));
        const writer = { write: vi.fn().mockRejectedValue(new Error('Disk full')), abort };
        const { state } = realState(1, new Uint8Array([7]), writer);
        state.selectionEpoch = 0;
        const draining = drainReceiverWriteQueue(state);
        await vi.waitFor(() => expect(abort).toHaveBeenCalledOnce());
        state.selectionEpoch++;
        state.flowState = 'IDLE';
        finishAbort();
        await draining;
        expect(state.flowState).toBe('IDLE');
    });

    it('treats a close/flush failure as fatal and never ACKs', async () => {
        const writer = {
            write: vi.fn().mockResolvedValue(undefined),
            close: vi.fn().mockRejectedValue(new Error('disk full')),
        };
        const { state, sendFrame } = realState(1, new Uint8Array([7]), writer);

        await drainReceiverWriteQueue(state);

        expect(state.flowState).toBe('ERROR');
        expect(sendFrame).not.toHaveBeenCalledWith(0x07, expect.anything());
    });

    it('aborts a writer opened after the transfer fails', async () => {
        const writer = { write: vi.fn(), close: vi.fn(), abort: vi.fn() };
        let prepareWriter!: (writer: any) => void;
        const createWritable = vi.fn(() => new Promise((resolve) => { prepareWriter = resolve; }));
        const { state, sendFrame } = realState(2, new Uint8Array([4, 5]), null);
        state.transferAbort = new AbortController();
        state.receiverDirHandle = {
            getFileHandle: vi.fn(async () => ({ createWritable })).mockRejectedValueOnce(new DOMException("Missing", "NotFoundError")),
        } as unknown as typeof state.receiverDirHandle;

        const draining = drainReceiverWriteQueue(state);
        await vi.waitFor(() => expect(createWritable).toHaveBeenCalledOnce());
        state.flowState = 'ERROR';
        state.transferAbort.abort();
        prepareWriter(writer);
        await draining;

        expect(writer.abort).toHaveBeenCalledOnce();
        expect(writer.write).not.toHaveBeenCalled();
        expect(writer.close).not.toHaveBeenCalled();
        expect(sendFrame).not.toHaveBeenCalledWith(0x07, expect.anything());
    });

    it('creates and confirms a selected zero-byte file', async () => {
        const writer = { write: vi.fn(), close: vi.fn().mockResolvedValue(undefined) };
        const { state, sendFrame } = realState(0, new Uint8Array(0), writer);

        await drainReceiverWriteQueue(state);

        expect(writer.write).not.toHaveBeenCalled();
        expect(writer.close).toHaveBeenCalledOnce();
        expect(state.flowState).toBe('DONE');
        expect(sendFrame).toHaveBeenCalledWith(0x07, new Uint8Array([1]));
    });
});

describe('Receiver Engine — manifest/path validation', () => {
    it.each(['abort', 'open failure', 'close failure', 'changed', 'replaced', 'committed'])(
        'removes only a fresh abandoned placeholder on %s', async (mode) => {
            const stream = {
                abort: vi.fn().mockResolvedValue(undefined),
                close: async () => { if (mode === 'close failure') throw new Error('write failed'); },
            };
            let size = 0;
            const handle = {
                getFile: async () => ({ size, lastModified: 7 }),
                isSameEntry: async () => mode !== 'replaced',
                createWritable: async () => {
                    if (mode === 'open failure') throw new Error('open failed');
                    return stream;
                },
            };
            const root = {
                getFileHandle: vi.fn().mockRejectedValueOnce(new DOMException('missing', 'NotFoundError'))
                    .mockResolvedValue(handle),
                removeEntry: vi.fn(),
            };
            const opening = openFileInDir(root, 'item.txt');
            if (mode === 'open failure') await expect(opening).rejects.toThrow('open failed');
            else {
                const writer = await opening;
                if (mode === 'changed') size = 19;
                if (mode === 'committed') await writer.close();
                if (mode === 'close failure') await expect(writer.close()).rejects.toThrow('write failed');
                await writer.abort();
            }
            if (['changed', 'replaced', 'committed'].includes(mode)) expect(root.removeEntry).not.toHaveBeenCalled();
            else expect(root.removeEntry).toHaveBeenCalledExactlyOnceWith('item.txt');
        },
    );

    it('never opens an existing entry in a fresh destination for writing', async () => {
        const createWritable = vi.fn();
        const root = { getFileHandle: vi.fn().mockResolvedValue({ createWritable }) };
        await expect(openFileInDir(root, "report.txt")).rejects.toThrow("overwrite");
        expect(createWritable).not.toHaveBeenCalled();
    });

    it.each([2 ** 32, 513 * 1024 * 1024])('keeps a large bundle open for reselection (%i)', async size => {
        const state = createReceiverState({ files: [{ path: 'big', size }, { path: 'small', size: 1 }] });
        const sendFrame = vi.fn();
        const showSaveFilePicker = vi.fn();
        vi.stubGlobal('window', size >= 2 ** 32 ? { showSaveFilePicker } : {});
        try {
            state.webrtc = { sendFrame } as unknown as typeof state.webrtc;
            state.flowState = 'MANIFEST';
            await startP2PDownload(state, true);
            expect(state.flowState).toBe('MANIFEST');
            expect(state.receiverStartingDownload).toBe(false);
            expect(showSaveFilePicker).not.toHaveBeenCalled();
            expect(sendFrame).not.toHaveBeenCalled();
            state.p2pSelectedFiles[0] = false;
            vi.stubGlobal('window', {});
            await startP2PDownload(state, true);
            expect(state.flowState).toBe('STREAMING');
            expect(state.receiverFileTotalSize).toBe(1);
            expect(sendFrame).toHaveBeenCalledOnce();
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('passes seekOffset through to a Tauri-style writable handle', async () => {
        const createWritable = vi.fn().mockResolvedValue({ close: vi.fn() });
        const root = {
            getFileHandle: vi.fn().mockResolvedValue({ createWritable }),
        };

        await openFileInDir(root, 'resume.bin', { keepExistingData: true, seekOffset: 1234 });

        expect(createWritable).toHaveBeenCalledWith({
            keepExistingData: true,
            seekOffset: 1234,
        });
    });
});

it('waits for a separate final marker before committing the last selected file', async () => {
    const state = createReceiverState({ files: [
        { path: 'final.txt', size: 3 }, { path: 'skipped.txt', size: 2 },
    ] }, [true, false]);
    const close = vi.fn(async () => {});
    state.fileStreamWriter = { write: vi.fn(), close };
    await receiveChunk(state, new Uint8Array([1, 2, 3]));
    expect(close).not.toHaveBeenCalled();
    expect(state.committingOutput).toBe(false);
    state.receiverWriteQueue.push({ data: new Uint8Array(), isFinal: true });
    await drainReceiverWriteQueue(state);
    expect(state.flowState).toBe('DONE');
    expect(close).toHaveBeenCalledOnce();
    expect(state.receiverSavedCount).toBe(1);
});

it('keeps waiting for an irreversible close when the save watchdog expires', async () => {
    vi.useFakeTimers();
    try {
        const state = new TransferState();
        state.flowState = 'STREAMING';
        state.webrtc = { sendFrame: vi.fn() } as unknown as typeof state.webrtc;
        state.committingOutput = true;
        scheduleReceiverWrite(state, true);
        await vi.advanceTimersByTimeAsync(630_000);
        expect(state.flowState).toBe('STREAMING');
        expect(state.webrtc?.sendFrame).toHaveBeenCalledWith(0x0B, new Uint8Array());
        state.flowState = 'DONE';
    } finally {
        vi.useRealTimers();
    }
});

it('extends the sender deadline only for actual progress and expires a stalled writer', async () => {
    vi.useFakeTimers();
    try {
        const state = new TransferState();
        state.flowState = 'STREAMING';
        const wait = state.waitForReceiverProgress(100);
        const expired = expect(wait).rejects.toThrow(/progress timeout/);
        for (let bytes = 1; bytes <= 5; bytes++) {
            await vi.advanceTimersByTimeAsync(20_000);
            state.recordReceiverProgress(bytes);
        }
        expect(state.flowState).toBe('STREAMING');
        await vi.advanceTimersByTimeAsync(80_000);
        state.recordReceiverProgress(5);
        await vi.advanceTimersByTimeAsync(10_001);
        await expired;
        expect(state.flowState).toBe('ERROR');
    } finally {
        vi.useRealTimers();
    }
});

it('acknowledges files inside a slow batch before the whole batch completes', async () => {
    vi.useFakeTimers();
    try {
        const files = Array.from({ length: 6 }, (_, i) => ({ path: i + '.bin', size: 1 }));
        const receiver = createReceiverState({ files });
        const sender = new TransferState();
        sender.flowState = 'STREAMING';
        const wait = sender.waitForReceiverProgress(6);
        const reports: number[] = [];
        receiver.webrtc = { sendFrame(type: number, data: Uint8Array) {
            if (type !== 8) return;
            const bytes = Number(new DataView(data.buffer).getBigUint64(0, true));
            reports.push(bytes);
            sender.recordReceiverProgress(bytes);
        } } as unknown as typeof receiver.webrtc;
        receiver.receiverDirHandle = {
            async getFileHandle(_name: string, options: {create: boolean}) {
                if (!options.create) throw new DOMException('missing', 'NotFoundError');
                return { createWritable: async () => ({
                    write: async () => {},
                    close: () => new Promise<void>(resolve => setTimeout(resolve, 20_000)),
                }) };
            },
        } as unknown as FileSystemDirectoryHandle;
        const receiving = receiveChunk(receiver, new Uint8Array(6));
        await vi.advanceTimersByTimeAsync(120_001);
        await Promise.all([wait, receiving]);
        expect(sender.flowState).toBe('STREAMING');
        expect(reports).toEqual([1, 2, 3, 4, 5, 6]);
    } finally {
        vi.useRealTimers();
    }
});

it('does not create a file after cancellation during a directory lookup', async () => {
    const controller = new AbortController();
    const getFileHandle = vi.fn(async () => {
        controller.abort();
        throw new DOMException('missing', 'NotFoundError');
    });
    await expect(openFileInDir({ getFileHandle }, 'skip.txt', { signal: controller.signal }))
        .rejects.toMatchObject({ name: 'AbortError' });
    expect(getFileHandle).toHaveBeenCalledOnce();
});
