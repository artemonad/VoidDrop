import { describe, it, expect, vi } from 'vitest';
import type { TransferState } from './transferState.svelte';
import { pushNextFileChunk } from './senderEngine';

function createMockFile(size: number, fillByte = 0xAA) {
    return new File([new Uint8Array(size).fill(fillByte)], 'fixture.bin');
}

function createSenderState(files: { file: File; path: string }[], chunkSize = 64 * 1024, selectedFiles?: boolean[]) {
    const chunks: { data: Uint8Array; isFinal: boolean }[] = [];
    return {
        selectedFiles: files,
        flowState: "STREAMING",
        encryptSequence: 0,
        log: vi.fn(),
        worker: { postMessage: ({ payload }: { payload: { chunk: Uint8Array; isFinal: boolean } }) =>
            chunks.push({ data: payload.chunk, isFinal: payload.isFinal }) },
        currentFileIndex: 0,
        fileOffset: 0,
        pendingWorkerChunks: 0,
        CHUNK_SIZE: chunkSize,
        MAX_INFLIGHT: 1,
        chunks,
        p2pSelectedFiles: selectedFiles,
    } as unknown as TransferState & { chunks: typeof chunks };
}

// ═══════════════════════════════════════════════════════
// Sender Chunking Tests
// ═══════════════════════════════════════════════════════
describe('Sender Engine — File Chunking', () => {
    it('single small file → one chunk, isFinal = true', async () => {
        const file = createMockFile(100, 0x42);
        const s = createSenderState([{ file, path: 'small.bin' }], 1024);

        await pushNextFileChunk(s);

        expect(s.chunks.length).toBe(1);
        expect(s.chunks[0].isFinal).toBe(true);
        expect(s.chunks[0].data.length).toBe(100);
        expect(s.chunks[0].data[0]).toBe(0x42);
    });

    it('file larger than chunk size → multiple chunks', async () => {
        const file = createMockFile(250, 0xBB);
        const s = createSenderState([{ file, path: 'large.bin' }], 100);

        // Push all chunks
        while (s.currentFileIndex < s.selectedFiles.length) {
            await pushNextFileChunk(s);
        }

        expect(s.chunks.length).toBe(3);
        expect(s.chunks[0].data.length).toBe(100);
        expect(s.chunks[0].isFinal).toBe(false);
        expect(s.chunks[1].data.length).toBe(100);
        expect(s.chunks[1].isFinal).toBe(false);
        expect(s.chunks[2].data.length).toBe(50);
        expect(s.chunks[2].isFinal).toBe(true);
    });

    it('batching: multiple small files fit in one chunk', async () => {
        const files = [
            { file: createMockFile(10, 0x01), path: 'a.txt' },
            { file: createMockFile(20, 0x02), path: 'b.txt' },
            { file: createMockFile(30, 0x03), path: 'c.txt' },
        ];
        const s = createSenderState(files, 1024);

        await pushNextFileChunk(s);

        expect(s.chunks.length).toBe(1);
        expect(s.chunks[0].isFinal).toBe(true);
        expect(s.chunks[0].data.length).toBe(60);

        // Verify batched data content
        expect(s.chunks[0].data[0]).toBe(0x01);
        expect(s.chunks[0].data[10]).toBe(0x02);
        expect(s.chunks[0].data[30]).toBe(0x03);
    });

    it('batching stops at chunk size boundary', async () => {
        const files = [
            { file: createMockFile(80, 0x01), path: 'a.bin' },
            { file: createMockFile(80, 0x02), path: 'b.bin' },
        ];
        const s = createSenderState(files, 100);

        // First chunk: 80 bytes of a.bin + 20 bytes of b.bin = 100
        await pushNextFileChunk(s);
        expect(s.chunks[0].data.length).toBe(100);
        expect(s.chunks[0].isFinal).toBe(false);

        // Second chunk: remaining 60 bytes of b.bin
        await pushNextFileChunk(s);
        expect(s.chunks[1].data.length).toBe(60);
        expect(s.chunks[1].isFinal).toBe(true);
    });

    it('zero-byte files do not produce chunks', async () => {
        const files = [
        { file: createMockFile(0), path: 'empty1.txt' },
        { file: createMockFile(0), path: 'empty2.txt' },
        { file: createMockFile(10, 0xFF), path: 'data.txt' },
    ];
    const s = createSenderState(files, 1024);

    await pushNextFileChunk(s);

    // Empty files are "completed" by the loop, data.txt is batched
    expect(s.chunks.length).toBe(1);
    expect(s.chunks[0].data.length).toBe(10);
    expect(s.chunks[0].isFinal).toBe(true);
});

it('file exactly equal to chunk size → one full chunk', async () => {
    const file = createMockFile(100, 0xCC);
    const s = createSenderState([{ file, path: 'exact.bin' }], 100);

    await pushNextFileChunk(s);

    expect(s.chunks.length).toBe(1);
    expect(s.chunks[0].data.length).toBe(100);
    expect(s.chunks[0].isFinal).toBe(true);
});

it('no files → no chunks produced', async () => {
    const s = createSenderState([], 1024);
    await pushNextFileChunk(s);
    expect(s.chunks.length).toBe(0);
});

it('data integrity: large file → reassembled chunks match original', async () => {
    const size = 1000;
    const original = new Uint8Array(size);
    for (let i = 0; i < size; i++) original[i] = i & 0xFF;
    const file = new File([original], 'original.bin');
    const s = createSenderState([{ file, path: 'data.bin' }], 256);

    while (s.currentFileIndex < s.selectedFiles.length) {
        await pushNextFileChunk(s);
    }

    // Reassemble
    const totalLen = s.chunks.reduce((sum, c) => sum + c.data.length, 0);
    expect(totalLen).toBe(size);

    const reassembled = new Uint8Array(totalLen);
    let off = 0;
    for (const c of s.chunks) {
        reassembled.set(c.data, off);
        off += c.data.length;
    }
    expect(reassembled).toEqual(original);
});

it('multiple files → reassembled chunks match concatenated originals', async () => {
    const file1Data = new Uint8Array(150);
    file1Data.fill(0xAA);
    const file2Data = new Uint8Array(200);
    file2Data.fill(0xBB);

    const files = [
        { file: new File([file1Data], 'a.bin'), path: 'a.bin' },
        { file: new File([file2Data], 'b.bin'), path: 'b.bin' },
    ];
    const s = createSenderState(files, 100);

    while (s.currentFileIndex < s.selectedFiles.length) {
        await pushNextFileChunk(s);
    }

    const totalLen = s.chunks.reduce((sum, c) => sum + c.data.length, 0);
    expect(totalLen).toBe(350);

    const reassembled = new Uint8Array(totalLen);
    let off = 0;
    for (const c of s.chunks) {
        reassembled.set(c.data, off);
        off += c.data.length;
    }

    // First 150 bytes should be 0xAA, next 200 should be 0xBB
    expect(reassembled.slice(0, 150).every(b => b === 0xAA)).toBe(true);
    expect(reassembled.slice(150, 350).every(b => b === 0xBB)).toBe(true);
});

it('last chunk has isFinal = true, all others have isFinal = false', async () => {
    const file = createMockFile(300, 0x11);
    const s = createSenderState([{ file, path: 'multi.bin' }], 100);

    while (s.currentFileIndex < s.selectedFiles.length) {
        await pushNextFileChunk(s);
    }

    expect(s.chunks.length).toBe(3);
    expect(s.chunks[0].isFinal).toBe(false);
    expect(s.chunks[1].isFinal).toBe(false);
    expect(s.chunks[2].isFinal).toBe(true);
});

it('pendingWorkerChunks increments for each chunk', async () => {
    const file = createMockFile(300, 0x11);
    const s = createSenderState([{ file, path: 'count.bin' }], 100);

    await pushNextFileChunk(s);
    expect(s.pendingWorkerChunks).toBe(1);
    await pushNextFileChunk(s);
    expect(s.pendingWorkerChunks).toBe(2);
    await pushNextFileChunk(s);
    expect(s.pendingWorkerChunks).toBe(3);
});

    it('skips deselected files in a bundle', async () => {
        const files = [
            { file: createMockFile(3, 0x01), path: 'a.bin' },
            { file: createMockFile(5, 0x02), path: 'b.bin' },
            { file: createMockFile(2, 0x03), path: 'c.bin' },
        ];
        const s = createSenderState(files, 1024, [true, false, true]);

        await pushNextFileChunk(s);

        // Should skip b.bin and only batch a.bin and c.bin.
        // Total bytes = 3 + 2 = 5.
        expect(s.chunks.length).toBe(1);
        expect(s.chunks[0].data.length).toBe(5);
        expect(s.chunks[0].data[0]).toBe(0x01);
        expect(s.chunks[0].data[2]).toBe(0x01);
        expect(s.chunks[0].data[3]).toBe(0x03);
        expect(s.chunks[0].data[4]).toBe(0x03);
        expect(s.chunks[0].isFinal).toBe(true);
    });

    it('skips leading and trailing deselected files and sets isFinal properly', async () => {
        const files = [
            { file: createMockFile(2, 0x01), path: 'a.bin' },
            { file: createMockFile(3, 0x02), path: 'b.bin' },
            { file: createMockFile(4, 0x03), path: 'c.bin' },
        ];
        const s = createSenderState(files, 1024, [false, true, false]);

        await pushNextFileChunk(s);

        // Should skip a.bin and c.bin, only batch b.bin.
        // Total bytes = 3.
        expect(s.chunks.length).toBe(1);
        expect(s.chunks[0].data.length).toBe(3);
        expect(s.chunks[0].data.every(b => b === 0x02)).toBe(true);
        expect(s.chunks[0].isFinal).toBe(true);
    });

    function productionState(file: File, postMessage = vi.fn()): TransferState {
        return {
            selectedFiles: [{ file, path: file.name }],
            senderReadingInProgress: false,
            webrtc: undefined,
            useReceiverProgress: false,
            rawBytesTransferred: 0,
            receiverReportedProgress: 0,
            currentFileIndex: 0,
            fileOffset: 0,
            p2pSelectedFiles: [true],
            CHUNK_SIZE: 128 * 1024,
            MAX_INFLIGHT: 1,
            pendingWorkerChunks: 0,
            encryptSequence: 0,
            worker: { postMessage },
            flowState: 'STREAMING',
            log: vi.fn(),
        } as unknown as TransferState;
    }

    it('limits outstanding data before the receiver sends its first progress update', async () => {
        const file = {
            name: 'test.bin',
            size: 1,
            slice: () => ({ arrayBuffer: async () => new ArrayBuffer(1) }),
        } as unknown as File;
        const postMessage = vi.fn();
        const state = productionState(file, postMessage);
        state.rawBytesTransferred = 16 * 1024 * 1024 + 1;
        state.webrtc = { waitForBufferDrain: vi.fn().mockResolvedValue(undefined) } as unknown as typeof state.webrtc;
        let release!: () => void;
        state.waitForReceiverProgress = vi.fn(() => new Promise<void>((resolve) => { release = resolve; }));

        const reading = pushNextFileChunk(state);
        await Promise.resolve();
        expect(state.waitForReceiverProgress).toHaveBeenCalledWith(1);
        expect(postMessage).not.toHaveBeenCalled();
        release();
        await reading;
        expect(postMessage).toHaveBeenCalledOnce();
    });

    it('production sender aborts instead of silently accepting a short read', async () => {
        const file = {
            name: 'changing.bin',
            size: 10,
            slice: () => ({ arrayBuffer: async () => new ArrayBuffer(5) }),
        } as unknown as File;
        const postMessage = vi.fn();
        const state = productionState(file, postMessage);

        await pushNextFileChunk(state);

        expect(state.flowState).toBe('ERROR');
        expect(state.sourceError).toBe('changing.bin');
        expect(state.pendingWorkerChunks).toBe(0);
        expect(postMessage).not.toHaveBeenCalled();
    });

    it('production sender transfers an exact-span file buffer without another copy', async () => {
        const sourceBuffer = new ArrayBuffer(8);
        new Uint8Array(sourceBuffer).fill(0x5a);
        const file = {
            name: 'exact.bin',
            size: sourceBuffer.byteLength,
            slice: () => ({ arrayBuffer: async () => sourceBuffer }),
        } as unknown as File;
        const postMessage = vi.fn();
        const state = productionState(file, postMessage);

        await pushNextFileChunk(state);

        expect(state.flowState).toBe('STREAMING');
        expect(postMessage).toHaveBeenCalledOnce();
        expect(postMessage.mock.calls[0][1]).toEqual([sourceBuffer]);
        expect(postMessage.mock.calls[0][0].payload.chunk.buffer).toBe(sourceBuffer);
    });
});

it('times out a stalled source and drops a late read result', async () => {
    vi.useFakeTimers();
    try {
        let release!: (buffer: ArrayBuffer) => void;
        const pending = new Promise<ArrayBuffer>(resolve => { release = resolve; });
        const file = { name: 'slow.txt', size: 8, slice: () => ({ arrayBuffer: () => pending }) } as File;
        const state = createSenderState([{ file, path: file.name }]);
        state.showToast = vi.fn();
        const read = pushNextFileChunk(state);
        await vi.advanceTimersByTimeAsync(90_001);
        await read;
        expect(state.flowState).toBe('ERROR');
        expect(state.showToast).toHaveBeenCalledWith('Timed out reading slow.txt');
        release(new ArrayBuffer(8));
        await Promise.resolve();
        expect(state.chunks).toHaveLength(0);
    } finally {
        vi.useRealTimers();
    }
});
