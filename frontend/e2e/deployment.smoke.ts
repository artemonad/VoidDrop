import { createHash, hkdfSync, randomBytes } from 'node:crypto';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { expect, test as base, type Download, type Page, type Response } from '@playwright/test';
import JSZip from 'jszip';
import { encode } from 'cbor-x';
import sodium from 'libsodium-wrappers';

type RelayTransport = 'udp' | 'tcp';
type FilePayload = { name: string; mimeType: string; buffer: Buffer };
type SmokeWindow = Window & {
    smokePeerConnections?: RTCPeerConnection[];
    smokeSavedFile?: FileSystemFileHandle;
    smokeSignalingSockets?: WebSocket[];
    smokeWrites?: number;
    smokeReads?: number;
    smokeRestartUfrag?: string;
};

const test = base.extend<{ sender: Page }>({
    sender: async ({ browser, baseURL }, use) => {
        const context = await browser.newContext({ baseURL });
        try {
            await use(await context.newPage());
        } finally {
            await context.close();
        }
    },
});

const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

function makeFile(name: string, size: number): FilePayload {
    return { name, mimeType: 'application/octet-stream', buffer: randomBytes(size) };
}

async function instrumentBrowser(page: Page, options: {
    origin: string;
    relay?: RelayTransport;
    streamingSave?: boolean;
    observeSignaling?: boolean;
    interruptData?: 'restart' | 'close';
}) {
    await page.addInitScript(({ origin, relay, streamingSave, observeSignaling, interruptData }) => {
        if (location.origin !== origin || window !== window.top) return;

        const smokeWindow = window as SmokeWindow;
        const connections: RTCPeerConnection[] = [];
        smokeWindow.smokePeerConnections = connections;

        function testConfiguration(config: RTCConfiguration = {}): RTCConfiguration {
            if (!relay) return { ...config, iceServers: [] };

            // Restrict the browser under test to one TURN transport per run.
            // Leave signaling, authentication, data channels and encryption to the app.
            const iceServers = (config.iceServers ?? []).flatMap((server) => {
                const urls = [server.urls].flat().filter((url) => {
                    if (!url.startsWith('turn:')) return false;
                    return (new URL(url).searchParams.get('transport') ?? 'udp') === relay;
                });
                return urls.length ? [{ ...server, urls }] : [];
            });
            return { ...config, iceServers, iceTransportPolicy: 'relay' };
        }

        const NativePeer = window.RTCPeerConnection;
        window.RTCPeerConnection = class extends NativePeer {
            constructor(config?: RTCConfiguration) {
                super(testConfiguration(config));
                connections.push(this);
            }

            override setConfiguration(config?: RTCConfiguration): void {
                super.setConfiguration(testConfiguration(config));
            }
        };

        if (interruptData) {
            const slice = File.prototype.slice;
            smokeWindow.smokeReads = 0;
            File.prototype.slice = function (start, end, type) {
                smokeWindow.smokeReads!++;
                return slice.call(this, start, end, type);
            };
            const send = RTCDataChannel.prototype.send;
            let sentFrames = 0;
            RTCDataChannel.prototype.send = function(data: string | Blob | ArrayBuffer | ArrayBufferView<ArrayBuffer>) {
                (send as (data: unknown) => void).call(this, data);
                if (this.label === 'voiddrop_data' && ++sentFrames === 64) {
                    if (interruptData === 'close') this.close();
                    else {
                        const peer = connections.at(-1);
                        smokeWindow.smokeRestartUfrag = peer?.localDescription?.sdp.match(/a=ice-ufrag:([^\r\n]+)/)?.[1];
                        peer?.restartIce();
                    }
                }
            };
        }

        if (observeSignaling) {
            const sockets: WebSocket[] = [];
            smokeWindow.smokeSignalingSockets = sockets;
            const NativeSocket = window.WebSocket;
            window.WebSocket = class extends NativeSocket {
                constructor(url: string | URL, protocols?: string | string[]) {
                    super(url, protocols);
                    if (new URL(this.url).pathname.startsWith('/ws/')) sockets.push(this);
                }
            };
        }

        if (streamingSave) {
            // Use the native File System API with browser-private storage as the destination.
            Object.defineProperty(window, 'showSaveFilePicker', {
                value: async ({ suggestedName }: { suggestedName: string }) => {
                    const directory = await navigator.storage.getDirectory();
                    const handle = await directory.getFileHandle(suggestedName, { create: true });
                    smokeWindow.smokeSavedFile = handle;
                    return {
                        name: handle.name,
                        async createWritable() {
                            const writer = await handle.createWritable();
                            smokeWindow.smokeWrites = 0;
                            return {
                                write(data: BufferSource) {
                                    smokeWindow.smokeWrites!++;
                                    return writer.write(data);
                                },
                                close: () => writer.close(),
                                abort: () => writer.abort(),
                            };
                        },
                    };
                },
            });
        } else {
            // Exercise the normal download fallback without opening an OS file picker.
            Reflect.deleteProperty(window, 'showSaveFilePicker');
            Reflect.deleteProperty(window, 'showDirectoryPicker');
        }
    }, options);
}

function observeTurnResponses(page: Page): number[] {
    const statuses: number[] = [];
    page.on('response', (response: Response) => {
        if (response.request().method() === 'GET' && new URL(response.url()).pathname === '/api/turn-credentials') {
            statuses.push(response.status());
        }
    });
    return statuses;
}

async function openTransfer(sender: Page, receiver: Page, files: FilePayload[], relay?: RelayTransport) {
    const turnResponses = relay ? [observeTurnResponses(sender), observeTurnResponses(receiver)] : undefined;
    await test.step('Publish a session and receive its file manifest', async () => {
        const [senderResponse, receiverResponse] = await Promise.all([
            sender.goto('/'),
            receiver.goto('/'),
        ]);
        expect(senderResponse?.status()).toBe(200);
        expect(receiverResponse?.status()).toBe(200);
        await sender.locator('input[type="file"]').first().setInputFiles(files);
        await sender.getByRole('button', { name: 'Create Share Link' }).click();
        await expect(sender.getByText('Keep this tab open until the transfer is complete.')).toBeVisible();
        const link = await sender.locator('input.link-display, input[readonly]').first().inputValue();
        const linkUrl = new URL(link);
        if (process.env.VOIDDROP_SMOKE_LOCAL === "1") expect(linkUrl.origin).toBe(new URL(receiver.url()).origin);
        const fragment = linkUrl.hash;
        expect(/^#[0-9a-f-]{36}:[0-9a-f]{64}$/i.test(fragment), 'Session link format').toBe(true);
        await receiver.getByRole('textbox', { name: 'Receive Files' }).fill(fragment);
        await receiver.getByRole('button', { name: 'Open', exact: true }).click();
        if (turnResponses) {
            await test.step('Obtain TURN credentials in both browser sessions', async () => {
                await expect.poll(() => turnResponses.map((statuses) => statuses.slice()), {
                    timeout: 12_000,
                }).toEqual([expect.arrayContaining([200]), expect.arrayContaining([200])]);
            });
        }
        for (const { name } of files) {
            await expect(receiver.getByRole('checkbox', { name, exact: true })).toBeChecked();
        }
    });
}

async function candidateRoute(page: Page) {
    return page.evaluate(async () => {
        const peers = (window as SmokeWindow).smokePeerConnections ?? [];
        const peer = peers.at(-1);
        if (!peer) return null;

        const stats = await peer.getStats();
        for (const entry of stats.values()) {
            if (entry.type !== 'transport' || !entry.selectedCandidatePairId) continue;
            const pair = stats.get(entry.selectedCandidatePairId);
            const local = stats.get(pair?.localCandidateId);
            const remote = stats.get(pair?.remoteCandidateId);
            if (!local || !remote) continue;
            return { local: local.candidateType, remote: remote.candidateType, relayProtocol: local.relayProtocol };
        }
        return null;
    });
}

async function verifyRoute(receiver: Page, relay?: RelayTransport) {
    await test.step(relay ? `Verify the selected ICE route uses TURN over ${relay}` : 'Verify the selected ICE route is direct', async () => {
        await expect.poll(async () => {
            const route = await candidateRoute(receiver);
            if (!route) return null;
            return route.local === 'relay' || route.remote === 'relay' ? route : 'direct';
        }).toEqual(relay ? { local: 'relay', remote: 'relay', relayProtocol: relay } : 'direct');
    });
}

async function download(receiver: Page, buttonName: string): Promise<Download> {
    const [result] = await Promise.all([
        receiver.waitForEvent('download', { timeout: 50_000 }),
        receiver.getByRole('button', { name: buttonName, exact: true }).click(),
    ]);
    return result;
}

async function verifyDownload(receiver: Page, file: FilePayload) {
    await test.step('Download the file and verify its filename and SHA-256', async () => {
        const started = performance.now();
        const result = await download(receiver, 'Download File');
        expect(result.suggestedFilename()).toBe(file.name);
        const bytes = await readFile(await result.path());
        expect(bytes.length).toBe(file.buffer.length);
        expect(sha256(bytes)).toBe(sha256(file.buffer));
        const seconds = (performance.now() - started) / 1_000;
        console.log(`    ${file.name}: ${bytes.length} bytes in ${seconds.toFixed(2)} s`);
    });
}

test('deployment serves the page', async ({ request }) => {
    const site = await request.get('/', { timeout: 12_000 });
    expect(site.status()).toBe(200);
    expect(await site.text()).toContain('VoidDrop');
});

test('public proxy keeps private endpoints closed', async ({ request, baseURL }) => {
    const api = process.env.VOIDDROP_SMOKE_API_URL ??
        (new URL(baseURL!).hostname === 'voiddrop.ru' ? 'https://api.voiddrop.ru' : undefined);
    test.skip(!api, 'Set VOIDDROP_SMOKE_API_URL to the address of the public proxy.');

    const origin = new URL(baseURL!).origin;
    const credentialsUrl = new URL('/api/turn-credentials', api!).href;
    const [health, credentials, foreignOrigin] = await Promise.all([
        request.get(new URL('/health', api!).href, { timeout: 12_000, maxRedirects: 0 }),
        request.get(credentialsUrl, { headers: { Origin: origin }, timeout: 12_000, maxRedirects: 0 }),
        request.get(credentialsUrl, { headers: { Origin: 'https://untrusted.example' }, timeout: 12_000, maxRedirects: 0 }),
    ]);
    expect(health.status(), 'Public access to private health endpoint').toBe(403);
    expect(credentials.status(), 'TURN access without a live signaling session').toBe(401);
    expect(credentials.headers()['access-control-allow-origin']).toBe(origin);
    expect(foreignOrigin.status()).toBe(401);
    expect(foreignOrigin.headers()['access-control-allow-origin']).toBeUndefined();
});

test('direct transfer downloads a small file intact', async ({ sender, page, baseURL }) => {
    const options = { origin: new URL(baseURL!).origin };
    await Promise.all([instrumentBrowser(sender, options), instrumentBrowser(page, options)]);
    const file = makeFile('voiddrop-small.txt', 45);
    await openTransfer(sender, page, [file]);
    await verifyRoute(page);
    await verifyDownload(page, file);
});

test('direct transfer streams 32 MiB and survives an ICE restart', async ({ sender, page, baseURL }) => {
    const options = { origin: new URL(baseURL!).origin };
    await Promise.all([
        instrumentBrowser(sender, { ...options, interruptData: 'restart' }),
        instrumentBrowser(page, { ...options, streamingSave: true }),
    ]);
    const file = makeFile('voiddrop-stream.bin', 32 * 1024 * 1024);
    await openTransfer(sender, page, [file]);
    await verifyRoute(page);
    const started = performance.now();
    await page.getByRole('button', { name: 'Download File', exact: true }).click();
    await expect(page.getByRole('progressbar')).toBeVisible();
    await expect(page.getByText('Time left')).toBeVisible();
    await expect(sender.getByRole('progressbar')).toBeVisible();
    await expect(page.getByText('Transfer Complete!', { exact: true })).toBeVisible({ timeout: 50_000 });
    const output = await page.evaluate(async () => {
        const saved = await (window as SmokeWindow).smokeSavedFile?.getFile();
        if (!saved) return null;
        const digest = await crypto.subtle.digest('SHA-256', await saved.arrayBuffer());
        const hash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
        return { name: saved.name, size: saved.size, hash, writes: (window as SmokeWindow).smokeWrites };
    });
    expect(output).toMatchObject({ name: file.name, size: file.buffer.length, hash: sha256(file.buffer) });
    expect(output!.writes).toBeLessThan(file.buffer.length / (64 * 1024));
    const reads = await sender.evaluate(() => (window as SmokeWindow).smokeReads!);
    expect(reads).toBeGreaterThan(0);
    expect(reads).toBeLessThan(file.buffer.length / (256 * 1024));
    await expect.poll(() => sender.evaluate(() => {
        const smokeWindow = window as SmokeWindow;
        const local = smokeWindow.smokePeerConnections?.at(-1)?.localDescription?.sdp;
        const current = local?.match(/a=ice-ufrag:([^\r\n]+)/)?.[1];
        return !!smokeWindow.smokeRestartUfrag && !!current && current !== smokeWindow.smokeRestartUfrag;
    })).toBe(true);
    console.log(`    ${file.name}: ${file.buffer.length} bytes in ${((performance.now() - started) / 1_000).toFixed(2)} s, ${reads} reads and ${output!.writes} file writes`);
});

test('closing the data channel surfaces failure and aborts the destination', async ({ sender, page, baseURL }) => {
    const options = { origin: new URL(baseURL!).origin };
    await Promise.all([
        instrumentBrowser(sender, { ...options, interruptData: 'close' }),
        instrumentBrowser(page, { ...options, streamingSave: true }),
    ]);
    const file = makeFile('voiddrop-disconnected.bin', 8 * 1024 * 1024);
    await openTransfer(sender, page, [file]);
    await page.getByRole('button', { name: 'Download File', exact: true }).click();
    await expect(page.getByText('Transfer Error', { exact: true })).toBeVisible();
    await expect.poll(() => page.evaluate(async () => {
        const saved = await (window as SmokeWindow).smokeSavedFile?.getFile();
        return saved?.size;
    })).toBe(0);
});

test('bundle downloads only selected files, including an empty file', async ({ sender, page, baseURL }) => {
    const options = { origin: new URL(baseURL!).origin };
    await Promise.all([instrumentBrowser(sender, options), instrumentBrowser(page, options)]);
    const files = [makeFile('empty.txt', 0), makeFile('проверка.bin', 128_000), makeFile('excluded.bin', 1_000)];
    await openTransfer(sender, page, files);
    await expect(sender.getByText("Waiting for the receiver to choose files and a destination.")).toBeVisible();
    await page.getByRole('checkbox', { name: 'excluded.bin', exact: true }).uncheck();
    const result = await download(page, 'Download Selected');
    const archive = await JSZip.loadAsync(await readFile(await result.path()));
    const selected = files.slice(0, 2);
    expect(Object.keys(archive.files).sort()).toEqual(selected.map((file) => file.name).sort());
    for (const file of selected) {
        expect(sha256(await archive.files[file.name].async('nodebuffer'))).toBe(sha256(file.buffer));
    }
});

test('bundle streams the ZIP output to a selected file', async ({ sender, page, baseURL }) => {
    const options = { origin: new URL(baseURL!).origin };
    await Promise.all([
        instrumentBrowser(sender, options),
        instrumentBrowser(page, { ...options, streamingSave: true }),
    ]);
    const files = [makeFile('first.bin', 1024 * 1024), makeFile('empty.txt', 0)];
    await openTransfer(sender, page, files);
    await page.getByRole('button', { name: 'Download as ZIP', exact: true }).click();
    await expect(page.getByText('Transfer Complete!', { exact: true })).toBeVisible();
    const zipped = await page.evaluate(async () => {
        const file = await (window as SmokeWindow).smokeSavedFile!.getFile();
        return Array.from(new Uint8Array(await file.arrayBuffer()));
    });
    const archive = await JSZip.loadAsync(Buffer.from(zipped));
    for (const file of files) {
        expect(sha256(await archive.files[file.name].async('nodebuffer'))).toBe(sha256(file.buffer));
    }
});

test('signaling reconnects after its WebSocket is closed and transfer succeeds', async ({ sender, page, baseURL }) => {
    const options = { origin: new URL(baseURL!).origin };
    await Promise.all([
        instrumentBrowser(sender, options),
        instrumentBrowser(page, { ...options, observeSignaling: true }),
    ]);
    const file = makeFile('voiddrop-reconnected.bin', 128_000);
    await openTransfer(sender, page, [file]);
    await test.step('Close the receiver signaling socket and wait for a new connection', async () => {
        const closedCount = await page.evaluate(() => {
            const sockets = (window as SmokeWindow).smokeSignalingSockets ?? [];
            const active = sockets.at(-1);
            if (active?.readyState !== WebSocket.OPEN) throw new Error('No open signaling WebSocket.');
            active.close(4000, 'Smoke test disconnect');
            return sockets.length;
        });
        await expect.poll(() => page.evaluate((priorCount) => {
            const sockets = (window as SmokeWindow).smokeSignalingSockets ?? [];
            return sockets.slice(priorCount).some((socket) => socket.readyState === WebSocket.OPEN);
        }, closedCount)).toBe(true);
    });
    await verifyRoute(page);
    await verifyDownload(page, file);
});

async function publishContainer(directory: string, file: FilePayload, version = 1, bundle?: FilePayload[]) {
    const fileId = `smoke-${randomBytes(16).toString('hex')}`;
    const psk = randomBytes(32);
    const nonceBase = randomBytes(24);
    const salt = createHash('sha256').update(`voiddrop-v1-offline-${fileId}`).digest();
    const key = (purpose: string) => Buffer.from(hkdfSync('sha256', psk, salt, purpose, 32));
    await sodium.ready;
    const entries = bundle ?? [file];
    const contents = Buffer.concat(entries.map((entry) => entry.buffer));
    const manifest = encode({
        type: bundle ? 'bundle' : 'single',
        totalSize: contents.length,
        files: entries.map((entry) => ({ path: entry.name, size: entry.buffer.length, mime: entry.mimeType })),
    });
    const header = Buffer.alloc(26);
    header.write('VDDP01\0\0');
    header.writeUInt16LE(version, 8);
    header.writeUInt16LE(1, 10);
    header.writeUInt16LE(1, 12);
    header.writeUInt32LE(16 * 1024 * 1024, 14);
    header.writeUInt32LE(32 * 1024, 18);
    header.writeUInt32LE(40 + manifest.length, 22);
    const manifestNonce = randomBytes(24);
    const ciphertext = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(manifest, header, null, manifestNonce, key('manifest'));
    const parts: Uint8Array[] = [header, manifestNonce, ciphertext, nonceBase];
    const segmentKey = key('s3-seg-base');
    for (let offset = 0, seq = 0; seq === 0 || offset < contents.length; seq++) {
        const next = Math.min(offset + 32 * 1024 - 17, contents.length);
        const chunk = Buffer.concat([contents.subarray(offset, next), Buffer.from([next === contents.length ? 2 : 1])]);
        const nonce = Buffer.from(nonceBase);
        nonce.writeBigUInt64LE(BigInt(seq), 16);
        const encrypted = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(chunk, null, null, nonce, segmentKey);
        const length = Buffer.alloc(4);
        length.writeUInt32LE(encrypted.length);
        parts.push(length, encrypted);
        offset = next;
    }
    const containerPath = join(directory, `${fileId}.vdd`);
    await writeFile(containerPath, Buffer.concat(parts), { flag: 'wx' });
    return { fileId, link: '/f/' + fileId + '#' + psk.toString('hex'), containerPath, bodyStart: header.length + 40 + manifest.length + nonceBase.length };
}

test('HTTP download decrypts in parallel and saves the original bytes', async ({ page, baseURL }) => {
    const directory = process.env.VOIDDROP_SMOKE_OFFLINE_DIR;
    test.skip(!directory, "Set VOIDDROP_SMOKE_OFFLINE_DIR to the local backend offline directory.");
    const origin = new URL(baseURL!).origin;
    const file = makeFile('voiddrop-http.bin', 2 * 1024 * 1024);
    const { fileId, link, containerPath, bodyStart } = await publishContainer(directory!, file);
    try {
        const ranges: Array<[number, string | undefined]> = [];
        page.on('response', (response) => {
            if (new URL(response.url()).pathname === `/api/download/${fileId}`) {
                ranges.push([response.status(), response.request().headers().range]);
            }
        });
        await instrumentBrowser(page, { origin });
        await page.goto(link);
        const result = await download(page, 'Save File');
        expect(sha256(await readFile(await result.path()))).toBe(sha256(file.buffer));
        expect(ranges).toEqual([
            [206, 'bytes=0-1048575'],
            [206, `bytes=${bodyStart}-`],
        ]);
    } finally {
        await unlink(containerPath);
    }
});

test('HTTP links remount the download, retry temporary busy responses, and reject new formats', async ({ page, baseURL }) => {
    const directory = process.env.VOIDDROP_SMOKE_OFFLINE_DIR;
    test.skip(!directory, 'Requires local offline fixtures.');
    const first = await publishContainer(directory!, makeFile('first.bin', 32768));
    const second = await publishContainer(directory!, makeFile('second.bin', 32768));
    const unsupported = await publishContainer(directory!, makeFile('future.bin', 32768), 2);
    try {
        let requests = 0;
        await page.route('**/api/download/' + second.fileId, async (route) => {
            if (++requests === 1) {
                await route.fulfill({ status: 503, headers: {
                    'Access-Control-Allow-Origin': new URL(baseURL!).origin,
                    'Access-Control-Expose-Headers': 'Retry-After',
                    'Retry-After': '0',
                } });
            } else await route.continue();
        });
        await page.goto(first.link);
        await expect(page.getByText('first.bin', { exact: true })).toBeVisible();

        for (const [target, expected] of [[second.link, 'second.bin'], [unsupported.link, 'Error']]) {
            await page.evaluate((url) => {
                const link = document.body.appendChild(document.createElement('a'));
                link.href = url;
                link.click();
                link.remove();
            }, target);
            await expect(page.getByText(expected, { exact: true })).toBeVisible();
            await expect(page.getByText('first.bin', { exact: true })).toHaveCount(0);
        }
        expect(requests).toBe(2);
    } finally {
        await Promise.all([first, second, unsupported].map((fixture) => unlink(fixture.containerPath)));
    }
});

test('opening an uppercase share link joins the same P2P room', async ({ sender, page, baseURL }) => {
    const origin = new URL(baseURL!).origin;
    await Promise.all([instrumentBrowser(sender, { origin }), instrumentBrowser(page, { origin })]);
    await sender.goto('/');
    const file = makeFile('voiddrop-direct-link.bin', 32_768);
    await sender.locator('input[type="file"]').first().setInputFiles([file]);
    await sender.getByRole('button', { name: 'Create Share Link' }).click();
    const link = await sender.locator('input.link-display, input[readonly]').first().inputValue();
    await page.goto('/' + new URL(link).hash.toUpperCase());
    await verifyDownload(page, file);
});

for (const relay of ['udp', 'tcp'] as const) {
    test(`TURN over ${relay.toUpperCase()} transfers a file through the relay`, async ({ sender, page, baseURL }) => {
        test.skip(process.env.VOIDDROP_SMOKE_TURN !== '1', 'Enable VOIDDROP_SMOKE_TURN when the deployment has Coturn.');
        const options = { origin: new URL(baseURL!).origin, relay };
        await Promise.all([instrumentBrowser(sender, options), instrumentBrowser(page, options)]);
        const file = makeFile(`voiddrop-turn-${relay}.bin`, 64 * 1024);
        await openTransfer(sender, page, [file], relay);
        await verifyRoute(page, relay);
        await verifyDownload(page, file);
    });
}

test('opening an invitation in a running tab joins a sender waiting for an offer', async ({ sender, page, baseURL }) => {
    const origin = new URL(baseURL!).origin;
    await Promise.all([instrumentBrowser(sender, { origin }), instrumentBrowser(page, { origin })]);
    await Promise.all([sender.goto('/'), page.goto('/')]);
    await sender.locator('input[type=file]').first().setInputFiles(makeFile('existing-tab.txt', 128));
    await sender.getByRole('button', { name: 'Create Share Link' }).click();
    const link = await sender.locator('input[readonly]').first().inputValue();
    await expect(sender.getByText('Waiting for receiver...', { exact: true })).toBeVisible();
    expect(await sender.evaluate(() => (window as SmokeWindow).smokePeerConnections?.at(-1)?.localDescription)).toBeNull();
    await page.evaluate((hash) => { window.location.hash = hash; }, new URL(link).hash);
    await expect(page.getByRole('checkbox', { name: 'existing-tab.txt', exact: true })).toBeChecked();
});

test('HTTP accepts a verified final frame when the response fails at EOF', async ({ page, baseURL }) => {
    const directory = process.env.VOIDDROP_SMOKE_OFFLINE_DIR;
    test.skip(!directory, 'Requires local offline fixtures.');
    const file = makeFile('verified-eof.bin', 256 * 1024);
    const { link, containerPath, bodyStart } = await publishContainer(directory!, file);
    try {
        await instrumentBrowser(page, { origin: new URL(baseURL!).origin });
        await page.addInitScript((bodyStart) => {
            const fetchResponse = window.fetch.bind(window);
            window.fetch = async (resource, init) => {
                const request = new Request(resource, init);
                const response = await fetchResponse(resource, init);
                if (!request.url.includes('/api/download/') || request.headers.get('range') !== 'bytes=' + bodyStart + '-') return response;
                const reader = response.body!.getReader();
                const body = new ReadableStream({
                    async pull(controller) {
                        const { done, value } = await reader.read();
                        if (done) controller.error(new TypeError('Connection reset at EOF'));
                        else controller.enqueue(value);
                    },
                });
                return new Response(body, { status: response.status, headers: response.headers });
            };
        }, bodyStart);
        await page.goto(link);
        const result = await download(page, 'Save File');
        expect(sha256(await readFile(await result.path()))).toBe(sha256(file.buffer));
        await expect(page.getByRole('heading', { name: 'Download requested', exact: true })).toBeVisible();
    } finally {
        await unlink(containerPath);
    }
});

test('HTTP saves concurrent bundles with matching names in separate folders', async ({ page, context, baseURL }) => {
    const directory = process.env.VOIDDROP_SMOKE_OFFLINE_DIR;
    test.skip(!directory, 'Requires local offline fixtures.');
    const files = [makeFile('shared.bin', 128), makeFile('shared.bin', 192)];
    const extra = makeFile('extra.bin', 32);
    const containers = await Promise.all(files.map((file) => publishContainer(directory!, file, 1, [file, extra])));
    const pages = [page, await context.newPage()];
    try {
        await Promise.all(pages.map(async (tab, index) => {
            await tab.addInitScript(() => {
                Object.defineProperty(window, 'showDirectoryPicker', {
                    value: () => navigator.storage.getDirectory(),
                });
            });
            await tab.goto(new URL(containers[index].link, baseURL).href);
        }));
        await Promise.all(pages.map((tab) => tab.getByRole('button', { name: 'Save Files', exact: true }).click()));
        await Promise.all(pages.map((tab) => expect(tab.getByRole('heading', { name: 'Download Complete!' })).toBeVisible()));
        const saved = await page.evaluate(async () => {
            const root = await navigator.storage.getDirectory();
            const contents: number[][] = [];
            for await (const entry of root.values()) {
                if (entry.kind !== 'directory') continue;
                const file = await (await (entry as FileSystemDirectoryHandle).getFileHandle('shared.bin')).getFile();
                contents.push(Array.from(new Uint8Array(await file.arrayBuffer())));
            }
            return contents;
        });
        expect(saved.map((bytes) => sha256(new Uint8Array(bytes))).sort()).toEqual(files.map((file) => sha256(file.buffer)).sort());
    } finally {
        await Promise.all(containers.map(({ containerPath }) => unlink(containerPath)));
    }
});

test('HTTP retries a dropped metadata request and reads just the manifest prefix', async ({ page, baseURL }) => {
    const directory = process.env.VOIDDROP_SMOKE_OFFLINE_DIR;
    test.skip(!directory, 'Requires local offline fixtures.');
    const file = makeFile('metadata-retry.bin', 2 * 1024 * 1024);
    const { link, containerPath, bodyStart } = await publishContainer(directory!, file);
    try {
        await instrumentBrowser(page, { origin: new URL(baseURL!).origin });
        await page.addInitScript((bodyStart) => {
            let metadataAttempts = 0;
            const fetchResponse = window.fetch.bind(window);
            window.fetch = async (resource, init) => {
                const request = new Request(resource, init);
                if (!request.url.includes('/api/download/') || request.headers.get('range') !== 'bytes=0-1048575') {
                    return fetchResponse(resource, init);
                }
                if (metadataAttempts++ === 0) throw new TypeError('Temporary network error');
                const full = await fetchResponse(resource, init);
                const prefix = (await full.arrayBuffer()).slice(0, bodyStart);
                const body = new ReadableStream({
                    start(controller) {
                        controller.enqueue(new Uint8Array(prefix));
                        // Leave the remainder pending. The client already has the manifest.
                    },
                });
                return new Response(body, { status: full.status, headers: full.headers });
            };
        }, bodyStart);
        await page.goto('/');
        await page.getByRole('textbox', { name: 'Receive Files' }).fill(new URL(link, baseURL).href);
        await page.getByRole('button', { name: 'Open', exact: true }).click();
        const result = await download(page, 'Save File');
        expect(sha256(await readFile(await result.path()))).toBe(sha256(file.buffer));
    } finally {
        await unlink(containerPath);
    }
});

test('empty HTTP files and all-empty archives have a final frame', async ({ page, baseURL }) => {
    const directory = process.env.VOIDDROP_SMOKE_OFFLINE_DIR;
    test.skip(!directory, 'Requires local offline fixtures.');
    await instrumentBrowser(page, { origin: new URL(baseURL!).origin });
    const empty = makeFile('empty.txt', 0);
    for (const files of [undefined, [empty, makeFile('sub/also-empty.txt', 0)]]) {
        const { link, containerPath } = await publishContainer(directory!, empty, 1, files);
        try {
            await page.goto(link);
            const result = await download(page, files ? 'Save Files' : 'Save File');
            const bytes = await readFile(await result.path());
            if (files) {
                const zip = await JSZip.loadAsync(bytes);
                expect(Object.keys(zip.files)).toEqual(files.map(f => f.name));
                for (const file of files) expect(await zip.files[file.name].async('nodebuffer')).toHaveLength(0);
            } else expect(bytes).toHaveLength(0);
        } finally {
            await unlink(containerPath);
        }
    }
});

test('the home page and theme work without local storage', async ({ page }) => {
    await page.addInitScript(() => Object.defineProperty(window, 'localStorage', {
        get() { throw new DOMException("Disabled", "SecurityError"); },
    }));
    await page.goto('/');
    await page.getByTitle('Toggle Dark/Light Mode').click();
    await page.locator('input[type=file]').first().setInputFiles(makeFile('ready.bin', 1));
    await expect(page.getByRole('button', { name: 'Create Share Link' })).toBeEnabled();
});

test('selection reports skipped files and Windows filename aliases', async ({ page }) => {
    await page.goto('/');
    await page.locator('input[type=file]').first().setInputFiles([
        makeFile('ΟΣ1.png', 15), makeFile('οσ1.png', 37), makeFile('._2026.txt', 2),
    ]);
    await expect(page.locator('.toast')).toContainText('Skipped 2');
    await expect(page.locator('.file-item')).toHaveCount(1);
    await expect(page.locator('.file-item')).toContainText('15 B');
});

test('switching invitations before saving downloads only the new file', async ({ sender, page, context, baseURL }) => {
    const next = await context.newPage();
    const opts = { origin: new URL(baseURL!).origin };
    await Promise.all([sender, next, page].map(tab => instrumentBrowser(tab, opts)));
    const alpha = makeFile('alpha.txt', 15);
    const beta = makeFile('beta.txt', 37);
    await openTransfer(sender, page, [alpha]);
    await next.goto('/');
    await next.locator('input[type=file]').first().setInputFiles(beta);
    await next.getByRole('button', { name: 'Create Share Link' }).click();
    const link = await next.locator('input.link-display').inputValue();
    await page.goto(link);
    await expect(page.getByRole('checkbox', { name: beta.name })).toBeChecked();
    await expect(page.getByRole('checkbox', { name: alpha.name })).toHaveCount(0);
    await verifyDownload(page, beta);
});

test('Back leaves the incoming file list when the invitation disappears', async ({ sender, page, baseURL }) => {
    const opts = { origin: new URL(baseURL!).origin };
    await Promise.all([sender, page].map(tab => instrumentBrowser(tab, opts)));
    await openTransfer(sender, page, [makeFile('before-back.txt', 28)]);
    await page.goBack();
    await expect(page.locator('#receive-input')).toBeVisible();
    expect(new URL(page.url()).hash).toBe('');
});

test('a P2P save in its final close cannot be cancelled or silently reset', async ({ sender, page, baseURL }) => {
    const opts = { origin: new URL(baseURL!).origin };
    await instrumentBrowser(sender, opts);
    await instrumentBrowser(page, { ...opts, streamingSave: true });
    await page.addInitScript(() => {
        const close = FileSystemWritableFileStream.prototype.close;
        FileSystemWritableFileStream.prototype.close = async function () {
            await new Promise<void>(resolve => window.addEventListener('finish-save', () => resolve(), { once: true }));
            await close.call(this);
        };
    });
    const file = makeFile('finishing.txt', 41);
    await openTransfer(sender, page, [file]);
    await page.getByRole('button', { name: 'Download File' }).click();
    await expect(page.getByText(/Finishing the save/)).toBeVisible();
    await expect(page.getByRole('button', { name: /Cancel Transfer/i })).toHaveCount(0);
    await page.locator('.logo').click({ force: true });
    await expect(page.getByText(/Finishing the save/)).toBeVisible();
    await page.evaluate(() => window.dispatchEvent(new Event('finish-save')));
    await expect(page.locator('.status-done')).toBeVisible();
    const bytes = await page.evaluate(async () => Array.from(new Uint8Array(
        await (await (window as SmokeWindow).smokeSavedFile!.getFile()).arrayBuffer()
    )));
    expect(sha256(new Uint8Array(bytes))).toBe(sha256(file.buffer));
});

test('HTTP freezes selection and stops before creating the next file after cancellation', async ({ page }) => {
    const directory = process.env.VOIDDROP_SMOKE_OFFLINE_DIR;
    test.skip(!directory, 'Requires local offline fixtures.');
    const files = [makeFile('first.txt', 5), makeFile('second.txt', 8)];
    const { link, containerPath } = await publishContainer(directory!, files[0], 1, files);
    try {
        await page.addInitScript(() => {
            Object.defineProperty(window, 'showDirectoryPicker', { value: async () => {
                await new Promise<void>(resolve => window.addEventListener('pick', () => resolve(), { once: true }));
                return navigator.storage.getDirectory();
            } });
            const close = FileSystemWritableFileStream.prototype.close;
            FileSystemWritableFileStream.prototype.close = async function () {
                await close.call(this);
                document.body.dataset.closing = 'true';
                await new Promise<void>(resolve => window.addEventListener('resume', () => resolve(), { once: true }));
            };
        });
        await page.goto(link);
        await page.getByRole('button', { name: 'Save Files' }).click();
        await expect(page.getByRole('checkbox').first()).toBeDisabled();
        await page.evaluate(() => window.dispatchEvent(new Event('pick')));
        await expect(page.locator('body')).toHaveAttribute('data-closing', 'true');
        await page.getByRole('button', { name: 'Cancel' }).click();
        await page.evaluate(() => window.dispatchEvent(new Event('resume')));
        const entries = await page.evaluate(async () => {
            const names: string[] = [];
            const root = await navigator.storage.getDirectory();
            for await (const sub of root.values()) {
                if (sub.kind !== 'directory') continue;
                for await (const f of (sub as FileSystemDirectoryHandle).values()) names.push(f.name);
            }
            return names;
        });
        expect(entries).toEqual(['first.txt']);
    } finally {
        await unlink(containerPath);
    }
});

test('direct HTTP links respect the theme and work without AbortSignal.any', async ({ page, baseURL }) => {
    const directory = process.env.VOIDDROP_SMOKE_OFFLINE_DIR;
    test.skip(!directory, 'Requires local offline fixtures.');
    const file = makeFile('contrast.txt', 256);
    const { link, containerPath } = await publishContainer(directory!, file);
    try {
        await instrumentBrowser(page, { origin: new URL(baseURL!).origin });
        await page.addInitScript(() => {
            localStorage.setItem('theme', 'light');
            Object.defineProperty(AbortSignal, 'any', { value: undefined });
        });
        await page.goto(link);
        await expect(page.locator('html')).toHaveClass(/light/);
        const colors = await page.locator('.file-info').evaluate(el => {
            const luminance = (rgb: string) => {
                const [r, g, b] = rgb.match(/\d+/g)!.map(c => {
                    const v = Number(c) / 255;
                    return v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4;
                });
                return .2126 * r + .7152 * g + .0722 * b;
            };
            return { text: luminance(getComputedStyle(el).color), background: luminance(getComputedStyle(document.body).backgroundColor) };
        });
        expect((colors.background + .05) / (colors.text + .05)).toBeGreaterThanOrEqual(4.5);
        const saved = await download(page, 'Save File');
        expect(sha256(await readFile(await saved.path()))).toBe(sha256(file.buffer));
    } finally {
        await unlink(containerPath);
    }
});

test('scan reports an oversized encoded list and counts filtered drops once', async ({ page }) => {
    await page.goto('/');
    await page.locator('#receive-input').waitFor();
    await page.evaluate(() => {
        const drop = new DataTransfer();
        drop.items.add(new File(['x'], 'desktop.ini'));
        document.querySelector('.dropzone')!.dispatchEvent(new DragEvent('drop', { dataTransfer: drop, bubbles: true }));
    });
    await expect(page.locator('.toast')).toContainText('Skipped 1 ');
    await page.locator('input[type=file]').first().setInputFiles(makeFile('kept.bin', 8));
    await expect(page.locator('.file-item')).toHaveCount(1);
    await page.evaluate(() => {
        const files = new DataTransfer();
        for (let i = 0; i < 12500; i++) {
            files.items.add(new File([], i + '.docx', {
                type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            }));
        }
        const input = document.querySelector<HTMLInputElement>('input[type=file]')!;
        input.files = files.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await expect(page.locator('.toast')).toContainText('File list too large');
    await expect(page.locator('.file-item')).toHaveCount(1);
    await expect(page.locator('.file-item')).toContainText('kept.bin');
});

// Regressions for cancellation, selection, and output finalization.
async function pauseFolderWriter(page: Page, pause: 'write' | 'last-close') {
    await page.addInitScript((pause) => {
        Object.defineProperty(window, 'showDirectoryPicker', { configurable: true, value: () => navigator.storage.getDirectory() });
        const streams = FileSystemWritableFileStream.prototype;
        const { write, close } = streams;
        let count = 0;
        const hold = () => new Promise<void>(resolve => {
            document.body.dataset.paused = 'yes';
            window.addEventListener('release', () => resolve(), { once: true });
        });
        streams.write = async function (data) {
            await write.call(this, data);
            if (pause === 'write') await hold();
        };
        streams.close = async function () {
            await close.call(this);
            if (pause === 'last-close' && ++count === 2) await hold();
        };
    }, pause);
}

async function bundleEntries(page: Page) {
    return page.evaluate(async () => {
        const names: string[] = [];
        for await (const dir of (await navigator.storage.getDirectory()).values()) {
            if (dir.kind !== 'directory') continue;
            for await (const item of (dir as FileSystemDirectoryHandle).values()) names.push(item.name);
        }
        return names.sort();
    });
}

for (const mode of ['HTTP', 'P2P']) {
    test(`cancel during ${mode} folder writes removes the uncommitted placeholder`, async ({ sender, page, baseURL }) => {
        const directory = process.env.VOIDDROP_SMOKE_OFFLINE_DIR;
        test.skip(mode === 'HTTP' && !directory, 'Requires a local container.');
        const files = [makeFile('partial.bin', 750000), makeFile('not-started.bin', 2)];
        const fixture = mode === 'HTTP' ? await publishContainer(directory!, files[0], 1, files) : null;
        try {
            if (!fixture) {
                const opts = { origin: new URL(baseURL!).origin, streamingSave: true };
                await Promise.all([sender, page].map(p => instrumentBrowser(p, opts)));
            }
            await pauseFolderWriter(page, 'write');
            if (fixture) await page.goto(fixture.link);
            else await openTransfer(sender, page, files);
            await page.getByRole('button', { name: fixture ? 'Save Files' : 'Download All' }).click();
            await expect(page.locator('body')).toHaveAttribute('data-paused', 'yes');
            expect(await bundleEntries(page)).toContain('partial.bin');
            await page.getByRole('button', { name: /^Cancel/ }).click();
            await page.evaluate(() => window.dispatchEvent(new Event('release')));
            await expect.poll(() => bundleEntries(page)).toEqual([]);
        } finally {
            if (fixture) await unlink(fixture.containerPath);
        }
    });
}

test('last selected folder entry commits before P2P completion, including empty files', async ({ sender, page, baseURL }) => {
    const opts = { origin: new URL(baseURL!).origin, streamingSave: true };
    await Promise.all([sender, page].map(p => instrumentBrowser(p, opts)));
    await pauseFolderWriter(page, 'last-close');
    await openTransfer(sender, page, [makeFile('one.txt', 14), makeFile('empty.txt', 0), makeFile('skip.txt', 1)]);
    await page.getByRole('checkbox', { name: 'skip.txt' }).uncheck();
    await page.getByRole('button', { name: 'Download Selected' }).click();
    await expect(page.locator('body')).toHaveAttribute('data-paused', 'yes');
    await expect(page.getByText(/Finishing the save/)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Cancel Transfer' })).toHaveCount(0);
    await expect(sender.getByRole('button', { name: 'Stop waiting' })).toBeVisible();
    await expect(sender.getByRole('button', { name: 'Cancel Transfer' })).toHaveCount(0);
    await page.evaluate(() => window.dispatchEvent(new Event('release')));
    await expect(sender.locator('.status-done')).toBeVisible();
    expect(await bundleEntries(page)).toEqual(['empty.txt', 'one.txt']);
});

test('HTTP keeps the original link until close completes and saves only the basename', async ({ page, baseURL }) => {
    const directory = process.env.VOIDDROP_SMOKE_OFFLINE_DIR;
    test.skip(!directory, 'Requires a local container.');
    const { link, containerPath } = await publishContainer(directory!, makeFile('Books/example.txt', 57));
    try {
        await instrumentBrowser(page, { origin: new URL(baseURL!).origin, streamingSave: true });
        await page.addInitScript(() => {
            const close = FileSystemWritableFileStream.prototype.close;
            FileSystemWritableFileStream.prototype.close = async function () {
                await close.call(this);
                await new Promise<void>(resolve => window.addEventListener('release', () => resolve(), { once: true }));
            };
        });
        await page.route('**/api/download/**', async route => {
            const response = await route.fetch();
            const headers = response.headers();
            headers['content-range'] = headers['content-range'].replace('bytes', 'Bytes');
            await route.fulfill({ response, headers });
        });
        await page.goto(link);
        await page.getByRole('button', { name: 'Save File' }).click();
        await expect(page.getByText(/Finishing the save/)).toBeVisible();
        const original = page.url();
        await page.evaluate(() => { location.hash = 'changed'; });
        await expect.poll(() => page.url() === original).toBe(true);
        await page.evaluate(() => window.dispatchEvent(new Event('release')));
        await expect(page.getByRole('heading', { name: 'Download Complete!' })).toBeVisible();
        expect(await page.evaluate(() => (window as SmokeWindow).smokeSavedFile?.name)).toBe('example.txt');
    } finally { await unlink(containerPath); }
});

test('long names fit narrow P2P screens and Back restores the draft', async ({ sender, page, baseURL }) => {
    const options = { origin: new URL(baseURL!).origin };
    await Promise.all([sender, page].map(async p => {
        await instrumentBrowser(p, options);
        await p.goto('/');
    }));
    const input = (p: Page) => p.locator('input[type=file]').first();
    const fits = async (p: Page) => {
        for (const width of [320, 375, 768]) {
            await p.setViewportSize({ width, height: 800 });
            await expect.poll(() => p.evaluate(() => document.documentElement.scrollWidth <= innerWidth &&
                Array.from(document.querySelectorAll('button')).every(button => {
                    const rect = button.getBoundingClientRect();
                    return rect.left >= -1 && rect.right <= innerWidth + 1;
                }))).toBe(true);
        }
    };
    await input(page).setInputFiles(makeFile('draft.txt', 19));
    await expect(page.locator('.file-item')).toHaveCount(1);
    await input(sender).setInputFiles([makeFile('a'.repeat(175) + '.txt', 15), makeFile('two.txt', 8)]);
    await expect(sender.locator('.file-item')).toHaveCount(2);
    await fits(sender);
    await sender.getByRole('button', { name: 'Create Share Link' }).click();
    await page.locator('#receive-input').fill(await sender.locator('.link-display').inputValue());
    await page.locator('#receive-input').press('Enter');
    await expect(page.getByText('Incoming Files')).toBeVisible();
    await fits(page);
    await page.goBack();
    await expect(page.locator('.file-item')).toContainText('draft.txt');
    await expect(page.getByRole('button', { name: 'Create Share Link' })).toBeEnabled();
});

test('failed WASM startup is visible and can be retried without losing selection', async ({ page }) => {
    await page.route('**/*.wasm*', route => route.abort());
    await page.goto('/');
    await page.locator('input[type=file]').first().setInputFiles(makeFile('keep.txt', 32));
    const retry = page.getByRole('button', { name: 'Retry loading engine' });
    await expect(retry).toBeVisible();
    await page.unroute('**/*.wasm*');
    await retry.click();
    await expect(page.getByRole('button', { name: 'Create Share Link' })).toBeEnabled();
    await expect(page.locator('.file-item')).toContainText('keep.txt');
});

test('modal blocks underlying session commands and Escape closes it', async ({ page, baseURL }) => {
    await instrumentBrowser(page, { origin: new URL(baseURL!).origin });
    await page.goto('/');
    await page.locator('input[type=file]').first().setInputFiles(makeFile('keep.txt', 32));
    await page.getByRole('button', { name: 'Create Share Link' }).click();
    await page.getByRole('button', { name: 'Specification' }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
    for (let i = 0; i < 4; i++) {
        await page.keyboard.press('Tab');
        expect(await page.evaluate(() => !document.activeElement?.closest('main'))).toBe(true);
    }
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.locator('.link-display')).toBeVisible();
});


test('invalid leaves cannot hide valid siblings and adding files clears search', async ({ page }) => {
    await page.goto('/');
    const input = page.locator('input[type=file]').first();
    await input.setInputFiles(makeFile('draft.txt', 5));
    await page.locator('.search-input').fill('draft');
    await page.locator('input[webkitdirectory]').evaluate((el: HTMLInputElement) => {
        const selection = new DataTransfer();
        for (const name of ['...', '::', 'ok.txt']) {
            const file = new File(['x'], name);
            Object.defineProperty(file, 'webkitRelativePath', { value: 'Photos/' + name });
            selection.items.add(file);
        }
        el.files = selection.files;
        el.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await expect(page.locator('.toast')).toContainText('Skipped 2');
    await expect(page.locator('.search-input')).toHaveValue('');
    await expect(page.locator('.file-name')).toHaveText(['draft.txt', 'Photos/ok.txt']);
    await page.locator('.search-input').fill('draft');
    await expect(page.getByText(/invitation includes all 2 files/)).toBeVisible();
});

test('drop errors take precedence over skips and a busy drop zone ignores clicks', async ({ page }) => {
    await page.goto('/');
    await page.locator('.dropzone').waitFor();
    await page.evaluate(() => {
        const event = new Event('drop', { cancelable: true });
        const junk = { name: 'Thumbs.db', isFile: true };
        const source = {
            name: 'another.txt', isFile: true,
            file(_ok: unknown, fail: (error: Error) => void) {
                window.addEventListener('fail-read', () => fail(new Error('Unreadable directory')), { once: true });
            },
        };
        Object.defineProperty(event, 'dataTransfer', {
            value: { items: [junk, source].map(entry => ({ kind: 'file', webkitGetAsEntry: () => entry })) },
        });
        document.querySelector('input[type=file]')!.addEventListener('click', e => {
            e.preventDefault();
            document.body.dataset.opened = 'true';
        });
        window.dispatchEvent(event);
    });
    await page.locator('.dropzone.scanning').click({ force: true });
    await expect(page.locator('body')).not.toHaveAttribute('data-opened', 'true');
    await page.evaluate(() => window.dispatchEvent(new Event('fail-read')));
    await expect(page.locator('.toast')).toHaveText('Unreadable directory');
});

test('changed source requires a new selection and the replacement transfers correctly', async ({ sender, page, baseURL }) => {
    const directory = process.env.VOIDDROP_SMOKE_OFFLINE_DIR;
    test.skip(!directory, 'Requires temporary local files.');
    const opts = { origin: new URL(baseURL!).origin };
    await Promise.all([sender, page].map(p => instrumentBrowser(p, opts)));
    const file = makeFile('updated-' + randomBytes(8).toString('hex') + '.txt', 21);
    const path = join(directory!, file.name);
    await writeFile(path, 'before', { flag: 'wx' });
    try {
        await sender.goto('/');
        const input = sender.locator('input[type=file]').first();
        const connect = async () => {
            await input.setInputFiles(path);
            await sender.getByRole('button', { name: 'Create Share Link' }).click();
            await page.goto(await sender.locator('.link-display').inputValue());
            await expect(page.getByRole('checkbox', { name: file.name })).toBeChecked();
        };
        await connect();
        await writeFile(path, file.buffer);
        await page.getByRole('button', { name: 'Download File' }).click();
        await expect(sender.locator('.status-error')).toContainText('Could not read');
        await expect(sender.getByText('Create new invitation')).toHaveCount(0);
        await sender.getByRole('button', { name: 'Review file selection' }).click();
        await expect(sender.locator('.file-item')).toHaveCount(0);
        await connect();
        await verifyDownload(page, file);
    } finally { await unlink(path); }
});

test('Russian mobile invitation opens on Enter and downloads the selected file', async ({ sender, page, baseURL }) => {
    const options = { origin: new URL(baseURL!).origin };
    await Promise.all([sender, page].map(async p => {
        await p.setViewportSize({ width: 320, height: 680 });
        await instrumentBrowser(p, options);
        await p.goto('/');
        await p.getByRole('button', { name: 'Switch to Russian' }).click();
    }));
    const file = makeFile('пример.txt', 137);
    await sender.locator('input[type=file]').first().setInputFiles(file);
    await sender.getByRole('button', { name: 'Создать ссылку' }).click();
    await expect(sender.getByText(/Не закрывайте вкладку/)).toBeVisible();
    const input = page.getByRole('textbox', { name: 'Получить файлы' });
    await input.fill(await sender.locator('.link-display').inputValue());
    await input.press('Enter');
    await expect(page.getByText('Входящие файлы')).toBeVisible();
    for (const p of [sender, page]) {
        expect(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
    const result = await download(page, 'Скачать файл');
    expect(result.suggestedFilename()).toBe(file.name);
    expect(sha256(await readFile(await result.path()))).toBe(sha256(file.buffer));
    await expect(page.getByText('Передача завершена')).toBeVisible();
    await expect(sender.getByText('Передача завершена')).toBeVisible();
});
