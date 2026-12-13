import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { hkdfSync } from 'node:crypto';
import { initSync } from '../../../../crypto-worker/pkg/crypto_worker.js';
import { parseContainerHeader } from '../transfer/containerHeader';
import type { CryptoWorkerMessage } from './types';

const manifest = { type: 'single', files: [{ path: 'пример.bin', size: 3 }], totalSize: 3 };
const fileId = 'fixture';
const psk = new Uint8Array(32).fill(19);
let receive: (message: CryptoWorkerMessage) => void;
let dispatch: (event: MessageEvent<CryptoWorkerMessage>) => void;

function send(type: CryptoWorkerMessage['type'], sessionId: string, payload?: unknown) {
    return new Promise<CryptoWorkerMessage>(resolve => {
        receive = resolve;
        dispatch(new MessageEvent('message', { data: structuredClone({ type, sessionId, payload }) }));
    });
}

beforeAll(async () => {
    initSync({ module: readFileSync('../crypto-worker/pkg/crypto_worker_bg.wasm') });
    const ready = new Promise<CryptoWorkerMessage>(resolve => { receive = resolve; });
    vi.stubGlobal('self', { crypto: globalThis.crypto });
    vi.stubGlobal('postMessage', (message: CryptoWorkerMessage) => receive(structuredClone(message)));
    await import('./crypto.worker');
    expect((await ready).type).toBe('WASM_LOADED');
    dispatch = self.onmessage as typeof dispatch;
});

afterAll(() => vi.unstubAllGlobals());

describe('production worker messages', () => {
    it('derives compatible offline keys and authenticates the header and encrypted manifest', async () => {
        const result = await send('INIT_OFFLINE_ENCRYPT', 'writer', { psk, fileId, manifest });
        expect(result.type).toBe('RESULT_ENCRYPT_MANIFEST');
        const { header, mkBytes, segBytes, manifestCiphertext, streamHeader } = result.payload;
        expect(parseContainerHeader(header, 1)).toBe(manifestCiphertext.length);
        expect(() => parseContainerHeader(header, 0)).toThrow();
        const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
        expect(view.getUint32(14, true)).toBe(16 * 1024 * 1024);
        expect(view.getUint32(18, true)).toBe(32768);
        for (const limit of [0, 16, 1_048_577]) {
            const invalid = new Uint8Array(header);
            new DataView(invalid.buffer).setUint32(18, limit, true);
            expect(() => parseContainerHeader(invalid, 1)).toThrow('frame limit');
        }
        const salt = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('voiddrop-v1-offline-' + fileId));
        for (const [label, bytes] of [['manifest', mkBytes], ['s3-seg-base', segBytes]] as const) {
            expect(bytes).toEqual(new Uint8Array(hkdfSync('sha256', psk, new Uint8Array(salt), label, 32)));
        }
        const input = { header, manifestCiphertext, streamHeader, fileId, psk };
        const read = await send('INIT_OFFLINE_DECRYPT', 'reader', input);
        expect(read.payload.manifest).toEqual({ ...manifest, offline: true });
        for (const change of [{ fileId: 'other' }, { psk: new Uint8Array(32) },
            { header: Uint8Array.from(new Uint8Array(header), (v, i) => i === 0 ? v ^ 1 : v) },
            { manifestCiphertext: Uint8Array.from(new Uint8Array(manifestCiphertext), (v, i) => i === 24 ? v ^ 1 : v) }]) {
            expect((await send('INIT_OFFLINE_DECRYPT', 'bad', { ...input, ...change })).type).toBe('ERROR');
        }
    });

    it.each([0, 1, 32751])('round-trips %i bytes after the real P2P handshake', async length => {
        const keys = await send('HANDSHAKE_PQC_GENERATE', 'receiver');
        expect(keys.type, String(keys.payload)).toBe('RESULT_PQC_KEY');
        const handshake = await send('HANDSHAKE_PQC_ENCAPSULATE', 'sender', { psk, publicKey: keys.payload });
        expect(handshake.type, String(handshake.payload)).toBe('RESULT_PQC_CIPHERTEXT');
        expect((await send('HANDSHAKE_PQC_DECAPSULATE', 'receiver', { psk, ciphertext: handshake.payload })).type).toBe('RESULT_PQC_STATUS');
        const result = await send('INIT_ENCRYPT_STREAM', 'sender', { manifest });
        expect(parseContainerHeader(result.payload.header, 0)).toBe(result.payload.manifestCiphertext.length);
        const read = await send('DECRYPT_MANIFEST', 'receiver', result.payload);
        expect(read.payload.manifest).toEqual(manifest);
        for (let seq = 0; seq < 2; seq++) {
            const chunk = crypto.getRandomValues(new Uint8Array(length));
            const isFinal = seq === 1;
            const encrypted = await send('ENCRYPT_CHUNK', 'sender', { chunk, seq, isFinal, useFraming: false });
            const damaged = new Uint8Array(encrypted.payload);
            damaged[0] ^= 1;
            expect((await send('DECRYPT_CHUNK', 'receiver', { chunk: damaged, seq, useFraming: false })).type).toBe('ERROR');
            const decrypted = await send('DECRYPT_CHUNK', 'receiver', { chunk: encrypted.payload, seq, useFraming: false });
            expect(decrypted.payload).toEqual(chunk);
            expect(decrypted.isFinal).toBe(isFinal);
            expect((await send('STREAM_DONE', 'receiver')).type).toBe(isFinal ? 'RESULT_STREAM_DONE' : 'ERROR');
        }
        for (const session of ['sender', 'receiver']) await send('CLEANUP_SESSION', session);
    });
});
