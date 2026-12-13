use axum::{
    body::Bytes,
    extract::{
        ws::{CloseFrame, Message, Utf8Bytes, WebSocket, WebSocketUpgrade},
        Path, Query, State,
    },
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
};
use std::collections::VecDeque;
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};
use std::time::{Duration, Instant};
use tracing::warn;

use crate::AppState;

#[derive(serde::Deserialize)]
pub struct SignalingQuery {
    turn: Option<u8>,
}

const MAX_WS_MESSAGE_BYTES: usize = 65_536;
const MAX_HISTORY_MESSAGES: usize = 64;
const MAX_HISTORY_BYTES_PER_ROOM: usize = 512 * 1024;
const MAX_HISTORY_BYTES_GLOBAL: usize = 64 * 1024 * 1024;
const HISTORY_TTL: Duration = Duration::from_secs(120);
const SEND_TIMEOUT: Duration = Duration::from_secs(5);
const DEFAULT_MAX_WS_CONNECTIONS: usize = 2_000;
static GLOBAL_HISTORY_BYTES: AtomicUsize = AtomicUsize::new(0);

#[derive(Clone)]
struct HistoryEntry {
    sender_id: u64,
    data: Bytes,
    created_at: Instant,
}

#[derive(Default)]
pub(crate) struct HistoryBuffer {
    entries: VecDeque<HistoryEntry>,
    bytes: usize,
}

impl HistoryBuffer {
    fn release_global_bytes(bytes: usize) {
        if bytes == 0 {
            return;
        }
        let _ =
            GLOBAL_HISTORY_BYTES.fetch_update(Ordering::Relaxed, Ordering::Relaxed, |current| {
                Some(current.saturating_sub(bytes))
            });
    }

    fn evict_front(&mut self) {
        if let Some(entry) = self.entries.pop_front() {
            self.bytes = self.bytes.saturating_sub(entry.data.len());
        }
    }

    pub(crate) fn prune_expired(&mut self, now: Instant) {
        while self
            .entries
            .front()
            .is_some_and(|entry| now.duration_since(entry.created_at) > HISTORY_TTL)
        {
            self.evict_front();
        }
    }

    fn push(&mut self, sender_id: u64, data: Bytes, now: Instant) -> Bytes {
        self.prune_expired(now);

        while self.entries.len() >= MAX_HISTORY_MESSAGES
            || self.bytes.saturating_add(data.len()) > MAX_HISTORY_BYTES_PER_ROOM
        {
            if self.entries.is_empty() {
                return data;
            }
            self.evict_front();
        }

        let reserved =
            GLOBAL_HISTORY_BYTES.fetch_update(Ordering::Relaxed, Ordering::Relaxed, |current| {
                current
                    .checked_add(data.len())
                    .filter(|next| *next <= MAX_HISTORY_BYTES_GLOBAL)
            });
        if reserved.is_err() {
            return data;
        }

        let data = Bytes::from_owner(HistoryAllocation(data));
        self.bytes += data.len();
        self.entries.push_back(HistoryEntry {
            sender_id,
            data: data.clone(),
            created_at: now,
        });
        data
    }

    fn snapshot(&mut self, now: Instant) -> Vec<(u64, Bytes)> {
        self.prune_expired(now);
        self.entries
            .iter()
            .map(|entry| (entry.sender_id, entry.data.clone()))
            .collect()
    }
}

struct HistoryAllocation(Bytes);

impl AsRef<[u8]> for HistoryAllocation {
    fn as_ref(&self) -> &[u8] {
        &self.0
    }
}

impl Drop for HistoryAllocation {
    fn drop(&mut self) {
        HistoryBuffer::release_global_bytes(self.0.len());
    }
}

fn configured_max_ws_connections() -> usize {
    std::env::var("MAX_WS_CONNECTIONS")
        .ok()
        .and_then(|value| value.parse::<usize>().ok())
        .filter(|value| *value > 0)
        .unwrap_or(DEFAULT_MAX_WS_CONNECTIONS)
}

pub async fn ws_handler(
    headers: HeaderMap,
    ws: WebSocketUpgrade,
    Path(room_id): Path<String>,
    Query(query): Query<SignalingQuery>,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    let Some(room_id) = crate::canonical_v4_room_id(&room_id) else {
        return (StatusCode::BAD_REQUEST, "Invalid room ID").into_response();
    };
    if !crate::request_origin_allowed(&headers, &state.origins) {
        return (StatusCode::FORBIDDEN, "Origin is not allowed").into_response();
    }

    ws.max_frame_size(MAX_WS_MESSAGE_BYTES)
        .max_message_size(MAX_WS_MESSAGE_BYTES)
        .on_upgrade(move |socket| handle_socket(socket, state, room_id, query.turn == Some(1)))
}

pub(crate) struct ConnectionGuard {
    pub(crate) state: Arc<AppState>,
}

impl ConnectionGuard {
    pub(crate) fn try_new(state: Arc<AppState>, maximum: usize) -> Option<Self> {
        state
            .ws_connections
            .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |current| {
                current.checked_add(1).filter(|next| *next <= maximum)
            })
            .ok()
            .map(|_| Self { state })
    }

    #[cfg(test)]
    pub(crate) fn new(state: Arc<AppState>) -> Self {
        Self::try_new(state, usize::MAX).expect("test connection counter overflow")
    }
}

impl Drop for ConnectionGuard {
    fn drop(&mut self) {
        let _ = self.state.ws_connections.fetch_update(
            Ordering::Relaxed,
            Ordering::Relaxed,
            |current| current.checked_sub(1),
        );
    }
}

async fn send_with_timeout(socket: &mut WebSocket, message: Message) -> bool {
    matches!(
        tokio::time::timeout(SEND_TIMEOUT, socket.send(message)).await,
        Ok(Ok(()))
    )
}

type Signal = (u64, Bytes);

// Hold the same lock as the publisher until the live subscription is ready.
fn subscribe(room: &crate::Room) -> (Vec<Signal>, tokio::sync::broadcast::Receiver<Signal>) {
    let mut buffer = room
        .buffer
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    (buffer.snapshot(Instant::now()), room.tx.subscribe())
}

async fn handle_socket(
    mut socket: WebSocket,
    state: Arc<AppState>,
    room_id: String,
    request_turn_session: bool,
) {
    let Some(_guard) = ConnectionGuard::try_new(state.clone(), configured_max_ws_connections())
    else {
        let _ = send_with_timeout(
            &mut socket,
            Message::Close(Some(CloseFrame {
                code: 1013,
                reason: Utf8Bytes::from_static("Server connection limit reached"),
            })),
        )
        .await;
        return;
    };

    let room = match state.get_room(&room_id) {
        Some(room) => room,
        None => {
            warn!("[WebRTC] Room limit reached, rejecting room_id={room_id}");
            let _ = send_with_timeout(
                &mut socket,
                Message::Close(Some(CloseFrame {
                    code: 1013,
                    reason: Utf8Bytes::from_static("Room limit reached"),
                })),
            )
            .await;
            return;
        }
    };
    let (history, mut rx) = subscribe(&room);
    let turn_session = (request_turn_session && state.turn_shared_secret.is_some())
        .then(|| super::turn::TurnSession::new(&room));

    let my_id: u64 = rand::random();
    let mut ready = if request_turn_session {
        let id = turn_session.as_ref().map(|session| session.id.to_string());
        send_with_timeout(
            &mut socket,
            Message::Text(format!("turn-session:{}", id.as_deref().unwrap_or("")).into()),
        )
        .await
    } else {
        true
    };

    if ready {
        for (sender_id, data) in history {
            if sender_id != my_id && !send_with_timeout(&mut socket, Message::Binary(data)).await {
                ready = false;
                break;
            }
        }
    }

    let mut ping_interval = tokio::time::interval(Duration::from_secs(30));
    ping_interval.tick().await;
    let mut last_activity = Instant::now();
    let mut rate_tokens = 150.0;
    let mut rate_last_refill = Instant::now();

    while ready {
        tokio::select! {
            _ = ping_interval.tick() => {
                if last_activity.elapsed() > Duration::from_secs(60) {
                    warn!("[WebRTC] Inactive connection timed out in room_id={room_id}");
                    break;
                }
                if !send_with_timeout(&mut socket, Message::Ping(Vec::new().into())).await {
                    break;
                }
            }
            msg = rx.recv() => {
                match msg {
                    Ok((sender_id, data)) => {
                        if sender_id != my_id
                            && !send_with_timeout(&mut socket, Message::Binary(data)).await
                        {
                            break;
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                        warn!("[WebRTC] Slow client missed {skipped} messages in room_id={room_id}");
                        break;
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
            msg = socket.recv() => {
                let data = match msg {
                    Some(Ok(Message::Binary(data))) => data,
                    Some(Ok(Message::Text(text))) => Bytes::copy_from_slice(text.as_bytes()),
                    Some(Ok(Message::Ping(_))) | Some(Ok(Message::Pong(_))) => {
                        last_activity = Instant::now();
                        continue;
                    }
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                };
                last_activity = Instant::now();
                if let Err(reason) = process_incoming_message(
                    data,
                    my_id,
                    &room,
                    &room_id,
                    &mut rate_tokens,
                    &mut rate_last_refill,
                ) {
                    if reason == "rate limit exceeded" {
                        state.rate_limit_triggers.fetch_add(1, Ordering::Relaxed);
                    }
                    let _ = send_with_timeout(
                        &mut socket,
                        Message::Close(Some(CloseFrame {
                            code: 1008,
                            reason: Utf8Bytes::from_static(reason),
                        })),
                    ).await;
                    break;
                }
            }
        }
    }

    drop(turn_session);
    drop(rx);
    if room.tx.receiver_count() == 0 {
        state.rooms.remove_if(&room_id, |_, candidate| {
            Arc::ptr_eq(candidate, &room) && Arc::strong_count(candidate) <= 2
        });
    }
}

fn process_incoming_message(
    data: Bytes,
    my_id: u64,
    room: &crate::Room,
    room_id: &str,
    rate_tokens: &mut f64,
    rate_last_refill: &mut Instant,
) -> Result<(), &'static str> {
    let now = Instant::now();
    let elapsed = now.duration_since(*rate_last_refill).as_secs_f64();
    const MAX_TOKENS: f64 = 150.0;
    const REFILL_RATE: f64 = 100.0;

    *rate_tokens = (*rate_tokens + elapsed * REFILL_RATE).min(MAX_TOKENS);
    *rate_last_refill = now;

    if *rate_tokens < 1.0 {
        warn!("[WebRTC] Connection rate limit exceeded in room_id={room_id}");
        return Err("rate limit exceeded");
    }
    *rate_tokens -= 1.0;

    if data.len() > MAX_WS_MESSAGE_BYTES {
        warn!(
            "[WebRTC] Oversized message ({} bytes) in room_id={room_id}",
            data.len()
        );
        return Err("message too large");
    }

    let mut buffer = room
        .buffer
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let data = buffer.push(my_id, data, now);
    let _ = room.tx.send((my_id, data));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn simultaneous_join_and_publish_deliver_every_signal_once() {
        let room = crate::Room {
            tx: tokio::sync::broadcast::channel(64).0,
            buffer: Default::default(),
            turn_sessions: Default::default(),
        };
        let start = std::sync::Barrier::new(2);
        let (mut history, mut live) = std::thread::scope(|scope| {
            scope.spawn(|| {
                let mut tokens = 100.0;
                let mut last = Instant::now();
                start.wait();
                for id in 0..64 {
                    process_incoming_message(
                        Bytes::from_static(b"signal"),
                        id,
                        &room,
                        "test",
                        &mut tokens,
                        &mut last,
                    )
                    .unwrap();
                    std::thread::yield_now();
                }
            });
            start.wait();
            subscribe(&room)
        });
        while let Ok(signal) = live.try_recv() {
            history.push(signal);
        }
        assert!(history.iter().map(|(id, _)| *id).eq(0..64));
    }

    #[test]
    fn history_is_bounded_and_expired_entries_are_removed() {
        let now = Instant::now();
        let mut history = HistoryBuffer::default();

        for sender_id in 0..32 {
            history.push(sender_id, Bytes::from(vec![0; MAX_WS_MESSAGE_BYTES]), now);
        }

        assert!(history.entries.len() <= MAX_HISTORY_MESSAGES);
        assert!(history.bytes <= MAX_HISTORY_BYTES_PER_ROOM);

        for entry in &mut history.entries {
            entry.created_at = now - HISTORY_TTL - Duration::from_secs(1);
        }
        history.prune_expired(now);
        assert!(history.entries.is_empty());
        assert_eq!(history.bytes, 0);
    }
}
