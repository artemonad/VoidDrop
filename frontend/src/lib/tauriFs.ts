/**
 * Native file system operations for Tauri desktop app.
 * Falls back to browser download when not running in Tauri.
 */
import { isTauri } from '$lib/isTauri';
export { isTauri };
import type { FileWithMeta } from './fileTree';
import { isJunkFile } from './junkFilter';

// ─── Tauri File shim classes for lazy loading ──────────────────────────

export class TauriFile {
    readonly type = '';
    private source?: {
        resource: import('@tauri-apps/api/core').Resource;
        signal: AbortSignal;
        release: () => void;
    };

    constructor(
        readonly name: string,
        readonly size: number,
        readonly path: string,
        readonly webkitRelativePath: string,
        private readonly modifiedMs: number | null,
    ) {}

    async readRange(offset: number, end: number, signal: AbortSignal): Promise<ArrayBuffer> {
        const { invoke, Resource } = await import('@tauri-apps/api/core');
        signal.throwIfAborted();
        let source = this.source;
        if (!source || source.signal !== signal) {
            const rid = await invoke<number>('open_source', {
                path: this.path, size: this.size, modifiedMs: this.modifiedMs,
            });
            const resource = new Resource(rid);
            let closed = false;
            const release = () => {
                if (closed) return;
                closed = true;
                signal.removeEventListener('abort', release);
                if (this.source?.resource === resource) this.source = undefined;
                void resource.close().catch(console.warn);
            };
            if (signal.aborted) {
                release();
                signal.throwIfAborted();
            }
            this.source = source = { resource, signal, release };
            signal.addEventListener('abort', release, { once: true });
        }
        try {
            const data = await invoke<ArrayBuffer>('read_source', {
                rid: source.resource.rid, offset, length: end - offset,
            });
            signal.throwIfAborted();
            if (end === this.size) source.release();
            return data;
        } catch (error) {
            source.release();
            throw error;
        }
    }
}

// ─── Recursive Directory Explorer ─────────────────────────────────────

export async function readDirRecursive(
    dirPath: string,
    consume: (path: string) => void,
    onSkip: () => void = () => {},
): Promise<FileWithMeta[]> {
    const { readDir, stat } = await import('@tauri-apps/plugin-fs');
    const { join, basename } = await import('@tauri-apps/api/path');

    const results: FileWithMeta[] = [];

    async function visit(directory: string, prefix: string) {
        for (const entry of await readDir(directory)) {
            if (entry.isSymlink || isJunkFile(entry.name)) { onSkip(); continue; }
            const relativePath = prefix + entry.name;
            if (entry.isDirectory) {
                await visit(await join(directory, entry.name), `${relativePath}/`);
            } else if (entry.isFile) {
                consume(relativePath);
                const fullPath = await join(directory, entry.name);
                const fileInfo = await stat(fullPath);
                const file = new TauriFile(entry.name, fileInfo.size, fullPath, relativePath, fileInfo.mtime?.getTime() ?? null);
                results.push({ file: file as unknown as File, path: relativePath });
            }
        }
    }

    const root = await basename(dirPath);
    await visit(dirPath, root ? root + '/' : '');
    return results;
}

export async function getTauriFilesFromPaths(
    paths: string[],
    consume: (path: string) => void = () => {},
): Promise<FileWithMeta[]> {
    const { stat } = await import('@tauri-apps/plugin-fs');
    const { basename } = await import('@tauri-apps/api/path');

    const results: FileWithMeta[] = [];
    for (const path of paths) {
        const name = await basename(path);
        consume(name);
        const fileInfo = await stat(path);
        const file = new TauriFile(name, fileInfo.size, path, name, fileInfo.mtime?.getTime() ?? null);
        results.push({
            file: file as unknown as File,
            path: name
        });
    }
    return results;
}

// ─── Tauri directory handle shim for P2P / Cloud downloads ─────────────

export class TauriWritableFileStream {
    filePath: string;
    isInitialized: boolean = false;
    seekOffset: number = 0;
    private readonly transferId = crypto.randomUUID().replaceAll("-", "");

    private bufferQueue: Uint8Array[] = [];
    private bufferSize: number = 0;
    private readonly BUFFER_THRESHOLD = 16 * 1024 * 1024; // 16MB buffer threshold for async off-thread writes
    private flushChain: Promise<void> = Promise.resolve();
    private flushFailure: unknown = null;
    private closePromise: Promise<void> | null = null;
    private abortPromise: Promise<void> | null = null;
    private closed = false;
    private aborted = false;

    constructor(filePath: string, options?: { keepExistingData?: boolean; seekOffset?: number }, private readonly exclusive = false) {
        this.filePath = filePath;
        this.seekOffset = options?.seekOffset ?? 0;
    }

    async write(chunk: Uint8Array): Promise<void> {
        if (this.closed || this.aborted) {
            throw new Error("Cannot write to a closed file stream");
        }
        if (this.flushFailure) {
            throw this.flushFailure;
        }
        this.bufferQueue.push(chunk);
        this.bufferSize += chunk.length;

        if (this.bufferSize >= this.BUFFER_THRESHOLD) {
            await this.queueFlush();
        }
    }

    private queueFlush(): Promise<void> {
        const task = this.flushChain.then(async () => {
            if (this.flushFailure) throw this.flushFailure;
            await this.flushBuffer();
        });
        this.flushChain = task.catch((err) => {
            this.flushFailure ??= err;
        });
        return task;
    }

    flush(): Promise<void> {
        return this.queueFlush();
    }

    private async flushBuffer(): Promise<void> {
        if (this.bufferSize === 0) return;

        // Detach the current batch before awaiting IPC. Chunks appended by another
        // caller while the write is in flight remain queued for the next flush.
        const queued = this.bufferQueue;
        const queuedSize = this.bufferSize;
        this.bufferQueue = [];
        this.bufferSize = 0;

        // Avoid allocation and copying if only 1 chunk in queue
        let merged: Uint8Array;
        if (queued.length === 1) {
            merged = queued[0];
        } else {
            merged = new Uint8Array(queuedSize);
            let offset = 0;
            for (const buf of queued) {
                merged.set(buf, offset);
                offset += buf.length;
            }
        }

        const { invoke } = await import('@tauri-apps/api/core');
        await invoke('tauri_write_chunk', merged, {
            headers: {
                'Content-Type': 'application/octet-stream',
                'x-file-path': encodeURIComponent(this.filePath),
                'x-write-offset': this.seekOffset.toString(),
                'x-start': this.isInitialized ? 'false' : 'true',
                'x-transfer-id': this.transferId,
            }
        });

        this.isInitialized = true;
        this.seekOffset += queuedSize;
    }

    async close(): Promise<void> {
        if (this.aborted) throw new Error("Cannot close an aborted file stream");
        if (!this.closePromise) {
            this.closed = true;
            this.closePromise = (async () => {
                try {
                    await this.queueFlush();
                    if (this.aborted) throw new Error("Cannot close an aborted file stream");
                    const { invoke } = await import('@tauri-apps/api/core');
                    if (this.aborted) throw new Error("Cannot close an aborted file stream");
                    await invoke('tauri_finalize_file', {
                        path: this.filePath,
                        transferId: this.transferId,
                        length: this.seekOffset,
                        started: this.isInitialized,
                        exclusive: this.exclusive,
                    });
                } catch (error) {
                    await this.removeStage().catch(() => {});
                    throw error;
                }
            })();
        }
        return this.closePromise;
    }

    async abort(): Promise<void> {
        if (!this.abortPromise) {
            this.aborted = true;
            this.closed = true;
            this.bufferQueue = [];
            this.bufferSize = 0;
            this.abortPromise = (async () => {
                // Wait for an IPC write that may already be in flight, then remove only
                // our sidecar. The user's pre-existing destination is never touched.
                await this.flushChain;
                if (this.closePromise) await this.closePromise.catch(() => {});
                await this.removeStage();
            })();
        }
        return this.abortPromise;
    }

    private async removeStage(): Promise<void> {
        const { invoke } = await import('@tauri-apps/api/core');
        await invoke('tauri_abort_file', { path: this.filePath, transferId: this.transferId });
    }
}

class TauriFileHandle {
    filePath: string;
    constructor(filePath: string) {
        this.filePath = filePath;
    }

    async createWritable(options?: { keepExistingData?: boolean; seekOffset?: number }): Promise<TauriWritableFileStream> {
        return new TauriWritableFileStream(this.filePath, options, !options?.keepExistingData);
    }
}

export function sanitizeRelativePath(path: string): string {
    if (!path) return '';
    
    // Split by both forward slashes and backslashes
    const parts = path.split(/[/\\]/);
    const safeParts: string[] = [];
    const encoder = new TextEncoder();
    
    for (const part of parts) {
        // Strip out colons to neutralize Windows drive letters (e.g. C:) and URI schemes
        let trimmed = part.normalize('NFC').trim().replace(/:/g, '');
        // Skip empty, '.', or '..' components to prevent traversing up or invalid directory creation
        if (!trimmed || trimmed === '.' || trimmed === '..') {
            continue;
        }
        // Replace Windows-invalid/control characters and strip terminal dots/spaces,
        // which Windows silently aliases to another filename.
        trimmed = trimmed.replace(/[<>"|?*\u0000-\u001F]/g, '_').replace(/[. ]+$/g, '');
        if (!trimmed) continue;

        // Check for Windows reserved names con, prn, aux, nul, com1-9, lpt1-9
        const reserved = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\..*)?$/i;
        if (reserved.test(trimmed)) {
            trimmed = `_${trimmed}`;
        }

        if (encoder.encode(trimmed).length > 255) {
            const dot = trimmed.lastIndexOf('.');
            const extension = dot > 0 && encoder.encode(trimmed.slice(dot)).length <= 32 ? trimmed.slice(dot) : '';
            const stem = extension ? trimmed.slice(0, dot) : trimmed;
            let size = encoder.encode(extension).length;
            let shortened = '';
            for (const character of stem) {
                size += encoder.encode(character).length;
                if (size > 255) break;
                shortened += character;
            }
            trimmed = shortened.replace(/[. ]+$/g, '') + extension;
        }

        safeParts.push(trimmed);
    }
    
    return safeParts.join('/');
}

export class TauriDirHandle {
    dirPath: string;
    constructor(dirPath: string) {
        this.dirPath = dirPath;
    }

    async getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<TauriDirHandle> {
        const sanitizedName = sanitizeRelativePath(name);
        if (!sanitizedName) {
            throw new Error("Invalid or empty directory name");
        }
        const { join } = await import('@tauri-apps/api/path');
        const nextPath = await join(this.dirPath, sanitizedName);
        if (options?.create) {
            const { mkdir } = await import('@tauri-apps/plugin-fs');
            await mkdir(nextPath, { recursive: true }).catch(() => {});
        }
        return new TauriDirHandle(nextPath);
    }

    async getFileHandle(name: string, options?: { create?: boolean }): Promise<TauriFileHandle> {
        const sanitizedName = sanitizeRelativePath(name);
        if (!sanitizedName) {
            throw new Error("Invalid or empty file name");
        }
        const { join } = await import('@tauri-apps/api/path');
        const filePath = await join(this.dirPath, sanitizedName);
        if (options && options.create === false) {
            const { exists } = await import('@tauri-apps/plugin-fs');
            const fileExists = await exists(filePath);
            if (!fileExists) {
                const err = new Error(`File not found: ${filePath}`);
                err.name = "NotFoundError";
                throw err;
            }
        }
        return new TauriFileHandle(filePath);
    }
}

// ─── Exported Save Operations ─────────────────────────────────────────

/**
 * Save a single file using native Save As dialog (Tauri) or browser download (web).
 */
export async function saveFile(
    fileName: string, data: Uint8Array | Blob, signal?: AbortSignal, onCommit?: () => void,
): Promise<void> {
    signal?.throwIfAborted();
    let safeName = fileName;
    const lastSlash = Math.max(fileName.lastIndexOf('/'), fileName.lastIndexOf('\\'));
    if (lastSlash !== -1) {
        safeName = fileName.substring(lastSlash + 1);
    }
    safeName = safeName.trim();
    if (!safeName || safeName === '..' || safeName === '.') {
        safeName = 'downloaded_file';
    }
    if (isTauri()) {
        return saveFileTauri(safeName, data, signal, onCommit);
    }
    onCommit?.();
    return saveFileBrowser(safeName, data);
}

export class SaveCancelledError extends Error {
    constructor(message = 'Save cancelled by user') {
        super(message);
        this.name = 'SaveCancelledError';
    }
}

async function saveFileTauri(
    fileName: string, data: Uint8Array | Blob, signal?: AbortSignal, onCommit?: () => void,
): Promise<void> {
    const { save } = await import('@tauri-apps/plugin-dialog');
    signal?.throwIfAborted();

    const path = await save({
        defaultPath: fileName,
        filters: [{
            name: 'All Files',
            extensions: ['*'],
        }],
    });

    signal?.throwIfAborted();
    if (!path) throw new SaveCancelledError();

    const stream = new TauriWritableFileStream(path);
    try {
        if (data instanceof Blob) {
            const chunkSize = 16 * 1024 * 1024; // 16MB
            let offset = 0;
            while (offset < data.size) {
                const slice = data.slice(offset, offset + chunkSize);
                const chunk = new Uint8Array(await slice.arrayBuffer());
                signal?.throwIfAborted();
                await stream.write(chunk);
                offset += chunkSize;
            }
        } else {
            await stream.write(data);
        }
        signal?.throwIfAborted();
        onCommit?.();
        await stream.close();
    } catch (error) {
        await stream.abort().catch(() => {});
        throw error;
    }
}

function saveFileBrowser(fileName: string, data: Uint8Array | Blob): Promise<void> {
    const blob = data instanceof Blob ? data : new Blob([data as BlobPart]);
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    a.style.display = 'none';
    document.body.appendChild(a);
    try {
        a.click();
    } finally {
        setTimeout(() => {
            URL.revokeObjectURL(url);
            document.body.removeChild(a);
        }, 100);
    }
    return Promise.resolve();
}
