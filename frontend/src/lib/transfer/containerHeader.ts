const MAGIC = new TextEncoder().encode("VDDP01\0\0");

export const MAX_FRAME_BYTES = 1024 * 1024;

export function containerFrameLimit(header: Uint8Array): number {
    const limit = new DataView(header.buffer, header.byteOffset, header.byteLength).getUint32(18, true);
    if (limit < 17 || limit > MAX_FRAME_BYTES) throw new Error("Invalid encrypted frame limit");
    return limit;
}

export function parseContainerHeader(bytes: Uint8Array, flags: 0 | 1): number {
    if (bytes.length < 26 || !MAGIC.every((byte, index) => byte === bytes[index])) {
        throw new Error("Invalid VoidDrop container header");
    }
    const header = new DataView(bytes.buffer, bytes.byteOffset, 26);
    if (header.getUint16(8, true) !== 1 || header.getUint16(10, true) !== flags ||
        header.getUint16(12, true) !== 1) {
        throw new Error("Unsupported VoidDrop container format");
    }
    containerFrameLimit(bytes);
    const length = header.getUint32(22, true);
    if (length < 40) throw new Error("Invalid encrypted manifest length");
    return length;
}
