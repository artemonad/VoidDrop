<h1 align="center">VoidDrop</h1>

<p align="center">
  <strong>End-to-end encrypted file sharing.</strong><br>
  Share files and folders directly between devices.
</p>

<p align="center">
  <a href="#features">Features</a> •
  <a href="#security-model">Security Model</a> •
  <a href="#architecture">Architecture</a> •
  <a href="#protocol">Protocol</a> •
  <a href="#getting-started">Getting Started</a> •
  <a href="#self-hosting">Self-Hosting</a> •
  <a href="#license">License</a>
</p>

---

## What is VoidDrop?

VoidDrop shares files and folders using end-to-end encryption. The client encrypts the file manifest and contents before sending them over WebRTC. It attempts a direct connection and can use a TURN relay when a direct path is unavailable. Standard P2P transfers require both clients to be online and do not store files on the server.

---

## Features

- 🔐 **End-to-End Encryption** — XChaCha20-Poly1305 via libsodium. Keys never leave the client.
- 🛡️ **Post-Quantum Key Exchange** — Hybrid KEM: Kyber768 + X25519 for P2P sessions.
- 🌐 **Peer-to-Peer Transfer** — Dual WebRTC DataChannels (control + data) with Perfect Negotiation pattern.
- 📱 **Native Desktop App (Tauri)** — Native client is fully integrated, bypassing standard browser size/memory limits with native directory selection.
- 📦 **Bundle & Folder Support** — Send entire directories. The P2P receiver can select files from a paginated list. HTTP downloads also offer a tree view. Supports isolated directory creation to avoid collisions, and iOS-safe in-memory ZIP package download (`JSZip`) for legacy platforms.
- 📡 **HMAC-Authenticated Signaling** — WebRTC signaling messages are CBOR-encoded and HMAC-SHA-256 signed with the PSK. Peers verify the tags before accepting messages. The signaling relay can read the CBOR payload.
- 🧮 **Streaming Crypto** — Files are encrypted/decrypted in a Web Worker using a custom-framed counter-based stream cipher (XChaCha20-Poly1305) via libsodium — bounded buffering when writing directly to disk.
- 🆔 **Anonymous Identity** — Ephemeral Ed25519 keypair generated in the browser per session and stored in session storage. No accounts, no emails, no passwords. Used for secure client-side cryptographic session isolation and prepared for handshake signatures.
- 🔢 **Monotonic Sequence Protection** — WebRTC signaling messages track sequence numbers (`seq`) per peer connection. The client discards any out-of-order or duplicated signals, preventing transaction replay attacks.
- 🧹 **Strict Memory Hygiene** — Session cleanup clears worker key state and overwrites selected byte buffers using `sodium.memzero()` where the runtime exposes those buffers.
- 🎲 **Cryptographically Secure Nonces** — In-transit manifest encryption generates randomized 24-byte nonces via `crypto.getRandomValues()` instead of fixed zero-nonces, eliminating key-stream reuse vulnerabilities.
- 📊 **Metrics** — Lightweight Prometheus `/metrics` endpoint in the Axum backend to track concurrent rooms, active WebSocket connections, rate limits, and network throughput without capturing personal user data.

---

## Security Model

| Service | Information it can observe |
|---|---|
| Signaling | Connecting IP addresses, room IDs, SDP offers and answers, ICE candidates, and timing |
| TURN | Connection addresses, encrypted traffic, transfer timing, and traffic volume |
| Optional HTTP downloads | Published encrypted containers, their sizes, and requested byte ranges |

The URL fragment carries the pre-shared key (PSK). Browsers omit the fragment from HTTP requests. The peers authenticate signaling with a key derived from the PSK and use end-to-end encryption for the file manifest and contents.

The security model assumes both endpoints run trusted client code. A compromised frontend host or desktop update can serve modified code that reads files and keys. The signaling relay and TURN relay can also interrupt transfers.

> [!NOTE]
> The security posture of VoidDrop is fully cataloged using the STRIDE threat modeling framework in [threat_model.md](docs/threat_model.md).
>
> In addition, the P2P signaling protocol has been formally verified using **ProVerif** via Applied Pi-Calculus. The formal specification is located at [voiddrop.pv](docs/verification/voiddrop.pv).

---

## Architecture

```mermaid
graph TB
    subgraph CLIENT ["Browser / Tauri App"]
        UI["SvelteKit 5 UI\nTauri Dialogs & Native FS"]
        CW["Crypto Web Worker\nlibsodium WASM + Kyber768"]
        WR["WebRTC Engine\nPerfect Negotiation + HMAC"]
        UI <--> CW
        UI <--> WR
    end

    WR -- "P2P Mode\n(signaling & rate limits)" --> WS

    subgraph SERVER ["Server"]
        WS["WebSocket Relay (Axum)\nAuthenticated signaling\nUUID rooms, max 1000"]
        PM["Prometheus Telemetry\nEndpoint: /metrics"]
        WS --> PM
    end
```

---

## Protocol

VoidDrop uses a custom binary container format specified in [Protocol v1](docs/protocol_v1_spec.md).

### Key Derivation

The **PSK** is always extracted from the URL fragment (`#<hex>`). It never leaves the browser.

All data and signaling keys are derived using HKDF-SHA-256:

```
PSK (32 bytes, from URL fragment — never sent to server)
  │
  ├── HKDF-SHA-256(PSK, "signaling-mac") → k_hmac (Signaling HMAC integrity)
  │
  └── Mixed with SharedSecret (Kyber768 + X25519 hybrid exchange)
        │
        ├── HKDF-SHA-256(PSK || SharedSecret, "manifest")     → k_manifest
        └── HKDF-SHA-256(PSK || SharedSecret, "p2p-seg-base") → k_stream
```

### Binary Container

| Section | Size | Contents |
|---|---|---|
| **Global Header** | 26 bytes | Magic (`VDDP01`), version, cipher suite, segment size, manifest length |
| **Encrypted Manifest** | Variable | XChaCha20-Poly1305 sealed CBOR: file names, sizes, bundle structure. AAD = Global Header. Includes prepended random 24-byte nonce. |
| **Data Stream** | Variable | Custom framed stream cipher: 32KB frames, length-prefixed, AEAD per frame, `TAG_FINAL` on last |

### Cryptographic Primitives

| Purpose | Algorithm | Implementation |
|---|---|---|
| Manifest encryption | XChaCha20-Poly1305 (AEAD) | Rust WASM (crypto-worker) with randomized nonces |
| Stream encryption | Custom framed stream cipher (XChaCha20-Poly1305) | libsodium in Web Workers |
| Key derivation | HKDF-SHA-256 | WebCrypto API |
| Signaling MAC | HMAC-SHA-256 | WebCrypto API |
| Key exchange (P2P) | X25519 + Kyber768 | libsodium + custom WASM |
| Upload signing | Ed25519 | WebCrypto API |
| Signaling encoding | CBOR | cbor-x |
| Memory Scrubbing | libsodium memzero | libsodium-wrappers |

---

## Tech Stack

### Frontend / Desktop Client
- **Framework**: SvelteKit 5 + TypeScript (using Svelte 5 Native `$state` Class properties)
- **Desktop Wrapper**: Tauri 2 (bypasses browser memory limits, native file selection)
- **Crypto**: libsodium-wrappers (WASM) + custom Kyber768 WASM module
- **P2P**: Native WebRTC API with Perfect Negotiation and Sequence Tracking
- **ZIP Packaging**: JSZip (high-performance fallback for iOS and folder downloads)
- **Bundler**: Vite

### Backend (Pure Signaling Relay)
- **Language**: Rust
- **Framework**: Axum (WebSocket-only relay `/ws/{room_id}`)
- **Rate Limiting**: DashMap (lock-free concurrent token bucket grouped by IP/Subnet with TOCTOU protection)
- **Logging**: Migrated to `tracing` (structured diagnostic logging)
- **Telemetry**: Integrated Prometheus `/metrics` collector endpoint
- **Auth**: HMAC-SHA-256 for signaling authentication, Ed25519 signature verification

### Infrastructure
- **STUN**: Google public STUN servers
- **TURN**: Coturn (Exposed on dedicated subdomain `turn.your-domain.com` for VPN/symmetric NAT traversal)
- **Reverse Proxy**: Caddy (Strict Content Security Policy without `unsafe-inline` via nonce hashes)
- **Containerization**: Docker Compose

---

## Getting Started

### Prerequisites

- [Docker](https://docs.docker.com/get-docker/) & Docker Compose
- [Rust](https://rustup.rs/) (stable)
- [Node.js](https://nodejs.org/) ≥ 20
- [wasm-pack](https://rustwasm.github.io/wasm-pack/) (for PQC WASM module)

### 1. Start Infrastructure

```bash
docker compose up -d coturn
```

This starts the Coturn TURN server and Caddy reverse proxy.

### 2. Build the PQC WASM Module

```bash
cd crypto-worker
wasm-pack build --target web
```

### 3. Start the Backend

```bash
cd backend
cargo run
```

The backend runs a lightweight, high-performance WebSocket relay server on `http://localhost:3300` (or falls back to `3301` if WSAEACCES port exclusion occurs on Windows). It also serves Prometheus telemetry metrics on `/metrics`.

### 4. Start the Frontend

```bash
cd frontend
cp .env.example .env   # set PUBLIC_API_BASE
npm install
npm run dev
```

Starts on `http://localhost:5173`.

---

## Self-Hosting

### Production Deployment

1. Point the DNS records for the frontend and API at the VPS. Use **DNS only** for both records if traffic must connect directly to Caddy. Publish AAAA records only if the VPS serves HTTPS over IPv6.
2. Copy `.env.example` to `.env`. Set `TURN_SERVER_URL`, `TURN_SHARED_SECRET`, and `CORS_ORIGINS`. The TURN shared secret must match Coturn. The production Compose stack expects a separately managed Coturn service. Configure the relay egress policy and bandwidth on that service. The supplied standalone Coturn configuration blocks private and local peer destinations and applies bandwidth limits.
3. Set `TURN_PROXY_TOKEN` to a separate random alphanumeric token of at least 32 characters for the Caddy-to-backend connection.
4. In `frontend/.env`, set `PUBLIC_API_BASE=https://api.voiddrop.ru` and run `npm run build` in `frontend`. When using other domains, update the site addresses in `Caddyfile.prod`, the frontend CSP, and `CORS_ORIGINS`.
5. Confirm which services own TCP 80 and 443 before running `docker compose -f docker-compose.prod.yml up -d --build` on the Linux VPS. If an existing gateway already owns those ports, add these routes to that gateway instead. The supplied Caddy config uses HTTP/1.1 and HTTP/2 and serves certificate challenges directly.

Clients obtain TURN credentials automatically using a session token issued to their live signaling WebSocket. The production backend verifies the proxy token and the client's room session, and limits TURN requests per client IP. The backend is bound to loopback, and the public API blocks `/health` and `/metrics`.

Size Coturn's `max-bps` per allocation against its `bps-capacity` for the whole service. For example, `max-bps=250000` and `bps-capacity=2000000` leave room for eight allocations at the full per-allocation rate. Allow enough slots for both peers to gather UDP and TCP candidates and for old allocations to overlap during an ICE restart. An exhausted bandwidth budget returns TURN error 486 even when the separate allocation-count quotas have room.

### Optional HTTP Downloads

Set `OFFLINE_DOWNLOAD_DIR` for the backend process to a directory of pre-published encrypted VoidDrop containers named `<id>.vdd`. For a containerized backend, mount that directory read-only and set the variable to its path inside the container. Use IDs with at least 128 bits of randomness and keep each published ID immutable. The link format is `https://voiddrop.ru/f/<id>#<64-hex-character-PSK>`.

Serve only encrypted containers from that directory. Anyone who knows an ID can fetch its ciphertext. The backend supports HTTP byte ranges and has no upload or listing endpoint. The sender UI continues to create P2P links. Publishing an HTTP container is a separate, operator-managed workflow.

---

## Project Structure

```
VoidDrop/
├── backend/                     # Rust WebSocket relay
│   └── src/
│       ├── main.rs              # App state, room GC, router, port fallback, Prometheus telemetry metrics
│       ├── middleware.rs         # Rate limiting (token bucket per IP)
│       ├── tests.rs              # Backend integration tests (CORS, Rate limits, GC)
│       └── handlers/
│           ├── ws.rs             # WebSocket signaling relay
│           └── turn.rs           # Dynamic TURN credentials generator with tracing logs
├── frontend/                    # SvelteKit web & Tauri application
│   ├── src-tauri/               # Tauri native desktop integration
│   └── src/
│       ├── hooks.server.ts       # Security headers (Strict Content Security Policy)
│       ├── lib/
│       │   ├── components/       # Reusable modular UI components
│       │   │   ├── TitleBar.svelte       # App header window controls
│       │   │   ├── SenderView.svelte     # File dropping & transmission dashboard
│       │   │   ├── ReceiverView.svelte   # Room selection & download console
│       │   │   ├── DropZone.svelte       # Drag and drop overlay
│       │   │   ├── SpecModal.svelte      # Detailed crypto specs and diagnostic logs
│       │   │   ├── LayoutErrorBoundary.svelte # Svelte 5 global crash handler
│       │   │   ├── FileExplorer.svelte    # Unified file tree list (sender + receiver)
│       │   │   ├── ConnectionLog.svelte   # Transfer logs + progress tracking
│       │   │   ├── ManifestPreview.svelte  # File preview before downloading
│       │   │   ├── QrCode.svelte          # P2P session QR generation
│       │   │   └── TransferDashboard.svelte # Interactive stats overlay & transfer summary
│       │   ├── transfer/         # Transfer engine modules
│       │   │   ├── transferState.svelte.ts # Native Svelte 5 State Class ($state)
│       │   │   ├── senderEngine.ts         # File chunking, P2P channels init
│       │   │   ├── receiverEngine.ts       # File writing, stream slicing, ZIP packager
│       │   │   └── cryptoOrchestrator.ts   # Worker messages & signaling broker
│       │   ├── worker/           # Crypto Web Worker (libsodium + Kyber768 WASM)
│       │   │   ├── crypto.worker.ts        # Background thread encrypting/decrypting data
│       │   │   └── service-worker.ts       # Retires legacy PWA registrations
│       │   ├── network/          # WebRTC P2P engine with sequence checking
│       │   ├── i18n.svelte.ts    # Minimal localization dictionary wrapper
│       │   ├── isTauri.ts        # Desktop environment detector
│       │   ├── tauriFs.ts        # Native recursive directory traversing
│       │   └── fileTree.ts       # File/directory tree parser & central junk-file filter
│       └── routes/
│           └── +page.svelte      # Main application entry point (decomposed)
├── crypto-worker/               # Kyber768 WASM module (Rust)
├── docs/                        # Project specifications & threat models
│   ├── protocol_v1_spec.md      # VoidDrop Protocol v1 specification
│   ├── threat_model.md          # Comprehensive STRIDE threat model
│   ├── verification/
│   │   └── voiddrop.pv         # Applied Pi-Calculus ProVerif formal model
│   └── fix_docker.ps1           # Windows docker network Coturn workaround
├── docker-compose.yml           # Standalone Coturn service (no Postgres/MinIO dependencies)
└── Caddyfile                    # Reverse proxy config
```

---

## Security Hardening

| Protection | Implementation |
|---|---|---|
| WebSocket limits | Messages > 256 KB → immediate disconnect (hardened in E2E tests) |
| Room ID validation | UUID format required, max 1,000 concurrent rooms |
| Rate limiting | Token bucket per IP via lock-free DashMap, IPv6 grouped by /64 prefix |
| Error sanitization | Internal errors logged server-side via `tracing`, generic messages to client |
| Truncation detection | `TAG_FINAL` validation on last stream chunk |
| Security headers | CSP (no `unsafe-inline`), X-Frame-Options DENY, no-referrer, nosniff, Permissions-Policy |
| Ephemeral Rooms | Automatic garbage collector prunes empty rooms every 5 minutes |
| Screen Wake Lock | Prevents mobile OS from killing transfers when screen turns off |
| Isolated Folders | Isolated directory creation prevents local file overwrites |
| Thread-Safety | TOCTOU check-and-insert race conditions resolved in AppState |

---

## Testing

### Frontend Unit & Integration (Vitest)

```bash
cd frontend
npx vitest run
```

Vitest covers worker startup, manifest validation, file selection, source changes, transfer progress, cancellation, output cleanup, WebRTC recovery and the Tauri filesystem bridge.

### Backend Integration Tests (Cargo)

```bash
cd backend
cargo test
```

Backend coverage includes HTTP byte ranges and the following behaviors.

- Room allocation & duplicate request handling
- Atomic DashMap rate limiting (token bucket depletion & IP grouping)
- WebSocket route protection & invalid Room ID/UUID format validation
- Prometheus `/metrics` payload formatting
- CORS preflight validation & IP extraction from trust proxies

### Browser tests (Playwright)

```bash
cd frontend
npx playwright install chromium
npx playwright test e2e/frontend.spec.ts
VOIDDROP_SMOKE_LOCAL=1 VOIDDROP_SMOKE_OFFLINE_DIR="$(mktemp -d)" npm run test:smoke
```

The local smoke suite starts the Rust server and a static frontend build. It exercises P2P transfers, HTTP downloads, cancellation, ZIP fallback and recovery from failed worker startup. Use a dedicated temporary directory for the HTTP fixtures. Public proxy and TURN checks require separate deployment settings.

---

## Roadmap

- [x] E2EE with XChaCha20-Poly1305 secretstream
- [x] WebRTC P2P with Perfect Negotiation
- [x] Post-Quantum hybrid KEM (Kyber768 + X25519)
- [x] Bundle & Directory support (recursive traversing with selective extraction)
- [x] Isolated directory receiver folders (prevents name collisions)
- [x] High-performance ZIP fallback download (iOS/mobile and folder downloads)
- [x] HMAC-authenticated signaling relay
- [x] Backend security hardening & concurrent Token Bucket rate limiter
- [x] Security headers (Strict Content Security Policy without `unsafe-inline`)
- [x] IPv6 rate limiter grouping (bucket per /64 prefix, not per address)
- [x] CORS origins from environment variable (no recompile for self-hosters)
- [x] Screen Wake Lock API (prevent mobile sleep during long transfers)
- [x] TURN relay deployment (Coturn for symmetric NAT and VPN traversal)
- [x] Tauri desktop app (bypasses browser memory limits, native file selection)
- [x] Svelte 5 Native state class `$state` refactoring
- [x] God Components decomposition (UI cleanup and encapsulation)
- [x] Monotonic Sequence Tracking on signals
- [x] libsodium cryptographically secure memory scrubbing (`sodium.memzero`)
- [x] Prometheus Metrics Telemetry Integration
- [x] Playwright P2P E2E Integration Suite
- [x] ICE recovery while the WebRTC data channels remain open
- [ ] Resume P2P after a channel closes (currently requires a new invitation)
- [ ] CLI client for headless environments

---

## Contributing

Contributions are welcome. Please open an issue before submitting a PR for significant changes.

Core principle: **the server must remain blind**. Any change that gives the server access to plaintext data, file metadata, or user identity will be rejected.

---

## License

This project is licensed under the [GNU Affero General Public License v3.0](LICENSE).

---

<p align="center">
  <sub>Built with paranoia. Trust no server — not even this one.</sub>
</p>
