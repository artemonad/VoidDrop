use axum::{
    extract::{Query, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    Engine as _,
};
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha1::Sha1;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use crate::{AppState, Room};

type HmacSha1 = Hmac<Sha1>;
const DEFAULT_TURN_TTL_SECONDS: u64 = 3_600;
const MIN_TURN_TTL_SECONDS: u64 = 300;
const MAX_TURN_TTL_SECONDS: u64 = 86_400;
const CREDENTIAL_BUCKET_SECONDS: u64 = 300;

#[derive(Serialize)]
pub struct TurnCredentialsResponse {
    pub urls: Vec<String>,
    pub username: String,
    pub credential: String,
    pub ttl: u64,
}

#[derive(Deserialize)]
pub struct TurnQuery {
    room_id: Option<String>,
}

pub(super) struct TurnSession<'a> {
    room: &'a Room,
    pub(super) id: uuid::Uuid,
}

impl<'a> TurnSession<'a> {
    pub(super) fn new(room: &'a Room) -> Self {
        let id = uuid::Uuid::new_v4();
        room.turn_sessions.insert(id);
        Self { room, id }
    }
}

impl Drop for TurnSession<'_> {
    fn drop(&mut self) {
        self.room.turn_sessions.remove(&self.id);
    }
}

fn no_store<T: IntoResponse>(response: T) -> Response {
    let mut response = response.into_response();
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store, max-age=0"),
    );
    response
        .headers_mut()
        .insert(header::PRAGMA, HeaderValue::from_static("no-cache"));
    response
        .headers_mut()
        .insert(header::EXPIRES, HeaderValue::from_static("0"));
    response
}

fn error_response(status: StatusCode, message: &str) -> Response {
    no_store((
        status,
        Json(crate::ErrorRes {
            error: message.to_string(),
        }),
    ))
}

pub(crate) fn configured_ttl() -> u64 {
    std::env::var("TURN_CREDENTIAL_TTL_SECONDS")
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
        .unwrap_or(DEFAULT_TURN_TTL_SECONDS)
        .clamp(MIN_TURN_TTL_SECONDS, MAX_TURN_TTL_SECONDS)
}

pub(crate) fn valid_proxy_token(token: &str) -> bool {
    token.len() >= 32 && token.bytes().all(|byte| byte.is_ascii_alphanumeric())
}

pub async fn turn_credentials_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<TurnQuery>,
) -> Response {
    let turn_session_id = if let Some(token) = &state.turn_proxy_token {
        let authenticated = valid_proxy_token(token)
            && headers
                .get("x-voiddrop-turn-proxy")
                .is_some_and(|proof| proof.as_bytes() == token.as_bytes());
        if !authenticated {
            return error_response(
                StatusCode::UNAUTHORIZED,
                "TURN ingress authentication is required",
            );
        }
        let session_id = headers
            .get(header::AUTHORIZATION)
            .and_then(|header| header.to_str().ok())
            .and_then(|header| header.strip_prefix("Bearer "))
            .and_then(|id| uuid::Uuid::parse_str(id).ok());
        let Some(session_id) = session_id else {
            return error_response(
                StatusCode::UNAUTHORIZED,
                "TURN requires a signaling session",
            );
        };
        Some(session_id)
    } else {
        None
    };
    if !crate::request_origin_allowed(&headers, &state.origins) {
        return error_response(StatusCode::FORBIDDEN, "Origin is not allowed");
    }

    let room_id = match query
        .room_id
        .as_deref()
        .and_then(crate::canonical_v4_room_id)
    {
        Some(room_id) => room_id,
        None => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "Missing or invalid 'room_id' parameter",
            );
        }
    };

    let room_valid = state.rooms.get(&room_id).is_some_and(|room| {
        room.tx.receiver_count() > 0
            && turn_session_id.is_none_or(|id| room.turn_sessions.contains(&id))
    });
    if !room_valid {
        return error_response(
            StatusCode::FORBIDDEN,
            "Access denied: TURN credentials require an active room",
        );
    }

    let Some(secret) = state.turn_shared_secret.as_deref() else {
        tracing::warn!("TURN_SHARED_SECRET is not configured on the backend");
        return error_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "TURN credentials are unavailable",
        );
    };
    let Some(server_url) = state.turn_server_url.as_deref() else {
        tracing::warn!("TURN_SERVER_URL is not configured on the backend");
        return error_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "TURN credentials are unavailable",
        );
    };

    let configured_ttl = state.turn_ttl;
    let now_secs = match SystemTime::now().duration_since(UNIX_EPOCH) {
        Ok(duration) => duration.as_secs(),
        Err(_) => {
            return error_response(StatusCode::INTERNAL_SERVER_ERROR, "System time error");
        }
    };
    // Quantizing expiry makes repeated requests for one room share a Coturn
    // username, so Coturn's per-user allocation quota remains effective.
    let expiry_steps = configured_ttl.div_ceil(CREDENTIAL_BUCKET_SECONDS) + 1;
    let expiration = (now_secs / CREDENTIAL_BUCKET_SECONDS)
        .checked_add(expiry_steps)
        .and_then(|bucket| bucket.checked_mul(CREDENTIAL_BUCKET_SECONDS));
    let Some(expiration) = expiration else {
        return error_response(StatusCode::INTERNAL_SERVER_ERROR, "System time error");
    };
    let ttl = expiration.saturating_sub(now_secs);

    // Use a keyed opaque room alias: it binds Coturn quotas to a room without
    // writing the link's room capability into Coturn logs.
    let mut alias_mac = match HmacSha1::new_from_slice(secret.as_bytes()) {
        Ok(mac) => mac,
        Err(_) => {
            tracing::error!("Failed to initialize TURN room alias HMAC");
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "TURN credential generation failed",
            );
        }
    };
    alias_mac.update(b"voiddrop-turn-room\0");
    alias_mac.update(room_id.as_bytes());
    let alias_bytes = alias_mac.finalize().into_bytes();
    let room_alias = URL_SAFE_NO_PAD.encode(&alias_bytes[..12]);
    let username = format!("{expiration}:{room_alias}");

    let mut mac = match HmacSha1::new_from_slice(secret.as_bytes()) {
        Ok(mac) => mac,
        Err(_) => {
            tracing::error!("Failed to initialize TURN credential HMAC");
            return error_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "TURN credential generation failed",
            );
        }
    };
    mac.update(username.as_bytes());
    let credential = STANDARD.encode(mac.finalize().into_bytes());

    let urls = turn_urls(server_url);

    state
        .turn_requests
        .fetch_add(1, std::sync::atomic::Ordering::Relaxed);

    no_store((
        StatusCode::OK,
        Json(TurnCredentialsResponse {
            urls,
            username,
            credential,
            ttl,
        }),
    ))
}

fn turn_urls(server_url: &str) -> Vec<String> {
    let authority = server_url
        .split_once('?')
        .map_or(server_url, |(authority, _)| authority);
    let tcp = format!("{authority}?transport=tcp");
    if authority.starts_with("turns:") {
        vec![tcp]
    } else {
        vec![format!("{authority}?transport=udp"), tcp]
    }
}

#[cfg(test)]
mod tests {
    use super::turn_urls;

    #[test]
    fn builds_distinct_transport_urls() {
        assert_eq!(
            turn_urls("turn:example.test:3478?transport=udp"),
            [
                "turn:example.test:3478?transport=udp",
                "turn:example.test:3478?transport=tcp"
            ]
        );
        assert_eq!(
            turn_urls("turns:example.test:5349?transport=tcp"),
            ["turns:example.test:5349?transport=tcp"]
        );
    }
}
