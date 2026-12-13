/** Reads length-prefixed frames without re-copying the unread response tail. */
export class EncryptedFrameReader {
    private header = new Uint8Array(4);
    private offset = 0;
    private frame: Uint8Array<ArrayBuffer> | undefined;

    constructor(private minFrameBytes: number, private maxFrameBytes: number) {}

    get pendingBytes(): number {
        return this.offset;
    }

    *read(data: Uint8Array): IterableIterator<Uint8Array<ArrayBuffer>> {
        let cursor = 0;
        while (cursor < data.length) {
            const target = this.frame ?? this.header;
            const size = Math.min(target.length - this.offset, data.length - cursor);
            target.set(data.subarray(cursor, cursor + size), this.offset);
            cursor += size;
            this.offset += size;
            if (this.offset !== target.length) continue;

            if (this.frame) {
                const complete = this.frame;
                this.frame = undefined;
                this.offset = 0;
                yield complete;
            } else {
                const length = new DataView(this.header.buffer).getUint32(0, true);
                if (length < this.minFrameBytes || length > this.maxFrameBytes) {
                    throw new Error(`Encrypted frame length is outside the allowed range: ${length}`);
                }
                const frame = new Uint8Array(this.header.length + length);
                frame.set(this.header);
                if (length === 0) {
                    this.offset = 0;
                    yield frame;
                } else {
                    this.frame = frame;
                }
            }
        }
    }
}
