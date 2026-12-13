import type { SimpleStreamWriter } from './transferState.svelte';

const ZIP32_LIMIT = 0xffffffff;
const UTF8_WITH_DESCRIPTOR = 0x0808;
const crcTable = Uint32Array.from({ length: 256 }, (_, byte) => {
    let crc = byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    return crc;
});

interface Entry {
    name: Uint8Array;
    offset: number;
    size: number;
    crc: number;
}

/** Write an uncompressed ZIP32 archive directly to a transactional file writer. */
export class StreamingZip {
    private offset = 0;
    private current?: Entry;
    private entries: Entry[] = [];
    private directorySize = 0;

    constructor(private readonly writer: SimpleStreamWriter) {}

    static fits(files: { path: string; size: number }[]): boolean {
        if (files.length >= 0xffff) return false;
        const encoder = new TextEncoder();
        return files.reduce((total, file) => total + file.size + 92 + 2 * encoder.encode(file.path).length, 22) < ZIP32_LIMIT;
    }

    private async write(bytes: Uint8Array): Promise<void> {
        if (this.offset + bytes.length >= ZIP32_LIMIT) throw new Error('The ZIP32 archive is too large');
        await this.writer.write(bytes);
        this.offset += bytes.length;
    }

    async open(path: string): Promise<void> {
        if (this.current) throw new Error('The previous ZIP entry is still open');
        const name = new TextEncoder().encode(path);
        if (name.length > 0xffff) throw new Error('ZIP entry name is too long');
        const header = new Uint8Array(30 + name.length);
        const view = new DataView(header.buffer);
        view.setUint32(0, 0x04034b50, true);
        view.setUint16(4, 20, true);
        view.setUint16(6, UTF8_WITH_DESCRIPTOR, true);
        view.setUint16(12, 0x0021, true); // 1980-01-01, minimum DOS date
        view.setUint16(26, name.length, true);
        header.set(name, 30);
        this.current = { name, offset: this.offset, size: 0, crc: 0xffffffff };
        await this.write(header);
    }

    async append(bytes: Uint8Array): Promise<void> {
        const entry = this.current;
        if (!entry) throw new Error('No ZIP entry is open');
        let crc = entry.crc;
        for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff];
        await this.write(bytes);
        entry.crc = crc;
        entry.size += bytes.length;
    }

    async closeEntry(): Promise<void> {
        const entry = this.current;
        if (!entry) throw new Error('No ZIP entry is open');
        const descriptor = new Uint8Array(16);
        const view = new DataView(descriptor.buffer);
        entry.crc = (entry.crc ^ 0xffffffff) >>> 0;
        view.setUint32(0, 0x08074b50, true);
        view.setUint32(4, entry.crc, true);
        view.setUint32(8, entry.size, true);
        view.setUint32(12, entry.size, true);
        await this.write(descriptor);
        this.entries.push(entry);
        this.directorySize += 46 + entry.name.length;
        this.current = undefined;
    }

    async finish(): Promise<void> {
        if (this.current) throw new Error('A ZIP entry is still open');
        const directoryStart = this.offset;
        const directory = new Uint8Array(this.directorySize + 22);
        const view = new DataView(directory.buffer);
        let cursor = 0;
        for (const entry of this.entries) {
            view.setUint32(cursor, 0x02014b50, true);
            view.setUint16(cursor + 4, 20, true);
            view.setUint16(cursor + 6, 20, true);
            view.setUint16(cursor + 8, UTF8_WITH_DESCRIPTOR, true);
            view.setUint16(cursor + 14, 0x0021, true);
            view.setUint32(cursor + 16, entry.crc, true);
            view.setUint32(cursor + 20, entry.size, true);
            view.setUint32(cursor + 24, entry.size, true);
            view.setUint16(cursor + 28, entry.name.length, true);
            view.setUint32(cursor + 42, entry.offset, true);
            directory.set(entry.name, cursor + 46);
            cursor += 46 + entry.name.length;
        }
        view.setUint32(cursor, 0x06054b50, true);
        view.setUint16(cursor + 8, this.entries.length, true);
        view.setUint16(cursor + 10, this.entries.length, true);
        view.setUint32(cursor + 12, this.directorySize, true);
        view.setUint32(cursor + 16, directoryStart, true);
        await this.write(directory);
    }
}
