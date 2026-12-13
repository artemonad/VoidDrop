/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock isTauri
vi.mock('$lib/isTauri', () => ({ isTauri: vi.fn(() => false) }));

// Mock Tauri plugins (they won't be available in test)
vi.mock('@tauri-apps/plugin-dialog', () => ({
    save: vi.fn(),
    open: vi.fn(),
}));
vi.mock('@tauri-apps/plugin-fs', () => ({
    writeFile: vi.fn(),
    mkdir: vi.fn(),
}));

describe('tauriFs', () => {
    it('locks cancellation only when a buffered native download is ready to close', async () => {
        const { isTauri } = await import('$lib/isTauri');
        const { save } = await import('@tauri-apps/plugin-dialog');
        const { saveFile, TauriWritableFileStream } = await import('$lib/tauriFs');
        const commit = vi.fn();
        vi.mocked(isTauri).mockReturnValueOnce(true);
        vi.mocked(save).mockResolvedValueOnce('test.zip');
        const write = vi.spyOn(TauriWritableFileStream.prototype, 'write').mockResolvedValue();
        const close = vi.spyOn(TauriWritableFileStream.prototype, 'close').mockResolvedValue();
        try {
            await saveFile('test.zip', new Uint8Array([1]), undefined, commit);
            expect(commit).toHaveBeenCalledOnce();
            expect(write).toHaveBeenCalledBefore(commit);
            expect(commit).toHaveBeenCalledBefore(close);
        } finally {
            vi.restoreAllMocks();
        }
    });

    describe('saveFile (browser fallback)', () => {
        let createObjectURLSpy: ReturnType<typeof vi.fn>;
        let revokeObjectURLSpy: ReturnType<typeof vi.fn>;

        beforeEach(() => {
            // Setup DOM mocks for browser fallback
            createObjectURLSpy = vi.fn(() => 'blob:mock-url');
            revokeObjectURLSpy = vi.fn();
            globalThis.URL.createObjectURL = createObjectURLSpy as typeof URL.createObjectURL;
            globalThis.URL.revokeObjectURL = revokeObjectURLSpy as typeof URL.revokeObjectURL;

            // Mock document.createElement to return a link element
            const mockLink = {
                href: '',
                download: '',
                style: { display: '' },
                click: vi.fn(),
            };
            vi.spyOn(document, 'createElement').mockReturnValue(mockLink as any);
            vi.spyOn(document.body, 'appendChild').mockReturnValue(null as any);
            vi.spyOn(document.body, 'removeChild').mockReturnValue(null as any);
        });

        afterEach(() => {
            vi.useRealTimers();
            vi.restoreAllMocks();
        });

        it('creates a download link with correct filename (Uint8Array)', async () => {
            const { saveFile } = await import('$lib/tauriFs');
            const data = new Uint8Array([1, 2, 3, 4]);

            vi.useFakeTimers();
            const promise = saveFile('test.bin', data);

            const link = (document.createElement as any).mock.results[0].value;
            expect(link.download).toBe('test.bin');
            expect(link.click).toHaveBeenCalled();
            expect(createObjectURLSpy).toHaveBeenCalledOnce();

            await promise;
            expect(revokeObjectURLSpy).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(100);
            expect(revokeObjectURLSpy).toHaveBeenCalledOnce();
        });

        it('creates a download link with Blob data', async () => {
            const { saveFile } = await import('$lib/tauriFs');
            const data = new Blob(['hello world'], { type: 'text/plain' });

            vi.useFakeTimers();
            const promise = saveFile('test.txt', data);
            await vi.advanceTimersByTimeAsync(100);
            await promise;

            const link = (document.createElement as any).mock.results[0].value;
            expect(link.download).toBe('test.txt');
            expect(link.click).toHaveBeenCalled();
        });
    });

    describe('sanitizeRelativePath', () => {
        it('preserves long valid names and extensions when shortening UTF-8 names', async () => {
            const { sanitizeRelativePath } = await import('$lib/tauriFs');
            const valid = 'a'.repeat(240) + '.txt';
            const shortened = sanitizeRelativePath('ж'.repeat(140) + '.txt');
            expect(sanitizeRelativePath(valid)).toBe(valid);
            expect(shortened.endsWith('.txt')).toBe(true);
            expect(new TextEncoder().encode(shortened).length).toBeLessThanOrEqual(255);
        });

        it('handles standard relative paths', async () => {
            const { sanitizeRelativePath } = await import('$lib/tauriFs');
            expect(sanitizeRelativePath('foo/bar/baz.txt')).toBe('foo/bar/baz.txt');
        });

        it('completely blocks and strips path traversal (..)', async () => {
            const { sanitizeRelativePath } = await import('$lib/tauriFs');
            expect(sanitizeRelativePath('../../etc/passwd')).toBe('etc/passwd');
            expect(sanitizeRelativePath('foo/../bar')).toBe('foo/bar');
            expect(sanitizeRelativePath('a/b/../../c')).toBe('a/b/c');
            expect(sanitizeRelativePath('..')).toBe('');
        });

        it('normalizes Windows path separators and eliminates traversal', async () => {
            const { sanitizeRelativePath } = await import('$lib/tauriFs');
            expect(sanitizeRelativePath('foo\\bar\\baz.txt')).toBe('foo/bar/baz.txt');
            expect(sanitizeRelativePath('..\\..\\etc\\passwd')).toBe('etc/passwd');
            expect(sanitizeRelativePath('foo\\..\\bar')).toBe('foo/bar');
        });

        it('strips colons to neutralize Windows drive letters and URI schemes', async () => {
            const { sanitizeRelativePath } = await import('$lib/tauriFs');
            expect(sanitizeRelativePath('C:\\Windows\\System32')).toBe('C/Windows/System32');
            expect(sanitizeRelativePath('http://example.com/file')).toBe('http/example.com/file');
        });

        it('skips empty, single dot (.), and leading/trailing/multiple slashes', async () => {
            const { sanitizeRelativePath } = await import('$lib/tauriFs');
            expect(sanitizeRelativePath('/absolute/path/')).toBe('absolute/path');
            expect(sanitizeRelativePath('./relative/path/.')).toBe('relative/path');
            expect(sanitizeRelativePath('///foo////bar///')).toBe('foo/bar');
        });

        it('handles empty and undefined inputs', async () => {
            const { sanitizeRelativePath } = await import('$lib/tauriFs');
            expect(sanitizeRelativePath('')).toBe('');
            expect(sanitizeRelativePath(null as any)).toBe('');
            expect(sanitizeRelativePath(undefined as any)).toBe('');
        });

        it('normalizes Windows reserved names, controls, and trailing aliases', async () => {
            const { sanitizeRelativePath } = await import('$lib/tauriFs');
            expect(sanitizeRelativePath('CON.txt')).toBe('_CON.txt');
            expect(sanitizeRelativePath('folder/name. ')).toBe('folder/name');
            expect(sanitizeRelativePath('bad\u0000name?.txt')).toBe('bad_name_.txt');
        });
    });
});

const ipc = vi.hoisted(() => ({ invoke: vi.fn(), close: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({
    invoke: ipc.invoke,
    Resource: class {
        constructor(readonly rid: number) {}
        async close() { ipc.close(this.rid); }
    },
}));

it.each(['open_source', 'read_source'])('isolates a retry while the old %s is pending', async delayed => {
    const { TauriFile } = await import('$lib/tauriFs');
    const file = new TauriFile('same.txt', 8, 'same.txt', 'same.txt', null);
    const first = new AbortController();
    const retry = new AbortController();
    let opened = 0;
    let release!: () => void;
    ipc.close.mockClear();
    ipc.invoke.mockImplementation(async (name, args) => {
        const rid = name === 'open_source' ? ++opened : args.rid;
        if (name === delayed && rid === 1) await new Promise<void>(resolve => { release = resolve; });
        return name === 'open_source' ? rid : new ArrayBuffer(args.length);
    });
    const old = file.readRange(4, 8, first.signal);
    await vi.waitFor(() => expect(release).toBeDefined());
    first.abort();
    await file.readRange(0, 4, retry.signal);
    release();
    await expect(old).rejects.toMatchObject({ name: 'AbortError' });
    expect(ipc.close.mock.calls).toEqual([[1]]);
    await file.readRange(4, 8, retry.signal);
    expect(opened).toBe(2);
    expect(ipc.close.mock.calls).toEqual([[1], [2]]);
});
