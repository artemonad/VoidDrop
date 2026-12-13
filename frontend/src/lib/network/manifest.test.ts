import { describe, it, expect } from 'vitest';
import type { ContainerManifest } from './manifest';
import { encode, decode } from 'cbor-x';
import { validateManifest } from '../transfer/manifestValidation';

describe('Manifest Encoding', () => {
    it('correctly encodes and decodes a single file manifest', () => {
        const manifest: ContainerManifest = {
            type: 'single',
            totalSize: 1024,
            files: [{ path: 'test.png', size: 1024, mime: 'image/png' }]
        };
        const bytes = encode(manifest);
        expect(bytes).toBeInstanceOf(Uint8Array);
        const decoded = validateManifest(decode(bytes));
        expect(decoded.type).toBe('single');
        expect(decoded.totalSize).toBe(1024);
        expect(decoded.files.length).toBe(1);
        expect(decoded.files[0].path).toBe('test.png');
        expect(decoded.files[0].size).toBe(1024);
        expect(decoded.files[0].mime).toBe('image/png');
    });

    it('correctly encodes and decodes a bundle manifest with deep nesting', () => {
        const manifest: ContainerManifest = {
            type: 'bundle',
            totalSize: 7_000_000,
            files: [
                { path: 'Documents/Report.pdf', size: 1_000_000 },
                { path: 'Images/Vacation/1.jpg', size: 2_500_000 },
                { path: 'Images/Vacation/2.jpg', size: 3_500_000 },
                { path: 'Images/Vacation/sub/deep/3.png', size: 0 }
            ]
        };
        const bytes = encode(manifest);
        const decoded = validateManifest(decode(bytes));
        expect(decoded.type).toBe('bundle');
        expect(decoded.totalSize).toBe(7_000_000);
        expect(decoded.files.length).toBe(4);
        expect(decoded.files[3].size).toBe(0);
        expect(decoded.files[3].path).toBe('Images/Vacation/sub/deep/3.png');
    });

    it('handles empty mime fields gracefully', () => {
        const manifest: ContainerManifest = {
            type: 'single',
            totalSize: 42,
            files: [{ path: 'noext', size: 42 }]
        };
        const decoded = validateManifest(decode(encode(manifest)));
        expect(decoded.files[0].mime).toBeUndefined();
    });

    it('handles a bundle with 1000 files', () => {
        const files = Array.from({ length: 1000 }, (_, i) => ({
            path: `folder/subfolder/file_${i.toString().padStart(4, '0')}.bin`,
            size: 1024 * (i + 1)
        }));
        const totalSize = files.reduce((acc, f) => acc + f.size, 0);
        const manifest: ContainerManifest = { type: 'bundle', totalSize, files };

        const bytes = encode(manifest);
        const decoded = validateManifest(decode(bytes));
        expect(decoded.files.length).toBe(1000);
        expect(decoded.totalSize).toBe(totalSize);
        expect(decoded.files[999].path).toBe('folder/subfolder/file_0999.bin');
    });

    it('preserves Unicode filenames', () => {
        const manifest: ContainerManifest = {
            type: 'single',
            totalSize: 100,
            files: [{ path: 'documents/report 📊.pdf', size: 100 }]
        };
        const decoded = validateManifest(decode(encode(manifest)));
        expect(decoded.files[0].path).toBe('documents/report 📊.pdf');
    });

    it('preserves exact byte sizes for large files', () => {
        const manifest: ContainerManifest = {
            type: 'single',
            totalSize: Number.MAX_SAFE_INTEGER,
            files: [{ path: 'huge.iso', size: Number.MAX_SAFE_INTEGER }]
        };
        const decoded = validateManifest(decode(encode(manifest)));
        expect(decoded.files[0].size).toBe(Number.MAX_SAFE_INTEGER);
        expect(decoded.totalSize).toBe(Number.MAX_SAFE_INTEGER);
    });
});
