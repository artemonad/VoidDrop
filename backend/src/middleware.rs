use axum::{
    extract::{ConnectInfo, Json, Request, State},
    middleware::Next,
    response::{IntoResponse, Response},
};
use dashmap::mapref::entry::Entry;
use ipnet::IpNet;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use crate::{AppState, ErrorRes, RateLimitData};

const DEFAULT_MAX_RATE_LIMIT_BUCKETS: usize = 50_000;
static RATE_LIMIT_INSERT_LOCK: Mutex<()> = Mutex::new(());

/// Normalize an IP string to a rate-limit bucket key.
/// IPv4 addresses are used as-is.
/// IPv6 addresses are masked to /64 prefix to prevent trivial bypass
/// via cheap VPS subnets where each request uses a different address.
pub(crate) fn normalize_ip_for_rate_limit(addr: IpAddr) -> String {
    match addr {
        IpAddr::V4(v4) => v4.to_string(),
        IpAddr::V6(v6) => {
            let segments = v6.segments();
            // Keep only the first 4 segments (64 bits) — the network prefix
            format!(
                "{:x}:{:x}:{:x}:{:x}::/64",
                segments[0], segments[1], segments[2], segments[3]
            )
        }
    }
}

pub(crate) fn configured_max_rate_limit_buckets() -> usize {
    std::env::var("MAX_RATE_LIMIT_BUCKETS")
        .ok()
        .and_then(|value| value.parse::<usize>().ok())
        .filter(|value| *value > 0)
        .unwrap_or(DEFAULT_MAX_RATE_LIMIT_BUCKETS)
}

pub(crate) fn configured_trusted_proxies() -> Vec<IpNet> {
    let configured =
        std::env::var("TRUSTED_PROXY_IPS").unwrap_or_else(|_| "127.0.0.1/32,::1/128".into());
    configured
        .split(',')
        .filter_map(|value| {
            let value = value.trim();
            value
                .parse::<IpNet>()
                .ok()
                .or_else(|| value.parse::<IpAddr>().ok().map(IpNet::from))
        })
        .collect()
}

fn forwarded_client_ip(
    req: &Request,
    peer_ip: Option<IpAddr>,
    trusted: &[IpNet],
) -> Option<IpAddr> {
    if !peer_ip.is_some_and(|addr| trusted.iter().any(|network| network.contains(&addr))) {
        return None;
    }

    req.headers()
        .get("cf-connecting-ip")
        .and_then(|header| header.to_str().ok())
        .and_then(|value| value.trim().parse::<IpAddr>().ok())
        .or_else(|| {
            req.headers()
                .get("x-forwarded-for")
                .and_then(|header| header.to_str().ok())
                .and_then(|value| value.split(',').next())
                .and_then(|value| value.trim().parse::<IpAddr>().ok())
        })
}

fn consume_rate_limit_token(
    state: &AppState,
    bucket_key: String,
    capacity: f64,
    refill_rate_sec: f64,
) -> bool {
    let max_buckets = state.max_rate_limit_buckets;

    if !state.rate_limits.contains_key(&bucket_key) {
        let _insert_guard = RATE_LIMIT_INSERT_LOCK
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);

        if !state.rate_limits.contains_key(&bucket_key) {
            if state.rate_limits.len() >= max_buckets {
                return false;
            }
            state.rate_limits.insert(
                bucket_key.clone(),
                RateLimitData {
                    tokens: capacity,
                    last_updated: Instant::now(),
                },
            );
        }
    }

    let Entry::Occupied(mut entry) = state.rate_limits.entry(bucket_key) else {
        return false;
    };

    let now = Instant::now();
    let elapsed = now.duration_since(entry.get().last_updated).as_secs_f64();
    let data = entry.get_mut();
    data.tokens = (data.tokens + elapsed * (capacity / refill_rate_sec)).min(capacity);
    data.last_updated = now;

    if data.tokens < 1.0 {
        return false;
    }

    data.tokens -= 1.0;
    true
}

pub async fn rate_limit_middleware(
    State(state): State<Arc<AppState>>,
    req: Request,
    next: Next,
) -> Response {
    let trust_proxy = state.trust_proxy;

    let peer_ip = req
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|ConnectInfo(addr)| addr.ip());
    let client_ip = trust_proxy
        .then(|| forwarded_client_ip(&req, peer_ip, &state.trusted_proxies))
        .flatten();

    let resolved_ip = client_ip
        .or(peer_ip)
        .unwrap_or_else(|| IpAddr::V4(std::net::Ipv4Addr::new(127, 0, 0, 1)));

    let ip = normalize_ip_for_rate_limit(resolved_ip);

    let path = req.uri().path();
    let is_ws = path.starts_with("/ws/");

    // Separate buckets for API and WS to prevent API traffic from blocking signaling
    let bucket_key = if is_ws {
        format!("ws:{}", ip)
    } else {
        format!("api:{}", ip)
    };

    let capacity = 100.0;
    let refill_rate_sec = if is_ws { 20.0 } else { 60.0 };

    let allowed = consume_rate_limit_token(&state, bucket_key, capacity, refill_rate_sec)
        && (path != "/api/turn-credentials"
            || consume_rate_limit_token(&state, format!("turn:{ip}"), 12.0, 60.0));
    if !allowed {
        state
            .rate_limit_triggers
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        return (
            axum::http::StatusCode::TOO_MANY_REQUESTS,
            Json(ErrorRes {
                error: "Too Many Requests".into(),
            }),
        )
            .into_response();
    }

    next.run(req).await
}
