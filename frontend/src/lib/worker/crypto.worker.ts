import _sodium from 'libsodium-wrappers';
import { encode, decode } from 'cbor-x';
import type { 
    CryptoWorkerMessage, InitEncryptPayload, EncapsulatePayload, DecapsulatePayload 
} from './types';
import init, * as pqcWasmModule from '../../../../crypto-worker/pkg/crypto_worker.js';

let sodium: typeof _sodium;
let pqcWasm: typeof pqcWasmModule;

interface StreamState {
    counter: number;
    nonceBase: Uint8Array;
}

interface SessionState {
    keys: { manifest: Uint8Array, segBase: Uint8Array } | null;
    encryptState: StreamState | null;
    decryptState: StreamState | null;
    lastTag?: number;
    tempDK?: Uint8Array;
    tempX25519Sk?: Uint8Array;
}
const sessions = new Map<string, SessionState>();

function getSession(id?: string): SessionState {
    const key = id || 'default';
    if (!sessions.has(key)) {
        sessions.set(key, { keys: null, encryptState: null, decryptState: null });
    }
    return sessions.get(key)!;
}

async function initCrypto() {
    await _sodium.ready;
    sodium = _sodium;

    // Do not advertise readiness when the WASM module failed to initialize.
    // Otherwise the first handshake crashes later with a misleading error.
    await init();
    pqcWasm = pqcWasmModule;

    postMessage({ id: 'SYSTEM', type: 'WASM_LOADED' });
}

function replaceKeys(session: SessionState, keys: SessionState["keys"]) {
    if (session.keys) {
        sodium.memzero(session.keys.manifest);
        sodium.memzero(session.keys.segBase);
    }
    session.keys = keys;
}

async function deriveSessionKeys(input: Uint8Array, context: string, segmentLabel: string) {
    const encoder = new TextEncoder();
    const salt = await crypto.subtle.digest("SHA-256", encoder.encode(context));
    const material = await crypto.subtle.importKey("raw", new Uint8Array(input), "HKDF", false, ["deriveBits"]);
    async function derive(label: string) {
        const bits = await crypto.subtle.deriveBits(
            { name: "HKDF", hash: "SHA-256", salt, info: encoder.encode(label) }, material, 256
        );
        return new Uint8Array(bits);
    }
    return { manifest: await derive("manifest"), segBase: await derive(segmentLabel) };
}

async function deriveKeys(session: SessionState, psk: Uint8Array, pqc: Uint8Array, x25519: Uint8Array) {
    const input = new Uint8Array(psk.length + pqc.length + x25519.length);
    input.set(psk);
    input.set(pqc, psk.length);
    input.set(x25519, psk.length + pqc.length);
    try {
        replaceKeys(session, await deriveSessionKeys(input, "voiddrop-v1", "p2p-seg-base"));
    } finally {
        sodium.memzero(input);
        sodium.memzero(pqc);
        sodium.memzero(x25519);
    }
}

let workerQueue = Promise.resolve();

self.onmessage = (e: MessageEvent<CryptoWorkerMessage>) => {
    workerQueue = workerQueue.then(async () => {
        const { id, type, payload, sessionId, generation } = e.data;
        const session = getSession(sessionId);

        try {
            switch (type) {
            case 'HANDSHAKE_PQC_GENERATE': {
                const kp = pqcWasm.kyber768_generate_keypair();
                const pkKyber = kp.public_key;
                session.tempDK = kp.secret_key;
                
                const kpX = sodium.crypto_kx_keypair();
                session.tempX25519Sk = kpX.privateKey;
                const pkX = kpX.publicKey;
                
                postMessage({ id, generation, sessionId, type: 'RESULT_PQC_KEY', payload: { kyber: pkKyber, x25519: pkX } });
                break;
            }
            case 'HANDSHAKE_PQC_ENCAPSULATE': {
                const { psk, publicKey } = payload as EncapsulatePayload;
                const ctObj = pqcWasm.kyber768_encapsulate(publicKey.kyber);
                const kyberCt = ctObj.ciphertext;
                const sharedSecretPqc = ctObj.shared_secret;
                
                const clientKp = sodium.crypto_kx_keypair();
                const x25519Pk = clientKp.publicKey;
                
                const sharedSecretX25519Raw = sodium.crypto_scalarmult(clientKp.privateKey, publicKey.x25519);

                await deriveKeys(session, psk, sharedSecretPqc, sharedSecretX25519Raw);
                
                postMessage({ id, generation, sessionId, type: 'RESULT_PQC_CIPHERTEXT', payload: { kyberCt, x25519Pk } });
                break;
            }
            case 'HANDSHAKE_PQC_DECAPSULATE': {
                const { psk, ciphertext } = payload as DecapsulatePayload;
                const dk = session.tempDK;
                const xSk = session.tempX25519Sk;
                if (!dk || !xSk) throw new Error("No Decapsulation Key present!");
                
                const sharedSecret = pqcWasm.kyber768_decapsulate(dk, ciphertext.kyberCt);
                const sharedSecretX25519Raw = sodium.crypto_scalarmult(xSk, ciphertext.x25519Pk);

                await deriveKeys(session, psk, sharedSecret, sharedSecretX25519Raw);
                
                postMessage({ id, generation, sessionId, type: 'RESULT_PQC_STATUS', payload: "OK" });
                break;
            }
            case 'INIT_OFFLINE_ENCRYPT':
            case 'INIT_ENCRYPT_STREAM': {
                const { manifest, psk, fileId } = payload as InitEncryptPayload;
                const offline = type === 'INIT_OFFLINE_ENCRYPT';
                if (offline) replaceKeys(session, await deriveSessionKeys(psk, "voiddrop-v1-offline-" + fileId, "s3-seg-base"));
                if (!session.keys) throw new Error("Keys not derived yet!");
                
                const manifestPlain = encode(offline ? { ...manifest, offline: true } : manifest);
                
                // Pre-compute ciphertext length to build header BEFORE encryption (16 is tag size, 24 is nonce size)
                const manifestCiphertextLen = manifestPlain.length + 16 + 24;

                // 26 bytes Global Header (must be built first — used as AAD)
                const header = new Uint8Array(26);
                const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
                const magic = new TextEncoder().encode("VDDP01\0\0");
                header.set(magic, 0);
                view.setUint16(8, 1, true); // v1
                view.setUint16(10, offline ? 1 : 0, true);
                view.setUint16(12, 1, true); // XChaCha20
                view.setUint32(14, 16777216, true); // seg size
                view.setUint32(18, payload.frameLimit ?? 32768, true); // max frame
                view.setUint32(22, manifestCiphertextLen, true); // manifest_len

                // Encrypt manifest with AAD = Global Header (per Protocol v1 spec)
                const nonce = new Uint8Array(24);
                crypto.getRandomValues(nonce);
                const mkBytes = session.keys.manifest;
                const manifestCiphertextRaw = pqcWasm.rust_encrypt_xchacha20poly1305(
                    mkBytes, nonce, manifestPlain, header
                );
                
                const manifestCiphertext = new Uint8Array(24 + manifestCiphertextRaw.length);
                manifestCiphertext.set(nonce, 0);
                manifestCiphertext.set(manifestCiphertextRaw, 24);
                
                // Segment 0 init: Generate 24-byte random nonce base
                const streamHeader = new Uint8Array(24);
                crypto.getRandomValues(streamHeader);
                session.encryptState = { counter: 0, nonceBase: streamHeader };
                const segBytes = session.keys.segBase;
                postMessage({
                    id,
                    generation,
                    sessionId,
                    type: 'RESULT_ENCRYPT_MANIFEST',
                    payload: { header, manifestCiphertext, streamHeader, segBytes, mkBytes }
                });
                break;
            }
            case 'ENCRYPT_CHUNK': {
                const { chunk, isFinal, seq, useFraming } = payload;
                if (!session.encryptState) throw new Error("Stream not initialized for encryption");
                const tag = isFinal ? 2 : 1; // 2 = TAG_FINAL, 1 = TAG_MESSAGE
                
                const segBytes = session.keys!.segBase;
                
                // Build a 24-byte nonce using the sequence number passed in
                const nonce = new Uint8Array(session.encryptState.nonceBase);
                const nonceView = new DataView(nonce.buffer, nonce.byteOffset, nonce.byteLength);
                const c = seq !== undefined ? seq : session.encryptState.counter;
                nonceView.setUint32(16, c & 0xffffffff, true);
                nonceView.setUint32(20, Math.floor(c / 0x100000000), true);
                
                const plaintext = new Uint8Array(chunk.length + 1);
                plaintext.set(chunk, 0);
                plaintext[chunk.length] = tag;
                
                const ciphertext = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
                    plaintext, null, null, nonce, segBytes,
                );
                
                if (seq === undefined) {
                    session.encryptState.counter++;
                }
                
                let resultPayload: Uint8Array;
                if (useFraming !== false) {
                    // Add 4-byte length prefix for framing in S3 streams
                    const framedCt = new Uint8Array(4 + ciphertext.length);
                    const view = new DataView(framedCt.buffer, framedCt.byteOffset, framedCt.byteLength);
                    view.setUint32(0, ciphertext.length, true);
                    framedCt.set(ciphertext, 4);
                    resultPayload = framedCt;
                } else {
                    resultPayload = ciphertext;
                }

                (postMessage as any)({ id, type: 'RESULT_CHUNK', payload: resultPayload, seq, isFinal, generation, sessionId }, [resultPayload.buffer]);
                break;
            }
            case 'INIT_OFFLINE_DECRYPT':
            case 'DECRYPT_MANIFEST': {
                const { header, manifestCiphertext, streamHeader, psk, fileId } = payload;
                if (type === 'INIT_OFFLINE_DECRYPT') {
                    replaceKeys(session, await deriveSessionKeys(psk, "voiddrop-v1-offline-" + fileId, "s3-seg-base"));
                }
                if (!session.keys) throw new Error("Keys not derived yet!");
                
                // Decrypt manifest with AAD = Global Header (per Protocol v1 spec)
                const nonce = manifestCiphertext.slice(0, 24);
                const actualCt = manifestCiphertext.slice(24);
                const mkBytes = session.keys.manifest;
                
                const manifestPlain = pqcWasm.rust_decrypt_xchacha20poly1305(
                    mkBytes, nonce, actualCt, header
                );
                
                const manifest = decode(manifestPlain);
                
                session.decryptState = { counter: 0, nonceBase: streamHeader };
                session.lastTag = undefined;
                const segBytes = session.keys.segBase;

                postMessage({ id, type: 'RESULT_DECRYPT_MANIFEST', payload: { manifest, segBytes, mkBytes }, generation, sessionId });
                break;
            }
            case 'DECRYPT_CHUNK': {
                const { chunk: prefixedCt, isFinal, seq, useFraming } = payload;
                if (!session.decryptState) throw new Error("Stream not initialized for pulling");
                
                let ct: Uint8Array;
                if (useFraming !== false) {
                    // Strip 4-byte length prefix
                    const ctLen = new DataView(prefixedCt.buffer, prefixedCt.byteOffset, prefixedCt.byteLength).getUint32(0, true);
                    if (ctLen !== prefixedCt.length - 4) throw new Error("Incorrect frame length prefix");
                    ct = prefixedCt.subarray(4);
                } else {
                    ct = prefixedCt;
                }

                const segBytes = session.keys!.segBase;

                // Build a 24-byte nonce using the sequence number passed in
                const nonce = new Uint8Array(session.decryptState.nonceBase);
                const nonceView = new DataView(nonce.buffer, nonce.byteOffset, nonce.byteLength);
                const c = seq !== undefined ? seq : session.decryptState.counter;
                nonceView.setUint32(16, c & 0xffffffff, true);
                nonceView.setUint32(20, Math.floor(c / 0x100000000), true);

                const plaintextWithTag = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
                    null, ct, null, nonce, segBytes,
                );
                
                const pt = plaintextWithTag.subarray(0, plaintextWithTag.length - 1);
                const tag = plaintextWithTag[plaintextWithTag.length - 1];
                
                if (tag !== 1 && tag !== 2) throw new Error("Invalid encrypted frame tag");
                session.lastTag = tag;
                const detectedFinal = tag === 2; // 2 = TAG_FINAL
                
                if (isFinal && !detectedFinal) {
                    throw new Error("Truncation attack detected! Expected TAG_FINAL on the last chunk.");
                }

                if (seq === undefined) {
                    session.decryptState.counter++;
                }

                (postMessage as any)({ id, type: 'RESULT_CHUNK', payload: pt, isFinal: detectedFinal, seq, generation, sessionId }, [pt.buffer]);
                break;
            }
            case 'STREAM_DONE': {
                if (session.lastTag !== 2) { // 2 = TAG_FINAL
                    throw new Error("Truncation attack detected! Stream ended but last chunk didn't have TAG_FINAL.");
                }
                postMessage({ id, type: 'RESULT_STREAM_DONE', payload: 'OK', generation, sessionId });
                break;
            }
            case 'CLEANUP_SESSION': {
                for (const bytes of [session.tempDK, session.tempX25519Sk,
                    session.encryptState?.nonceBase, session.decryptState?.nonceBase]) {
                    if (bytes) sodium.memzero(bytes);
                }
                replaceKeys(session, null);
                sessions.delete(sessionId || 'default');
                postMessage({ id, type: 'RESULT_CLEANUP', payload: 'OK' });
                break;
            }
            case 'SET_SESSION_KEYS': {
                const { segBytes, mkBytes, streamHeader, isEncrypt } = payload;
                replaceKeys(session, { manifest: mkBytes, segBase: segBytes });
                session.lastTag = undefined;
                if (isEncrypt) {
                    session.encryptState = { counter: 0, nonceBase: streamHeader };
                } else {
                    session.decryptState = { counter: 0, nonceBase: streamHeader };
                }
                break;
            }
        }
    } catch (err) {
        console.error(err);
        postMessage({ id, type: 'ERROR', payload: String(err), seq: payload?.seq, generation, sessionId });
    }
});
};

initCrypto().catch((err) => {
    console.error("[Worker] Failed to initialize cryptography", err);
    postMessage({ id: 'SYSTEM', type: 'ERROR', payload: `Crypto initialization failed: ${String(err)}` });
});
