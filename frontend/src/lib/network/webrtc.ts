import { encode, decode } from 'cbor-x';
import { env } from '$env/dynamic/public';
import { isTauri } from '../isTauri';

const TURN_SESSION_PREFIX = 'turn-session:';

function parseCandidate(candStr: string) {
    if (!candStr) return { ip: 'hidden', port: 0 };
    const parts = candStr.trim().split(/\s+/);
    if (parts.length >= 6) {
        let ip = parts[4];
        let port = parseInt(parts[5], 10) || 0;
        return { ip, port };
    }
    return { ip: 'hidden', port: 0 };
}

function replaceCandidateIp(candStr: string, oldIp: string, newIp: string): string {
    if (!candStr) return candStr;
    const parts = candStr.trim().split(/\s+/);
    if (parts.length >= 5 && parts[4] === oldIp) {
        parts[4] = newIp;
        return parts.join(' ');
    }
    return candStr.replace(oldIp, newIp);
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
    if (
        bytes.buffer instanceof ArrayBuffer &&
        bytes.byteOffset === 0 &&
        bytes.byteLength === bytes.buffer.byteLength
    ) {
        return bytes.buffer;
    }
    return bytes.slice().buffer;
}

// Type Definitions
export interface SignalMessage {
    v: 1;
    rid: string;
    sid: string;
    role?: 'sender' | 'receiver';
    to?: string;
    seq: number;
    type: 'offer' | 'answer' | 'ice' | 'close';
    payload: any; // Raw RTCSessionDescriptionInit or RTCIceCandidateInit
}

export type WebRTCStateCallback = (state: string) => void;
export type WebRTCFrameCallback = (type: number, payload: Uint8Array) => void;

interface BufferDrainWaiter {
    target: number;
    resolve: () => void;
    reject: (err: Error) => void;
    timeout: ReturnType<typeof setTimeout>;
    removeAbortListener?: () => void;
}

export interface BufferDrainOptions {
    timeoutMs?: number;
    signal?: AbortSignal;
}

export class WebRTCConnection {
    public relayTransport = '';
    private pc: RTCPeerConnection;
    private dcControl: RTCDataChannel;
    private dcData: RTCDataChannel;
    private ws?: WebSocket;
    private bufferDrainQueue: BufferDrainWaiter[] = [];
    private bufferDrainPollTimer: ReturnType<typeof setInterval> | null = null;

    private roomId: string;
    private psk: Uint8Array;
    private myUuid: string;

    private wsConnectAttempts = 0;
    private wsConnectTimer?: ReturnType<typeof setTimeout>;
    private peerId?: string;
    private earlyCandidates = new Map<string, RTCIceCandidateInit[]>();
    private wsReconnectTimer: ReturnType<typeof setTimeout> | null = null;
    private signalingReady = false;
    private isClosed = false;
    private fallbackTimer: ReturnType<typeof setTimeout> | null = null;
    private iceRecoveryAttempts = 0;
    private iceRestartPromise: Promise<void> | null = null;

    private lastSeenSequence: Map<string, number> = new Map();
    private outgoingSeq = 0;
    private outgoingSignalQueue: Promise<void> = Promise.resolve();

    private makingOffer = false;
    private ignoreOffer = false;
    private polite: boolean;
    private hmacKey: CryptoKey | null = null;
    private apiBase!: string;

    private localTarget?: { ip: string; port: number };
    private unlistenLocalSignal?: () => void;
    private pendingSignals: Uint8Array[] = [];

    private lastActivePairId: string | null = null;
    private remoteCandidatesQueue: RTCIceCandidateInit[] = [];
    private turnSessionId: string | null = null;
    private turnCredentialsExpiresAt = 0;
    private turnCredentialsRequest: Promise<void> | null = null;
    private turnCredentialsRefreshTimer: ReturnType<typeof setTimeout> | null = null;
    private signalingQueue: Promise<void> = Promise.resolve();
    private localIp: string | null = null;

    // Callbacks
    public onStateChange?: WebRTCStateCallback;
    public onFrame?: WebRTCFrameCallback;
    public onLog?: (msg: string) => void;

    private log(msg: string) {
        if (this.onLog) {
            this.onLog(msg);
        } else {
            console.log(`[WebRTC] ${msg}`);
        }
    }

    constructor(roomId: string, psk: Uint8Array, localTarget?: { ip: string; port: number }, apiBase?: string, private readonly role?: SignalMessage['role']) {
        this.roomId = roomId;
        this.psk = psk;
        this.myUuid = crypto.randomUUID();
        this.polite = false;

        const base = apiBase || env.PUBLIC_API_BASE || 'https://api.voiddrop.ru';
        this.apiBase = base.replace(/\/$/, '');

        const iceServers: RTCIceServer[] = [
            { urls: env.PUBLIC_STUN_URL || 'stun:turn.voiddrop.ru:3478' },
            { urls: 'stun:stun.l.google.com:19302' },
            { urls: 'stun:74.125.250.129:19302' },
            { urls: 'stun:stun1.l.google.com:19302' }
        ];

        // Setup PeerConnection
        this.pc = new RTCPeerConnection({ iceServers });

        // Pre-agreed DataChannel
        this.dcControl = this.pc.createDataChannel('voiddrop_control', {
            negotiated: true,
            id: 0,
            ordered: true
        });
        this.dcData = this.pc.createDataChannel('voiddrop_data', {
            negotiated: true,
            id: 1,
            ordered: true
        });

        this.setupPeerConnection();
        this.setupDataChannel();

        if (isTauri()) {
            import('@tauri-apps/api/core').then(({ invoke }) => {
                invoke<string | null>('tauri_get_local_ip').then(ip => {
                    if (ip) {
                        this.localIp = ip;
                        this.log(`[ICE] Default local IP retrieved: ${ip}`);
                    }
                }).catch(err => {
                    console.error("Failed to fetch local IP:", err);
                });
            });
        }

        if (localTarget) {
            this.localTarget = localTarget;
            this.setupLocalSignaling();
        } else {
            this.openWebSocket();
        }
    }

    private ensureTurnCredentialsFresh(force = false): Promise<void> {
        if (!this.turnSessionId) return Promise.resolve();
        const refreshMarginMs = 60_000;
        if (!force && this.turnCredentialsExpiresAt - Date.now() > refreshMarginMs) {
            return Promise.resolve();
        }
        if (this.turnCredentialsRequest) return this.turnCredentialsRequest;

        this.turnCredentialsRequest = this.fetchAndApplyTurnCredentials()
            .finally(() => {
                this.turnCredentialsRequest = null;
            });
        return this.turnCredentialsRequest;
    }

    private async fetchAndApplyTurnCredentials(attempt = 1): Promise<void> {
        try {
            const apiBase = this.apiBase;
            const turnSessionId = this.turnSessionId;
            if (!turnSessionId) return;
            this.log(`[ICE] Fetching dynamic TURN credentials from ${apiBase}/api/turn-credentials (attempt ${attempt}/3)...`);
            const res = await fetch(`${apiBase}/api/turn-credentials?room_id=${encodeURIComponent(this.roomId)}`, {
                headers: { Authorization: `Bearer ${turnSessionId}` },
                redirect: 'error',
                signal: AbortSignal.timeout(3_000),
            });
            if (!res.ok) {
                if (res.status === 401) {
                    this.log('[ICE] TURN relay is unavailable for this signaling session.');
                    if (this.turnCredentialsExpiresAt > 0) this.scheduleTurnCredentialsRefresh(60_000);
                    return;
                }
                if (res.status === 403 && attempt < 3) {
                    this.log(`[ICE] TURN credentials request returned 403 (possible room registration race). Retrying in 500ms...`);
                    await new Promise(resolve => setTimeout(resolve, 500));
                    return this.fetchAndApplyTurnCredentials(attempt + 1);
                }
                throw new Error(`Failed to fetch TURN credentials: ${res.status} ${res.statusText}`);
            }
            const data = await res.json() as {
                urls?: string[];
                username?: string;
                credential?: string;
                ttl?: number;
            };
            
            if (this.isClosed || this.pc.signalingState === 'closed') {
                this.log(`[ICE] Connection was closed during fetch. Aborting TURN configuration.`);
                return;
            }
            
            if (!Array.isArray(data?.urls) || !data.urls.length || !data.username || !data.credential) {
                throw new Error('Invalid TURN credential response');
            }
            const currentConfig = this.pc.getConfiguration();
            const currentIceServers = currentConfig.iceServers || [];

            const turnServers: RTCIceServer[] = [];
            for (const url of data.urls) {
                turnServers.push({
                    urls: url,
                    username: data.username,
                    credential: data.credential
                });
            }

            // Replace expired TURN entries instead of appending duplicates on
            // every signaling reconnect. STUN entries remain untouched.
            const nonTurnServers = currentIceServers.filter((server) => {
                const urls = Array.isArray(server.urls) ? server.urls : [server.urls];
                return !urls.some((url) => /^turns?:/i.test(url));
            });
            const mergedIceServers = [...nonTurnServers, ...turnServers];
            this.pc.setConfiguration({
                ...currentConfig,
                iceServers: mergedIceServers,
                // Keep direct candidates eligible. TURN remains available as
                // a fallback candidate instead of becoming a permanent cap.
                iceTransportPolicy: 'all',
            });

            const ttlSeconds = Number.isFinite(data.ttl) && (data.ttl ?? 0) > 0
                ? Number(data.ttl)
                : 900;
            this.turnCredentialsExpiresAt = Date.now() + ttlSeconds * 1000;
            this.scheduleTurnCredentialsRefresh();
            this.log(`[ICE] Applied dynamic TURN credentials. Active ICE servers updated.`);
        } catch (err) {
            console.error("[WebRTC] Error fetching dynamic TURN credentials:", err);
            this.log(`[ICE] Warning: Could not fetch dynamic TURN credentials. Relying on STUN/Direct connection.`);
            // If these were renewal credentials, retry before discarding a
            // potentially active long-running relay allocation.
            if (this.turnCredentialsExpiresAt > 0) {
                this.scheduleTurnCredentialsRefresh(60_000);
            }
        }
    }

    private scheduleTurnCredentialsRefresh(delayOverrideMs?: number) {
        if (this.localTarget || this.isClosed) return;
        if (this.turnCredentialsRefreshTimer) {
            clearTimeout(this.turnCredentialsRefreshTimer);
        }

        const delayMs = delayOverrideMs ?? Math.max(
            30_000,
            this.turnCredentialsExpiresAt - Date.now() - 60_000,
        );
        this.turnCredentialsRefreshTimer = setTimeout(() => {
            this.turnCredentialsRefreshTimer = null;
            // Updating RTCConfiguration is non-disruptive. A healthy connection
            // is never restarted merely because credentials were refreshed.
            void this.ensureTurnCredentialsFresh(true);
        }, delayMs);
    }

    private async setupLocalSignaling() {
        if (this.onStateChange) this.onStateChange('UDP Signaling: CONNECTING');
        
        try {
            const { listen } = await import('@tauri-apps/api/event');
            this.unlistenLocalSignal = await listen<number[]>('tauri_local_signal', (event) => {
                try {
                    const packet = new Uint8Array(event.payload);
                    this.queueIncomingSignal(packet, true);
                } catch (err) {
                    console.error("Local negotiation queueing failed", err);
                }
            });

            if (this.onStateChange) this.onStateChange('UDP Signaling: LISTENING');
            this.negotiate();
            this.startNegotiationRetry();
        } catch (err) {
            console.error("Failed to setup local signaling:", err);
            if (this.onStateChange) this.onStateChange('UDP Signaling: ERROR');
        }
    }

    private setupPeerConnection() {
        this.pc.onicecandidate = async ({ candidate }) => {
            if (candidate) {
                const candStr = candidate.candidate || '';
                const type = candStr.includes('typ host') ? 'LAN/Host' :
                             candStr.includes('typ srflx') ? 'STUN/Internet' :
                             candStr.includes('typ relay') ? 'TURN/Proxy' : 'Unknown';
                const parsed = parseCandidate(candStr);
                const finalPort = candidate.port ?? parsed.port;
                this.log(`[ICE] Gathered local candidate (${type}): ${parsed.ip}:${finalPort} (${candidate.protocol})`);

                // 1. Send original candidate
                await this.sendSignal({
                    type: 'ice',
                    payload: candidate.toJSON(),
                    sid: this.myUuid
                });

                // 2. If it's an mDNS candidate (ends with .local), also send loopback candidate
                if (parsed.ip && parsed.ip.endsWith('.local')) {
                    // Send loopback candidate (works for both Browser and Tauri on same machine)
                    const loopbackCandStr = replaceCandidateIp(candStr, parsed.ip, '127.0.0.1');
                    const loopbackJson = candidate.toJSON();
                    loopbackJson.candidate = loopbackCandStr;
                    this.log(`[ICE] Rewriting mDNS candidate with loopback IP: 127.0.0.1:${finalPort}`);
                    await this.sendSignal({
                        type: 'ice',
                        payload: loopbackJson,
                        sid: this.myUuid
                    });

                    // Send LAN IP candidate if already fetched
                    if (this.localIp) {
                        const lanCandStr = replaceCandidateIp(candStr, parsed.ip, this.localIp);
                        const lanJson = candidate.toJSON();
                        lanJson.candidate = lanCandStr;
                        this.log(`[ICE] Rewriting mDNS candidate with LAN IP: ${this.localIp}:${finalPort}`);
                        await this.sendSignal({
                            type: 'ice',
                            payload: lanJson,
                            sid: this.myUuid
                        });
                    } else if (isTauri()) {
                        // If IP is not yet fetched, retrieve it dynamically and send candidate
                        try {
                            const { invoke } = await import('@tauri-apps/api/core');
                            const ip = await invoke<string | null>('tauri_get_local_ip');
                            if (ip) {
                                this.localIp = ip;
                                const lanCandStr = replaceCandidateIp(candStr, parsed.ip, ip);
                                const lanJson = candidate.toJSON();
                                lanJson.candidate = lanCandStr;
                                this.log(`[ICE] Rewriting mDNS candidate with LAN IP (fetched on demand): ${ip}:${finalPort}`);
                                await this.sendSignal({
                                    type: 'ice',
                                    payload: lanJson,
                                    sid: this.myUuid
                                });
                            }
                        } catch (err) {
                            console.warn("Failed to fetch local IP dynamically:", err);
                        }
                    }
                }
            } else {
                this.log(`[ICE] Local candidate gathering complete.`);
            }
        };

        this.pc.onicecandidateerror = (event: any) => {
            this.log(`[ICE Error] Code ${event.errorCode}: ${event.errorText} for target ${event.url}`);
        };

        this.pc.onicegatheringstatechange = () => {
            this.log(`[ICE] Gathering state: ${this.pc.iceGatheringState}`);
        };

        this.pc.onconnectionstatechange = () => {
            this.log(`[WebRTC] Connection state: ${this.pc.connectionState}`);
            if (this.onStateChange) this.onStateChange(`PeerConnection: ${this.pc.connectionState}`);
            
            if (this.pc.connectionState === 'connected') this.iceRecoveryAttempts = 0;
            if (this.pc.connectionState === 'connecting' || this.pc.connectionState === 'disconnected') {
                this.startFallbackTimer();
            } else if (this.pc.connectionState === 'connected' || this.pc.connectionState === 'failed' || this.pc.connectionState === 'closed') {
                this.stopFallbackTimer();
            }

            if (this.pc.connectionState === 'failed') {
                void this.restartIceControlled('ICE connection failed');
            } else if (this.pc.connectionState === 'closed') {
                this.rejectBufferDrainQueue(new Error(`WebRTC Connection state: ${this.pc.connectionState}`));
            }
        };

        this.pc.oniceconnectionstatechange = () => {
            this.log(`[ICE] Connection state: ${this.pc.iceConnectionState}`);
            if (this.pc.iceConnectionState === 'failed') {
                void this.restartIceControlled('ICE transport failed');
            }
        };

        this.pc.onnegotiationneeded = () => {
            if (this.role !== 'sender' || this.peerId || this.localTarget) void this.negotiate();
        };
    }

    private setupDataChannel() {
        this.dcControl.binaryType = 'arraybuffer';
        this.dcData.binaryType = 'arraybuffer';

        // Set low-water mark for event-driven flow control (replaces setTimeout polling)
        this.dcData.bufferedAmountLowThreshold = 512 * 1024; // 512KB — resume sending when buffer drains below this

        this.dcData.onbufferedamountlow = () => {
            this.checkBufferDrainQueue();
        };

        let opened = false;
        const onChannelOpen = () => {
            this.checkBufferDrainQueue();
            if (!opened && this.dcData.readyState === 'open' && this.dcControl.readyState === 'open') {
                opened = true;
                this.onStateChange?.('DataChannel: OPEN');
            }
        };
        this.dcControl.onopen = onChannelOpen;
        this.dcData.onopen = onChannelOpen;

        const onChannelClose = () => {
            if (this.onStateChange) this.onStateChange('DataChannel: CLOSED');
            this.rejectBufferDrainQueue(new Error("DataChannel closed"));
        };
        this.dcData.onclose = onChannelClose;
        this.dcControl.onclose = onChannelClose;

        this.dcControl.onerror = (e: any) => {
            const err = e?.error;
            if (err && err.name === 'OperationError' && err.message?.includes('Close called')) {
                return; // Ignore normal programmatic close events
            }
            console.error('DataChannel Control error:', e);
        };
        this.dcData.onerror = (e: any) => {
            const err = e?.error;
            if (err && err.name === 'OperationError' && err.message?.includes('Close called')) {
                return; // Ignore normal programmatic close events
            }
            console.error('DataChannel Data error:', e);
            this.rejectBufferDrainQueue(new Error(`DataChannel error: ${err?.message || 'unknown error'}`));
        };

        this.dcControl.onmessage = (event) => {
            if (this.onFrame && event.data instanceof ArrayBuffer) {
                const buffer = new Uint8Array(event.data);
                if (buffer.length < 1) return;
                const type = buffer[0];
                const payload = buffer.slice(1);
                this.onFrame(type, payload);
            }
        };

        this.dcData.onmessage = (event) => {
            if (this.onFrame && event.data instanceof ArrayBuffer) {
                const buffer = new Uint8Array(event.data);
                this.onFrame(0x04, buffer); // 0x04 is Data Chunk
            }
        };
    }

    private openWebSocket() {
        const wsBase = this.apiBase.replace('https://', 'wss://').replace('http://', 'ws://');
        this.ws = new WebSocket(`${wsBase}/ws/${this.roomId}?turn=1`);
        this.setupWebSocket();
    }

    private setupWebSocket() {
        if (!this.ws) return;
        const socket = this.ws;
        let openedAt = 0;
        let resolveTurnSession: (() => void) | undefined;
        this.turnSessionId = null;
        this.wsConnectTimer = setTimeout(() => {
            if (socket.readyState === WebSocket.CONNECTING) socket.close();
        }, 10_000);
        this.ws.binaryType = 'arraybuffer';

        this.ws.onopen = async () => {
            if (this.isClosed || this.ws !== socket) return;
            const openedSocket = socket;
            openedAt = Date.now();
            clearTimeout(this.wsConnectTimer);
            this.signalingReady = false;
            if (this.wsReconnectTimer) {
                clearTimeout(this.wsReconnectTimer);
                this.wsReconnectTimer = null;
            }

            if (this.onStateChange) this.onStateChange('WebSocket: CONNECTED');
            
            // Wait for the server to register this socket in the room before
            // gathering ICE candidates. Older servers can still signal directly.
            await new Promise<void>((resolve) => {
                const timer = setTimeout(() => resolveTurnSession?.(), 1_500);
                resolveTurnSession = () => {
                    clearTimeout(timer);
                    resolveTurnSession = undefined;
                    resolve();
                };
            });
            if (!this.isClosed && this.ws === socket && socket.readyState === WebSocket.OPEN) {
                await this.ensureTurnCredentialsFresh();
            }
            if (
                this.isClosed ||
                this.ws !== openedSocket ||
                openedSocket?.readyState !== WebSocket.OPEN
            ) {
                return;
            }

            // Flush buffered signals
            if (this.pendingSignals.length > 0) {
                this.log(`Flushing ${this.pendingSignals.length} pending signals...`);
                const pending = this.pendingSignals;
                this.pendingSignals = [];
                for (let i = 0; i < pending.length; i++) {
                    try {
                        openedSocket.send(toArrayBuffer(pending[i]));
                    } catch (error) {
                        this.pendingSignals.unshift(...pending.slice(i));
                        console.warn('[Signaling] Failed to flush queued signal:', error);
                        break;
                    }
                }
            }
            this.signalingReady = true;

            // If onnegotiationneeded already fired and created an offer before WS was ready,
            // re-send the pending offer now that WS is open
            if (this.pc.signalingState === 'have-local-offer' && this.pc.localDescription) {
                this.sendSignal({
                    type: 'offer',
                    payload: { type: this.pc.localDescription.type, sdp: this.pc.localDescription.sdp },
                    sid: this.myUuid
                });
            } else if (this.pc.connectionState !== 'connected' && (this.role !== 'sender' || this.peerId)) {
                void this.negotiate();
            }
            this.startNegotiationRetry();
        };

        this.ws.onerror = () => {
            if (this.onStateChange) this.onStateChange('WebSocket: ERROR (Backend Offline?)');
        };

        this.ws.onclose = () => {
            resolveTurnSession?.();
            if (this.ws !== socket || this.isClosed) return;
            this.turnSessionId = null;
            clearTimeout(this.wsConnectTimer);
            if (openedAt && Date.now() - openedAt >= 30_000) this.wsConnectAttempts = 0;
            this.signalingReady = false;
            if (this.onStateChange) this.onStateChange('WebSocket: CLOSED');
            this.reconnectWebSocket();
        };

        this.ws.onmessage = (event) => {
            if (this.isClosed || this.ws !== socket) return;
            if (typeof event.data === 'string') {
                if (event.data.startsWith(TURN_SESSION_PREFIX)) {
                    this.turnSessionId = event.data.slice(TURN_SESSION_PREFIX.length) || null;
                    resolveTurnSession?.();
                }
                return;
            }
            const buffer = new Uint8Array(event.data as ArrayBuffer);
            this.queueIncomingSignal(buffer, false);
        };
    }

    private queueIncomingSignal(packet: Uint8Array, isLocalUdp: boolean) {
        this.signalingQueue = this.signalingQueue
            .catch(() => undefined)
            .then(async () => {
                if (!isLocalUdp) await this.ensureSignalingAvailable();
                await this.processIncomingSignal(packet, isLocalUdp);
            })
            .catch((error) => {
                console.error('[Signaling] Incoming signal processing failed:', error);
            });
    }

    private reconnectWebSocket() {
        if (this.isClosed || this.wsReconnectTimer) return;
        if (
            this.ws?.readyState === WebSocket.OPEN ||
            this.ws?.readyState === WebSocket.CONNECTING
        ) {
            return;
        }
        if (this.wsConnectAttempts >= 5) {
            this.log("[Signaling] WS Reconnection limit reached. Giving up.");
            this.onStateChange?.("WebSocket: FAILED");
            return;
        }

        this.wsConnectAttempts++;
        this.log(`[Signaling] WebSocket closed. Reconnecting (Attempt ${this.wsConnectAttempts}/5) in 2s...`);
        
        this.wsReconnectTimer = setTimeout(() => {
            this.wsReconnectTimer = null;
            if (this.isClosed) return;
            this.openWebSocket();
        }, 2000);
    }

    private async processIncomingSignal(packet: Uint8Array, isLocalUdp = false) {
        const msg = await this.verifyAndDecodeSignal(packet);
        if (!msg) return;
        if (this.isClosed || msg.rid !== this.roomId || msg.sid === this.myUuid ||
            (msg.to && msg.to !== this.myUuid) || (msg.role && msg.role === this.role) ||
            (this.peerId && msg.sid !== this.peerId)) return;
        if (!this.peerId && msg.type === 'ice') {
            if (!this.earlyCandidates.has(msg.sid) && this.earlyCandidates.size >= 8) return;
            const candidates = this.earlyCandidates.get(msg.sid) ?? [];
            if (candidates.length < 64) candidates.push(msg.payload);
            this.earlyCandidates.set(msg.sid, candidates);
            return;
        }

        const lastSeq = this.lastSeenSequence.get(msg.sid) ?? 0;
        if (msg.seq <= lastSeq) {
            this.log(`[Signaling] Discarding out-of-order/duplicate signal (seq: ${msg.seq}, lastSeen: ${lastSeq}) from peer ${msg.sid}`);
            return;
        }
        this.lastSeenSequence.set(msg.sid, msg.seq);

        // Compare UUIDs to determine polite peer dynamically
        this.polite = this.myUuid > msg.sid;

        try {
            if (msg.type === 'offer' || msg.type === 'answer') {
                const description = msg.payload;

                // Safeguard against InvalidStateError when receiving duplicate answers
                if (msg.type === 'answer' && this.pc.signalingState === 'stable') {
                    return;
                }

                const offerCollision = msg.type === 'offer' && (this.makingOffer || this.pc.signalingState !== 'stable');

                this.ignoreOffer = !this.polite && offerCollision;
                if (this.ignoreOffer) {
                    const offer = this.pc.localDescription;
                    if (offer?.type === 'offer') {
                        await this.sendSignal({
                            type: 'offer', payload: { type: offer.type, sdp: offer.sdp }, sid: this.myUuid,
                        });
                    }
                    return;
                }

                // Explicit rollback for polite peer on offer collision (safety net for legacy browsers)
                if (offerCollision) {
                    if (this.pc.signalingState !== 'stable') {
                        await this.pc.setLocalDescription({ type: "rollback", sdp: "" });
                    }
                    await this.setRemoteDescriptionAndFlushCandidates(description);
                } else {
                    await this.setRemoteDescriptionAndFlushCandidates(description);
                }

                // SDP exchange complete — stop retrying
                if (!this.peerId) {
                    this.peerId = msg.sid;
                    this.onStateChange?.("Peer selected");
                    const candidates = this.earlyCandidates.get(msg.sid) ?? [];
                    this.earlyCandidates.clear();
                    for (const candidate of candidates) await this.applyRemoteCandidate(candidate, isLocalUdp);
                }
                if (msg.type === 'answer') {
                    this.stopNegotiationRetry();
                    if (this.pc.connectionState !== 'connected') this.startFallbackTimer();
                }

                if (msg.type === 'offer') {
                    await this.pc.setLocalDescription();
                    await this.sendSignal({
                        type: 'answer',
                        payload: { type: this.pc.localDescription!.type, sdp: this.pc.localDescription!.sdp },
                        sid: this.myUuid
                    });
                    // We answered their offer — stop retrying, SDP is done
                    this.stopNegotiationRetry();
                    if (this.pc.connectionState !== 'connected') this.startFallbackTimer();
                }
            } else if (msg.type === 'ice') {
                await this.applyRemoteCandidate(msg.payload, isLocalUdp);
            }
        } catch (err) {
            console.error("Perfect negotiation failed", err);
        }
    }

    private async applyRemoteCandidate(cand: RTCIceCandidateInit & { port?: number }, isLocalUdp: boolean) {
        try {
            const candStr = cand.candidate || '';
            const type = candStr.includes('typ host') ? 'LAN/Host' :
                         candStr.includes('typ srflx') ? 'STUN/Internet' :
                         candStr.includes('typ relay') ? 'TURN/Proxy' : 'Unknown';
            const parsed = parseCandidate(candStr);
            const finalPort = cand.port ?? parsed.port;
            this.log(`[ICE] Received remote candidate ${isLocalUdp ? '(LocalUDP)' : ''} (${type}): ${parsed.ip}:${finalPort}`);

            // 1. Always add the original candidate
            if (this.pc.remoteDescription) {
                await this.pc.addIceCandidate(cand);
            } else {
                this.remoteCandidatesQueue.push(cand);
                this.log(`[ICE] Queued remote candidate ${isLocalUdp ? '(LocalUDP)' : ''} (${type}) since remoteDescription is not set.`);
            }

            // 2. If it's an mDNS candidate (ends with .local), also add loopback candidate
            if (parsed.ip && parsed.ip.endsWith('.local')) {
                // Add loopback candidate (works for both Browser and Tauri on same machine)
                try {
                    const loopbackCandStr = replaceCandidateIp(candStr, parsed.ip, '127.0.0.1');
                    const loopbackCand = { ...cand, candidate: loopbackCandStr };
                    if (this.pc.remoteDescription) {
                        await this.pc.addIceCandidate(loopbackCand);
                        this.log(`[ICE] Added rewritten remote loopback candidate: 127.0.0.1:${finalPort}`);
                    } else {
                        this.remoteCandidatesQueue.push(loopbackCand);
                    }
                } catch (e) {
                    console.warn("Failed to add rewritten remote loopback candidate", e);
                }

                // Add localTarget LAN candidate if available (for local discovery mode)
                if (this.localTarget) {
                    try {
                        const lanCandStr = replaceCandidateIp(candStr, parsed.ip, this.localTarget.ip);
                        const lanCand = { ...cand, candidate: lanCandStr };
                        if (this.pc.remoteDescription) {
                            await this.pc.addIceCandidate(lanCand);
                            this.log(`[ICE] Added rewritten remote LAN candidate: ${this.localTarget.ip}:${finalPort}`);
                        } else {
                            this.remoteCandidatesQueue.push(lanCand);
                        }
                    } catch (e) {
                        console.warn("Failed to add rewritten remote LAN candidate", e);
                    }
                }
            }
        } catch (err) {
            if (!this.ignoreOffer) console.error("Bad ICE candidate", err);
        }
    }

    private async setRemoteDescriptionAndFlushCandidates(description: RTCSessionDescriptionInit) {
        await this.pc.setRemoteDescription(description);
        this.log(`[ICE] Remote description set successfully. Flushing ${this.remoteCandidatesQueue.length} queued remote candidates.`);
        for (const cand of this.remoteCandidatesQueue) {
            try {
                await this.pc.addIceCandidate(cand);
            } catch (err) {
                if (!this.ignoreOffer) console.error("Failed to add queued ICE candidate", err);
            }
        }
        this.remoteCandidatesQueue = [];
    }

    private async negotiate() {
        if (
            this.isClosed ||
            this.makingOffer ||
            this.pc.signalingState !== 'stable' ||
            (!this.localTarget && !this.isSignalingReady())
        ) {
            return;
        }
        try {
            this.makingOffer = true;
            await this.pc.setLocalDescription();
            await this.sendSignal({
                type: 'offer',
                payload: { type: this.pc.localDescription!.type, sdp: this.pc.localDescription!.sdp },
                sid: this.myUuid
            });
        } catch (err) {
            console.error("Negotiation error:", err);
        } finally {
            this.makingOffer = false;
        }
    }

    private negotiationTimer: ReturnType<typeof setInterval> | null = null;

    private stopNegotiationRetry() {
        if (this.negotiationTimer) {
            clearInterval(this.negotiationTimer);
            this.negotiationTimer = null;
        }
    }

    private startNegotiationRetry() {
        this.stopNegotiationRetry();
        // A public sender waits for a fresh offer from the receiver.
        if (this.role === 'sender' && !this.peerId && !this.localTarget) return;
        let attempts = 0;
        this.negotiationTimer = setInterval(() => {
            attempts++;
            if (this.dcData.readyState === 'open' 
                || this.pc.connectionState === 'connected' 
                || attempts > 15) {
                // Connected or gave up — stop retrying
                this.stopNegotiationRetry();
                return;
            }
            // Re-send existing offer if stuck in have-local-offer, or create new one
            if (this.pc.signalingState === 'have-local-offer' && this.pc.localDescription) {
                this.sendSignal({
                    type: 'offer',
                    payload: { type: this.pc.localDescription.type, sdp: this.pc.localDescription.sdp },
                    sid: this.myUuid
                });
            } else {
                this.negotiate();
            }
        }, 4000);
    }

    private startFallbackTimer() {
        if (this.fallbackTimer || this.iceRecoveryAttempts >= 2) return;
        this.log("[WebRTC] Starting controlled ICE recovery timer (15s)...");
        this.fallbackTimer = setTimeout(() => {
            if (
                this.pc.connectionState !== 'connected' &&
                this.pc.connectionState !== 'closed'
            ) {
                void this.restartIceControlled('connection remained stalled');
            }
            this.fallbackTimer = null;
        }, 15_000);
    }

    private stopFallbackTimer() {
        if (this.fallbackTimer) {
            clearTimeout(this.fallbackTimer);
            this.fallbackTimer = null;
        }
    }

    private async ensureSignalingAvailable(timeoutMs = 8_000): Promise<void> {
        if (this.localTarget || this.isSignalingReady()) return;

        this.reconnectWebSocket();
        const startedAt = Date.now();
        while (!this.isClosed && Date.now() - startedAt < timeoutMs) {
            if (this.isSignalingReady()) return;
            await new Promise((resolve) => setTimeout(resolve, 50));
        }
        throw new Error('Signaling transport is unavailable for ICE restart');
    }

    private restartIceControlled(reason: string): Promise<void> {
        if (this.iceRestartPromise) return this.iceRestartPromise;

        this.iceRestartPromise = (async () => {
            if (this.isClosed || this.pc.signalingState === 'closed') return;
            if (this.iceRecoveryAttempts >= 2) return;

            this.iceRecoveryAttempts++;
            this.log(`[ICE] Controlled ICE restart: ${reason}.`);

            try {
                await this.ensureSignalingAvailable();
                if (!this.localTarget) await this.ensureTurnCredentialsFresh();
                if (this.isClosed) return;

                const currentConfig = this.pc.getConfiguration();
                this.pc.setConfiguration({
                    ...currentConfig,
                    iceTransportPolicy: 'all',
                });
                this.pc.restartIce();
                await this.negotiate();
            } catch (error) {
                console.error('[WebRTC] Controlled ICE restart failed:', error);
            }
        })().finally(() => {
            this.iceRestartPromise = null;
        });

        return this.iceRestartPromise;
    }

    private isWebSocketOpen(): boolean {
        return this.ws?.readyState === WebSocket.OPEN;
    }

    private isSignalingReady(): boolean {
        return this.signalingReady && this.isWebSocketOpen();
    }

    private async getHmacKey(): Promise<CryptoKey> {
        if (this.hmacKey) return this.hmacKey;
        const keyMaterial = await crypto.subtle.importKey(
            "raw",
            this.psk as BufferSource,
            "HKDF",
            false,
            ["deriveKey"]
        );
        this.hmacKey = await crypto.subtle.deriveKey(
            {
                name: "HKDF",
                hash: "SHA-256",
                salt: new Uint8Array(),
                info: new TextEncoder().encode("signaling-mac"),
            },
            keyMaterial,
            { name: "HMAC", hash: "SHA-256", length: 256 },
            false,
            ["sign", "verify"]
        );
        return this.hmacKey;
    }

    private sendSignal(msg: Omit<SignalMessage, 'seq' | 'v' | 'rid'>): Promise<void> {
        // Sequence allocation, HMAC computation, and the physical send all live
        // in one queue. A slow signature can no longer let seq=N+1 overtake seq=N.
        const operation = this.outgoingSignalQueue.then(() => this.sendSignalNow(msg));
        this.outgoingSignalQueue = operation.catch((error) => {
            console.error('[Signaling] Outbound signal failed:', error);
        });
        return operation;
    }

    private async sendSignalNow(msg: Omit<SignalMessage, 'seq' | 'v' | 'rid'>) {
        if (this.isClosed) throw new Error('WebRTC connection is closed');

        this.outgoingSeq++;
        const msgWithMeta: SignalMessage = {
            v: 1,
            rid: this.roomId,
            ...msg,
            ...(this.role && { role: this.role }),
            ...(this.peerId && { to: this.peerId }),
            seq: this.outgoingSeq
        };
        // Strict typing for browser crypto.subtle
        const payload = new Uint8Array(encode(msgWithMeta));

        const key = await this.getHmacKey();
        const macBuffer = await crypto.subtle.sign("HMAC", key, toArrayBuffer(payload));
        const mac = new Uint8Array(macBuffer);

        // Final packet: 32 bytes MAC + CBOR Payload
        const packet = new Uint8Array(32 + payload.length);
        packet.set(mac, 0);
        packet.set(payload, 32);

        if (this.localTarget) {
            try {
                const { invoke } = await import('@tauri-apps/api/core');
                await invoke('tauri_send_local_signal', {
                    targetIp: this.localTarget.ip,
                    targetPort: this.localTarget.port,
                    payload: Array.from(packet)
                });
            } catch (err) {
                console.error("Failed to send local UDP signal:", err);
                throw err;
            }
        } else if (this.ws) {
            if (this.signalingReady && this.ws.readyState === WebSocket.OPEN) {
                this.ws.send(toArrayBuffer(packet));
            } else {
                this.pendingSignals.push(packet);
                this.reconnectWebSocket();
            }
        } else {
            throw new Error('No signaling transport is available');
        }
    }

    private async verifyAndDecodeSignal(packet: Uint8Array): Promise<SignalMessage | null> {
        if (packet.length < 32) return null;

        const mac = packet.slice(0, 32);
        const payload = packet.slice(32);

        const key = await this.getHmacKey();

        const isValid = await crypto.subtle.verify(
            "HMAC",
            key,
            toArrayBuffer(mac),
            toArrayBuffer(payload),
        );
        if (!isValid) {
            console.error("Invalid signaling MAC. Discarding injected/tampered packet.");
            return null;
        }

        return decode(payload) as SignalMessage;
    }

    public isControlChannelOpen(): boolean {
        return this.dcControl?.readyState === "open";
    }

    public sendFrame(type: number, payload: Uint8Array) {
        if (!this.dcControl || this.dcControl.readyState !== 'open') {
            throw new Error(
                `Control DataChannel is not open (state: ${this.dcControl?.readyState ?? 'missing'})`,
            );
        }

        const frameLength = 1 + payload.length;
        const maxMessageSize = this.getDataChannelMaxMessageSize(32 * 1024);
        if (frameLength > maxMessageSize) {
            throw new Error(
                `Control frame is ${frameLength} bytes, exceeding negotiated DataChannel limit ${maxMessageSize}`,
            );
        }

        const frame = new Uint8Array(frameLength);
        frame[0] = type;
        frame.set(payload, 1);
        this.dcControl.send(frame.buffer);
    }

    public sendData(payload: Uint8Array) {
        if (!this.dcData || this.dcData.readyState !== 'open') {
            throw new Error(
                `Data DataChannel is not open (state: ${this.dcData?.readyState ?? 'missing'})`,
            );
        }

        const maxMessageSize = this.getDataChannelMaxMessageSize(64 * 1024);
        if (payload.byteLength > maxMessageSize) {
            throw new Error(
                `Data frame is ${payload.byteLength} bytes, exceeding negotiated DataChannel limit ${maxMessageSize}`,
            );
        }
        this.dcData.send(toArrayBuffer(payload));
    }

    public getDataChannelMaxMessageSize(fallback: number): number {
        const negotiated = this.pc.sctp?.maxMessageSize;
        return negotiated && Number.isFinite(negotiated) && negotiated > 0
            ? negotiated
            : fallback;
    }

    public getBufferedAmount(): number {
        return this.dcData ? this.dcData.bufferedAmount : 0;
    }

    /**
     * Wait until bufferedAmount is at or below the requested target.
     * The native low-water event is backed by a lightweight poll because a
     * threshold of zero cannot fire on every browser and thresholds can change
     * while multiple waiters exist.
     */
    public waitForBufferDrain(
        target: number = 1024 * 1024,
        options: BufferDrainOptions = {},
    ): Promise<void> {
        if (!Number.isFinite(target) || target < 0) {
            return Promise.reject(new Error('Buffer drain target must be a non-negative number'));
        }
        if (!this.dcData || this.dcData.readyState !== 'open') {
            return Promise.reject(
                new Error(`DataChannel is not open (state: ${this.dcData?.readyState ?? 'missing'})`),
            );
        }
        if (this.dcData.bufferedAmount <= target) {
            return Promise.resolve();
        }

        const timeoutMs = options.timeoutMs ?? 120_000;
        if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
            return Promise.reject(new Error('Buffer drain timeout must be greater than zero'));
        }
        if (options.signal?.aborted) {
            return Promise.reject(new Error('Buffer drain wait was aborted'));
        }

        return new Promise<void>((resolve, reject) => {
            const waiter: BufferDrainWaiter = {
                target,
                resolve,
                reject,
                timeout: setTimeout(() => {
                    this.settleBufferDrainWaiter(
                        waiter,
                        new Error(`Timed out waiting for DataChannel buffer to drain below ${target} bytes`),
                    );
                }, timeoutMs),
            };

            if (options.signal) {
                const onAbort = () => {
                    this.settleBufferDrainWaiter(
                        waiter,
                        new Error('Buffer drain wait was aborted'),
                    );
                };
                options.signal.addEventListener('abort', onAbort, { once: true });
                waiter.removeAbortListener = () => options.signal?.removeEventListener('abort', onAbort);
            }

            this.bufferDrainQueue.push(waiter);
            this.updateBufferDrainMonitoring();
            this.checkBufferDrainQueue();
        });
    }



    public async getConnectionType(): Promise<'local' | 'p2p' | 'relay' | 'unknown'> {
        try {
            const stats = await this.pc.getStats();
            let activePairId: string | null = null;
            
            for (const [_, report] of stats) {
                if (report.type === 'transport' && report.selectedCandidatePairId) {
                    activePairId = report.selectedCandidatePairId;
                    break;
                }
            }
            
            if (!activePairId) {
                for (const [_, report] of stats) {
                    if (report.type === 'candidate-pair' && report.state === 'succeeded' && report.nominated) {
                        activePairId = report.id;
                        break;
                    }
                }
            }
            
            if (!activePairId) return 'unknown';
            
            const activePair = stats.get(activePairId);
            if (!activePair) return 'unknown';
            
            const localCandidate = stats.get(activePair.localCandidateId);
            const remoteCandidate = stats.get(activePair.remoteCandidateId);
            
            if (!localCandidate || !remoteCandidate) return 'unknown';
            
            const localType = localCandidate.candidateType;
            const remoteType = remoteCandidate.candidateType;
            this.relayTransport = '';
            let route: 'p2p' | 'local' | 'relay' = 'p2p';
            if (localType === 'relay' || remoteType === 'relay') {
                const protocol = localCandidate.relayProtocol ?? remoteCandidate.relayProtocol;
                if (protocol === 'tcp' || protocol === 'udp' || protocol === 'tls') this.relayTransport = protocol;
                route = 'relay';
            } else if (localType === 'host' && remoteType === 'host') {
                const isPrivate = (ip: string) => {
                    if (!ip) return false;
                    return ip.startsWith('192.168.') || 
                           ip.startsWith('10.') || 
                           ip.startsWith('127.') || 
                           ip.startsWith('localhost') ||
                           /^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(ip) ||
                           ip.startsWith('fe80::') ||
                           ip.includes('.local');
                };
                
                const localIp = localCandidate.ip || localCandidate.address || '';
                const remoteIp = remoteCandidate.ip || remoteCandidate.address || '';
                
                if (isPrivate(localIp) || isPrivate(remoteIp)) {
                    route = 'local';
                }
            }
            
            if (activePairId !== this.lastActivePairId) {
                this.lastActivePairId = activePairId;
                const description = { relay: 'Relay/Proxy via TURN Server', local: 'Direct local network (LAN)', p2p: 'Direct P2P Internet hole-punching' };
                this.log(`[Route] Path Established: ${description[route]}`);
                this.log(`[Route] Local (${localType}): ${localCandidate.ip || localCandidate.address || 'unknown'}:${localCandidate.port} <-> Remote (${remoteType}): ${remoteCandidate.ip || remoteCandidate.address || 'unknown'}:${remoteCandidate.port}`);
            }
            return route;
        } catch (err) {
            console.error("Failed to get connection type stats:", err);
            return 'unknown';
        }
    }

    private rejectBufferDrainQueue(error: Error) {
        for (const waiter of [...this.bufferDrainQueue]) {
            this.settleBufferDrainWaiter(waiter, error);
        }
    }

    private checkBufferDrainQueue() {
        if (this.bufferDrainQueue.length === 0) {
            this.updateBufferDrainMonitoring();
            return;
        }
        if (!this.dcData || this.dcData.readyState !== 'open') {
            this.rejectBufferDrainQueue(
                new Error(`DataChannel is not open (state: ${this.dcData?.readyState ?? 'missing'})`),
            );
            return;
        }

        const bufferedAmount = this.dcData.bufferedAmount;
        for (const waiter of [...this.bufferDrainQueue]) {
            if (bufferedAmount <= waiter.target) {
                this.settleBufferDrainWaiter(waiter);
            }
        }
        this.updateBufferDrainMonitoring();
    }

    private settleBufferDrainWaiter(waiter: BufferDrainWaiter, error?: Error) {
        const index = this.bufferDrainQueue.indexOf(waiter);
        if (index === -1) return;

        this.bufferDrainQueue.splice(index, 1);
        clearTimeout(waiter.timeout);
        waiter.removeAbortListener?.();
        if (error) waiter.reject(error);
        else waiter.resolve();
        this.updateBufferDrainMonitoring();
    }

    private updateBufferDrainMonitoring() {
        if (this.bufferDrainQueue.length === 0) {
            if (this.bufferDrainPollTimer) {
                clearInterval(this.bufferDrainPollTimer);
                this.bufferDrainPollTimer = null;
            }
            return;
        }

        const highestTarget = Math.max(...this.bufferDrainQueue.map((waiter) => waiter.target));
        this.dcData.bufferedAmountLowThreshold = Math.max(1, highestTarget);
        if (!this.bufferDrainPollTimer) {
            this.bufferDrainPollTimer = setInterval(() => this.checkBufferDrainQueue(), 50);
        }
    }

    public close() {
        if (this.isClosed) return;
        this.isClosed = true;
        this.rejectBufferDrainQueue(new Error('WebRTC connection closed'));
        this.stopNegotiationRetry();
        this.stopFallbackTimer();
        clearTimeout(this.wsConnectTimer);
        if (this.turnCredentialsRefreshTimer) {
            clearTimeout(this.turnCredentialsRefreshTimer);
            this.turnCredentialsRefreshTimer = null;
        }
        if (this.wsReconnectTimer) {
            clearTimeout(this.wsReconnectTimer);
            this.wsReconnectTimer = null;
        }
        this.dcControl?.close();
        this.dcData?.close();
        this.pc.close();
        if (this.ws) this.ws.close();
        if (this.unlistenLocalSignal) {
            this.unlistenLocalSignal();
        }
        this.rejectBufferDrainQueue(new Error("WebRTC Connection closed programmatically"));
    }
}
