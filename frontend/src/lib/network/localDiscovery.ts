import { isTauri } from '$lib/isTauri';

export interface DiscoveredPeer {
    sender_uuid: string;
    device_name: string;
    room_hash: string;
    ip: string;
    port: number;
}

export type PeerDiscoveryCallback = (peers: DiscoveredPeer[]) => void;
export type ConnectionRequestCallback = (req: {
    receiver_uuid: string;
    device_name: string;
    kyber_pk: number[];
    ip: string;
    port: number;
}) => void;
export type ConnectionApprovedCallback = (sender_uuid: string, encrypted_payload: number[]) => void;

class LocalDiscoveryEngine {
    private isRunning = false;
    private unlisteners: (() => void)[] = [];
    private generation = 0;
    private lifecycle: Promise<void> = Promise.resolve();

    private enqueue(operation: () => Promise<void>): Promise<void> {
        const result = this.lifecycle.then(operation);
        this.lifecycle = result.catch(() => {});
        return result;
    }

    public async start(
        onPeersDiscovered: PeerDiscoveryCallback,
        onConnectionRequest?: ConnectionRequestCallback,
        onConnectionApproved?: ConnectionApprovedCallback
    ) {
        if (!isTauri()) return;
        if (this.isRunning) return;
        const generation = ++this.generation;

        return this.enqueue(async () => {
            if (generation !== this.generation || this.isRunning) return;
            const pendingUnlisteners: (() => void)[] = [];
            let backendStarted = false;
            try {
                const { invoke } = await import('@tauri-apps/api/core');
                const { listen } = await import('@tauri-apps/api/event');

                // Register listeners before the native threads can emit their first event.
                pendingUnlisteners.push(await listen<DiscoveredPeer[]>(
                    'tauri_local_peer_discovered',
                    (event) => {
                        if (generation === this.generation) onPeersDiscovered(event.payload);
                    },
                ));

                if (onConnectionRequest) {
                    pendingUnlisteners.push(await listen<any>(
                        'tauri_connection_request_received',
                        (event) => {
                            if (generation !== this.generation) return;
                            onConnectionRequest({
                                receiver_uuid: event.payload.receiver_uuid,
                                device_name: event.payload.device_name,
                                kyber_pk: event.payload.kyber_pk,
                                ip: event.payload.ip,
                                port: event.payload.port,
                            });
                        },
                    ));
                }

                if (onConnectionApproved) {
                    pendingUnlisteners.push(await listen<any>(
                        'tauri_connection_approved_received',
                        (event) => {
                            if (generation === this.generation) {
                                onConnectionApproved(
                                    event.payload.sender_uuid,
                                    event.payload.encrypted_payload,
                                );
                            }
                        },
                    ));
                }

                if (generation !== this.generation) return;
                await invoke('tauri_start_discovery');
                backendStarted = true;
                if (generation !== this.generation) {
                    await invoke('tauri_stop_discovery').catch(() => {});
                    return;
                }

                this.unlisteners = pendingUnlisteners.splice(0);
                this.isRunning = true;
            } catch (err) {
                if (backendStarted) {
                    const { invoke } = await import('@tauri-apps/api/core');
                    await invoke('tauri_stop_discovery').catch(() => {});
                }
                console.error("Failed to start Local Discovery Engine:", err);
            } finally {
                for (const unlisten of pendingUnlisteners) {
                    try { unlisten(); } catch {}
                }
                if (generation !== this.generation) {
                    this.isRunning = false;
                }
            }
        });
    }

    public async broadcastRoomShare(roomHash: string, deviceName: string) {
        if (!isTauri()) return;
        const { invoke } = await import('@tauri-apps/api/core');
        await invoke('tauri_broadcast_room_share', { roomHash, deviceName }).catch(err => {
            console.error("Failed to broadcast room share:", err);
        });
    }

    public async stopRoomShare() {
        if (!isTauri()) return;
        const { invoke } = await import('@tauri-apps/api/core');
        await invoke('tauri_stop_room_share').catch(err => {
            console.error("Failed to stop room share:", err);
        });
    }

    public async sendConnectionRequest(targetIp: string, targetPort: number, kyberPk: Uint8Array, deviceName: string) {
        if (!isTauri()) return;
        const { invoke } = await import('@tauri-apps/api/core');
        const pkArray = Array.from(kyberPk);
        await invoke('tauri_send_connection_request', {
            targetIp,
            targetPort,
            kyberPk: pkArray,
            deviceName,
        }).catch(err => {
            console.error("Failed to send connection request:", err);
        });
    }

    public async approveConnection(targetIp: string, targetPort: number, encryptedPayload: Uint8Array) {
        if (!isTauri()) return;
        const { invoke } = await import('@tauri-apps/api/core');
        const payloadArray = Array.from(encryptedPayload);
        await invoke('tauri_approve_connection', {
            targetIp,
            targetPort,
            encryptedPayload: payloadArray,
        }).catch(err => {
            console.error("Failed to approve connection:", err);
        });
    }

    public async stop() {
        ++this.generation;
        this.isRunning = false;
        return this.enqueue(async () => {
            for (const unlisten of this.unlisteners.splice(0)) {
                try { unlisten(); } catch {}
            }
            if (isTauri()) {
                try {
                    const { invoke } = await import('@tauri-apps/api/core');
                    await invoke('tauri_stop_discovery');
                } catch (err) {
                    console.error("Failed to stop Local Discovery Engine backend:", err);
                }
            }
        });
    }
}

export const localDiscovery = new LocalDiscoveryEngine();
