import { setupWebRTC } from "../transfer/cryptoOrchestrator";
import { TransferState } from "../transfer/transferState.svelte";
import { decode } from "cbor-x";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebRTCConnection } from "./webrtc";

class MockDataChannel {
    readyState: RTCDataChannelState = "open";
    binaryType: BinaryType = "arraybuffer";
    bufferedAmount = 0;
    bufferedAmountLowThreshold = 0;
    onbufferedamountlow: (() => void) | null = null;
    onopen: (() => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    send = vi.fn();
    close = vi.fn(() => {
        this.readyState = "closed";
        this.onclose?.();
    });
}

class MockPeerConnection {
    static instances: MockPeerConnection[] = [];

    channels: MockDataChannel[] = [];
    signalingState: RTCSignalingState = "stable";
    connectionState: RTCPeerConnectionState = "new";
    iceConnectionState: RTCIceConnectionState = "new";
    iceGatheringState: RTCIceGatheringState = "new";
    localDescription: RTCSessionDescription | null = null;
    remoteDescription: RTCSessionDescription | null = null;
    sctp = { maxMessageSize: 65_536 };
    onicecandidate: ((event: RTCPeerConnectionIceEvent) => void) | null = null;
    onicecandidateerror: ((event: Event) => void) | null = null;
    onicegatheringstatechange: (() => void) | null = null;
    onconnectionstatechange: (() => void) | null = null;
    oniceconnectionstatechange: (() => void) | null = null;
    onnegotiationneeded: (() => void) | null = null;
    restartIce = vi.fn();
    setConfiguration = vi.fn();
    getConfiguration = vi.fn((): RTCConfiguration => this.configuration);
    setLocalDescription = vi.fn(async () => undefined);
    setRemoteDescription = vi.fn(async () => undefined);
    addIceCandidate = vi.fn(async () => undefined);
    getStats = vi.fn(async () => new Map());
    close = vi.fn(() => {
        this.connectionState = "closed";
        this.signalingState = "closed";
    });

    constructor(readonly configuration: RTCConfiguration) {
        MockPeerConnection.instances.push(this);
    }

    createDataChannel() {
        const channel = new MockDataChannel();
        this.channels.push(channel);
        return channel as unknown as RTCDataChannel;
    }
}

class MockWebSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;
    static instances: MockWebSocket[] = [];

    readyState = MockWebSocket.OPEN;
    binaryType: BinaryType = "arraybuffer";
    onopen: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: (() => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    send = vi.fn();
    close = vi.fn(() => {
        this.readyState = MockWebSocket.CLOSED;
        this.onclose?.();
    });

    constructor(readonly url: string) {
        MockWebSocket.instances.push(this);
    }
}

function createConnection() {
    const psk = new Uint8Array(32);
    crypto.getRandomValues(psk);
    const connection = new WebRTCConnection("test-room", psk, undefined, "https://api.test");
    const peer = MockPeerConnection.instances.at(-1)!;
    return { connection, peer, dataChannel: peer.channels[1] };
}

describe("WebRTC transport reliability", () => {
    beforeEach(() => {
        MockPeerConnection.instances = [];
        MockWebSocket.instances = [];
        vi.stubGlobal("RTCPeerConnection", MockPeerConnection);
        vi.stubGlobal("WebSocket", MockWebSocket);
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it("allows a fresh ICE recovery budget after each successful reconnection", async () => {
        const { connection, peer } = createConnection();
        const socket = MockWebSocket.instances[0];
        const opened = socket.onopen?.();
        socket.onmessage?.({ data: "turn-session:" } as MessageEvent);
        await opened;
        for (let i = 1; i <= 3; i++) {
            peer.connectionState = "failed";
            peer.onconnectionstatechange?.();
            await vi.waitFor(() => expect(peer.restartIce).toHaveBeenCalledTimes(i));
            peer.connectionState = "connected";
            peer.onconnectionstatechange?.();
        }
        connection.close();
    });

    it.each([
        ["192.168.1.8", "host", "local", "LAN"],
        ["203.0.113.7", "host", "p2p", "P2P"],
        ["203.0.113.7", "relay", "relay", "TURN"],
    ])("reports the same route for %s/%s in the UI and log", async (ip, candidateType, route, label) => {
        const { connection, peer } = createConnection();
        const log = vi.fn();
        connection.onLog = log;
        peer.getStats.mockResolvedValue(new Map<string, object>([
            ["transport", { type: "transport", selectedCandidatePairId: "pair" }],
            ["pair", { localCandidateId: "a", remoteCandidateId: "b" }],
            ["a", { ip, candidateType, relayProtocol: "udp" }],
            ["b", { ip: "198.51.100.8", candidateType: "host" }],
        ]));
        expect(await connection.getConnectionType()).toBe(route);
        expect(await connection.getConnectionType()).toBe(route);
        const routes = log.mock.calls.filter(([line]) => line.includes("Path Established"));
        expect(routes).toEqual([[expect.stringContaining(label)]]);
        expect(connection.relayTransport).toBe(route === "relay" ? "udp" : "");
        connection.close();
    });

    it.each([0x01, 0x02, 0x03, 0x05, 0x06, 0x07, 0x09])("round-trips control frame %i", type => {
        const { connection, peer } = createConnection();
        const channel = peer.channels[0];
        const onFrame = vi.fn();
        connection.onFrame = onFrame;
        channel.onmessage?.(new MessageEvent("message", { data: new ArrayBuffer(0) }));
        expect(onFrame).not.toHaveBeenCalled();
        const payload = type === 3 ? crypto.getRandomValues(new Uint8Array(50000))
            : type === 5 ? new Uint8Array() : new Uint8Array([1]);
        connection.sendFrame(type, payload);
        const [data] = channel.send.mock.calls[0];
        expect(data.byteLength).toBe(payload.length + 1);
        expect(new Uint8Array(data)[0]).toBe(type);
        channel.onmessage?.(new MessageEvent("message", { data }));
        expect(onFrame).toHaveBeenCalledExactlyOnceWith(type, payload);
        connection.close();
    });

    it.each([["https://api.test", "wss://api.test"], ["http://localhost:3300", "ws://localhost:3300"]])(
        "opens the room on the matching signaling origin for %s", (base, ws) => {
            const room = crypto.randomUUID();
            const connection = new WebRTCConnection(room, new Uint8Array(32), undefined, base);
            expect(MockWebSocket.instances[0].url).toBe(ws + "/ws/" + room + "?turn=1");
            connection.close();
        },
    );

    it("keeps STUN servers and replaces stale TURN entries on refresh", async () => {
        const { connection, peer } = createConnection();
        const stun = peer.configuration.iceServers!;
        expect(stun.length).toBeGreaterThan(0);
        const urls = ["turn:test:3478", "turn:test:3478?transport=tcp"];
        const credentials = { username: "user", credential: "fixture" };
        vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ...credentials, urls })));
        const client = connection as unknown as { turnSessionId: string; fetchAndApplyTurnCredentials(): Promise<void> };
        client.turnSessionId = "fixture";
        peer.getConfiguration.mockReturnValue({ iceServers: [...stun, { urls: "turn:expired" }] });
        await client.fetchAndApplyTurnCredentials();
        expect(peer.setConfiguration).toHaveBeenCalledWith(expect.objectContaining({
            iceServers: [...stun, ...urls.map(url => ({ urls: url, ...credentials }))],
        }));
        connection.close();
    });

    it("ignores duplicate and out-of-order signaling messages", async () => {
        const { connection } = createConnection();
        const log = vi.fn();
        connection.onLog = log;
        const client = connection as unknown as {
            verifyAndDecodeSignal(packet: Uint8Array): Promise<object>;
            processIncomingSignal(packet: Uint8Array): Promise<void>;
        };
        for (const seq of [1, 1, 0, 3, 2]) {
            client.verifyAndDecodeSignal = async () => ({ type: "answer", seq, rid: "test-room", sid: "peer" });
            await client.processIncomingSignal(new Uint8Array());
        }
        expect(log.mock.calls.filter(([line]) => line.includes("out-of-order"))).toHaveLength(3);
        connection.close();
    });

    it("only times out the sender after a receiver enters the handshake", async () => {
        vi.useFakeTimers();
        const state = new TransferState();
        state.peerRole = "sender";
        state.flowState = "HANDSHAKE";
        setupWebRTC(state, "test-room", "https://api.test");
        await vi.advanceTimersByTimeAsync(65_000);
        expect(state.flowState).toBe("HANDSHAKE");
        state.webrtc!.onStateChange!("Peer selected");
        await vi.advanceTimersByTimeAsync(60_001);
        expect(state.flowState).toBe("ERROR");
        expect(state.webrtc).toBeUndefined();
    });

    it.each([false, true])("assembles a split manifest and rejects overflow (extra byte: %s)", overflow => {
        vi.useFakeTimers();
        const postMessage = vi.fn();
        const state = {
            flowState: "HANDSHAKE", peerRole: "receiver", psk: new Uint8Array(32),
            worker: { postMessage }, log: vi.fn(), transferAbort: new AbortController(),
        } as unknown as TransferState;
        setupWebRTC(state, "test-room", "https://api.test");
        const ciphertext = crypto.getRandomValues(new Uint8Array(50000));
        const container = new Uint8Array(4 + 26 + ciphertext.length + 24);
        const view = new DataView(container.buffer);
        view.setUint32(0, container.length - 4, true);
        container.set(new TextEncoder().encode("VDDP01"), 4);
        view.setUint16(12, 1, true);
        view.setUint16(16, 1, true);
        view.setUint32(22, 32768, true);
        view.setUint32(26, ciphertext.length, true);
        container.set(ciphertext, 30);
        const receive = state.webrtc!.onFrame!;
        receive(0x09, container.subarray(0, 8192));
        expect(postMessage).not.toHaveBeenCalled();
        const last = container.subarray(8192);
        receive(0x09, overflow ? new Uint8Array([...last, 1]) : last);
        if (overflow) {
            expect(state.flowState).toBe("ERROR");
            expect(postMessage).not.toHaveBeenCalled();
        } else {
            expect(postMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
                type: "DECRYPT_MANIFEST", payload: expect.objectContaining({ manifestCiphertext: ciphertext }),
            }));
        }
        state.webrtc!.close();
    });

    it("waits for both channels before starting the transfer handshake", () => {
        const { connection, peer, dataChannel } = createConnection();
        const controlChannel = peer.channels[0];
        const onStateChange = vi.fn();
        connection.onStateChange = onStateChange;
        controlChannel.readyState = "connecting";
        dataChannel.onopen?.();
        expect(onStateChange).not.toHaveBeenCalled();

        controlChannel.readyState = "open";
        controlChannel.onopen?.();
        dataChannel.onopen?.();
        expect(onStateChange).toHaveBeenCalledExactlyOnceWith("DataChannel: OPEN");
        connection.close();
    });

    it("throws instead of silently dropping data on a closed channel", () => {
        const { connection, dataChannel } = createConnection();
        dataChannel.readyState = "closed";

        expect(() => connection.sendData(new Uint8Array([1, 2, 3])))
            .toThrow(/not open/);
        expect(dataChannel.send).not.toHaveBeenCalled();
        connection.close();
    });

    it("rejects a frame larger than the negotiated SCTP message size", () => {
        const { connection, peer, dataChannel } = createConnection();
        peer.sctp.maxMessageSize = 32;

        expect(() => connection.sendData(new Uint8Array(33)))
            .toThrow(/negotiated DataChannel limit/);
        expect(dataChannel.send).not.toHaveBeenCalled();
        connection.close();
    });

    it("resolves a zero-target drain even when no low-threshold event fires", async () => {
        vi.useFakeTimers();
        const { connection, dataChannel } = createConnection();
        dataChannel.bufferedAmount = 128;

        const drained = connection.waitForBufferDrain(0, { timeoutMs: 1_000 });
        dataChannel.bufferedAmount = 0;
        await vi.advanceTimersByTimeAsync(50);

        await expect(drained).resolves.toBeUndefined();
        connection.close();
    });

    it("times out a drain wait instead of hanging forever", async () => {
        vi.useFakeTimers();
        const { connection, dataChannel } = createConnection();
        dataChannel.bufferedAmount = 1024;

        const drained = connection.waitForBufferDrain(0, { timeoutMs: 100 });
        const assertion = expect(drained).rejects.toThrow(/Timed out/);
        await vi.advanceTimersByTimeAsync(101);

        await assertion;
        connection.close();
    });

    it.each(["", "v=0\r\n", "a=candidate:".repeat(500)])(
        "signs and verifies real signaling packets (case %#)", async sdp => {
            const key = crypto.getRandomValues(new Uint8Array(32));
            function peer(psk: Uint8Array) {
                const connection = new WebRTCConnection("test-room", psk, undefined, "https://api.test");
                return connection as unknown as {
                    signalingReady: boolean;
                    sendSignal(message: object): Promise<void>;
                    verifyAndDecodeSignal(packet: Uint8Array): Promise<unknown>;
                    close(): void;
                };
            }
            const sender = peer(key);
            const socket = MockWebSocket.instances.at(-1)!;
            const receiver = peer(key.slice());
            const unrelated = peer(new Uint8Array(32));
            sender.signalingReady = true;
            const message = { type: "offer", sid: "sender", payload: { sdp } };
            await sender.sendSignal(message);
            const packet = new Uint8Array(socket.send.mock.calls[0][0]);
            expect(await receiver.verifyAndDecodeSignal(packet)).toMatchObject({
                ...message, seq: 1, v: 1, rid: "test-room",
            });
            expect(await unrelated.verifyAndDecodeSignal(packet)).toBeNull();
            expect(await receiver.verifyAndDecodeSignal(packet.subarray(0, 31))).toBeNull();
            packet[packet.length - 1] ^= 1;
            expect(await receiver.verifyAndDecodeSignal(packet)).toBeNull();
            for (const connection of [sender, receiver, unrelated]) connection.close();
        },
    );

    it("serializes HMAC and send so signaling sequence numbers cannot overtake", async () => {
        const { connection } = createConnection();
        const socket = MockWebSocket.instances.at(-1)!;
        (connection as unknown as { hmacKey: CryptoKey }).hmacKey = {} as CryptoKey;
        (connection as unknown as { signalingReady: boolean }).signalingReady = true;

        let releaseFirst!: (value: ArrayBuffer) => void;
        const firstSignature = new Promise<ArrayBuffer>((resolve) => {
            releaseFirst = resolve;
        });
        const sign = vi.spyOn(crypto.subtle, "sign")
            .mockImplementationOnce(() => firstSignature)
            .mockResolvedValue(new ArrayBuffer(32));

        const sendSignal = (connection as unknown as {
            sendSignal: (message: object) => Promise<void>;
        }).sendSignal.bind(connection);
        const first = sendSignal({ type: "offer", payload: { sdp: "first" }, sid: "me" });
        const second = sendSignal({ type: "ice", payload: { candidate: "second" }, sid: "me" });

        await vi.waitFor(() => expect(sign).toHaveBeenCalledTimes(1));
        releaseFirst(new ArrayBuffer(32));
        await Promise.all([first, second]);

        const messages = socket.send.mock.calls.map(([packet]) =>
            decode(new Uint8Array(packet as ArrayBuffer).slice(32)) as { seq: number; type: string },
        );
        expect(messages.map(({ seq, type }) => [seq, type])).toEqual([
            [1, "offer"],
            [2, "ice"],
        ]);
        connection.close();
    });
});
