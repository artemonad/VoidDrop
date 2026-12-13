/**
 * File trees and dropped-directory traversal for uploads and downloads.
 */

export type FileWithMeta = {
    file: File;
    path: string;
};

import { isJunkFile } from './junkFilter';

export type TreeNode = {
    name: string;
    path: string;
    isDirectory: boolean;
    children: Record<string, TreeNode>;
    size: number;
    originalIndex?: number;
    allOriginalIndexes: number[];
};

/**
 * Build a hierarchical file tree from a flat list of FileWithMeta items.
 */
export function buildFileTree(files: FileWithMeta[]): TreeNode {
    return buildManifestFileTree(files.map(({ path, file }) => ({ path, size: file.size })));
}

/**
 * Build a hierarchical file tree from manifest file entries (path + size).
 * Used by the download page where we have no File objects.
 */
export function buildManifestFileTree(files: { path: string; size: number }[]): TreeNode {
    const root: TreeNode = {
        name: 'root',
        path: '',
        isDirectory: true,
        children: Object.create(null),
        size: 0,
        allOriginalIndexes: [],
    };

    for (let i = 0; i < files.length; i++) {
        const item = files[i];
        const parts = item.path.split('/');
        let current = root;
        current.size += item.size;
        current.allOriginalIndexes.push(i);

        for (let j = 0; j < parts.length; j++) {
            const part = parts[j];
            if (j === parts.length - 1) {
                current.children[part] = {
                    name: part,
                    path: item.path,
                    isDirectory: false,
                    children: Object.create(null),
                    size: item.size,
                    originalIndex: i,
                    allOriginalIndexes: [i],
                };
            } else {
                if (!current.children[part]) {
                    current.children[part] = {
                        name: part,
                        path: parts.slice(0, j + 1).join('/'),
                        isDirectory: true,
                        children: Object.create(null),
                        size: 0,
                        allOriginalIndexes: [],
                    };
                }
                current = current.children[part];
                current.size += item.size;
                current.allOriginalIndexes.push(i);
            }
        }
    }
    return root;
}

/**
 * Recursively traverse a dropped directory entry to collect all files.
 * Handles the spec limitation where readEntries() may not return all entries in one call.
 */
export async function traverseDropEntry(
    entry: FileSystemEntry,
    path: string,
    consume: (path: string) => void = () => {},
    onSkip: () => void = () => {},
): Promise<FileWithMeta[]> {
    const results: FileWithMeta[] = [];
    async function visit(item: FileSystemEntry, prefix: string) {
        if (isJunkFile(item.name)) { onSkip(); return; }
        if (item.isFile) {
            consume(prefix + item.name);
            const file = await new Promise<File>((resolve, reject) => {
                (item as FileSystemFileEntry).file(resolve, reject);
            });
            results.push({ file, path: prefix + file.name });
        } else if (item.isDirectory) {
            const reader = (item as FileSystemDirectoryEntry).createReader();
            const childPath = prefix + item.name + '/';
            while (true) {
                const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
                if (!batch.length) break;
                for (const child of batch) await visit(child, childPath);
            }
        }
    }
    await visit(entry, path);
    return results;
}

/**
 * Maximum manifest size in bytes (before AEAD encryption overhead).
 * Must fit in the first Range fetch (1MB) minus header (26B), AEAD tag (16B), nonce (24B), stream header (24B).
 */
export const MAX_MANIFEST_BYTES = 900_000;

/**
 * Build a manifest object for the crypto worker.
 */
export function buildManifest(files: FileWithMeta[], totalSize: number) {
    const isSingle = files.length === 1;
    let name: string | undefined = undefined;
    if (files.length > 0) {
        const firstPath = files[0].path;
        const parts = firstPath.split('/');
        if (parts.length > 1) {
            const potentialName = parts[0];
            const allShareFirstSegment = files.every((f) => f.path.startsWith(potentialName + '/'));
            if (allShareFirstSegment && potentialName.trim() !== '') {
                name = potentialName;
            }
        }
        if (!name) {
            const firstFile = files[0].file.name;
            const lastDot = firstFile.lastIndexOf('.');
            const baseName = lastDot > 0 ? firstFile.substring(0, lastDot) : firstFile;
            name = `${baseName.slice(0, 248)}-bundle`;
        }
    }

    return {
        type: isSingle ? 'single' : 'bundle',
        name,
        totalSize,
        files: files.map((f) => ({
            path: f.path,
            size: f.file.size,
            mime: f.file.type || undefined,
        })),
    };
}

/**
 * Estimate the CBOR-encoded size of the manifest.
 * Used as a scan budget. Session creation checks the actual encoded size.
 */
export function estimateManifestSize(files: FileWithMeta[]): number {
    // Base overhead: type string, totalSize number, "files" array key
    let size = 30;
    for (const f of files) {
        // Per-file: CBOR map overhead (~10B) + path + size (8B) + mime
        size += 10 + new TextEncoder().encode(f.path).length + 8;
        if (f.file.type) size += new TextEncoder().encode(f.file.type).length + 5;
    }
    return size;
}
