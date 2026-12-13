use axum::{
    extract::State,
    http::{HeaderMap, Method},
    response::IntoResponse,
    routing::get,
    Router,
};
use dashmap::DashMap;
use serde::Serialize;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::broadcast;
use tower_http::cors::CorsLayer;
use tracing::{error, info, warn};

pub(crate) mod handlers;
pub(crate) mod middleware;

const DEFAULT_ALLOWED_ORIGINS: &str = "http://localhost:5173,http://localhost:1420,http://127.0.0.1:1420,http://127.0.0.1:5173,http://127.0.0.1:8080,https://voiddrop.ru,tauri://localhost,http://tauri.localhost";
static ROOM_CREATION_LOCK: Mutex<()> = Mutex::new(());

#[cfg(test)]
mod tests;

#[derive(Clone)]
pub(crate) struct RateLimitData {
    pub tokens: f64,
    pub last_updated: Instant,
}

pub(crate) struct Room {
    pub tx: broadcast::Sender<(u64, axum::body::Bytes)>,
    pub buffer: std::sync::Mutex<handlers::ws::HistoryBuffer>,
    pub turn_sessions: dashmap::DashSet<uuid::Uuid>,
}

pub(crate) struct AppState {
    pub rooms: Arc<DashMap<String, Arc<Room>>>,
    pub rate_limits: Arc<DashMap<String, RateLimitData>>,
    pub trust_proxy: bool,
    pub origins: Vec<String>,
    pub trusted_proxies: Vec<ipnet::IpNet>,
    pub max_rate_limit_buckets: usize,
    pub turn_proxy_token: Option<String>,
    pub turn_ttl: u64,
    pub turn_shared_secret: Option<String>,
    pub turn_server_url: Option<String>,
    pub max_rooms: usize,
    pub ws_connections: std::sync::atomic::AtomicUsize,
    pub rate_limit_triggers: std::sync::atomic::AtomicUsize,
    pub rooms_created: std::sync::atomic::AtomicUsize,
    pub turn_requests: std::sync::atomic::AtomicUsize,
}

struct Stats {
    active_rooms: usize,
    ws_connections: usize,
    rate_limit_triggers: usize,
    rooms_created: usize,
    turn_requests: usize,
}

impl AppState {
    fn log_stats(&self, label: &str) {
        let stats = self.stats();
        info!(
            "{label} -> Active Rooms: {}, WS Connections: {}, Rooms Created: {}, TURN Requests: {}, Rate Limit Triggers: {}",
            stats.active_rooms, stats.ws_connections, stats.rooms_created, stats.turn_requests, stats.rate_limit_triggers
        );
    }

    fn stats(&self) -> Stats {
        use std::sync::atomic::Ordering::Relaxed;
        Stats {
            active_rooms: self.rooms.len(),
            ws_connections: self.ws_connections.load(Relaxed),
            rate_limit_triggers: self.rate_limit_triggers.load(Relaxed),
            rooms_created: self.rooms_created.load(Relaxed),
            turn_requests: self.turn_requests.load(Relaxed),
        }
    }

    pub fn get_room(&self, room_id: &str) -> Option<Arc<Room>> {
        // Fast path: room already exists
        if let Some(room) = self.rooms.get(room_id) {
            return Some(room.value().clone());
        }

        // Room capacity must be checked and inserted under one process-wide lock.
        // DashMap's entry lock only serializes one shard and cannot enforce a
        // global maximum when different room IDs are created concurrently.
        let _creation_guard = ROOM_CREATION_LOCK
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);

        if let Some(room) = self.rooms.get(room_id) {
            return Some(room.value().clone());
        }

        if self.rooms.len() >= self.max_rooms {
            return None;
        }

        let (tx, _rx) = broadcast::channel(32);
        let room = Arc::new(Room {
            tx,
            buffer: std::sync::Mutex::new(handlers::ws::HistoryBuffer::default()),
            turn_sessions: dashmap::DashSet::new(),
        });
        self.rooms.insert(room_id.to_owned(), room.clone());
        self.rooms_created
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        Some(room)
    }
}

pub(crate) fn configured_origins() -> Vec<String> {
    std::env::var("CORS_ORIGINS")
        .unwrap_or_else(|_| DEFAULT_ALLOWED_ORIGINS.to_string())
        .split(',')
        .map(str::trim)
        .filter(|origin| !origin.is_empty() && *origin != "*")
        .map(str::to_string)
        .collect()
}

pub(crate) fn request_origin_allowed(headers: &HeaderMap, origins: &[String]) -> bool {
    headers
        .get(axum::http::header::ORIGIN)
        .and_then(|origin| origin.to_str().ok())
        .is_some_and(|origin| origins.iter().any(|allowed| allowed == origin))
}

pub(crate) fn canonical_v4_room_id(room_id: &str) -> Option<String> {
    let parsed = uuid::Uuid::parse_str(room_id).ok()?;
    let canonical = parsed.hyphenated().to_string();
    (parsed.get_version_num() == 4 && canonical == room_id).then_some(canonical)
}

fn load_turn_settings() -> Result<(Option<String>, Option<String>), String> {
    let secret = std::env::var("TURN_SHARED_SECRET")
        .ok()
        .filter(|value| !value.trim().is_empty());
    let url = std::env::var("TURN_SERVER_URL")
        .ok()
        .filter(|value| !value.trim().is_empty());

    match (&secret, &url) {
        (None, None) => Ok((None, None)),
        (Some(secret), Some(url)) => {
            let normalized = secret.trim().to_ascii_lowercase();
            if secret.len() < 32
                || normalized.contains("your-coturn")
                || normalized.contains("change-me")
                || normalized.contains("changeme")
                || normalized.contains("replace_with")
                || normalized.contains("replace-with")
            {
                return Err(
                    "TURN_SHARED_SECRET must be a non-placeholder secret of at least 32 bytes"
                        .to_string(),
                );
            }
            if !(url.starts_with("turn:") || url.starts_with("turns:")) {
                return Err("TURN_SERVER_URL must start with turn: or turns:".to_string());
            }
            Ok((Some(secret.clone()), Some(url.clone())))
        }
        _ => Err(
            "TURN_SHARED_SECRET and TURN_SERVER_URL must either both be set or both be omitted"
                .to_string(),
        ),
    }
}

// Shared error response type
#[derive(Serialize)]
pub(crate) struct ErrorRes {
    pub error: String,
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    dotenvy::dotenv().ok();

    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "backend=info,axum=info".into()),
        )
        .init();

    let trust_proxy = std::env::var("TRUST_PROXY")
        .map(|v| v.to_lowercase() == "true")
        .unwrap_or(false);

    let (turn_shared_secret, turn_server_url) = load_turn_settings()
        .map_err(|message| std::io::Error::new(std::io::ErrorKind::InvalidInput, message))?;

    let max_rooms = std::env::var("MAX_ROOMS")
        .ok()
        .and_then(|v| v.parse::<usize>().ok())
        .filter(|value| *value > 0)
        .unwrap_or(1000);

    let app_state = Arc::new(AppState {
        rooms: Arc::new(DashMap::new()),
        rate_limits: Arc::new(DashMap::new()),
        trust_proxy,
        origins: configured_origins(),
        trusted_proxies: middleware::configured_trusted_proxies(),
        max_rate_limit_buckets: middleware::configured_max_rate_limit_buckets(),
        turn_proxy_token: std::env::var("TURN_PROXY_TOKEN").ok(),
        turn_ttl: handlers::turn::configured_ttl(),
        turn_shared_secret,
        turn_server_url,
        max_rooms,
        ws_connections: std::sync::atomic::AtomicUsize::new(0),
        rate_limit_triggers: std::sync::atomic::AtomicUsize::new(0),
        rooms_created: std::sync::atomic::AtomicUsize::new(0),
        turn_requests: std::sync::atomic::AtomicUsize::new(0),
    });

    // Rate limit cleanup task
    let limits_clone = app_state.rate_limits.clone();
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(600)).await;
            let now = Instant::now();
            limits_clone.retain(|_, data| now.duration_since(data.last_updated).as_secs() < 600);
        }
    });

    // Room GC — prune empty rooms every 5 minutes
    let rooms_clone = app_state.rooms.clone();
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(300)).await;
            let before = rooms_clone.len();
            let now = Instant::now();
            rooms_clone.retain(|_, room| {
                if let Ok(mut history) = room.buffer.lock() {
                    history.prune_expired(now);
                }
                Arc::strong_count(room) > 1
            });
            let pruned = before.saturating_sub(rooms_clone.len());
            if pruned > 0 {
                info!(
                    "Pruned {} empty rooms ({} remaining)",
                    pruned,
                    rooms_clone.len()
                );
            }
        }
    });

    // Periodic stats logging task (every 10 minutes)
    let stats_state = app_state.clone();
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(600)).await;
            stats_state.log_stats("VoidDrop Stats Summary");
        }
    });

    let downloads = handlers::download::OfflineFiles::load().await?;
    let app = app_router_with_downloads(app_state.clone(), downloads);

    let port = std::env::var("PORT")
        .ok()
        .and_then(|p| p.parse::<u16>().ok())
        .unwrap_or(3300);

    let bind_address = std::env::var("BIND_ADDRESS").unwrap_or_else(|_| "127.0.0.1".into());
    let addr = SocketAddr::new(bind_address.parse()?, port);
    if !addr.ip().is_loopback()
        && app_state.turn_shared_secret.is_some()
        && !app_state
            .turn_proxy_token
            .as_deref()
            .is_some_and(handlers::turn::valid_proxy_token)
    {
        return Err("TURN_PROXY_TOKEN is required when serving TURN credentials on a non-loopback interface".into());
    }
    info!(%addr, "Binding server");

    let listener = match tokio::net::TcpListener::bind(addr).await {
        Ok(l) => l,
        Err(e) => {
            error!(%addr, %e, "Failed to bind");
            let allow_fallback = std::env::var("ALLOW_BIND_FALLBACK")
                .is_ok_and(|value| value.eq_ignore_ascii_case("true"));
            let is_permission_error =
                e.kind() == std::io::ErrorKind::PermissionDenied || e.raw_os_error() == Some(10013);

            if !allow_fallback || !is_permission_error {
                return Err(e.into());
            }

            warn!(
                "\n=======================================================\n\
                     WINDOWS PORT BIND EXCLUSION DETECTED (WSAEACCES 10013)\n\
                     -------------------------------------------------------\n\
                     Windows Hyper-V/WinNAT has excluded this port range.\n\
                     To fix this permanently, you can run as Admin:\n\
                       net stop winnat\n\
                       net start winnat\n\
                     Alternatively, you can choose a different port by setting\n\
                     the PORT environment variable (e.g. PORT=3301).\n\
                     =======================================================\n"
            );
            // Development-only fallback, explicitly enabled by ALLOW_BIND_FALLBACK.
            let fallback_port = if port == 3300 {
                3301
            } else {
                port.checked_add(1).ok_or_else(|| {
                    std::io::Error::new(
                        std::io::ErrorKind::AddrNotAvailable,
                        "cannot choose a fallback port after 65535",
                    )
                })?
            };
            let fallback_addr = SocketAddr::from(([127, 0, 0, 1], fallback_port));
            info!(
                "Attempting fallback bind on local loopback 127.0.0.1:{}...",
                fallback_port
            );
            let listener = tokio::net::TcpListener::bind(fallback_addr).await?;
            info!("Bound to fallback 127.0.0.1:{}", fallback_port);
            listener
        }
    };

    info!("Server listening on {}", listener.local_addr()?);

    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown_signal())
    .await?;

    app_state.log_stats("VoidDrop Shutdown. Final Stats");

    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        tokio::signal::ctrl_c()
            .await
            .expect("failed to install Ctrl+C handler");
    };

    #[cfg(unix)]
    let terminate = async {
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .expect("failed to install signal handler")
            .recv()
            .await;
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {
            info!("Shutdown signal received (Ctrl+C). Gracefully shutting down...");
        },
        _ = terminate => {
            info!("Shutdown signal received (SIGTERM). Gracefully shutting down...");
        },
    }
}

async fn metrics_handler(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let Stats {
        active_rooms,
        ws_connections,
        rate_limit_triggers,
        rooms_created,
        turn_requests,
    } = state.stats();

    let metrics_data = format!(
        "# HELP voiddrop_active_rooms The total number of active signaling rooms.\n\
         # TYPE voiddrop_active_rooms gauge\n\
         voiddrop_active_rooms {}\n\
         # HELP voiddrop_ws_connections_total The total number of active websocket connections.\n\
         # TYPE voiddrop_ws_connections_total gauge\n\
         voiddrop_ws_connections_total {}\n\
         # HELP voiddrop_rate_limit_triggers_total The total number of times rate limits were triggered.\n\
         # TYPE voiddrop_rate_limit_triggers_total counter\n\
         voiddrop_rate_limit_triggers_total {}\n\
         # HELP voiddrop_rooms_created_total The total number of rooms created since startup.\n\
         # TYPE voiddrop_rooms_created_total counter\n\
         voiddrop_rooms_created_total {}\n\
         # HELP voiddrop_turn_requests_total The total number of TURN credentials requests.\n\
         # TYPE voiddrop_turn_requests_total counter\n\
         voiddrop_turn_requests_total {}\n",
        active_rooms, ws_connections, rate_limit_triggers, rooms_created, turn_requests
    );

    (
        [(
            axum::http::header::CONTENT_TYPE,
            "text/plain; version=0.0.4",
        )],
        metrics_data,
    )
}

#[cfg(test)]
pub(crate) fn app_router(state: Arc<AppState>) -> Router {
    app_router_with_downloads(state, handlers::download::OfflineFiles::default())
}

fn app_router_with_downloads(
    state: Arc<AppState>,
    downloads: handlers::download::OfflineFiles,
) -> Router {
    let origins: Vec<axum::http::HeaderValue> = state
        .origins
        .iter()
        .filter_map(|origin| origin.parse().ok())
        .collect();

    let cors = CorsLayer::new()
        .allow_origin(origins)
        .allow_methods([Method::GET, Method::POST, Method::PUT, Method::OPTIONS])
        .allow_headers([
            axum::http::header::CONTENT_TYPE,
            axum::http::header::ACCEPT,
            axum::http::header::AUTHORIZATION,
            axum::http::header::IF_MATCH,
            axum::http::header::RANGE,
        ])
        .expose_headers([
            axum::http::header::ETAG,
            axum::http::header::CONTENT_RANGE,
            axum::http::header::RETRY_AFTER,
        ]);

    Router::new()
        .route(
            "/api/turn-credentials",
            get(handlers::turn::turn_credentials_handler),
        )
        .route("/ws/{room_id}", get(handlers::ws::ws_handler))
        .route("/api/download/{id}", get(handlers::download::download))
        .layer(axum::Extension(downloads))
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            middleware::rate_limit_middleware,
        ))
        .route("/health", get(|| async { "OK" }))
        .route("/metrics", get(metrics_handler))
        .with_state(state)
        .layer(cors)
}
