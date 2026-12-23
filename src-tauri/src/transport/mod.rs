mod diagnostics;
mod direct;
mod policy;
mod routes;
mod session;
mod sockets;
mod update;
mod wire;

pub use update::{UpdateDownload, UpdateProgress};

#[cfg(test)]
mod http_tests;

#[cfg(test)]
mod update_tests;

use serde::{Deserialize, Serialize};
use std::{path::PathBuf, sync::Arc};
use tauri::{State, WebviewWindow, ipc::Channel};

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum NativeMode {
    #[default]
    Tor,
    Direct,
}

impl NativeMode {
    fn name(self) -> &'static str {
        match self {
            Self::Tor => "tor",
            Self::Direct => "direct",
        }
    }
}

/// Why the page asked. A closed list, so the log can never hold a word the page chose.
#[derive(Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WakeCause {
    #[default]
    Page,
    Online,
    Timer,
    Network,
}

impl WakeCause {
    fn name(self) -> &'static str {
        match self {
            Self::Page => "page",
            Self::Online => "online",
            Self::Timer => "timer",
            Self::Network => "network",
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeStatus {
    pub phase: String,
    pub generation: u64,
    pub mode: NativeMode,
    pub foreground: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warm_from_generation: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub progress: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NativeRequest {
    pub generation: u64,
    pub request_id: String,
    pub scope: String,
    pub url: String,
    pub method: String,
    #[serde(default)]
    pub headers: Vec<(String, String)>,
    pub body_base64: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeHandle {
    pub id: String,
    pub generation: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeResponse {
    pub generation: u64,
    pub status: u16,
    pub status_text: String,
    pub headers: Vec<(String, String)>,
    pub body_base64: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeStreamEvent {
    pub id: String,
    pub generation: u64,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_after: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sequence: Option<u64>,
}

#[derive(Clone)]
pub struct PrivacyTransport {
    inner: Arc<session::Inner>,
}

impl PrivacyTransport {
    pub fn new(data_dir: PathBuf) -> Result<Self, String> {
        Ok(Self {
            inner: Arc::new(session::Inner::new(data_dir)),
        })
    }
    /// The app's transport launches in the mode its last session started in.
    pub fn remembering(data_dir: PathBuf, mode_file: PathBuf) -> Result<Self, String> {
        let mut inner = session::Inner::new(data_dir);
        inner.mode_file = Some(mode_file);
        Ok(Self {
            inner: Arc::new(inner),
        })
    }
    pub fn pause(&self) -> Result<NativeStatus, String> {
        self.inner.pause()
    }
    pub fn suspend(&self, native: bool) -> Result<NativeStatus, String> {
        self.inner.suspend(native)
    }
    pub fn resumed(&self) -> Result<NativeStatus, String> {
        self.inner.resumed()
    }
    pub fn status(&self) -> Result<NativeStatus, String> {
        self.inner.status()
    }
    pub fn prewarm(&self) -> Result<NativeStatus, String> {
        self.inner.prewarm()
    }
    pub async fn start(&self) -> Result<NativeStatus, String> {
        self.start_mode(NativeMode::Tor, false).await
    }
    pub async fn start_mode(&self, mode: NativeMode, fresh: bool) -> Result<NativeStatus, String> {
        self.inner.start(mode, fresh).await
    }
    pub fn wake(&self, cause: WakeCause) -> Result<NativeStatus, String> {
        self.inner.wake(cause.name())
    }
    pub fn diagnostics(&self) -> Result<String, String> {
        self.inner.diagnostics()
    }
    pub fn forget_diagnostics(&self) -> Result<(), String> {
        self.inner.forget_diagnostics()
    }
    pub fn scope(&self, generation: u64, purpose: &str) -> Result<NativeHandle, String> {
        self.inner.scope(generation, purpose)
    }
    pub fn cancel(&self, generation: u64, id: &str) -> Result<(), String> {
        self.inner.cancel(generation, id)
    }
    pub fn close_scope(&self, generation: u64, id: &str) -> Result<(), String> {
        self.inner.close_scope(generation, id)
    }
    pub async fn http(&self, request: NativeRequest) -> Result<NativeResponse, String> {
        let checked = policy::check_request(&request, false)?;
        let lease = self.inner.register(&request, &checked, None)?;
        let response = wire::http(lease, checked, self.inner.tls.clone()).await?;
        self.inner.subscription_response(&request, &response)?;
        Ok(response)
    }
}

#[tauri::command]
pub fn native_status(
    window: WebviewWindow,
    state: State<'_, PrivacyTransport>,
) -> Result<NativeStatus, String> {
    crate::ensure_local(&window)?;
    state.status()
}

#[tauri::command]
pub async fn native_start(
    window: WebviewWindow,
    state: State<'_, PrivacyTransport>,
    mode: Option<NativeMode>,
    fresh: Option<bool>,
) -> Result<NativeStatus, String> {
    crate::ensure_local(&window)?;
    state
        .start_mode(mode.unwrap_or_default(), fresh.unwrap_or(false))
        .await
}

/// A return after sleep, an app switch or a change of network: the sockets under Arti are dead and
/// nothing else tells the host so.
#[tauri::command]
pub fn native_wake(
    window: WebviewWindow,
    state: State<'_, PrivacyTransport>,
    cause: Option<WakeCause>,
) -> Result<NativeStatus, String> {
    crate::ensure_local(&window)?;
    state.wake(cause.unwrap_or_default())
}

/// What a tester can copy out of the connection panel. The page adds its own build and system
/// lines; the host holds no text a person typed, so there is nothing here to redact.
#[tauri::command]
pub fn native_diagnostics(
    window: WebviewWindow,
    state: State<'_, PrivacyTransport>,
) -> Result<String, String> {
    crate::ensure_local(&window)?;
    state.diagnostics()
}

/// A wallet that leaves the device takes the connection log with it, whatever mode or phase the
/// host is in.
#[tauri::command]
pub fn native_forget_diagnostics(
    window: WebviewWindow,
    state: State<'_, PrivacyTransport>,
) -> Result<(), String> {
    crate::ensure_local(&window)?;
    state.forget_diagnostics()
}

#[tauri::command]
pub fn native_pause(
    window: WebviewWindow,
    state: State<'_, PrivacyTransport>,
    warm: Option<bool>,
) -> Result<NativeStatus, String> {
    crate::ensure_local(&window)?;
    if warm.unwrap_or(false) {
        state.suspend(false)
    } else {
        state.pause()
    }
}

#[tauri::command]
pub fn native_scope(
    window: WebviewWindow,
    state: State<'_, PrivacyTransport>,
    generation: u64,
    purpose: String,
) -> Result<NativeHandle, String> {
    crate::ensure_local(&window)?;
    state.scope(generation, &purpose)
}

#[tauri::command]
pub fn native_scope_close(
    window: WebviewWindow,
    state: State<'_, PrivacyTransport>,
    generation: u64,
    id: String,
) -> Result<(), String> {
    crate::ensure_local(&window)?;
    state.close_scope(generation, &id)
}

#[tauri::command]
pub async fn native_http(
    window: WebviewWindow,
    state: State<'_, PrivacyTransport>,
    request: NativeRequest,
) -> Result<NativeResponse, String> {
    crate::ensure_local(&window)?;
    state.http(request).await
}

#[tauri::command]
pub fn native_stream(
    window: WebviewWindow,
    state: State<'_, PrivacyTransport>,
    request: NativeRequest,
    channel: Channel<NativeStreamEvent>,
) -> Result<NativeHandle, String> {
    crate::ensure_local(&window)?;
    let checked = policy::check_request(&request, false)?;
    if checked.method != hyper::Method::GET {
        return Err("private event streams require GET".into());
    }
    let lease = state.inner.register(&request, &checked, None)?;
    let handle = NativeHandle {
        id: lease.id.clone(),
        generation: lease.generation,
    };
    tauri::async_runtime::spawn(wire::stream(
        lease,
        checked,
        state.inner.tls.clone(),
        channel,
    ));
    Ok(handle)
}

#[tauri::command]
pub fn native_socket(
    window: WebviewWindow,
    state: State<'_, PrivacyTransport>,
    request: NativeRequest,
    channel: Channel<NativeStreamEvent>,
) -> Result<NativeHandle, String> {
    crate::ensure_local(&window)?;
    let checked = policy::check_request(&request, true)?;
    let (sender, receiver) = tokio::sync::mpsc::channel(8);
    let lease = state.inner.register(&request, &checked, Some(sender))?;
    let handle = NativeHandle {
        id: lease.id.clone(),
        generation: lease.generation,
    };
    tauri::async_runtime::spawn(wire::socket(
        lease,
        checked,
        state.inner.tls.clone(),
        channel,
        receiver,
    ));
    Ok(handle)
}

#[tauri::command]
pub fn native_socket_send(
    window: WebviewWindow,
    state: State<'_, PrivacyTransport>,
    generation: u64,
    id: String,
    data: String,
) -> Result<(), String> {
    crate::ensure_local(&window)?;
    state.inner.socket_send(generation, &id, data)
}

#[tauri::command]
pub fn native_stream_ack(
    window: WebviewWindow,
    state: State<'_, PrivacyTransport>,
    generation: u64,
    id: String,
    sequence: u64,
) -> Result<(), String> {
    crate::ensure_local(&window)?;
    state.inner.stream_ack(generation, &id, sequence)
}

#[tauri::command]
pub fn native_cancel(
    window: WebviewWindow,
    state: State<'_, PrivacyTransport>,
    generation: u64,
    id: String,
) -> Result<(), String> {
    crate::ensure_local(&window)?;
    state.cancel(generation, &id)
}
