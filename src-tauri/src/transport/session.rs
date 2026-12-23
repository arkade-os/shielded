use super::{
    NativeHandle, NativeMode, NativeRequest, NativeResponse, NativeStatus, NativeStreamEvent,
    diagnostics::Diagnostics,
    policy::CheckedRequest,
    sockets::{self, Sockets},
    wire::HttpConnection,
};
use arti_client::{BootstrapBehavior, DormantMode, TorClient, config::TorClientConfigBuilder};
use base64::{Engine, engine::general_purpose::STANDARD};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    future::Future,
    path::PathBuf,
    pin::Pin,
    sync::{
        Arc, Mutex, MutexGuard, Weak,
        atomic::{AtomicBool, AtomicU32, Ordering},
    },
    task::{Context, Poll},
    time::{Duration, Instant, SystemTime},
};
use tauri::ipc::Channel;
use tokio::{
    io::{AsyncRead, AsyncWrite, ReadBuf},
    sync::{OwnedSemaphorePermit, Semaphore, mpsc, watch},
};
use tokio_util::{sync::CancellationToken, task::AbortOnDropHandle};
pub(super) type Client = Arc<TorClient<sockets::SocketRuntime>>;

/// Keeps Arti's error kind on a failed stream, so a report from a device says which part of Tor failed.
fn tor_failure(message: String, kind: Option<arti_client::ErrorKind>) -> String {
    match kind {
        Some(kind) if message == "Tor connection failed" => format!("{message}: {kind}"),
        _ => message,
    }
}
/// What Arti is told a circuit may take, in place of the time it learns and saves. A learned time
/// from a faster network rejects every relay on a slower one, for good and across restarts.
const CIRCUIT_TIMEOUT_MS: i32 = 5_000;
/// For the client after one that was asked for a circuit and never opened one: a network whose
/// three hops need longer than the fixed limit has no other way back. Either limit covers a round
/// trip of about a third of itself and nothing beyond it, since Arti gives the first relay five
/// seconds of its own; the wide one buys that third at a far longer start.
const WIDE_CIRCUIT_TIMEOUT_MS: i32 = 15_000;

/// Background work the log names. Everything that only a person's action causes, and every purpose
/// nobody has placed yet, is the one word `wallet`.
const LOGGED_PURPOSES: &[&str] = &[
    "public",
    "pool-sync",
    "indexer",
    "esplora",
    "release",
    "update",
];

/// The log may name a scope only by a word the host already knows, never by what the page sent.
fn purpose_name(purpose: &str) -> &'static str {
    LOGGED_PURPOSES
        .iter()
        .find(|known| **known == purpose)
        .copied()
        .unwrap_or("wallet")
}

fn circuit_timeout_ms(last: i32, opened: Option<bool>, answered: bool) -> i32 {
    match opened {
        Some(true) => CIRCUIT_TIMEOUT_MS,
        Some(false) if answered => WIDE_CIRCUIT_TIMEOUT_MS,
        // Never asked for a circuit, or it met no relay: neither says anything about the limit.
        _ => last,
    }
}

/// Arti's own reason after the sentence that is there today. Only its error kind and the kind and
/// message of the blockage, none of which carries a relay address.
fn bootstrap_failure(
    message: &str,
    kind: Option<arti_client::ErrorKind>,
    status: &arti_client::status::BootstrapStatus,
) -> String {
    let mut text = message.to_owned();
    if let Some(kind) = kind {
        text.push_str(&format!(" Arti: {kind}."));
    }
    if let Some(blockage) = status.blocked() {
        text.push_str(&format!(" {}: {}.", blockage.kind(), blockage.message()));
    }
    text
}

/// The same blockage as one of the log's own words, since its entries never hold Arti's prose.
fn blockage_name(status: &arti_client::status::BootstrapStatus) -> &'static str {
    use arti_client::status::BlockageKind;
    match status.blocked().map(|blockage| blockage.kind()) {
        None => "clear",
        Some(BlockageKind::Disabled) => "disabled",
        Some(BlockageKind::Offline) => "offline",
        Some(BlockageKind::Filtering) => "filtered",
        Some(BlockageKind::CantReachTor) => "unreachable",
        Some(BlockageKind::ClockSkewed) => "clock",
        Some(BlockageKind::CantBootstrap) => "directory",
        Some(_) => "other",
    }
}

const MAX_SCOPES: usize = 1024;
const MAX_OPERATIONS: usize = 64;
const MAX_IDLE_HTTP: usize = 16;
const HTTP_IDLE_TIMEOUT: Duration = Duration::from_secs(30);
const STATUS_ROTATE_INTERVAL: Duration = Duration::from_secs(60);
const MAX_CANCELLED: usize = 4096;
const DRAIN_TIMEOUT: Duration = Duration::from_secs(10);
/// A new client cannot read the saved state until the old one lets go of it, and a client whose
/// circuits all failed takes its time stopping. The press has nothing else to try, so it waits.
const FRESH_DRAIN_TIMEOUT: Duration = Duration::from_secs(60);
/// Away for longer than this and the sockets under Arti are dead on most systems.
const AWAY_CUT: Duration = Duration::from_secs(10);
/// One return arrives as a host resume, a page timer and an online event; they are one cut.
const WAKE_QUIET: Duration = Duration::from_secs(5);
/// Arti books every failed dial on the guard it was for and rests that guard for half a minute or
/// more, each further failure longer, so an outage leaves minutes of rest behind it while a client
/// built afterwards carries none. This many failures with none open between them say the network
/// was gone, not that one relay was busy.
const RENEW_AFTER_FAILED_DIALS: u32 = 3;
/// Measured: a new client costs 22 to 33 s before the first answer, while a client whose dials
/// failed for ten seconds answers again in 1.5 to 11 s by itself. Only a gap that has lasted this
/// long is worth a new client; below it the wait is the cheaper of the two.
const RENEW_AFTER_FAILING_FOR: Duration = Duration::from_secs(30);
/// A network that comes and goes must not rebuild the client each time it flickers.
const RENEW_QUIET: Duration = Duration::from_secs(60);
const WARM_PAUSE: Duration = Duration::from_secs(30);
const DIRECTORY_INITIAL_DELAY: Duration = Duration::from_secs(1);
const DIRECTORY_RETRY_ATTEMPTS: u32 = 8;
const DIRECTORY_PARALLELISM: u8 = 8;
const PURPOSES: &[&str] = &[
    "public",
    "pool-sync",
    "pool-operation",
    "indexer",
    "ark",
    "esplora",
    "swap",
    "lnurl",
    "assets",
    "discovery",
    "update",
    "release",
];

#[derive(Clone)]
struct WarmPause {
    id: uuid::Uuid,
    generation: u64,
    deadline: Instant,
    client: Client,
}

pub(super) struct Session {
    pub phase: &'static str,
    native_foreground: bool,
    js_active: bool,
    warm: Option<WarmPause>,
    warm_from_generation: Option<u64>,
    pub generation: u64,
    pub mode: NativeMode,
    pub error: Option<String>,
    pub client: Option<Client>,
    /// Whether the current client was asked for a circuit, and whether one opened.
    circuit_opened: Option<bool>,
    /// Whether any relay answered it. Without one, a missing circuit says only that the device had
    /// no network, and a wider limit would slow the next client for nothing.
    relay_answered: Arc<AtomicBool>,
    /// The limit the newest client was given.
    circuit_timeout_ms: i32,
    /// Dials of the current client that failed since the last one that opened.
    relay_failures: Arc<AtomicU32>,
    relay_failing: sockets::Failing,
    /// When the host last built a client of its own accord, on the clock a sleep cannot stop.
    renewed: Option<SystemTime>,
    /// When the app last went away, on the clock that keeps running while a device sleeps.
    left: Option<SystemTime>,
    /// When the sockets were last ended, so one return cannot end them again while the client is
    /// still rebuilding on them. The same clock as `left`, which a sleeping device cannot stop.
    cut: Option<SystemTime>,
    pub bootstrap_cancel: Option<CancellationToken>,
    startup: Option<Arc<Startup>>,
    pub scopes: HashMap<String, Scope>,
    operations: HashMap<String, Operation>,
    cancelled: HashSet<String>,
    completed: HashSet<String>,
    completion_order: VecDeque<String>,
    subscriptions: HashMap<String, String>,
    resources: Vec<CancellationToken>,
}

fn configure_directory_downloads(config: &mut TorClientConfigBuilder) {
    config
        .download_schedule()
        .retry_consensus()
        .attempts(DIRECTORY_RETRY_ATTEMPTS)
        .initial_delay(DIRECTORY_INITIAL_DELAY)
        .parallelism(DIRECTORY_PARALLELISM);
    config
        .download_schedule()
        .retry_certs()
        .attempts(DIRECTORY_RETRY_ATTEMPTS)
        .initial_delay(DIRECTORY_INITIAL_DELAY)
        .parallelism(DIRECTORY_PARALLELISM);
    config
        .download_schedule()
        .retry_microdescs()
        .attempts(DIRECTORY_RETRY_ATTEMPTS)
        .initial_delay(DIRECTORY_INITIAL_DELAY)
        .parallelism(DIRECTORY_PARALLELISM);
}

type StartupResult = Result<NativeStatus, String>;

struct Startup {
    result: watch::Sender<Option<StartupResult>>,
}

impl Startup {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            result: watch::channel(None).0,
        })
    }

    fn waiter(&self, generation: u64, mode: NativeMode) -> StartWaiter {
        StartWaiter {
            generation,
            mode,
            result: self.result.subscribe(),
        }
    }

    fn finish(&self, result: StartupResult) {
        self.result.send_if_modified(|stored| {
            if stored.is_some() {
                return false;
            }
            *stored = Some(result);
            true
        });
    }
}

struct StartWaiter {
    generation: u64,
    mode: NativeMode,
    result: watch::Receiver<Option<StartupResult>>,
}

impl StartWaiter {
    async fn wait(mut self, inner: &Inner) -> StartupResult {
        loop {
            let result = { self.result.borrow_and_update().clone() };
            if let Some(result) = result {
                let session = inner.lock()?;
                if session.generation != self.generation || session.mode != self.mode {
                    return Err("private session changed".into());
                }
                return result;
            }
            self.result
                .changed()
                .await
                .map_err(|_| "private startup stopped; retry to reconnect".to_owned())?;
        }
    }
}

enum PreparedStart {
    Ready(NativeStatus),
    Pending {
        waiter: StartWaiter,
        work: Option<StartupWork>,
    },
}

struct StartupWork {
    inner: Arc<Inner>,
    generation: u64,
    mode: NativeMode,
    cancel: CancellationToken,
    existing: Option<Client>,
    retiring: Vec<CancellationToken>,
    completion: Arc<Startup>,
    drain_timeout: Duration,
    finished: bool,
    _retirement: Arc<Retirement>,
}

impl StartupWork {
    async fn run(self) {
        self.run_with_bootstrap(|inner, generation, cancel, existing| async move {
            inner.bootstrap(generation, &cancel, existing).await
        })
        .await;
    }

    async fn run_with_bootstrap<F, Fut>(mut self, bootstrap: F)
    where
        F: FnOnce(Arc<Inner>, u64, CancellationToken, Option<Client>) -> Fut,
        Fut: Future<Output = Result<(), String>>,
    {
        let cancel = self.cancel.clone();
        let result = tokio::select! {
            biased;
            _ = cancel.cancelled() => Err("private session paused".into()),
            result = async {
                self.inner.check_start(self.generation, self.mode, &self.completion)?;
                tokio::time::timeout(self.drain_timeout, async {
                    for resource in &self.retiring { resource.cancelled().await; }
                }).await.map_err(|_| "previous network requests are still closing; retry to reconnect".to_owned())?;
                self.inner.check_start(self.generation, self.mode, &self.completion)?;
                if self.mode == NativeMode::Tor {
                    let result = bootstrap(self.inner.clone(), self.generation, self.cancel.clone(), self.existing.take()).await;
                    if result.is_err() {
                        // A bootstrap that never finished opened no circuit either, so the next new
                        // client may widen its limit without a request to prove it.
                        self.inner.note_circuit(self.generation, false);
                    }
                    result
                } else {
                    Ok(())
                }
            } => result,
        };
        self.inner
            .finish_start(self.generation, self.mode, &self.completion, result);
        self.finished = true;
    }
}

impl Drop for StartupWork {
    fn drop(&mut self) {
        if !self.finished {
            self.inner.finish_start(
                self.generation,
                self.mode,
                &self.completion,
                Err("private startup stopped; retry to reconnect".into()),
            );
        }
    }
}

#[derive(Clone)]
enum ConnectionContext {
    Tor(Client),
    Direct,
}

impl ConnectionContext {
    fn matches(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Tor(left), Self::Tor(right)) => Arc::ptr_eq(left, right),
            (Self::Direct, Self::Direct) => true,
            _ => false,
        }
    }

    fn tor(&self) -> Result<&Client, String> {
        match self {
            Self::Tor(client) => Ok(client),
            Self::Direct => Err("Tor is unavailable in direct mode".into()),
        }
    }
}

pub(super) struct Retirement(CancellationToken);
impl Drop for Retirement {
    fn drop(&mut self) {
        self.0.cancel();
    }
}

trait NativeIo: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> NativeIo for T {}

pub(super) struct NativeStream {
    io: Box<dyn NativeIo>,
    _retirement: Arc<Retirement>,
}

impl AsyncRead for NativeStream {
    fn poll_read(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
        buffer: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.io).poll_read(context, buffer)
    }
}

impl AsyncWrite for NativeStream {
    fn poll_write(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
        buffer: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        Pin::new(&mut self.io).poll_write(context, buffer)
    }
    fn poll_flush(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
    ) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.io).poll_flush(context)
    }
    fn poll_shutdown(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
    ) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.io).poll_shutdown(context)
    }
}

struct Operation {
    scope: String,
    cancel: CancellationToken,
    socket: Option<mpsc::Sender<String>>,
    delivery: Arc<Delivery>,
}

#[derive(Default)]
struct DeliveryState {
    next: u64,
    pending: Option<(u64, OwnedSemaphorePermit)>,
}

struct Delivery {
    slot: Arc<Semaphore>,
    state: Mutex<DeliveryState>,
}

impl Default for Delivery {
    fn default() -> Self {
        Self {
            slot: Arc::new(Semaphore::new(1)),
            state: Mutex::new(DeliveryState::default()),
        }
    }
}

pub(super) struct Scope {
    context: ConnectionContext,
    purpose: String,
    binding: Option<String>,
    subscription: Option<String>,
    http: Option<IdleHttp>,
    rotated: Option<Instant>,
}

struct IdleHttp {
    host: String,
    id: uuid::Uuid,
    since: Instant,
    connection: HttpConnection,
    _expiry: AbortOnDropHandle<()>,
}

pub(super) struct Inner {
    pub data_dir: PathBuf,
    pub mode_file: Option<PathBuf>,
    pub session: Mutex<Session>,
    pub tls: Arc<rustls::ClientConfig>,
    pub sockets: Arc<Sockets>,
    pub log: Arc<Diagnostics>,
}

pub(super) struct Lease {
    pub inner: Weak<Inner>,
    pub id: String,
    pub scope: String,
    /// The scope's purpose as one of the host's own words, for the log.
    purpose: &'static str,
    pub generation: u64,
    context: ConnectionContext,
    /// The client a connect retry actually reached the host through, when it is no longer
    /// `context`. A refusal belongs to this one, not to the client the lease registered with.
    established: Mutex<Option<Client>>,
    pub cancel: CancellationToken,
    delivery: Arc<Delivery>,
    retirement: Arc<Retirement>,
}

impl Inner {
    pub fn new(data_dir: PathBuf) -> Self {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let roots =
            rustls::RootCertStore::from_iter(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        let mut tls = rustls::ClientConfig::builder_with_provider(Arc::new(
            rustls::crypto::ring::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .expect("default TLS protocol versions")
        .with_root_certificates(roots)
        .with_no_client_auth();
        tls.resumption = rustls::client::Resumption::disabled();
        let log = Diagnostics::new(Some(data_dir.join("diagnostics.log")));
        Self {
            data_dir,
            mode_file: None,
            tls: Arc::new(tls),
            sockets: Sockets::new(),
            log,
            session: Mutex::new(Session {
                phase: "locked",
                native_foreground: true,
                js_active: false,
                warm: None,
                warm_from_generation: None,
                generation: 0,
                mode: NativeMode::Tor,
                error: None,
                client: None,
                circuit_opened: None,
                relay_answered: Arc::default(),
                circuit_timeout_ms: CIRCUIT_TIMEOUT_MS,
                relay_failures: Arc::default(),
                relay_failing: sockets::Failing::default(),
                renewed: None,
                left: None,
                cut: None,
                bootstrap_cancel: None,
                startup: None,
                scopes: HashMap::new(),
                operations: HashMap::new(),
                cancelled: HashSet::new(),
                completed: HashSet::new(),
                completion_order: VecDeque::new(),
                subscriptions: HashMap::new(),
                resources: Vec::new(),
            }),
        }
    }

    pub fn lock(&self) -> Result<MutexGuard<'_, Session>, String> {
        self.session
            .lock()
            .map_err(|_| "private transport state unavailable".into())
    }

    pub fn status(&self) -> Result<NativeStatus, String> {
        Ok(self.lock()?.status())
    }

    fn remembered_mode(&self) -> NativeMode {
        let saved = self.mode_file.as_ref().and_then(|path| std::fs::read_to_string(path).ok());
        if saved.as_deref().map(str::trim) == Some("direct") {
            NativeMode::Direct
        } else {
            NativeMode::Tor
        }
    }

    /// Mode changes call this under the session lock, so writes land in the order modes change.
    /// A file that cannot hold Tor is removed instead, because a missing file also means Tor.
    fn remember(&self, mode: NativeMode) -> bool {
        let Some(path) = &self.mode_file else { return false };
        let temporary = path.with_extension("tmp");
        path.parent()
            .map_or(Ok(()), std::fs::create_dir_all)
            .and_then(|()| {
                std::fs::write(&temporary, if mode == NativeMode::Direct { "direct" } else { "tor" })
            })
            .and_then(|()| std::fs::rename(&temporary, path))
            .is_ok()
            || (mode == NativeMode::Tor && std::fs::remove_file(path).is_ok())
    }

    /// Direct only while its record can still be rewritten: one that cannot may be hiding a later
    /// Tor choice the host failed to save.
    fn launch_mode(&self) -> NativeMode {
        if self.remembered_mode() == NativeMode::Direct && self.remember(NativeMode::Direct) {
            NativeMode::Direct
        } else {
            NativeMode::Tor
        }
    }

    pub fn finish_update<T>(
        &self,
        generation: u64,
        publish: impl FnOnce() -> Result<T, String>,
    ) -> Result<T, String> {
        let session = self.lock()?;
        session.check(generation)?;
        publish()
    }

    pub fn pause(&self) -> Result<NativeStatus, String> {
        let mut session = self.lock()?;
        session.invalidate()?;
        session.left = Some(SystemTime::now());
        session.phase = "paused";
        session.js_active = false;
        session.error = None;
        if let Some(client) = &session.client {
            client.set_dormant(DormantMode::Soft);
        }
        self.log.phase("paused", "pause");
        self.log.keep();
        Ok(session.status())
    }

    pub fn suspend(self: &Arc<Self>, native: bool) -> Result<NativeStatus, String> {
        let mut session = self.lock()?;
        session.left = Some(SystemTime::now());
        if native {
            session.native_foreground = false;
            self.log.foreground(false);
            // An app switch keeps the ready owner; revocation goes through pause() or suspend(false).
            if session.phase == "ready" {
                self.log.keep();
                return Ok(session.status());
            }
        }
        let fresh = session.phase == "ready" && session.mode == NativeMode::Tor;
        let warm = if fresh {
            session.client.clone().map(|client| WarmPause {
                id: uuid::Uuid::new_v4(),
                generation: session.generation,
                deadline: Instant::now() + WARM_PAUSE,
                client,
            })
        } else if session.phase == "paused" {
            session
                .warm
                .clone()
                .filter(|warm| warm.deadline > Instant::now())
        } else {
            None
        };
        session.invalidate()?;
        session.left = Some(SystemTime::now());
        session.phase = "paused";
        session.js_active = false;
        session.error = None;
        session.warm_from_generation = warm.as_ref().map(|warm| warm.generation);
        session.warm = warm.clone();
        if warm.is_none() {
            if let Some(client) = &session.client {
                client.set_dormant(DormantMode::Soft);
            }
        }
        let status = session.status();
        drop(session);
        self.log.phase("paused", "suspend");
        self.log.keep();
        if let Some(warm) = warm.filter(|_| fresh) {
            let weak = Arc::downgrade(self);
            let (id, deadline) = (warm.id, warm.deadline);
            let _ = tauri::async_runtime::spawn(async move {
                tokio::time::sleep_until(deadline.into()).await;
                if let Some(inner) = weak.upgrade() {
                    inner.expire_warm(id, Instant::now());
                }
            });
        }
        Ok(status)
    }

    fn expire_warm(&self, id: uuid::Uuid, now: Instant) {
        let Ok(mut session) = self.lock() else {
            return;
        };
        let matches = session.warm.as_ref().is_some_and(|warm| {
            warm.id == id
                && now >= warm.deadline
                && session
                    .client
                    .as_ref()
                    .is_some_and(|client| Arc::ptr_eq(client, &warm.client))
        }) && session.phase == "paused"
            && (!session.native_foreground || !session.js_active);
        if !matches {
            return;
        }
        if let Some(warm) = session.warm.take() {
            warm.client.set_dormant(DormantMode::Soft);
        }
        session.warm_from_generation = None;
    }

    pub fn resumed(self: &Arc<Self>) -> Result<NativeStatus, String> {
        let away = {
            let mut session = self.lock()?;
            session.native_foreground = true;
            session
                .left
                .take()
                .map(|left| SystemTime::now().duration_since(left).unwrap_or_default())
        };
        self.log.foreground(true);
        let cut = away.is_some_and(|away| away > AWAY_CUT);
        if let Some(away) = away {
            self.log.away(away, if cut { "cut" } else { "kept" });
        }
        if cut {
            return self.wake("resume");
        }
        self.status()
    }

    /// Ends every silent socket Arti holds, and all connections kept for reuse. The wallet stays
    /// open unless every dial of this client failed while the network was gone, in which case the
    /// host builds a new one the way a press does; direct mode holds no Arti socket to end.
    pub fn wake(self: &Arc<Self>, cause: &'static str) -> Result<NativeStatus, String> {
        let (status, work) = self.wake_prepared(cause)?;
        if let Some(work) = work {
            // A sync command has no runtime of its own, as pause and suspend already assume.
            let _ = tauri::async_runtime::spawn(work.run());
        }
        Ok(status)
    }

    fn wake_prepared(
        self: &Arc<Self>,
        cause: &'static str,
    ) -> Result<(NativeStatus, Option<StartupWork>), String> {
        let mode = {
            let mut session = self.lock()?;
            let again = session.cut.is_some_and(|cut| {
                SystemTime::now()
                    .duration_since(cut)
                    .is_ok_and(|quiet| quiet < WAKE_QUIET)
            });
            if !again && session.mode == NativeMode::Tor && session.client.is_some() {
                session.cut = Some(SystemTime::now());
                self.sockets.cut();
                let mut idle = 0;
                for scope in session.scopes.values_mut() {
                    if matches!(scope.context, ConnectionContext::Tor(_)) {
                        idle += i64::from(scope.http.take().is_some());
                    }
                }
                self.log.cut(cause, idle);
            }
            let renew = !again
                && session.phase == "ready"
                && session.mode == NativeMode::Tor
                && session.relay_failures.load(Ordering::Relaxed) >= RENEW_AFTER_FAILED_DIALS
                && session.failing_for().is_some_and(|for_| for_ >= RENEW_AFTER_FAILING_FOR)
                && session.renewed.is_none_or(|at| {
                    SystemTime::now()
                        .duration_since(at)
                        .is_ok_and(|quiet| quiet >= RENEW_QUIET)
                });
            if !renew {
                return Ok((session.status(), None));
            }
            session.renewed = Some(SystemTime::now());
            session.mode
        };
        self.log.phase("renew", cause);
        match self.prepare_start(mode, DRAIN_TIMEOUT, false, true)? {
            PreparedStart::Ready(status) => Ok((status, None)),
            PreparedStart::Pending { work, .. } => Ok((self.status()?, work)),
        }
    }

    pub fn diagnostics(&self) -> Result<String, String> {
        let (phase, mode, generation) = {
            let session = self.lock()?;
            (session.phase, session.mode, session.generation)
        };
        Ok(self.log.report(phase, mode.name(), generation))
    }

    pub fn forget_diagnostics(&self) -> Result<(), String> {
        self.log.clear()
    }

    pub async fn start(
        self: &Arc<Self>,
        mode: NativeMode,
        fresh: bool,
    ) -> Result<NativeStatus, String> {
        self.start_with_drain_timeout(mode, DRAIN_TIMEOUT, fresh)
            .await
    }

    pub fn prewarm(self: &Arc<Self>) -> Result<NativeStatus, String> {
        match self.prepare_start(self.launch_mode(), DRAIN_TIMEOUT, true, false)? {
            PreparedStart::Ready(status) => Ok(status),
            PreparedStart::Pending { work, .. } => {
                if let Some(work) = work {
                    let _ = tauri::async_runtime::spawn(work.run());
                }
                self.status()
            }
        }
    }

    async fn start_with_drain_timeout(
        self: &Arc<Self>,
        mode: NativeMode,
        drain_timeout: Duration,
        fresh: bool,
    ) -> Result<NativeStatus, String> {
        match self.prepare_start(mode, drain_timeout, false, fresh)? {
            PreparedStart::Ready(status) => Ok(status),
            PreparedStart::Pending { waiter, work } => {
                if let Some(work) = work {
                    let _ = tokio::spawn(work.run());
                }
                waiter.wait(self).await
            }
        }
    }

    fn prepare_start(
        self: &Arc<Self>,
        mode: NativeMode,
        drain_timeout: Duration,
        initial_only: bool,
        fresh: bool,
    ) -> Result<PreparedStart, String> {
        let mut session = self.lock()?;
        if !session.native_foreground {
            return Err("native activity is not in the foreground".into());
        }
        if initial_only
            && (session.generation != 0
                || session.phase != "locked"
                || session.mode != NativeMode::Tor)
        {
            return Ok(PreparedStart::Ready(session.status()));
        }
        if session.mode == mode && !fresh {
            if session.phase == "ready" {
                return Ok(PreparedStart::Ready(session.status()));
            }
            if session.phase == "bootstrapping" {
                let completion = session
                    .startup
                    .as_ref()
                    .ok_or("private startup unavailable")?;
                return Ok(PreparedStart::Pending {
                    waiter: completion.waiter(session.generation, mode),
                    work: None,
                });
            }
        }
        let warm_from = session
            .warm
            .as_ref()
            .filter(|warm| {
                !fresh
                    && mode == NativeMode::Tor
                    && warm.deadline > Instant::now()
                    && session
                        .client
                        .as_ref()
                        .is_some_and(|client| Arc::ptr_eq(client, &warm.client))
            })
            .map(|warm| warm.generation);
        session.invalidate()?;
        session.js_active = true;
        session.warm_from_generation = warm_from;
        let cause = if fresh {
            "fresh"
        } else if session.mode != mode {
            "mode"
        } else {
            "start"
        };
        if session.mode != mode || fresh {
            if let Some(client) = session.client.take() {
                client.set_dormant(DormantMode::Soft);
                let stopped = client.wait_for_stop();
                let retirement = session.resource();
                let _ = tokio::spawn(async move {
                    stopped.await;
                    drop(retirement);
                });
            }
        }
        session.mode = mode;
        // Remembered before it starts, so a failed return to Tor never relaunches direct.
        if mode == NativeMode::Tor {
            self.remember(mode);
        }
        session.phase = "bootstrapping";
        session.error = None;
        self.log.phase("bootstrapping", cause);
        let cancel = CancellationToken::new();
        session.bootstrap_cancel = Some(cancel.clone());
        let completion = Startup::new();
        session.startup = Some(completion.clone());
        session
            .resources
            .retain(|resource| !resource.is_cancelled());
        let retiring = session.resources.clone();
        let retirement = session.resource();
        Ok(PreparedStart::Pending {
            waiter: completion.waiter(session.generation, mode),
            work: Some(StartupWork {
                inner: self.clone(),
                generation: session.generation,
                mode,
                cancel,
                existing: session.client.clone(),
                retiring,
                completion,
                drain_timeout: if fresh {
                    drain_timeout.max(FRESH_DRAIN_TIMEOUT)
                } else {
                    drain_timeout
                },
                finished: false,
                _retirement: retirement,
            }),
        })
    }

    fn check_start(
        &self,
        generation: u64,
        mode: NativeMode,
        completion: &Arc<Startup>,
    ) -> Result<(), String> {
        if self.lock()?.start_matches(generation, mode, completion) {
            Ok(())
        } else {
            Err("private session changed".into())
        }
    }

    fn finish_start(
        &self,
        generation: u64,
        mode: NativeMode,
        completion: &Arc<Startup>,
        result: Result<(), String>,
    ) {
        let mut session = match self.lock() {
            Ok(session) => session,
            Err(error) => {
                completion.finish(Err(error));
                return;
            }
        };
        let result = if !session.start_matches(generation, mode, completion) {
            Err("private session changed".into())
        } else {
            session.bootstrap_cancel = None;
            match result {
                Ok(()) => {
                    session.phase = "ready";
                    self.log.phase("ready", mode.name());
                    self.remember(mode);
                }
                Err(error) => {
                    session.phase = "error";
                    self.log.phase("error", mode.name());
                    session.warm_from_generation = None;
                    session.error = Some(error);
                    if let Some(client) = &session.client {
                        client.set_dormant(DormantMode::Soft);
                    }
                }
            }
            Ok(session.status())
        };
        completion.finish(result);
    }

    fn tor_config(&self, circuit_timeout_ms: i32) -> Result<arti_client::TorClientConfig, String> {
        let mut config = TorClientConfigBuilder::from_directories(
            self.data_dir.join("state"),
            self.data_dir.join("cache"),
        );
        configure_directory_downloads(&mut config);
        // Both: the parameters take effect only once a directory is loaded, and until then a
        // client that still had the saved history would go on using it.
        let params = config.override_net_params();
        params.insert("cbtdisabled".into(), 1);
        params.insert("cbtinitialtimeout".into(), circuit_timeout_ms);
        config
            .build()
            .map_err(|_| "Tor storage configuration failed".into())
    }

    /// Recorded for the client in use, so the next new one can widen its circuit limit when this
    /// one never opened a circuit at all.
    fn note_circuit(&self, generation: u64, opened: bool) {
        let Ok(mut session) = self.lock() else { return };
        if session.generation != generation {
            return;
        }
        if opened {
            session.circuit_opened = Some(true);
        } else {
            session.circuit_opened.get_or_insert(false);
        }
    }

    async fn bootstrap(
        &self,
        generation: u64,
        cancel: &CancellationToken,
        existing: Option<Client>,
    ) -> Result<(), String> {
        let started = Instant::now();
        let replacing = existing.is_none();
        let answered = Arc::new(AtomicBool::new(false));
        let failures = Arc::new(AtomicU32::new(0));
        let failing = sockets::Failing::default();
        let client = match existing {
            Some(client) => client,
            None => {
                let timeout = {
                    let mut session = self.lock()?;
                    session.circuit_timeout_ms = circuit_timeout_ms(
                        session.circuit_timeout_ms,
                        session.circuit_opened,
                        session.relay_answered.load(Ordering::Relaxed),
                    );
                    session.circuit_timeout_ms
                };
                self.log.circuit_timeout(timeout);
                // The old client rewrites this when it is dropped, so the drain of its retirement
                // has to come first; the saved guards beside it stay.
                let _ = std::fs::remove_file(
                    self.data_dir
                        .join("state")
                        .join("state")
                        .join("circuit_timeouts.json"),
                );
                let config = self.tor_config(timeout)?;
                TorClient::with_runtime(sockets::runtime(
                    self.sockets.clone(),
                    self.log.clone(),
                    answered.clone(),
                    failures.clone(),
                    failing.clone(),
                )?)
                    .config(config)
                    .bootstrap_behavior(BootstrapBehavior::Manual)
                    .create_unbootstrapped()
                    .map_err(|_| "Tor initialization failed")?
            }
        };
        {
            let mut session = self.lock()?;
            if generation != session.generation || cancel.is_cancelled() {
                client.set_dormant(DormantMode::Soft);
                return Err("private session changed".into());
            }
            session.client = Some(client.clone());
            if replacing {
                session.circuit_opened = None;
                session.relay_answered = answered;
                session.relay_failures = failures;
                session.relay_failing = failing;
            }
            client.set_dormant(DormantMode::Normal);
        }
        let reporter = client.clone();
        tokio::select! {
            biased;
            _ = cancel.cancelled() => Err("private session paused".into()),
            result = tokio::time::timeout(Duration::from_secs(180), client.bootstrap()) => {
                let status = reporter.bootstrap_status();
                self.log.start(
                    match result { Ok(Ok(())) => "ready", Ok(Err(_)) => "failed", Err(_) => "timeout" },
                    (status.as_frac() * 100.0) as i64,
                    blockage_name(&status),
                    started.elapsed(),
                );
                match result {
                    Ok(Ok(())) => Ok(()),
                    Ok(Err(error)) => Err(bootstrap_failure("Tor bootstrap failed; retry to reconnect.", Some(arti_client::HasKind::kind(&error)), &status)),
                    Err(_) => Err(bootstrap_failure("Tor bootstrap timed out; retry to reconnect.", None, &status)),
                }
            }
        }
    }

    pub fn scope(&self, generation: u64, purpose: &str) -> Result<NativeHandle, String> {
        if !PURPOSES.contains(&purpose) {
            return Err("unknown private scope purpose".into());
        }
        let mut session = self.lock()?;
        session.check(generation)?;
        if session.scopes.len() >= MAX_SCOPES {
            return Err("too many private scopes".into());
        }
        let context = match session.mode {
            NativeMode::Tor => ConnectionContext::Tor(
                session
                    .client
                    .as_ref()
                    .ok_or("Tor client unavailable")?
                    .isolated_client(),
            ),
            NativeMode::Direct => ConnectionContext::Direct,
        };
        let id = uuid::Uuid::new_v4().to_string();
        session.scopes.insert(
            id.clone(),
            Scope {
                context,
                purpose: purpose.into(),
                binding: None,
                subscription: None,
                http: None,
                rotated: None,
            },
        );
        Ok(NativeHandle { id, generation })
    }

    pub fn close_scope(&self, generation: u64, id: &str) -> Result<(), String> {
        let mut session = self.lock()?;
        session.check(generation)?;
        session.scopes.remove(id);
        for operation in session.operations.values().filter(|op| op.scope == id) {
            operation.cancel.cancel();
        }
        Ok(())
    }

    pub fn register(
        self: &Arc<Self>,
        request: &NativeRequest,
        checked: &CheckedRequest,
        socket: Option<mpsc::Sender<String>>,
    ) -> Result<Lease, String> {
        if request.request_id.is_empty()
            || request.request_id.len() > 128
            || !request
                .request_id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_:".contains(&b))
        {
            return Err("invalid private request identifier".into());
        }
        let mut session = self.lock()?;
        session.check(request.generation)?;
        session
            .resources
            .retain(|resource| !resource.is_cancelled());
        if session.cancelled.remove(&request.request_id) {
            session.complete(&request.request_id);
            return Err("private request cancelled".into());
        }
        if session.completed.contains(&request.request_id) {
            return Err("private request identifier already completed".into());
        }
        if session.operations.len() >= MAX_OPERATIONS
            || session.resources.len() >= MAX_OPERATIONS + MAX_IDLE_HTTP
            || session.operations.contains_key(&request.request_id)
        {
            return Err("private request limit or duplicate identifier".into());
        }
        let scope = session
            .scopes
            .get_mut(&request.scope)
            .ok_or("unknown private scope")?;
        let binding =
            super::routes::binding(&scope.purpose, checked, scope.subscription.as_deref())?;
        if binding == "subscription" {
            if scope.binding.is_none() {
                return Err("private subscription is not bound to an item".into());
            }
        } else {
            if scope
                .binding
                .as_ref()
                .is_some_and(|existing| existing != &binding)
            {
                return Err("private scope cannot be reused for another item".into());
            }
            scope.binding = Some(binding);
        }
        let context = scope.context.clone();
        let purpose = purpose_name(&scope.purpose);
        let cancel = CancellationToken::new();
        let delivery = Arc::new(Delivery::default());
        let retirement = session.resource();
        session.operations.insert(
            request.request_id.clone(),
            Operation {
                scope: request.scope.clone(),
                cancel: cancel.clone(),
                socket,
                delivery: delivery.clone(),
            },
        );
        Ok(Lease {
            inner: Arc::downgrade(self),
            id: request.request_id.clone(),
            scope: request.scope.clone(),
            purpose,
            generation: request.generation,
            context,
            established: Mutex::new(None),
            cancel,
            delivery,
            retirement,
        })
    }

    pub fn cancel(&self, generation: u64, id: &str) -> Result<(), String> {
        if id.is_empty() || id.len() > 128 {
            return Err("invalid private request identifier".into());
        }
        let mut session = self.lock()?;
        session.check(generation)?;
        if let Some(operation) = session.operations.get(id) {
            operation.cancel.cancel();
            return Ok(());
        }
        if session.completed.contains(id) {
            return Ok(());
        }
        if session.cancelled.len() >= MAX_CANCELLED && !session.cancelled.contains(id) {
            session.invalidate()?;
            session.phase = "error";
            session.error = Some("private cancellation limit; reconnect required".into());
            if let Some(client) = &session.client {
                client.set_dormant(DormantMode::Soft);
            }
            return Err("private cancellation limit; reconnect required".into());
        }
        session.cancelled.insert(id.to_owned());
        Ok(())
    }

    fn expire_http(&self, generation: u64, scope: &str, id: uuid::Uuid) {
        if let Ok(mut session) = self.lock() {
            if session.generation == generation {
                if let Some(scope) = session.scopes.get_mut(scope) {
                    if scope.http.as_ref().is_some_and(|entry| entry.id == id) {
                        scope.http.take();
                    }
                }
            }
        }
    }

    pub fn subscription_response(
        &self,
        request: &NativeRequest,
        response: &NativeResponse,
    ) -> Result<(), String> {
        if response.status < 200 || response.status >= 300 {
            return Ok(());
        }
        let url =
            url::Url::parse(&request.url).map_err(|_| "invalid subscription response route")?;
        if request.method != "POST" || url.host_str() != Some("mutinynet.arkade.sh") {
            return Ok(());
        }
        if ![
            "/v1/indexer/script/subscribe",
            "/v1/indexer/script/unsubscribe",
        ]
        .contains(&url.path())
        {
            return Ok(());
        }
        let mut session = self.lock()?;
        session.check(request.generation)?;
        if url.path().ends_with("/unsubscribe") {
            let bytes = STANDARD
                .decode(
                    request
                        .body_base64
                        .as_deref()
                        .ok_or("missing private unsubscribe body")?,
                )
                .map_err(|_| "invalid private unsubscribe encoding")?;
            let value: serde_json::Value =
                serde_json::from_slice(&bytes).map_err(|_| "invalid private unsubscribe body")?;
            let id = value
                .get("subscriptionId")
                .and_then(serde_json::Value::as_str)
                .ok_or("missing private subscription identifier")?;
            let scope = session
                .scopes
                .get_mut(&request.scope)
                .ok_or("private subscription scope closed")?;
            if scope.subscription.as_deref() == Some(id) {
                scope.subscription = None;
            }
            return Ok(());
        }
        if response.body_base64.len() > 64 * 1024 {
            return Err("private subscription response too large".into());
        }
        let bytes = STANDARD
            .decode(&response.body_base64)
            .map_err(|_| "invalid private subscription response encoding")?;
        let value: serde_json::Value =
            serde_json::from_slice(&bytes).map_err(|_| "invalid private subscription response")?;
        let id = value
            .get("subscriptionId")
            .and_then(|value| value.as_str())
            .filter(|id| {
                !id.is_empty()
                    && id.len() <= 256
                    && id
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
            })
            .ok_or("invalid private subscription identifier")?;
        let binding = session
            .scopes
            .get(&request.scope)
            .ok_or("private subscription scope closed")?
            .binding
            .clone()
            .ok_or("private subscription item missing")?;
        if session
            .subscriptions
            .get(id)
            .is_some_and(|known| known != &binding)
        {
            return Err("indexer reused a subscription identifier for another private item".into());
        }
        if session.subscriptions.len() >= MAX_CANCELLED && !session.subscriptions.contains_key(id) {
            return Err("private subscription history limit; reconnect required".into());
        }
        session.subscriptions.insert(id.into(), binding);
        session
            .scopes
            .get_mut(&request.scope)
            .ok_or("private subscription scope closed")?
            .subscription = Some(id.into());
        Ok(())
    }

    pub fn socket_send(&self, generation: u64, id: &str, data: String) -> Result<(), String> {
        if data.len() > super::policy::MAX_CHUNK {
            return Err("private socket message too large".into());
        }
        let session = self.lock()?;
        session.check(generation)?;
        let operation = session.operations.get(id).ok_or("private socket closed")?;
        if operation.cancel.is_cancelled() {
            return Err("private socket cancelled".into());
        }
        operation
            .socket
            .as_ref()
            .ok_or("request is not a socket")?
            .try_send(data)
            .map_err(|_| "private socket send queue full or closed".into())
    }

    pub fn stream_ack(&self, generation: u64, id: &str, sequence: u64) -> Result<(), String> {
        let session = self.lock()?;
        session.check(generation)?;
        let Some(operation) = session.operations.get(id) else {
            return if session.completed.contains(id) {
                Ok(())
            } else {
                Err("private stream closed".into())
            };
        };
        let mut delivery = operation
            .delivery
            .state
            .lock()
            .map_err(|_| "private delivery unavailable")?;
        if delivery
            .pending
            .as_ref()
            .is_some_and(|(pending, _)| *pending == sequence)
        {
            delivery.pending.take();
            Ok(())
        } else {
            Err("private stream acknowledgement mismatch".into())
        }
    }
}

impl Session {
    fn failing_for(&self) -> Option<Duration> {
        let at = (*self.relay_failing.lock().ok()?)?;
        SystemTime::now().duration_since(at).ok()
    }

    fn complete(&mut self, id: &str) {
        self.cancelled.remove(id);
        if self.completed.insert(id.into()) {
            self.completion_order.push_back(id.into());
        }
        while self.completion_order.len() > MAX_CANCELLED {
            if let Some(id) = self.completion_order.pop_front() {
                self.completed.remove(&id);
            }
        }
    }
    fn status(&self) -> NativeStatus {
        NativeStatus {
            phase: self.phase.into(),
            generation: self.generation,
            mode: self.mode,
            foreground: self.native_foreground,
            warm_from_generation: self.warm_from_generation,
            error: self.error.clone(),
            progress: if self.mode == NativeMode::Tor && self.phase == "bootstrapping" {
                self.client
                    .as_ref()
                    .map(|client| format!("{:.0}%", client.bootstrap_status().as_frac() * 100.0))
            } else {
                None
            },
        }
    }

    fn check(&self, generation: u64) -> Result<(), String> {
        if self.generation != generation || self.phase != "ready" {
            return Err("private transport is not ready for this session".into());
        }
        Ok(())
    }

    fn start_matches(&self, generation: u64, mode: NativeMode, completion: &Arc<Startup>) -> bool {
        self.generation == generation
            && self.native_foreground
            && self.mode == mode
            && self.phase == "bootstrapping"
            && self
                .startup
                .as_ref()
                .is_some_and(|current| Arc::ptr_eq(current, completion))
    }

    fn invalidate(&mut self) -> Result<(), String> {
        self.warm = None;
        self.warm_from_generation = None;
        self.left = None;
        self.generation = self
            .generation
            .checked_add(1)
            .ok_or("private session generation exhausted")?;
        if let Some(completion) = self.startup.take() {
            completion.finish(Err("private session changed".into()));
        }
        if let Some(cancel) = self.bootstrap_cancel.take() {
            cancel.cancel();
        }
        for (_, operation) in self.operations.drain() {
            operation.cancel.cancel();
        }
        self.scopes.clear();
        self.cancelled.clear();
        self.completed.clear();
        self.completion_order.clear();
        self.subscriptions.clear();
        Ok(())
    }

    fn resource(&mut self) -> Arc<Retirement> {
        let completion = CancellationToken::new();
        self.resources.push(completion.clone());
        Arc::new(Retirement(completion))
    }
}

impl Lease {
    #[cfg(test)]
    pub fn test_stream<T>(&self, io: T) -> NativeStream
    where
        T: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    {
        NativeStream {
            io: Box::new(io),
            _retirement: self.retirement.clone(),
        }
    }

    pub fn take_http(&self, host: &str) -> Result<Option<HttpConnection>, String> {
        let inner = self.inner.upgrade().ok_or("private transport closed")?;
        let mut session = inner.lock()?;
        session.check(self.generation)?;
        if self.cancel.is_cancelled() {
            return Err("private request cancelled".into());
        }
        let scope = session
            .scopes
            .get_mut(&self.scope)
            .ok_or("private scope closed")?;
        if !scope.context.matches(&self.context) {
            return Ok(None);
        }
        Ok(scope
            .http
            .take()
            .filter(|entry| {
                entry.host == host
                    && entry.since.elapsed() < HTTP_IDLE_TIMEOUT
                    && !entry.connection.is_closed()
            })
            .map(|entry| entry.connection))
    }

    pub fn return_http(&self, host: String, connection: HttpConnection) -> Result<bool, String> {
        let inner = self.inner.upgrade().ok_or("private transport closed")?;
        let mut session = inner.lock()?;
        session.check(self.generation)?;
        if self.cancel.is_cancelled() {
            return Err("private request cancelled".into());
        }
        let scope = session
            .scopes
            .get(&self.scope)
            .ok_or("private scope closed")?;
        if !scope.context.matches(&self.context) || connection.is_closed() {
            return Ok(false);
        }
        if scope.http.is_none()
            && session
                .scopes
                .values()
                .filter(|scope| scope.http.is_some())
                .count()
                >= MAX_IDLE_HTTP
        {
            let oldest = session
                .scopes
                .iter()
                .filter_map(|(id, scope)| {
                    scope.http.as_ref().map(|entry| (id.clone(), entry.since))
                })
                .min_by_key(|(_, since)| *since)
                .map(|(id, _)| id);
            if let Some(oldest) = oldest {
                session.scopes.get_mut(&oldest).unwrap().http.take();
            }
        }
        let id = uuid::Uuid::new_v4();
        let since = Instant::now();
        let weak = Arc::downgrade(&inner);
        let scope = self.scope.clone();
        let generation = self.generation;
        let expiry = tokio::spawn(async move {
            tokio::time::sleep_until((since + HTTP_IDLE_TIMEOUT).into()).await;
            if let Some(inner) = weak.upgrade() {
                inner.expire_http(generation, &scope, id);
            }
        });
        session.scopes.get_mut(&self.scope).unwrap().http = Some(IdleHttp {
            host,
            id,
            since,
            connection,
            _expiry: AbortOnDropHandle::new(expiry),
        });
        Ok(true)
    }

    pub async fn connect(&self, host: &str) -> Result<NativeStream, String> {
        self.check()?;
        let io: Box<dyn NativeIo> = match &self.context {
            ConnectionContext::Tor(_) => {
                let kind = Mutex::new(None);
                let stream = self
                    .connect_with_recovery(|client| {
                        let kind = &kind;
                        async move {
                            client.connect((host, 443)).await.inspect_err(|error| {
                                if let Ok(mut slot) = kind.lock() {
                                    *slot = Some(arti_client::HasKind::kind(error));
                                }
                            })
                        }
                    })
                    .await
                    .map_err(|message| {
                        tor_failure(message, kind.lock().ok().and_then(|slot| *slot))
                    })?;
                Box::new(stream)
            }
            ConnectionContext::Direct => {
                Box::new(super::direct::connect(host, &self.cancel, self.retirement.clone()).await?)
            }
        };
        self.check()?;
        Ok(NativeStream {
            io,
            _retirement: self.retirement.clone(),
        })
    }

    pub async fn connect_with_recovery<T, E, F, Fut>(&self, mut connect: F) -> Result<T, String>
    where
        F: FnMut(Client) -> Fut,
        Fut: std::future::Future<Output = Result<T, E>>,
    {
        self.check()?;
        let client = self.context.tor()?.clone();
        self.note_circuit(false);
        let log = self.inner.upgrade().map(|inner| inner.log.clone());
        let note = |result: &'static str, at: Instant| {
            if let Some(log) = &log {
                log.connect(self.purpose, at.elapsed(), result);
            }
        };
        let started = Instant::now();
        let connected = match connect(client).await {
            Ok(connected) => {
                note("open", started);
                connected
            }
            Err(_) => {
                note("failed", started);
                let client = self.reconnect_client()?;
                self.check()?;
                if let Some(log) = &log {
                    log.retry(self.purpose, "circuit");
                }
                let retried = Instant::now();
                let connected = connect(client.clone()).await.map_err(|_| {
                    note("failed", retried);
                    "Tor connection failed"
                })?;
                note("open", retried);
                *self
                    .established
                    .lock()
                    .map_err(|_| "private lease unavailable")? = Some(client);
                connected
            }
        };
        self.note_circuit(true);
        self.check()?;
        Ok(connected)
    }

    fn note_circuit(&self, opened: bool) {
        if let Some(inner) = self.inner.upgrade() {
            inner.note_circuit(self.generation, opened);
        }
    }

    fn reconnect_client(&self) -> Result<Client, String> {
        let inner = self.inner.upgrade().ok_or("private transport closed")?;
        let mut session = inner.lock()?;
        session.check(self.generation)?;
        if self.cancel.is_cancelled()
            || !session
                .operations
                .get(&self.id)
                .is_some_and(|operation| operation.scope == self.scope)
        {
            return Err("private request cancelled".into());
        }
        let scope = session
            .scopes
            .get_mut(&self.scope)
            .ok_or("private scope closed")?;
        if Arc::ptr_eq(scope.context.tor()?, self.context.tor()?) {
            scope.http.take();
            scope.context = ConnectionContext::Tor(scope.context.tor()?.isolated_client());
        }
        Ok(scope.context.tor()?.clone())
    }

    /// A refusal that counts the exit address, not the request, so only a fresh circuit can
    /// change the answer. Bounded per scope so a host refusing everything cannot rotate in a
    /// loop, and never shared with another scope or dropped to a direct connection.
    pub fn retire_circuit(&self) -> Result<(), String> {
        let inner = self.inner.upgrade().ok_or("private transport closed")?;
        let mut session = inner.lock()?;
        session.check(self.generation)?;
        if self.cancel.is_cancelled() {
            return Err("private request cancelled".into());
        }
        let ConnectionContext::Tor(registered) = &self.context else {
            return Ok(());
        };
        // Lock order is session then established; `connect_with_recovery` writes `established`
        // only after `reconnect_client` has released the session lock.
        let recovered = self
            .established
            .lock()
            .map_err(|_| "private lease unavailable")?
            .clone();
        let ours = recovered.as_ref().unwrap_or(registered);
        let scope = session
            .scopes
            .get_mut(&self.scope)
            .ok_or("private scope closed")?;
        if scope
            .rotated
            .is_some_and(|at| at.elapsed() < STATUS_ROTATE_INTERVAL)
        {
            return Ok(());
        }
        if !scope
            .context
            .tor()
            .is_ok_and(|current| Arc::ptr_eq(current, ours))
        {
            return Ok(());
        }
        let fresh = scope.context.tor()?.isolated_client();
        scope.http.take();
        scope.context = ConnectionContext::Tor(fresh);
        scope.rotated = Some(Instant::now());
        Ok(())
    }

    pub async fn emit_data(
        &self,
        channel: &Channel<NativeStreamEvent>,
        data: String,
    ) -> Result<(), String> {
        if data.len() > super::policy::MAX_CHUNK.div_ceil(3) * 4 {
            return Err("private delivery chunk too large".into());
        }
        let permit = tokio::select! {
            biased;
            _ = self.cancel.cancelled() => return Err("private request cancelled".into()),
            slot = self.delivery.slot.clone().acquire_owned() => slot.map_err(|_| "private delivery closed")?,
        };
        self.check()?;
        let sequence = {
            let mut state = self
                .delivery
                .state
                .lock()
                .map_err(|_| "private delivery unavailable")?;
            state.next = state
                .next
                .checked_add(1)
                .ok_or("private stream sequence exhausted")?;
            let sequence = state.next;
            state.pending = Some((sequence, permit));
            sequence
        };
        self.emit_event(
            channel,
            "data",
            Some(data),
            None,
            None,
            None,
            Some(sequence),
        )
    }
    pub fn check(&self) -> Result<(), String> {
        let inner = self.inner.upgrade().ok_or("private transport closed")?;
        let session = inner.lock()?;
        session.check(self.generation)?;
        if self.cancel.is_cancelled() || !session.scopes.contains_key(&self.scope) {
            return Err("private request cancelled".into());
        }
        Ok(())
    }

    pub fn emit(
        &self,
        channel: &Channel<NativeStreamEvent>,
        kind: &str,
        data: Option<String>,
        error: Option<String>,
        status: Option<u16>,
    ) -> Result<(), String> {
        self.emit_event(channel, kind, data, error, status, None, None)
    }

    /// The open of a stream the host refused: its status is what tells the view to back the
    /// whole origin off, so it is carried instead of collapsed into an error string.
    pub fn emit_refused(
        &self,
        channel: &Channel<NativeStreamEvent>,
        status: u16,
        retry_after: Option<String>,
    ) -> Result<(), String> {
        self.emit_event(channel, "open", None, None, Some(status), retry_after, None)
    }

    fn emit_event(
        &self,
        channel: &Channel<NativeStreamEvent>,
        kind: &str,
        data: Option<String>,
        error: Option<String>,
        status: Option<u16>,
        retry_after: Option<String>,
        sequence: Option<u64>,
    ) -> Result<(), String> {
        let inner = self.inner.upgrade().ok_or("private transport closed")?;
        let session = inner.lock()?;
        session.check(self.generation)?;
        if self.cancel.is_cancelled() || !session.scopes.contains_key(&self.scope) {
            return Err("private request cancelled".into());
        }
        channel
            .send(NativeStreamEvent {
                id: self.id.clone(),
                generation: self.generation,
                kind: kind.into(),
                data,
                error,
                status,
                retry_after,
                sequence,
            })
            .map_err(|_| "private channel closed".into())
    }
}

impl Drop for Lease {
    fn drop(&mut self) {
        self.cancel.cancel();
        if let Some(inner) = self.inner.upgrade() {
            if let Ok(mut session) = inner.session.lock() {
                if session.generation == self.generation {
                    session.operations.remove(&self.id);
                    session.complete(&self.id);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn request(generation: u64, scope: String, id: &str) -> NativeRequest {
        NativeRequest {
            generation,
            scope,
            request_id: id.into(),
            url: "https://mutinynet.arkade.sh/v1/indexer/vtxos?scripts=aa".into(),
            method: "GET".into(),
            headers: Vec::new(),
            body_base64: None,
        }
    }

    fn register(inner: &Arc<Inner>, request: &NativeRequest) -> Result<Lease, String> {
        let checked = super::super::policy::check_request(request, false)?;
        inner.register(request, &checked, None)
    }

    fn unbootstrapped(inner: &Inner) -> Client {
        TorClient::with_runtime(
            sockets::runtime(
                inner.sockets.clone(),
                inner.log.clone(),
                Arc::default(),
                Arc::default(),
                Arc::default(),
            )
            .unwrap(),
        )
            .config(inner.tor_config(CIRCUIT_TIMEOUT_MS).unwrap())
            .bootstrap_behavior(BootstrapBehavior::Manual)
            .create_unbootstrapped()
            .unwrap()
    }

    fn ready() -> Arc<Inner> {
        let inner = Arc::new(Inner::new(
            std::env::temp_dir().join(format!("shielded-native-test-{}", uuid::Uuid::new_v4())),
        ));
        let client = unbootstrapped(&inner);
        {
            let mut session = inner.lock().unwrap();
            session.phase = "ready";
            session.generation = 1;
            session.client = Some(client);
        }
        inner
    }

    async fn http_connection(lease: &Lease) -> (HttpConnection, tokio::io::DuplexStream) {
        let (client, server) = tokio::io::duplex(4096);
        let stream = NativeStream {
            io: Box::new(client),
            _retirement: lease.retirement.clone(),
        };
        (HttpConnection::new(stream).await.unwrap(), server)
    }

    async fn closed(mut peer: tokio::io::DuplexStream) {
        use tokio::io::AsyncReadExt;
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(2), peer.read(&mut [0]))
                .await
                .unwrap()
                .unwrap(),
            0
        );
    }

    #[tokio::test]
    async fn a_refused_stream_open_reports_its_status_and_leaves_a_fresh_circuit() {
        for (status, reason, rotates) in [
            (429u16, "Too Many Requests", true),
            (403u16, "Forbidden", true),
            (404u16, "Not Found", false),
        ] {
            let inner = ready();
            let handle = inner.scope(1, "indexer").unwrap();
            let lease = register(&inner, &request(1, handle.id.clone(), "stream-refused")).unwrap();
            let original = inner.lock().unwrap().scopes[&handle.id].context.clone();
            let events = Arc::new(Mutex::new(Vec::new()));
            let seen = events.clone();
            let channel = Channel::new(move |body| {
                if let tauri::ipc::InvokeResponseBody::Json(json) = body {
                    seen.lock().unwrap().push(json);
                }
                Ok(())
            });
            let (client, server) = tokio::io::duplex(4096);
            let peer = tokio::spawn(async move {
                use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
                let mut peer = BufReader::new(server);
                let mut head = Vec::new();
                while peer.read_until(b'\n', &mut head).await.unwrap() != 0
                    && !head.ends_with(b"\r\n\r\n")
                {}
                peer.get_mut()
                    .write_all(
                        format!(
                            "HTTP/1.1 {status} {reason}\r\nRetry-After: 42\r\nContent-Length: 0\r\n\r\n"
                        )
                        .as_bytes(),
                    )
                    .await
                    .unwrap();
            });
            let error = super::super::wire::stream_with(&lease, &channel, || async {
                let request = hyper::Request::builder()
                    .uri("/v1/indexer/vtxos?scripts=aa")
                    .header("host", "mutinynet.arkade.sh")
                    .body(http_body_util::Full::new(bytes::Bytes::new()))
                    .unwrap();
                super::super::wire::send_http(lease.test_stream(client), request).await
            })
            .await
            .err()
            .unwrap();
            assert!(error.contains("HTTP status rejected"), "{error}");
            let emitted = events.lock().unwrap().join("|");
            assert!(
                emitted.contains(&format!("\"status\":{status}")),
                "{emitted}"
            );
            assert!(emitted.contains("\"retryAfter\":\"42\""), "{emitted}");
            let after = inner.lock().unwrap().scopes[&handle.id].context.clone();
            assert_eq!(!after.matches(&original), rotates, "status {status}");
            peer.await.unwrap();
        }
    }

    #[tokio::test]
    async fn http_cache_checkout_is_exclusive_and_separates_scopes_and_hosts() {
        let inner = ready();
        let first = inner.scope(1, "indexer").unwrap();
        let second = inner.scope(1, "indexer").unwrap();
        let first = register(&inner, &request(1, first.id, "http-first")).unwrap();
        let second = register(&inner, &request(1, second.id, "http-second")).unwrap();
        let (connection, peer) = http_connection(&first).await;
        assert!(
            first
                .return_http("mutinynet.arkade.sh".into(), connection)
                .unwrap()
        );
        assert!(second.take_http("mutinynet.arkade.sh").unwrap().is_none());
        let connection = first.take_http("mutinynet.arkade.sh").unwrap().unwrap();
        assert!(first.take_http("mutinynet.arkade.sh").unwrap().is_none());
        assert!(
            first
                .return_http("mutinynet.arkade.sh".into(), connection)
                .unwrap()
        );
        assert!(first.take_http("other.example").unwrap().is_none());
        closed(peer).await;
    }

    #[tokio::test]
    async fn http_context_rotation_drops_idle_and_rejects_an_old_return() {
        let inner = ready();
        let handle = inner.scope(1, "indexer").unwrap();
        let lease = register(&inner, &request(1, handle.id.clone(), "http-rotate")).unwrap();
        let (connection, peer) = http_connection(&lease).await;
        lease
            .return_http("mutinynet.arkade.sh".into(), connection)
            .unwrap();
        lease.reconnect_client().unwrap();
        assert!(inner.lock().unwrap().scopes[&handle.id].http.is_none());
        closed(peer).await;
        let fresh = register(&inner, &request(1, handle.id.clone(), "http-current")).unwrap();
        let (connection, peer) = http_connection(&fresh).await;
        assert!(
            fresh
                .return_http("mutinynet.arkade.sh".into(), connection)
                .unwrap()
        );
        let id = inner.lock().unwrap().scopes[&handle.id]
            .http
            .as_ref()
            .unwrap()
            .id;
        let (old, old_peer) = http_connection(&lease).await;
        assert!(
            !lease
                .return_http("mutinynet.arkade.sh".into(), old)
                .unwrap()
        );
        assert_eq!(
            inner.lock().unwrap().scopes[&handle.id]
                .http
                .as_ref()
                .unwrap()
                .id,
            id
        );
        closed(old_peer).await;
        inner.close_scope(1, &handle.id).unwrap();
        closed(peer).await;
    }

    #[tokio::test]
    async fn a_refused_status_retires_the_scope_circuit_once_per_interval() {
        let inner = ready();
        let handle = inner.scope(1, "indexer").unwrap();
        let lease = register(&inner, &request(1, handle.id.clone(), "refused")).unwrap();
        let (connection, peer) = http_connection(&lease).await;
        lease
            .return_http("mutinynet.arkade.sh".into(), connection)
            .unwrap();
        let original = inner.lock().unwrap().scopes[&handle.id].context.clone();
        lease.retire_circuit().unwrap();
        let rotated = inner.lock().unwrap().scopes[&handle.id].context.clone();
        assert!(!rotated.matches(&original));
        assert!(inner.lock().unwrap().scopes[&handle.id].http.is_none());
        closed(peer).await;
        let again = register(&inner, &request(1, handle.id.clone(), "refused-again")).unwrap();
        again.retire_circuit().unwrap();
        assert!(
            inner.lock().unwrap().scopes[&handle.id]
                .context
                .matches(&rotated)
        );
        inner
            .lock()
            .unwrap()
            .scopes
            .get_mut(&handle.id)
            .unwrap()
            .rotated = Some(Instant::now() - STATUS_ROTATE_INTERVAL);
        again.retire_circuit().unwrap();
        assert!(
            !inner.lock().unwrap().scopes[&handle.id]
                .context
                .matches(&rotated)
        );
    }

    #[tokio::test]
    async fn a_refusal_after_connect_recovery_retires_the_client_that_answered() {
        let inner = ready();
        let handle = inner.scope(1, "indexer").unwrap();
        let lease = register(&inner, &request(1, handle.id.clone(), "recovered")).unwrap();
        let original = lease.context.tor().unwrap().clone();
        let mut attempts = Vec::new();
        lease
            .connect_with_recovery(|client| {
                attempts.push(client);
                std::future::ready(if attempts.len() == 1 { Err(()) } else { Ok(()) })
            })
            .await
            .unwrap();
        assert_eq!(attempts.len(), 2);
        let answered = attempts[1].clone();
        assert!(!Arc::ptr_eq(&answered, &original));
        lease.retire_circuit().unwrap();
        let session = inner.lock().unwrap();
        let current = session.scopes[&handle.id].context.tor().unwrap().clone();
        assert!(!Arc::ptr_eq(&current, &answered));
        assert!(!Arc::ptr_eq(&current, &original));
    }

    #[tokio::test]
    async fn an_unreadable_refusal_still_surfaces_its_status_and_retires_the_circuit() {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

        let inner = ready();
        let handle = inner.scope(1, "indexer").unwrap();
        let asked = request(1, handle.id.clone(), "unreadable-refusal");
        let checked = super::super::policy::check_request(&asked, false).unwrap();
        let lease = inner.register(&asked, &checked, None).unwrap();
        let original = inner.lock().unwrap().scopes[&handle.id].context.clone();
        let (connection, server) = http_connection(&lease).await;
        let peer = tokio::spawn(async move {
            let mut peer = BufReader::new(server);
            let mut head = Vec::new();
            while peer.read_until(b'\n', &mut head).await.unwrap() != 0
                && !head.ends_with(b"\r\n\r\n")
            {}
            peer.get_mut()
                .write_all(
                    b"HTTP/1.1 429 Too Many Requests\r\nRetry-After: 15\r\nContent-Length: 10\r\n\r\nx",
                )
                .await
                .unwrap();
        });
        let response = super::super::wire::http_with(&lease, checked, || async { Ok(connection) })
            .await
            .unwrap();
        assert_eq!(response.status, 429);
        assert_eq!(response.status_text, "Too Many Requests");
        assert!(response.body_base64.is_empty());
        assert!(
            !inner.lock().unwrap().scopes[&handle.id]
                .context
                .matches(&original)
        );
        peer.await.unwrap();
    }

    #[tokio::test]
    async fn a_stalled_refusal_body_still_answers_and_retires_within_its_bound() {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

        let inner = ready();
        let handle = inner.scope(1, "indexer").unwrap();
        let asked = request(1, handle.id.clone(), "stalled-refusal");
        let checked = super::super::policy::check_request(&asked, false).unwrap();
        let lease = inner.register(&asked, &checked, None).unwrap();
        let original = inner.lock().unwrap().scopes[&handle.id].context.clone();
        let (connection, server) = http_connection(&lease).await;
        let (release, released) = tokio::sync::oneshot::channel();
        let peer = tokio::spawn(async move {
            let mut peer = BufReader::new(server);
            let mut head = Vec::new();
            while peer.read_until(b'\n', &mut head).await.unwrap() != 0
                && !head.ends_with(b"\r\n\r\n")
            {}
            peer.get_mut()
                .write_all(
                    b"HTTP/1.1 429 Too Many Requests\r\nRetry-After: 25\r\nContent-Length: 64\r\n\r\npartial",
                )
                .await
                .unwrap();
            let _ = released.await;
        });
        tokio::time::pause();
        let response = super::super::wire::http_with(&lease, checked, || async { Ok(connection) })
            .await
            .unwrap();
        tokio::time::resume();
        assert_eq!(response.status, 429);
        assert_eq!(response.status_text, "Too Many Requests");
        assert!(response.body_base64.is_empty());
        assert!(
            response
                .headers
                .iter()
                .any(|(name, value)| name == "retry-after" && value == "25")
        );
        assert!(
            !response
                .headers
                .iter()
                .any(|(name, _)| name == "content-length")
        );
        {
            let session = inner.lock().unwrap();
            assert!(!session.scopes[&handle.id].context.matches(&original));
            assert!(session.scopes[&handle.id].http.is_none());
        }
        let _ = release.send(());
        peer.await.unwrap();
    }

    #[tokio::test]
    async fn a_refused_status_retires_nothing_a_retired_lease_no_longer_owns() {
        let inner = ready();
        let handle = inner.scope(1, "indexer").unwrap();
        let lease = register(&inner, &request(1, handle.id.clone(), "stale")).unwrap();
        let original = inner.lock().unwrap().scopes[&handle.id].context.clone();
        let current = register(&inner, &request(1, handle.id.clone(), "current")).unwrap();
        current.reconnect_client().unwrap();
        let replacement = inner.lock().unwrap().scopes[&handle.id].context.clone();
        assert!(!replacement.matches(&original));
        lease.retire_circuit().unwrap();
        assert!(
            inner.lock().unwrap().scopes[&handle.id]
                .context
                .matches(&replacement)
        );
        inner.cancel(1, "current").unwrap();
        assert!(current.retire_circuit().is_err());
    }

    #[tokio::test]
    async fn direct_mode_has_no_circuit_to_retire() {
        let inner = Arc::new(Inner::new(
            std::env::temp_dir().join(format!("shielded-native-test-{}", uuid::Uuid::new_v4())),
        ));
        assert_eq!(
            inner.start(NativeMode::Direct, false).await.unwrap().phase,
            "ready"
        );
        let handle = inner.scope(1, "indexer").unwrap();
        let lease = register(&inner, &request(1, handle.id.clone(), "direct-refused")).unwrap();
        lease.retire_circuit().unwrap();
        let session = inner.lock().unwrap();
        assert!(
            session.scopes[&handle.id]
                .context
                .matches(&ConnectionContext::Direct)
        );
        assert!(session.scopes[&handle.id].rotated.is_none());
    }

    #[tokio::test]
    async fn http_expiry_cannot_remove_a_replacement_or_another_generation() {
        let inner = ready();
        let handle = inner.scope(1, "indexer").unwrap();
        let lease = register(&inner, &request(1, handle.id.clone(), "http-expiry")).unwrap();
        let (connection, peer) = http_connection(&lease).await;
        lease
            .return_http("mutinynet.arkade.sh".into(), connection)
            .unwrap();
        let old = inner.lock().unwrap().scopes[&handle.id]
            .http
            .as_ref()
            .unwrap()
            .id;
        let connection = lease.take_http("mutinynet.arkade.sh").unwrap().unwrap();
        lease
            .return_http("mutinynet.arkade.sh".into(), connection)
            .unwrap();
        let current = inner.lock().unwrap().scopes[&handle.id]
            .http
            .as_ref()
            .unwrap()
            .id;
        assert_ne!(old, current);
        inner.expire_http(1, &handle.id, old);
        inner.expire_http(2, &handle.id, current);
        assert_eq!(
            inner.lock().unwrap().scopes[&handle.id]
                .http
                .as_ref()
                .unwrap()
                .id,
            current
        );
        inner.expire_http(1, &handle.id, current);
        assert!(inner.lock().unwrap().scopes[&handle.id].http.is_none());
        closed(peer).await;
        assert_eq!(Arc::strong_count(&inner), 1);
    }

    #[tokio::test]
    async fn expired_http_connections_are_closed_instead_of_checked_out() {
        let inner = ready();
        let handle = inner.scope(1, "indexer").unwrap();
        let lease = register(&inner, &request(1, handle.id.clone(), "http-too-old")).unwrap();
        let (connection, peer) = http_connection(&lease).await;
        lease
            .return_http("mutinynet.arkade.sh".into(), connection)
            .unwrap();
        inner
            .lock()
            .unwrap()
            .scopes
            .get_mut(&handle.id)
            .unwrap()
            .http
            .as_mut()
            .unwrap()
            .since = Instant::now() - HTTP_IDLE_TIMEOUT;
        assert!(lease.take_http("mutinynet.arkade.sh").unwrap().is_none());
        closed(peer).await;
    }

    #[tokio::test]
    async fn checking_out_http_cancels_its_idle_expiry_task() {
        let inner = ready();
        let handle = inner.scope(1, "indexer").unwrap();
        let lease = register(&inner, &request(1, handle.id.clone(), "http-expiry-owner")).unwrap();
        let (connection, peer) = http_connection(&lease).await;
        lease
            .return_http("mutinynet.arkade.sh".into(), connection)
            .unwrap();
        let expiry = inner.lock().unwrap().scopes[&handle.id]
            .http
            .as_ref()
            .unwrap()
            ._expiry
            .abort_handle();
        let connection = lease.take_http("mutinynet.arkade.sh").unwrap().unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            while !expiry.is_finished() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        drop(connection);
        closed(peer).await;
    }

    #[tokio::test]
    async fn idle_http_cache_evicts_oldest_without_cancelling_its_request() {
        let inner = ready();
        let mut leases = Vec::new();
        let mut peers = Vec::new();
        for index in 0..=MAX_IDLE_HTTP {
            let handle = inner.scope(1, "indexer").unwrap();
            let lease = register(
                &inner,
                &request(1, handle.id, &format!("http-bound-{index}")),
            )
            .unwrap();
            let (connection, peer) = http_connection(&lease).await;
            lease
                .return_http("mutinynet.arkade.sh".into(), connection)
                .unwrap();
            leases.push(lease);
            peers.push(peer);
        }
        assert_eq!(
            inner
                .lock()
                .unwrap()
                .scopes
                .values()
                .filter(|scope| scope.http.is_some())
                .count(),
            MAX_IDLE_HTTP
        );
        assert!(
            leases[0]
                .take_http("mutinynet.arkade.sh")
                .unwrap()
                .is_none()
        );
        assert!(leases.iter().all(|lease| lease.check().is_ok()));
        closed(peers.remove(0)).await;
        inner.pause().unwrap();
        for peer in peers {
            closed(peer).await;
        }
    }

    #[tokio::test]
    async fn idle_http_connections_preserve_the_full_active_operation_budget() {
        let inner = ready();
        let mut peers = Vec::new();
        for index in 0..MAX_IDLE_HTTP {
            let handle = inner.scope(1, "indexer").unwrap();
            let lease = register(
                &inner,
                &request(1, handle.id, &format!("http-idle-{index}")),
            )
            .unwrap();
            let (connection, peer) = http_connection(&lease).await;
            lease
                .return_http("mutinynet.arkade.sh".into(), connection)
                .unwrap();
            peers.push(peer);
        }
        let mut active = Vec::new();
        for index in 0..MAX_OPERATIONS {
            let handle = inner.scope(1, "indexer").unwrap();
            active.push(
                register(
                    &inner,
                    &request(1, handle.id, &format!("http-active-{index}")),
                )
                .unwrap(),
            );
        }
        let extra = inner.scope(1, "indexer").unwrap();
        assert!(register(&inner, &request(1, extra.id, "http-overflow")).is_err());
        assert_eq!(inner.lock().unwrap().operations.len(), MAX_OPERATIONS);
        drop(active);
        inner.pause().unwrap();
        for peer in peers {
            closed(peer).await;
        }
    }

    #[tokio::test]
    async fn cached_http_driver_retirement_is_drained_on_mode_change() {
        let inner = ready();
        let handle = inner.scope(1, "indexer").unwrap();
        let lease = register(&inner, &request(1, handle.id.clone(), "http-retirement")).unwrap();
        let (connection, peer) = http_connection(&lease).await;
        let retired = lease.retirement.clone();
        lease
            .return_http("mutinynet.arkade.sh".into(), connection)
            .unwrap();
        drop(lease);
        assert!(inner.lock().unwrap().operations.is_empty());
        let started = tokio::spawn({
            let inner = inner.clone();
            async move { inner.start(NativeMode::Direct, false).await }
        });
        wait_for_mode(&inner, NativeMode::Direct).await;
        assert!(inner.lock().unwrap().scopes.is_empty());
        assert!(!started.is_finished());
        closed(peer).await;
        drop(retired);
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(2), started)
                .await
                .unwrap()
                .unwrap()
                .unwrap()
                .phase,
            "ready"
        );
    }

    #[test]
    fn directory_downloads_prefer_parallel_foreground_retries() {
        let mut config = TorClientConfigBuilder::from_directories("state", "cache");
        configure_directory_downloads(&mut config);
        let config = config.build().unwrap().dir_mgr_config().unwrap();
        for schedule in [
            config.schedule.retry_consensus(),
            config.schedule.retry_certs(),
            config.schedule.retry_microdescs(),
        ] {
            assert_eq!(schedule.n_attempts(), 8);
            assert_eq!(schedule.parallelism(), 8);
        }
    }

    fn learned_circuit_file(inner: &Inner) -> PathBuf {
        let directory = inner.data_dir.join("state").join("state");
        std::fs::create_dir_all(&directory).unwrap();
        // Arti makes this folder private, and refuses one that others can read.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        let path = directory.join("circuit_timeouts.json");
        std::fs::write(&path, "{\"histogram\":[[300,139]],\"current_timeout\":300}").unwrap();
        path
    }

    #[tokio::test]
    async fn a_new_tor_client_forgets_the_learned_circuit_time_and_a_reused_one_keeps_it() {
        let inner = startup_inner();
        let learned = learned_circuit_file(&inner);
        let cancel = CancellationToken::new();
        assert!(inner.bootstrap(1, &cancel, None).await.is_err());
        assert!(!learned.exists());
        let existing = unbootstrapped(&inner);
        learned_circuit_file(&inner);
        assert!(inner.bootstrap(1, &cancel, Some(existing)).await.is_err());
        assert!(learned.exists());
    }

    #[test]
    fn a_fixed_circuit_time_replaces_what_arti_would_learn_and_widens_after_a_client_opened_none() {
        let inner = startup_inner();
        for (opened, answered, expected) in [
            (None, true, CIRCUIT_TIMEOUT_MS),
            (Some(true), true, CIRCUIT_TIMEOUT_MS),
            (Some(false), false, CIRCUIT_TIMEOUT_MS),
            (Some(false), true, WIDE_CIRCUIT_TIMEOUT_MS),
        ] {
            assert_eq!(circuit_timeout_ms(CIRCUIT_TIMEOUT_MS, opened, answered), expected);
            let params = inner
                .tor_config(expected)
                .unwrap()
                .dir_mgr_config()
                .unwrap()
                .override_net_params;
            assert_eq!(params.get("cbtdisabled"), Some(&1));
            assert_eq!(params.get("cbtinitialtimeout"), Some(&expected));
        }
    }

    /// Reconnect pressed again while the network is still away, or before the wider client was
    /// asked for anything.
    #[tokio::test]
    async fn a_widened_limit_outlives_a_client_that_says_nothing_about_it() {
        let inner = startup_inner();
        let cancel = CancellationToken::new();
        for (opened, answered, limit) in [
            (Some(false), true, WIDE_CIRCUIT_TIMEOUT_MS),
            (Some(false), false, WIDE_CIRCUIT_TIMEOUT_MS),
            (None, false, WIDE_CIRCUIT_TIMEOUT_MS),
            (Some(true), true, CIRCUIT_TIMEOUT_MS),
        ] {
            {
                let mut session = inner.lock().unwrap();
                session.circuit_opened = opened;
                session.relay_answered = Arc::new(AtomicBool::new(answered));
            }
            assert!(inner.bootstrap(1, &cancel, None).await.is_err());
            let head = inner.diagnostics().unwrap();
            assert!(head.contains(&format!("circuit limit {limit} ms")), "{opened:?} {answered}: {head}");
        }
    }

    /// A start that never finished opened no circuit either, and only a request recorded that, so
    /// the client after the one the fixed limit shut out kept the same limit.
    #[tokio::test]
    async fn a_start_that_never_finished_widens_the_limit_only_if_a_relay_answered() {
        let inner = startup_inner();
        let (waiter, work) = reserve_startup(&inner, true);
        work.run_with_bootstrap(|_, _, _, _| {
            std::future::ready(Err("Tor bootstrap timed out; retry to reconnect.".to_owned()))
        })
        .await;
        assert_eq!(waiter.wait(&inner).await.unwrap().phase, "error");
        assert_eq!(inner.lock().unwrap().circuit_opened, Some(false));
        let next = || {
            let session = inner.lock().unwrap();
            circuit_timeout_ms(
                session.circuit_timeout_ms,
                session.circuit_opened,
                session.relay_answered.load(Ordering::Relaxed),
            )
        };
        assert_eq!(next(), CIRCUIT_TIMEOUT_MS, "the device had no network");
        let relay = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let answered = inner.lock().unwrap().relay_answered.clone();
        let sockets = sockets::runtime(
            inner.sockets.clone(),
            inner.log.clone(),
            answered,
            Arc::default(),
            Arc::default(),
        )
        .unwrap();
        let _open = tor_rtcompat::NetStreamProvider::<std::net::SocketAddr>::connect(
            &sockets,
            &relay.local_addr().unwrap(),
            &tor_rtcompat::TcpConnectOptions::default(),
        )
        .await
        .unwrap();
        assert_eq!(next(), WIDE_CIRCUIT_TIMEOUT_MS);
    }

    /// Direct mode opens no circuits, and a start that gave up while the old requests were still
    /// closing never reached a bootstrap, so neither may widen the next new client's limit.
    #[tokio::test(start_paused = true)]
    async fn a_start_that_stopped_before_its_bootstrap_says_nothing_about_circuits() {
        let inner = startup_inner();
        let held = inner.lock().unwrap().resource();
        let PreparedStart::Pending {
            waiter,
            work: Some(work),
        } = inner
            .prepare_start(NativeMode::Direct, DRAIN_TIMEOUT, false, false)
            .unwrap()
        else {
            panic!("a direct start waits for the requests still closing");
        };
        work.run_with_bootstrap(|_, _, _, _| std::future::ready(Ok(())))
            .await;
        assert_eq!(waiter.wait(&inner).await.unwrap().phase, "error");
        assert_eq!(inner.lock().unwrap().circuit_opened, None);
        drop(held);
    }

    #[tokio::test]
    async fn only_a_tor_connect_records_whether_its_client_opened_a_circuit() {
        let inner = ready();
        let scope = inner.scope(1, "indexer").unwrap();
        let lease = register(&inner, &request(1, scope.id, "opened-a-circuit")).unwrap();
        assert_eq!(inner.lock().unwrap().circuit_opened, None);
        assert!(
            lease
                .connect_with_recovery(|_| std::future::ready(Err::<(), ()>(())))
                .await
                .is_err()
        );
        assert_eq!(inner.lock().unwrap().circuit_opened, Some(false));
        assert!(
            lease
                .connect_with_recovery(|_| std::future::ready(Ok::<_, ()>(())))
                .await
                .is_ok()
        );
        assert_eq!(inner.lock().unwrap().circuit_opened, Some(true));
    }

    #[tokio::test]
    async fn a_direct_connect_records_no_circuit_and_keeps_the_learned_file() {
        let inner = Arc::new(Inner::new(
            std::env::temp_dir().join(format!("shielded-direct-cbt-{}", uuid::Uuid::new_v4())),
        ));
        let learned = learned_circuit_file(&inner);
        let started = inner.start(NativeMode::Direct, false).await.unwrap();
        let scope = inner.scope(started.generation, "indexer").unwrap();
        let lease = register(
            &inner,
            &request(started.generation, scope.id, "direct-no-circuit"),
        )
        .unwrap();
        assert!(
            lease
                .connect_with_recovery(|_| std::future::ready(Ok::<_, ()>(())))
                .await
                .is_err()
        );
        assert_eq!(inner.lock().unwrap().circuit_opened, None);
        assert!(learned.exists());
    }

    #[tokio::test]
    async fn only_a_fresh_start_replaces_a_ready_client_and_keeps_its_learned_time_until_it_stops() {
        let inner = ready();
        let learned = learned_circuit_file(&inner);
        let client = inner.lock().unwrap().client.clone().unwrap();
        match inner
            .prepare_start(NativeMode::Tor, DRAIN_TIMEOUT, false, false)
            .unwrap()
        {
            PreparedStart::Ready(status) => assert_eq!(status.phase, "ready"),
            PreparedStart::Pending { .. } => panic!("an unlock keeps the client"),
        }
        assert!(Arc::ptr_eq(
            inner.lock().unwrap().client.as_ref().unwrap(),
            &client
        ));
        let PreparedStart::Pending { work, .. } = inner
            .prepare_start(NativeMode::Tor, DRAIN_TIMEOUT, false, true)
            .unwrap()
        else {
            panic!("a fresh start builds a client");
        };
        assert!(work.as_ref().unwrap().existing.is_none());
        assert!(inner.lock().unwrap().client.is_none());
        // The old client writes the file again as it stops, so only bootstrap may delete it.
        assert!(learned.exists());
    }

    /// The press a user actually reaches: Reconnect on the opening screen, with a warm pause behind
    /// it whose clone of the client would otherwise outlive the drain.
    #[tokio::test]
    async fn a_fresh_start_from_a_warm_pause_lets_the_old_client_go() {
        let inner = ready();
        inner.suspend(false).unwrap();
        assert!(inner.lock().unwrap().warm.is_some());
        let PreparedStart::Pending { work, .. } = inner
            .prepare_start(NativeMode::Tor, DRAIN_TIMEOUT, false, true)
            .unwrap()
        else {
            panic!("a fresh start builds a client")
        };
        assert!(work.as_ref().unwrap().existing.is_none());
        let session = inner.lock().unwrap();
        assert!(session.client.is_none());
        assert!(session.warm.is_none() && session.warm_from_generation.is_none());
    }

    /// The press is the only way back on a network where nothing connects, and the old client can
    /// hold its state lock for much longer than an ordinary drain allows.
    #[tokio::test(start_paused = true)]
    async fn a_fresh_start_waits_for_the_old_client_far_beyond_the_ordinary_drain() {
        let inner = startup_inner();
        let retired = inner.lock().unwrap().resource();
        let letting_go = tokio::spawn(async move {
            tokio::time::sleep(DRAIN_TIMEOUT + Duration::from_secs(20)).await;
            drop(retired);
        });
        let PreparedStart::Pending {
            waiter,
            work: Some(work),
        } = inner
            .prepare_start(NativeMode::Tor, DRAIN_TIMEOUT, false, true)
            .unwrap()
        else {
            panic!("a fresh start builds a client");
        };
        work.run_with_bootstrap(|_, _, _, _| std::future::ready(Ok(())))
            .await;
        assert_eq!(waiter.wait(&inner).await.unwrap().phase, "ready");
        letting_go.await.unwrap();
    }

    #[tokio::test]
    async fn a_wake_ends_arti_sockets_and_idle_connections_without_moving_the_generation() {
        let inner = ready();
        let handle = inner.scope(1, "indexer").unwrap();
        let lease = register(&inner, &request(1, handle.id.clone(), "wake-cuts")).unwrap();
        let (connection, peer) = http_connection(&lease).await;
        lease
            .return_http("mutinynet.arkade.sh".into(), connection)
            .unwrap();
        assert_eq!(inner.sockets.cuts(), 0);
        let status = inner.wake("online").unwrap();
        assert_eq!((status.generation, status.phase.as_str()), (1, "ready"));
        assert_eq!(inner.sockets.cuts(), 1);
        assert!(inner.lock().unwrap().scopes[&handle.id].http.is_none());
        assert!(lease.check().is_ok());
        closed(peer).await;
    }

    #[tokio::test]
    async fn direct_mode_has_no_arti_socket_to_end_and_keeps_its_connection() {
        let inner = Arc::new(Inner::new(
            std::env::temp_dir().join(format!("shielded-direct-wake-{}", uuid::Uuid::new_v4())),
        ));
        let started = inner.start(NativeMode::Direct, false).await.unwrap();
        let handle = inner.scope(started.generation, "indexer").unwrap();
        let lease = register(
            &inner,
            &request(started.generation, handle.id.clone(), "direct-wake"),
        )
        .unwrap();
        let (connection, peer) = http_connection(&lease).await;
        lease
            .return_http("mutinynet.arkade.sh".into(), connection)
            .unwrap();
        inner.wake("timer").unwrap();
        assert_eq!(inner.sockets.cuts(), 0);
        assert!(inner.lock().unwrap().scopes[&handle.id].http.is_some());
        inner.close_scope(started.generation, &handle.id).unwrap();
        closed(peer).await;
    }

    /// A phone sends its return three times: the host's own resume, the page's timer and the
    /// network coming back. The later cuts would end the connections the first one is rebuilding.
    #[tokio::test]
    async fn one_return_to_the_app_ends_the_sockets_once() {
        let inner = ready();
        inner.lock().unwrap().left = Some(SystemTime::now() - (AWAY_CUT + Duration::from_secs(1)));
        inner.resumed().unwrap();
        assert_eq!(inner.sockets.cuts(), 1);
        inner.wake("timer").unwrap();
        inner.wake("online").unwrap();
        assert_eq!(inner.sockets.cuts(), 1);
        inner.lock().unwrap().cut =
            Some(SystemTime::now() - (WAKE_QUIET + Duration::from_secs(1)));
        inner.wake("online").unwrap();
        assert_eq!(inner.sockets.cuts(), 2, "a later change still ends them");
    }

    /// The quiet window is measured on the clock that keeps the device's absence, the same one the
    /// return itself is measured on.
    #[tokio::test]
    async fn the_quiet_window_after_a_cut_runs_on_the_clock_that_a_sleep_cannot_stop() {
        let inner = ready();
        inner.lock().unwrap().cut = Some(SystemTime::now() - Duration::from_secs(7_200));
        inner.lock().unwrap().left = Some(SystemTime::now() - Duration::from_secs(7_200));
        inner.resumed().unwrap();
        assert_eq!(inner.sockets.cuts(), 1);
    }

    #[tokio::test]
    async fn only_a_long_absence_ends_the_sockets_on_return() {
        let inner = ready();
        inner.lock().unwrap().left = Some(SystemTime::now());
        assert_eq!(inner.resumed().unwrap().generation, 1);
        assert_eq!(inner.sockets.cuts(), 0);
        inner.lock().unwrap().left = Some(SystemTime::now() - (AWAY_CUT + Duration::from_secs(1)));
        inner.resumed().unwrap();
        assert_eq!(inner.sockets.cuts(), 1);
        inner.resumed().unwrap();
        assert_eq!(inner.sockets.cuts(), 1);
        assert!(inner.lock().unwrap().native_foreground);
    }

    fn failed_dials(inner: &Arc<Inner>, count: u32) {
        failing_dials(inner, count, RENEW_AFTER_FAILING_FOR + Duration::from_secs(1));
    }

    fn failing_dials(inner: &Arc<Inner>, count: u32, failing_for: Duration) {
        let session = inner.lock().unwrap();
        session.relay_failures.store(count, Ordering::Relaxed);
        *session.relay_failing.lock().unwrap() = Some(SystemTime::now() - failing_for);
    }

    #[tokio::test]
    async fn a_short_gap_in_the_network_keeps_the_client_it_has() {
        let inner = ready();
        failing_dials(
            &inner,
            RENEW_AFTER_FAILED_DIALS,
            RENEW_AFTER_FAILING_FOR - Duration::from_secs(1),
        );
        let (status, work) = inner.wake_prepared("online").unwrap();
        assert_eq!((status.generation, status.phase.as_str()), (1, "ready"));
        assert!(work.is_none());
        assert_eq!(inner.sockets.cuts(), 1, "the sockets are ended all the same");
    }

    /// The case the lab measured: a minute without a network, every dial failed, and the guards
    /// Arti marked down keep resting long after the network is back. A client built afterwards
    /// carries none of those rests, so the host builds one without waiting for a press.
    #[tokio::test]
    async fn a_network_back_after_failed_dials_gets_a_new_client_without_a_press() {
        let inner = ready();
        inner.lock().unwrap().circuit_opened = Some(false);
        failed_dials(&inner, RENEW_AFTER_FAILED_DIALS);
        let (status, work) = inner.wake_prepared("online").unwrap();
        assert_eq!((status.generation, status.phase.as_str()), (2, "bootstrapping"));
        assert_eq!(inner.sockets.cuts(), 1);
        assert!(inner.lock().unwrap().client.is_none(), "never two clients");
        let limit = {
            let session = inner.lock().unwrap();
            circuit_timeout_ms(
                session.circuit_timeout_ms,
                session.circuit_opened,
                session.relay_answered.load(Ordering::Relaxed),
            )
        };
        assert_eq!(
            limit, CIRCUIT_TIMEOUT_MS,
            "a client that reached no relay must not widen the limit"
        );
        assert!(inner.diagnostics().unwrap().contains("online phase renew"));
        work.unwrap()
            .run_with_bootstrap(|_, _, _, _| std::future::ready(Ok(())))
            .await;
        assert_eq!(inner.status().unwrap().phase, "ready");
    }

    #[tokio::test]
    async fn a_wake_after_fewer_failed_dials_only_ends_the_sockets() {
        let inner = ready();
        failed_dials(&inner, RENEW_AFTER_FAILED_DIALS - 1);
        let (status, work) = inner.wake_prepared("timer").unwrap();
        assert_eq!((status.generation, status.phase.as_str()), (1, "ready"));
        assert!(work.is_none());
        assert_eq!(inner.sockets.cuts(), 1);
    }

    /// A network that flickers arrives as one return after another; each one would otherwise throw
    /// the client that is still being built away.
    #[tokio::test]
    async fn the_host_builds_no_second_client_of_its_own_within_the_quiet_minute() {
        let inner = ready();
        failed_dials(&inner, RENEW_AFTER_FAILED_DIALS);
        assert!(inner.wake_prepared("online").unwrap().1.is_some());
        let client = unbootstrapped(&inner);
        {
            let mut session = inner.lock().unwrap();
            session.phase = "ready";
            session.client = Some(client);
            session.cut = Some(SystemTime::now() - (WAKE_QUIET + Duration::from_secs(1)));
        }
        failed_dials(&inner, RENEW_AFTER_FAILED_DIALS);
        assert!(inner.wake_prepared("online").unwrap().1.is_none());
        inner.lock().unwrap().renewed =
            Some(SystemTime::now() - (RENEW_QUIET + Duration::from_secs(1)));
        inner.lock().unwrap().cut = Some(SystemTime::now() - (WAKE_QUIET + Duration::from_secs(1)));
        assert!(inner.wake_prepared("online").unwrap().1.is_some());
    }

    /// A press is the one thing that may rebuild a client the host has not seen fail, so a session
    /// that is not ready, or not on Tor, is left to the start it is already running.
    #[tokio::test]
    async fn only_a_ready_tor_session_builds_a_client_of_its_own() {
        let inner = ready();
        failed_dials(&inner, RENEW_AFTER_FAILED_DIALS);
        inner.lock().unwrap().phase = "bootstrapping";
        assert!(inner.wake_prepared("resume").unwrap().1.is_none());
        {
            let mut session = inner.lock().unwrap();
            session.phase = "ready";
            session.mode = NativeMode::Direct;
            // Otherwise the quiet window of the cut above, and not the mode, is what refuses.
            session.cut = None;
        }
        assert!(inner.wake_prepared("resume").unwrap().1.is_none());
        assert_eq!(inner.lock().unwrap().generation, 1);
    }

    #[tokio::test]
    async fn nothing_the_page_sent_reaches_the_copied_log() {
        let inner = ready();
        let secrets = [
            "mutinynet.arkade.sh",
            "scripts=aa",
            "nsec1qqqqqqqqqqqq",
            "swap-for-my-neighbour",
        ];
        assert_eq!(purpose_name("swap-for-my-neighbour"), "wallet");
        assert!(inner.scope(1, "swap-for-my-neighbour").is_err());
        assert!(serde_json::from_str::<super::super::WakeCause>("\"nsec1qqqqqqqqqqqq\"").is_err());
        let handle = inner.scope(1, "indexer").unwrap();
        let lease = register(&inner, &request(1, handle.id, "nsec1qqqqqqqqqqqq")).unwrap();
        assert!(
            lease
                .connect_with_recovery(|_| std::future::ready(Err::<(), ()>(())))
                .await
                .is_err()
        );
        inner.wake("page").unwrap();
        inner.lock().unwrap().left = Some(SystemTime::now() - Duration::from_secs(60));
        inner.resumed().unwrap();
        inner.log.start("failed", 42, blockage_name(&Default::default()), Duration::from_secs(180));
        inner.log.relay(Duration::from_secs(9), "failed");
        let report = inner.diagnostics().unwrap();
        for secret in secrets {
            assert!(!report.contains(secret), "{secret} reached the log");
        }
        assert!(report.contains("indexer connect failed"));
        assert!(report.contains("circuit limit"));
    }

    const LOG_WORDS: [&str; 7] = [
        "public",
        "pool-sync",
        "indexer",
        "esplora",
        "release",
        "update",
        "wallet",
    ];

    fn holds_a_time_of_day(text: &str) -> bool {
        let bytes = text.as_bytes();
        let digits = |window: &[u8], skip: [usize; 2]| {
            window
                .iter()
                .enumerate()
                .all(|(at, byte)| skip.contains(&at) || byte.is_ascii_digit())
        };
        bytes
            .windows(5)
            .any(|window| window[2] == b':' && digits(window, [2, 2]))
            || bytes.windows(10).any(|window| {
                window[4] == b'-' && window[7] == b'-' && digits(window, [4, 7])
            })
    }

    #[test]
    fn every_purpose_a_persons_action_causes_is_logged_as_one_word() {
        for purpose in PURPOSES {
            assert!(
                LOG_WORDS.contains(&purpose_name(purpose)),
                "{purpose} is logged as a word of its own"
            );
        }
        for caused in [
            "pool-operation",
            "ark",
            "swap",
            "lnurl",
            "assets",
            "discovery",
            "a-purpose-nobody-has-placed",
        ] {
            assert_eq!(purpose_name(caused), "wallet");
        }
    }

    /// A host whose storage already exists, as a Tor client leaves it, and a seeded previous run.
    fn logging(previous: &str) -> (Arc<Inner>, PathBuf) {
        let data_dir =
            std::env::temp_dir().join(format!("shielded-native-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&data_dir).unwrap();
        let file = data_dir.join("diagnostics.log");
        std::fs::write(&file, previous).unwrap();
        (Arc::new(Inner::new(data_dir)), file)
    }

    #[test]
    fn no_line_and_no_head_of_the_copied_log_holds_a_time_of_day() {
        let (inner, file) = logging("        7         7 fg public relay failed 9000ms 0\n");
        inner.log.phase("ready", "start");
        inner
            .log
            .start("failed", 42, blockage_name(&Default::default()), Duration::from_secs(7));
        inner.log.connect("wallet", Duration::from_secs(9), "failed");
        inner.log.away(Duration::from_secs(600), "cut");
        inner.log.keep();
        let report = inner.diagnostics().unwrap();
        let kept = std::fs::read_to_string(&file).unwrap();
        let epoch = &SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .unwrap()
            .as_secs()
            .to_string()[..7];
        for text in [&report, &kept] {
            assert!(!holds_a_time_of_day(text), "a clock reached the log: {text}");
            assert!(!text.contains(epoch), "the wall clock reached the log");
        }
        assert!(report.contains("wallet connect failed") && report.contains("previous run"));
        let _ = std::fs::remove_dir_all(&inner.data_dir);
    }

    #[test]
    fn a_start_is_logged_with_its_own_duration_and_not_the_age_of_the_app() {
        let (inner, _) = logging("");
        inner
            .log
            .start("ready", 100, "clear", Duration::from_millis(4_000));
        assert!(
            inner.diagnostics().unwrap().contains("start ready 4000ms"),
            "a Reconnect hours after the launch is not a start of hours"
        );
        let _ = std::fs::remove_dir_all(&inner.data_dir);
    }

    #[test]
    fn the_head_holds_the_first_relay_it_measured_and_not_the_latest() {
        let (inner, _) = logging("");
        assert!(inner.diagnostics().unwrap().contains("circuit limit not set yet"));
        inner.log.circuit_timeout(CIRCUIT_TIMEOUT_MS);
        assert!(inner.diagnostics().unwrap().contains("circuit limit 5000 ms"));
        inner.log.relay(Duration::from_millis(80), "open");
        inner.log.relay(Duration::from_millis(1_800), "open");
        assert!(
            inner.diagnostics().unwrap().contains("first relay 80 ms"),
            "the check for a learned limit under the network rests on the first relay"
        );
        let _ = std::fs::remove_dir_all(&inner.data_dir);
    }

    #[test]
    fn the_kept_file_holds_only_the_step_its_duration_and_its_result() {
        let (inner, file) = logging("");
        inner.log.connect("wallet", Duration::from_secs(9), "failed");
        inner.log.keep();
        let kept = std::fs::read_to_string(&file).unwrap();
        assert_eq!(
            kept.split_whitespace().take(2).collect::<Vec<_>>(),
            ["-", "-"]
        );
        assert!(kept.contains("fg wallet connect failed 9000ms"));
        let next = Arc::new(Inner::new(inner.data_dir.clone()));
        assert!(
            next.diagnostics()
                .unwrap()
                .contains("wallet connect failed"),
            "and the next start still reads what it kept"
        );
        let _ = std::fs::remove_dir_all(&inner.data_dir);
    }

    #[test]
    fn only_entries_of_this_hosts_own_shape_come_back_from_the_previous_run() {
        let (inner, _) = logging(concat!(
            "2026-12-22 13:05:12 sent 21000 sats to mutinynet.arkade.sh\n",
            "        7         7 fg public relay failed 9000ms 0\n",
            "1797972296729 0 fg wallet connect open 4000ms 0\n"
        ));
        let report = inner.diagnostics().unwrap();
        assert!(report.contains("public relay failed"));
        assert!(!report.contains("mutinynet.arkade.sh") && !report.contains("21000"));
        assert!(
            !report.contains("1797972296729"),
            "a line of an older shape carried its date into the copy"
        );
        assert!(!holds_a_time_of_day(&report));
        let _ = std::fs::remove_dir_all(&inner.data_dir);
    }

    /// A clock put right while the app runs leaves the distances in the log as distances.
    #[test]
    fn a_clock_set_while_the_app_runs_leaves_no_date_in_the_log() {
        let (inner, file) = logging("");
        inner.log.pretend_the_app_started(SystemTime::UNIX_EPOCH);
        inner.log.connect("wallet", Duration::from_secs(9), "failed");
        inner.log.keep();
        let report = inner.diagnostics().unwrap();
        let kept = std::fs::read_to_string(&file).unwrap();
        let epoch = &SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .unwrap()
            .as_secs()
            .to_string()[..7];
        for text in [&report, &kept] {
            assert!(!text.contains(epoch), "the corrected clock reached the log");
            assert!(!holds_a_time_of_day(text), "a clock reached the log: {text}");
        }
        let _ = std::fs::remove_dir_all(&inner.data_dir);
    }

    #[test]
    fn clearing_the_wallet_leaves_neither_a_log_entry_nor_a_file() {
        let (inner, file) = logging("        1         1 fg indexer connect failed 90ms 0\n");
        inner.log.phase("bootstrapping", "start");
        inner.log.keep();
        let before = inner.diagnostics().unwrap();
        assert!(before.contains("indexer connect failed") && before.contains("bootstrapping"));
        assert!(file.exists());
        inner.forget_diagnostics().unwrap();
        let after = inner.diagnostics().unwrap();
        assert!(!after.contains("indexer") && !after.contains("bootstrapping"));
        assert!(!file.exists());
        inner.forget_diagnostics().unwrap();
        let _ = std::fs::remove_dir_all(&inner.data_dir);
    }

    /// A dial still open while the wallet is wiped ends after it, and its line would tell the next
    /// wallet what this one did.
    #[test]
    fn a_step_that_began_before_a_wipe_leaves_nothing_after_it() {
        let log = Diagnostics::new(None);
        log.clear().unwrap();
        log.connect("wallet", Duration::from_secs(9), "cancelled");
        log.relay(Duration::from_secs(9), "cancelled");
        log.pretend_a_minute_passed_with(0);
        log.phase("ready", "start");
        let left = log.report("ready", "tor", 1);
        for words in ["phase ready", "counters failed 0ms 0", "counters relays 0ms 0"] {
            assert!(left.contains(words), "{words} is missing in {left}");
        }
        assert!(!left.contains("cancelled"), "{left}");
    }

    #[test]
    fn an_outage_writes_one_failed_dial_and_counts_the_rest() {
        let log = Diagnostics::new(None);
        log.relay(Duration::from_millis(40), "open");
        for _ in 0..200 {
            log.relay(Duration::from_millis(5), "failed");
        }
        log.relay(Duration::from_millis(5), "cancelled");
        log.relay(Duration::from_millis(40), "open");
        let report = log.report("ready", "tor", 1);
        assert_eq!(report.matches("relay failed").count(), 1, "{report}");
        assert_eq!(report.matches("relay cancelled").count(), 0, "{report}");
        assert_eq!(report.matches("relay open").count(), 2, "{report}");
        // A dial whose line is left out still has to carry the minute's counts into the log.
        log.pretend_a_minute_passed_with(0);
        log.relay(Duration::from_millis(5), "open");
        let counted = log.report("ready", "tor", 1);
        assert!(counted.contains("counters relay-failed 0ms 201"), "{counted}");
        assert_eq!(counted.matches("relay open").count(), 2, "{counted}");
    }

    /// The minute's counts are written by whichever entry comes after it. A wallet wiped at that
    /// moment must not find them in the log again.
    #[test]
    fn a_wipe_during_the_minutes_count_gets_no_count_of_before_back() {
        let log = Diagnostics::new(None);
        for _ in 0..2_000 {
            log.pretend_a_minute_passed_with(7);
            let both = std::sync::Barrier::new(2);
            std::thread::scope(|scope| {
                scope.spawn(|| {
                    both.wait();
                    log.phase("ready", "start");
                });
                both.wait();
                log.clear().unwrap();
            });
            let left = log.report("ready", "tor", 1);
            assert!(!left.contains("counters minute 0ms 7"), "{left}");
            log.clear().unwrap();
        }
    }

    /// Another program that has the file open, or a folder nobody may write, keeps it from being
    /// removed. The next start would read it back, and a wipe that failed for it could never end.
    #[test]
    fn a_log_file_that_cannot_be_removed_is_emptied() {
        let (inner, file) = logging("");
        inner.log.connect("wallet", Duration::from_secs(9), "failed");
        inner.log.keep();
        assert!(!std::fs::read_to_string(&file).unwrap().is_empty());
        #[cfg(windows)]
        let held = {
            use std::os::windows::fs::OpenOptionsExt;
            // Reading and writing shared, deleting not.
            std::fs::OpenOptions::new().read(true).share_mode(3).open(&file).unwrap()
        };
        #[cfg(unix)]
        let rights = |mode| {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&inner.data_dir, std::fs::Permissions::from_mode(mode)).unwrap();
        };
        #[cfg(unix)]
        rights(0o555);
        inner.forget_diagnostics().unwrap();
        // Root removes it whatever the folder allows.
        assert_eq!(std::fs::read_to_string(&file).unwrap_or_default(), "");
        #[cfg(windows)]
        drop(held);
        #[cfg(unix)]
        rights(0o755);
        let _ = std::fs::remove_file(&file);
        std::fs::create_dir(&file).unwrap();
        assert!(inner.forget_diagnostics().is_err(), "what stays readable is no finished wipe");
        let _ = std::fs::remove_dir_all(&inner.data_dir);
    }

    #[test]
    fn a_failed_start_carries_artis_own_words_and_no_address() {
        let status = arti_client::status::BootstrapStatus::default();
        let blocked = "Client has been disabled: Client is waiting to be told to bootstrap.";
        let text = bootstrap_failure(
            "Tor bootstrap failed; retry to reconnect.",
            Some(arti_client::ErrorKind::TorNetworkTimeout),
            &status,
        );
        assert_eq!(
            text,
            format!("Tor bootstrap failed; retry to reconnect. Arti: tor operation timed out. {blocked}")
        );
        assert_eq!(
            bootstrap_failure("Tor bootstrap timed out; retry to reconnect.", None, &status),
            format!("Tor bootstrap timed out; retry to reconnect. {blocked}")
        );
        assert!(!text.contains(|character: char| character.is_ascii_digit()));
    }

    async fn wait_for_mode(inner: &Inner, mode: NativeMode) {
        tokio::time::timeout(Duration::from_secs(2), async {
            while inner.status().unwrap().mode != mode {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn direct_start_is_explicit_idempotent_and_never_creates_a_tor_client() {
        let inner = Arc::new(Inner::new(
            std::env::temp_dir().join("shielded-direct-unused"),
        ));
        assert_eq!(inner.status().unwrap().mode, NativeMode::Tor);
        let started = inner.start(NativeMode::Direct, false).await.unwrap();
        assert_eq!(started.phase, "ready");
        assert_eq!(started.mode, NativeMode::Direct);
        assert!(inner.lock().unwrap().client.is_none());
        assert_eq!(
            inner.start(NativeMode::Direct, false).await.unwrap().generation,
            started.generation
        );
        let scope = inner.scope(started.generation, "indexer").unwrap();
        let lease = register(
            &inner,
            &request(started.generation, scope.id.clone(), "direct"),
        )
        .unwrap();
        let mut attempts = 0;
        assert!(
            lease
                .connect_with_recovery(|_| {
                    attempts += 1;
                    std::future::ready(Ok::<_, ()>(()))
                })
                .await
                .is_err()
        );
        assert_eq!(attempts, 0);
        let mut other = request(started.generation, scope.id, "another-item");
        other.url = "https://mutinynet.arkade.sh/v1/indexer/vtxos?scripts=bb".into();
        assert!(register(&inner, &other).is_err());
        assert!(serde_json::from_str::<NativeMode>("\"auto\"").is_err());
        assert_eq!(
            serde_json::to_string(&NativeMode::Direct).unwrap(),
            "\"direct\""
        );
    }

    #[tokio::test]
    async fn tor_initialization_failure_retains_tor_mode_without_direct_fallback() {
        let inner = Arc::new(Inner::new(PathBuf::from("\0")));
        let status = inner.start(NativeMode::Tor, false).await.unwrap();
        assert_eq!(status.phase, "error");
        assert_eq!(status.mode, NativeMode::Tor);
        assert!(status.error.is_some());
        assert!(inner.lock().unwrap().client.is_none());
        assert!(inner.scope(status.generation, "public").is_err());
    }

    #[tokio::test]
    async fn startup_concurrent_callers_wait_for_the_same_pending_transition() {
        let inner = ready();
        let scope = inner.scope(1, "indexer").unwrap();
        let lease = register(&inner, &request(1, scope.id, "startup-retirement")).unwrap();
        let first = tokio::spawn({
            let inner = inner.clone();
            async move { inner.start(NativeMode::Direct, false).await }
        });
        wait_for_mode(&inner, NativeMode::Direct).await;
        let mut second = Box::pin(inner.start(NativeMode::Direct, false));
        assert!(matches!(
            futures_util::poll!(second.as_mut()),
            Poll::Pending
        ));
        drop(lease);
        let first = first.await.unwrap().unwrap();
        let second = second.await.unwrap();
        assert_eq!(first.phase, "ready");
        assert_eq!(second.phase, "ready");
        assert_eq!(first.generation, second.generation);
    }

    #[tokio::test]
    async fn startup_cancelled_waiter_does_not_strand_the_native_transition() {
        let inner = ready();
        let scope = inner.scope(1, "indexer").unwrap();
        let lease = register(&inner, &request(1, scope.id, "startup-cancelled-waiter")).unwrap();
        let first = tokio::spawn({
            let inner = inner.clone();
            async move { inner.start(NativeMode::Direct, false).await }
        });
        wait_for_mode(&inner, NativeMode::Direct).await;
        let generation = inner.status().unwrap().generation;
        first.abort();
        assert!(matches!(first.await, Err(error) if error.is_cancelled()));
        drop(lease);
        let recovered = inner.start(NativeMode::Direct, false).await.unwrap();
        assert_eq!(recovered.phase, "ready");
        assert_eq!(recovered.generation, generation);
    }

    fn startup_inner() -> Arc<Inner> {
        Arc::new(Inner::new(
            std::env::temp_dir().join(format!("shielded-startup-test-{}", uuid::Uuid::new_v4())),
        ))
    }

    fn reserve_startup(inner: &Arc<Inner>, initial_only: bool) -> (StartWaiter, StartupWork) {
        match inner
            .prepare_start(NativeMode::Tor, DRAIN_TIMEOUT, initial_only, false)
            .unwrap()
        {
            PreparedStart::Pending {
                waiter,
                work: Some(work),
            } => (waiter, work),
            _ => panic!("expected a new startup reservation"),
        }
    }

    #[tokio::test]
    async fn startup_reservation_is_single_flight_before_dispatch() {
        let inner = startup_inner();
        let (first, work) = reserve_startup(&inner, true);
        let second = match inner
            .prepare_start(NativeMode::Tor, DRAIN_TIMEOUT, false, false)
            .unwrap()
        {
            PreparedStart::Pending { waiter, work: None } => waiter,
            _ => panic!("expected to join the original startup"),
        };
        assert_eq!(inner.lock().unwrap().resources.len(), 1);
        assert!(matches!(
            inner.prepare_start(NativeMode::Tor, DRAIN_TIMEOUT, true, false).unwrap(),
            PreparedStart::Ready(status) if status.phase == "bootstrapping"
        ));
        work.run_with_bootstrap(|_, _, _, _| std::future::ready(Ok(())))
            .await;
        let first = first.wait(&inner).await.unwrap();
        let second = second.wait(&inner).await.unwrap();
        assert_eq!(first.phase, "ready");
        assert_eq!(first.generation, second.generation);
    }

    #[tokio::test]
    async fn startup_pause_before_dispatch_notifies_and_blocks_queued_work() {
        let inner = startup_inner();
        let (waiter, work) = reserve_startup(&inner, true);
        let paused = inner.pause().unwrap();
        let mut waiting = Box::pin(waiter.wait(&inner));
        assert!(matches!(
            futures_util::poll!(waiting.as_mut()),
            Poll::Ready(Err(_))
        ));
        let attempts = Arc::new(AtomicUsize::new(0));
        let count = attempts.clone();
        work.run_with_bootstrap(move |_, _, _, _| {
            count.fetch_add(1, Ordering::SeqCst);
            std::future::ready(Ok(()))
        })
        .await;
        assert_eq!(attempts.load(Ordering::SeqCst), 0);
        assert!(inner.lock().unwrap().client.is_none());
        assert_eq!(inner.status().unwrap().phase, "paused");
        assert_eq!(inner.status().unwrap().generation, paused.generation);
        assert!(!inner.data_dir.exists());
    }

    #[tokio::test]
    async fn startup_invalidation_completion_cannot_be_overwritten_by_late_success() {
        let inner = startup_inner();
        let (waiter, work) = reserve_startup(&inner, true);
        let completion = work.completion.clone();
        let mut stale = inner.status().unwrap();
        stale.phase = "ready".into();
        inner.pause().unwrap();
        completion.finish(Ok(stale));
        assert!(completion.result.borrow().as_ref().unwrap().is_err());
        drop(work);
        assert!(waiter.wait(&inner).await.is_err());
        assert_eq!(inner.status().unwrap().phase, "paused");
    }

    #[tokio::test]
    async fn startup_terminal_success_survives_no_receivers_and_worker_drop() {
        let inner = startup_inner();
        let (waiter, work) = reserve_startup(&inner, true);
        let completion = work.completion.clone();
        let generation = work.generation;
        drop(waiter);
        work.run_with_bootstrap(|_, _, _, _| std::future::ready(Ok(())))
            .await;
        assert_eq!(inner.status().unwrap().phase, "ready");
        let late = completion
            .waiter(generation, NativeMode::Tor)
            .wait(&inner)
            .await
            .unwrap();
        assert_eq!(late.phase, "ready");
        assert_eq!(late.generation, generation);
    }

    #[tokio::test]
    async fn startup_cached_ready_rechecks_generation_before_returning() {
        let inner = startup_inner();
        let (waiter, work) = reserve_startup(&inner, true);
        work.run_with_bootstrap(|_, _, _, _| std::future::ready(Ok(())))
            .await;
        inner.pause().unwrap();
        assert!(waiter.wait(&inner).await.is_err());
    }

    #[tokio::test]
    async fn startup_worker_drop_reports_failure_and_allows_retry() {
        let inner = startup_inner();
        let (waiter, work) = reserve_startup(&inner, true);
        let generation = work.generation;
        drop(work);
        let failed = waiter.wait(&inner).await.unwrap();
        assert_eq!(failed.phase, "error");
        assert!(failed.error.unwrap().contains("startup stopped"));
        let retried = inner.start(NativeMode::Direct, false).await.unwrap();
        assert_eq!(retried.phase, "ready");
        assert!(retried.generation > generation);
    }

    #[tokio::test]
    async fn startup_drain_precedes_bootstrap_work() {
        let inner = startup_inner();
        let retired = inner.lock().unwrap().resource();
        let (waiter, work) = reserve_startup(&inner, true);
        let attempts = Arc::new(AtomicUsize::new(0));
        let count = attempts.clone();
        let mut running = Box::pin(work.run_with_bootstrap(move |_, _, _, _| {
            count.fetch_add(1, Ordering::SeqCst);
            std::future::ready(Ok(()))
        }));
        assert!(matches!(
            futures_util::poll!(running.as_mut()),
            Poll::Pending
        ));
        assert_eq!(attempts.load(Ordering::SeqCst), 0);
        assert_eq!(inner.status().unwrap().phase, "bootstrapping");
        drop(retired);
        running.await;
        assert_eq!(attempts.load(Ordering::SeqCst), 1);
        assert_eq!(waiter.wait(&inner).await.unwrap().phase, "ready");
    }

    #[tokio::test]
    async fn startup_captured_success_cannot_revive_a_paused_session() {
        let inner = startup_inner();
        let (waiter, work) = reserve_startup(&inner, true);
        let paused = inner.clone();
        work.run_with_bootstrap(move |_, _, _, _| async move {
            paused.pause()?;
            Ok(())
        })
        .await;
        assert_eq!(inner.status().unwrap().phase, "paused");
        assert!(waiter.wait(&inner).await.is_err());
    }

    #[tokio::test]
    async fn startup_prewarm_does_not_reverse_pause_or_direct_choice() {
        let paused = startup_inner();
        let status = paused.pause().unwrap();
        let repeated = paused.prewarm().unwrap();
        assert_eq!(repeated.phase, "paused");
        assert_eq!(repeated.generation, status.generation);
        let direct = startup_inner();
        let status = direct.start(NativeMode::Direct, false).await.unwrap();
        let repeated = direct.prewarm().unwrap();
        assert_eq!(repeated.mode, NativeMode::Direct);
        assert_eq!(repeated.generation, status.generation);
        assert!(direct.lock().unwrap().client.is_none());
    }

    fn remembering(data_dir: PathBuf, saved: Option<&str>) -> (Arc<Inner>, PathBuf) {
        let file = std::env::temp_dir()
            .join(format!("shielded-mode-test-{}", uuid::Uuid::new_v4()))
            .join("native-mode");
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        if let Some(saved) = saved {
            std::fs::write(&file, saved).unwrap();
        }
        let mut inner = Inner::new(data_dir);
        inner.mode_file = Some(file.clone());
        (Arc::new(inner), file)
    }

    #[test]
    fn only_a_saved_direct_mode_is_remembered_as_direct() {
        let (inner, file) = remembering(PathBuf::from("unused"), None);
        assert_eq!(inner.remembered_mode(), NativeMode::Tor);
        for (saved, mode) in [
            ("direct\n", NativeMode::Direct),
            ("tor", NativeMode::Tor),
            ("Direct", NativeMode::Tor),
            ("", NativeMode::Tor),
        ] {
            std::fs::write(&file, saved).unwrap();
            assert_eq!(inner.remembered_mode(), mode, "{saved:?}");
        }
        std::fs::remove_dir_all(file.parent().unwrap()).unwrap();
    }

    #[tokio::test]
    async fn a_direct_session_is_remembered_only_once_ready_and_never_creates_tor_storage() {
        let tor = std::env::temp_dir().join(format!("shielded-mode-tor-{}", uuid::Uuid::new_v4()));
        let (inner, file) = remembering(tor.clone(), Some("tor"));
        let (waiter, work) = match inner
            .prepare_start(NativeMode::Direct, DRAIN_TIMEOUT, false, false)
            .unwrap()
        {
            PreparedStart::Pending {
                waiter,
                work: Some(work),
            } => (waiter, work),
            _ => panic!("expected a new direct startup"),
        };
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "tor");
        work.run_with_bootstrap(|_, _, _, _| std::future::ready(Ok(())))
            .await;
        assert_eq!(waiter.wait(&inner).await.unwrap().phase, "ready");
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "direct");
        assert!(!file.with_extension("tmp").exists());
        assert!(!tor.exists());
        std::fs::remove_dir_all(file.parent().unwrap()).unwrap();
    }

    #[tokio::test]
    async fn a_tor_request_is_remembered_even_when_tor_fails_to_start() {
        let (inner, file) = remembering(PathBuf::from("\0"), Some("direct"));
        assert_eq!(inner.start(NativeMode::Tor, false).await.unwrap().phase, "error");
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "tor");
        std::fs::remove_dir_all(file.parent().unwrap()).unwrap();
    }

    #[tokio::test]
    async fn a_stale_direct_completion_cannot_overwrite_a_later_tor_request() {
        let (inner, file) = remembering(PathBuf::from("unused"), Some("tor"));
        let direct = match inner
            .prepare_start(NativeMode::Direct, DRAIN_TIMEOUT, false, false)
            .unwrap()
        {
            PreparedStart::Pending {
                work: Some(work), ..
            } => work,
            _ => panic!("expected a new direct startup"),
        };
        let tor = inner
            .prepare_start(NativeMode::Tor, DRAIN_TIMEOUT, false, false)
            .unwrap();
        inner.finish_start(direct.generation, NativeMode::Direct, &direct.completion, Ok(()));
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "tor");
        drop((direct, tor));
        std::fs::remove_dir_all(file.parent().unwrap()).unwrap();
    }

    #[test]
    fn a_tor_choice_that_cannot_be_written_removes_a_saved_direct_mode() {
        let (inner, file) = remembering(PathBuf::from("unused"), Some("direct"));
        std::fs::create_dir(file.with_extension("tmp")).unwrap();
        assert!(inner.remember(NativeMode::Tor));
        assert!(!file.exists());
        assert_eq!(inner.remembered_mode(), NativeMode::Tor);
        std::fs::remove_dir_all(file.parent().unwrap()).unwrap();
    }

    #[test]
    fn a_direct_record_that_can_no_longer_be_rewritten_launches_tor() {
        let (inner, file) = remembering(PathBuf::from("unused"), Some("direct"));
        assert_eq!(inner.launch_mode(), NativeMode::Direct);
        std::fs::create_dir(file.with_extension("tmp")).unwrap();
        assert_eq!(inner.remembered_mode(), NativeMode::Direct);
        assert_eq!(inner.launch_mode(), NativeMode::Tor);
        std::fs::remove_dir_all(file.parent().unwrap()).unwrap();
    }

    // A read-only directory is the double failure; Windows deletes even a read-only file.
    #[cfg(unix)]
    #[test]
    fn a_tor_choice_that_can_be_neither_written_nor_removed_still_launches_tor() {
        use std::os::unix::fs::PermissionsExt;
        let (inner, file) = remembering(PathBuf::from("unused"), Some("direct"));
        let directory = file.parent().unwrap();
        std::fs::set_permissions(directory, std::fs::Permissions::from_mode(0o555)).unwrap();
        assert!(!inner.remember(NativeMode::Tor));
        assert_eq!(inner.remembered_mode(), NativeMode::Direct);
        assert_eq!(inner.launch_mode(), NativeMode::Tor);
        std::fs::set_permissions(directory, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[tokio::test]
    async fn prewarm_starts_in_the_remembered_direct_mode_without_a_tor_client() {
        let tor = std::env::temp_dir().join(format!("shielded-mode-tor-{}", uuid::Uuid::new_v4()));
        let (inner, file) = remembering(tor.clone(), Some("direct"));
        assert_eq!(inner.prewarm().unwrap().mode, NativeMode::Direct);
        let ready = inner.start(NativeMode::Direct, false).await.unwrap();
        assert_eq!(ready.phase, "ready");
        assert_eq!(ready.generation, 1);
        assert!(inner.lock().unwrap().client.is_none());
        assert!(!tor.exists());
        std::fs::remove_dir_all(file.parent().unwrap()).unwrap();
    }

    #[tokio::test]
    async fn startup_failed_bootstrap_notifies_and_retries_a_new_generation() {
        let inner = startup_inner();
        let (waiter, work) = reserve_startup(&inner, true);
        work.run_with_bootstrap(|_, _, _, _| std::future::ready(Err("unavailable".into())))
            .await;
        let failed = waiter.wait(&inner).await.unwrap();
        assert_eq!(failed.phase, "error");
        assert_eq!(failed.error.as_deref(), Some("unavailable"));
        let (waiter, work) = reserve_startup(&inner, false);
        work.run_with_bootstrap(|_, _, _, _| std::future::ready(Ok(())))
            .await;
        let ready = waiter.wait(&inner).await.unwrap();
        assert_eq!(ready.phase, "ready");
        assert!(ready.generation > failed.generation);
    }

    #[tokio::test]
    async fn mode_switch_waits_for_old_lease_and_detached_resource_completion() {
        let inner = ready();
        let scope = inner.scope(1, "indexer").unwrap();
        let lease = register(&inner, &request(1, scope.id, "old-transport")).unwrap();
        let detached = lease.retirement.clone();
        let started = tokio::spawn({
            let inner = inner.clone();
            async move { inner.start(NativeMode::Direct, false).await }
        });
        wait_for_mode(&inner, NativeMode::Direct).await;
        assert!(lease.cancel.is_cancelled());
        assert!(lease.check().is_err());
        assert_eq!(inner.status().unwrap().phase, "bootstrapping");
        assert!(!started.is_finished());
        drop(lease);
        tokio::task::yield_now().await;
        assert!(!started.is_finished());
        drop(detached);
        let status = tokio::time::timeout(Duration::from_secs(2), started)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(status.phase, "ready");
        assert_eq!(status.mode, NativeMode::Direct);
        assert!(status.generation > 1);
        assert!(inner.lock().unwrap().client.is_none());
        assert!(inner.scope(1, "indexer").is_err());
    }

    #[tokio::test]
    async fn unfinished_retirement_leaves_the_selected_mode_in_error_until_retry() {
        let inner = ready();
        let scope = inner.scope(1, "indexer").unwrap();
        let lease = register(&inner, &request(1, scope.id, "slow-retirement")).unwrap();
        let failed = inner
            .start_with_drain_timeout(NativeMode::Direct, Duration::from_millis(1), false)
            .await
            .unwrap();
        assert_eq!(failed.phase, "error");
        assert_eq!(failed.mode, NativeMode::Direct);
        assert!(failed.error.unwrap().contains("still closing"));
        assert!(inner.scope(failed.generation, "public").is_err());
        drop(lease);
        let retried = inner.start(NativeMode::Direct, false).await.unwrap();
        assert_eq!(retried.phase, "ready");
        assert_eq!(retried.mode, NativeMode::Direct);
    }

    #[tokio::test]
    async fn pause_during_mode_retirement_cannot_publish_the_delayed_ready_result() {
        let inner = ready();
        let scope = inner.scope(1, "indexer").unwrap();
        let lease = register(&inner, &request(1, scope.id, "pause-during-switch")).unwrap();
        let started = tokio::spawn({
            let inner = inner.clone();
            async move { inner.start(NativeMode::Direct, false).await }
        });
        wait_for_mode(&inner, NativeMode::Direct).await;
        let paused = inner.pause().unwrap();
        drop(lease);
        assert!(
            tokio::time::timeout(Duration::from_secs(2), started)
                .await
                .unwrap()
                .unwrap()
                .is_err()
        );
        let status = inner.status().unwrap();
        assert_eq!(status.phase, "paused");
        assert_eq!(status.mode, NativeMode::Direct);
        assert_eq!(status.generation, paused.generation);
    }

    #[tokio::test]
    async fn cancelled_bootstrap_must_finish_before_direct_becomes_ready() {
        let inner = ready();
        let bootstrap_cancel = CancellationToken::new();
        let bootstrap = {
            let mut session = inner.lock().unwrap();
            session.phase = "bootstrapping";
            session.bootstrap_cancel = Some(bootstrap_cancel.clone());
            session.resource()
        };
        let started = tokio::spawn({
            let inner = inner.clone();
            async move { inner.start(NativeMode::Direct, false).await }
        });
        wait_for_mode(&inner, NativeMode::Direct).await;
        assert!(bootstrap_cancel.is_cancelled());
        assert!(!started.is_finished());
        drop(bootstrap);
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(2), started)
                .await
                .unwrap()
                .unwrap()
                .unwrap()
                .phase,
            "ready"
        );
    }

    #[tokio::test]
    async fn tor_client_shutdown_blocks_direct_even_without_an_active_operation() {
        let inner = ready();
        let held = inner.lock().unwrap().client.clone().unwrap();
        let started = tokio::spawn({
            let inner = inner.clone();
            async move { inner.start(NativeMode::Direct, false).await }
        });
        wait_for_mode(&inner, NativeMode::Direct).await;
        assert!(!started.is_finished());
        assert!(inner.lock().unwrap().client.is_none());
        drop(held);
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(2), started)
                .await
                .unwrap()
                .unwrap()
                .unwrap()
                .phase,
            "ready"
        );
    }

    #[tokio::test]
    async fn mode_switch_drains_the_http_driver_after_its_lease_has_finished() {
        use bytes::Bytes;
        use http_body_util::Full;
        use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

        let inner = ready();
        let scope = inner.scope(1, "indexer").unwrap();
        let lease = register(&inner, &request(1, scope.id, "old-http-driver")).unwrap();
        let (client, server) = tokio::io::duplex(4096);
        let stream = NativeStream {
            io: Box::new(client),
            _retirement: lease.retirement.clone(),
        };
        let peer = tokio::spawn(async move {
            let mut server = BufReader::new(server);
            let mut request = Vec::new();
            while !request.ends_with(b"\r\n\r\n") {
                server.read_until(b'\n', &mut request).await.unwrap();
            }
            server
                .get_mut()
                .write_all(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n1\r\na\r\n")
                .await
                .unwrap();
            let mut byte = [0];
            server.read(&mut byte).await.unwrap()
        });
        let request = hyper::Request::builder()
            .uri("/status")
            .body(Full::new(Bytes::new()))
            .unwrap();
        let (response, driver) = super::super::wire::send_http(stream, request)
            .await
            .unwrap();
        drop(lease);
        assert!(inner.lock().unwrap().operations.is_empty());
        let started = tokio::spawn({
            let inner = inner.clone();
            async move { inner.start(NativeMode::Direct, false).await }
        });
        wait_for_mode(&inner, NativeMode::Direct).await;
        assert!(!started.is_finished());
        drop(response);
        drop(driver);
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(2), started)
                .await
                .unwrap()
                .unwrap()
                .unwrap()
                .phase,
            "ready"
        );
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(2), peer)
                .await
                .unwrap()
                .unwrap(),
            0
        );
    }

    #[tokio::test]
    async fn unrelated_scopes_get_separate_handles_and_unknown_scopes_fail() {
        let inner = ready();
        let first = inner.scope(1, "indexer").unwrap();
        let second = inner.scope(1, "indexer").unwrap();
        assert_ne!(first.id, second.id);
        let session = inner.lock().unwrap();
        assert!(!Arc::ptr_eq(
            session
                .scopes
                .get(&first.id)
                .unwrap()
                .context
                .tor()
                .unwrap(),
            session
                .scopes
                .get(&second.id)
                .unwrap()
                .context
                .tor()
                .unwrap()
        ));
        drop(session);
        assert!(register(&inner, &request(1, "forged".into(), "unknown")).is_err());
        assert!(inner.scope(1, "anything").is_err());
    }

    #[tokio::test]
    async fn cancellation_before_open_prevents_registration() {
        let inner = ready();
        let scope = inner.scope(1, "indexer").unwrap();
        inner.cancel(1, "early").unwrap();
        assert!(register(&inner, &request(1, scope.id.clone(), "early")).is_err());
        assert!(inner.lock().unwrap().operations.is_empty());
        assert!(inner.lock().unwrap().cancelled.is_empty());
        assert!(register(&inner, &request(1, scope.id, "early")).is_err());
    }

    #[tokio::test]
    async fn pause_cancels_inflight_work_and_fences_queued_delivery() {
        let inner = ready();
        let scope = inner.scope(1, "indexer").unwrap();
        let lease = register(&inner, &request(1, scope.id, "pending")).unwrap();
        let messages = Arc::new(AtomicUsize::new(0));
        let count = messages.clone();
        let channel = Channel::new(move |_| {
            count.fetch_add(1, Ordering::SeqCst);
            Ok(())
        });
        lease.emit(&channel, "open", None, None, Some(200)).unwrap();
        let paused = inner.pause().unwrap();
        assert_eq!(paused.phase, "paused");
        assert_eq!(paused.generation, 2);
        assert!(lease.cancel.is_cancelled());
        assert!(
            lease
                .emit(&channel, "data", Some("late".into()), None, None)
                .is_err()
        );
        assert_eq!(messages.load(Ordering::SeqCst), 1);
        assert!(inner.scope(1, "ark").is_err());
        assert!(inner.lock().unwrap().scopes.is_empty());
    }

    #[tokio::test]
    async fn scope_close_cancels_only_its_operations() {
        let inner = ready();
        let first = inner.scope(1, "indexer").unwrap();
        let second = inner.scope(1, "indexer").unwrap();
        let first_lease = register(&inner, &request(1, first.id.clone(), "one")).unwrap();
        let second_lease = register(&inner, &request(1, second.id, "two")).unwrap();
        inner.close_scope(1, &first.id).unwrap();
        assert!(first_lease.cancel.is_cancelled());
        assert!(first_lease.check().is_err());
        assert!(!second_lease.cancel.is_cancelled());
        second_lease.check().unwrap();
    }

    #[tokio::test]
    async fn cancellation_overflow_invalidates_instead_of_forgetting() {
        let inner = ready();
        {
            let mut session = inner.lock().unwrap();
            session.cancelled = (0..MAX_CANCELLED).map(|n| format!("cancel-{n}")).collect();
        }
        assert!(inner.cancel(1, "overtaking-open").is_err());
        let session = inner.lock().unwrap();
        assert_eq!(session.phase, "error");
        assert_eq!(session.generation, 2);
    }

    #[tokio::test]
    async fn completed_cancellations_retire_without_cancelling_unrelated_work() {
        let inner = ready();
        let scope = inner.scope(1, "indexer").unwrap();
        let unrelated = register(&inner, &request(1, scope.id.clone(), "still-running")).unwrap();
        for n in 0..MAX_CANCELLED + 2 {
            let id = format!("cancel-{n}");
            let lease = register(&inner, &request(1, scope.id.clone(), &id)).unwrap();
            inner.cancel(1, &id).unwrap();
            assert!(lease.check().is_err());
            drop(lease);
            inner.cancel(1, &id).unwrap();
        }
        unrelated.check().unwrap();
        let session = inner.lock().unwrap();
        assert_eq!(session.phase, "ready");
        assert!(session.cancelled.is_empty());
        assert_eq!(session.completed.len(), MAX_CANCELLED);
    }

    #[tokio::test]
    async fn unsubscribe_completion_preserves_a_newer_subscription() {
        let inner = ready();
        let scope = inner.scope(1, "indexer").unwrap();
        inner
            .lock()
            .unwrap()
            .scopes
            .get_mut(&scope.id)
            .unwrap()
            .subscription = Some("newer".into());
        let mut unsubscribe = request(1, scope.id.clone(), "unsubscribe-old");
        unsubscribe.method = "POST".into();
        unsubscribe.url = "https://mutinynet.arkade.sh/v1/indexer/script/unsubscribe".into();
        unsubscribe.body_base64 = Some(STANDARD.encode(r#"{"subscriptionId":"older"}"#));
        let response = NativeResponse {
            generation: 1,
            status: 200,
            status_text: "OK".into(),
            headers: vec![],
            body_base64: String::new(),
        };
        inner
            .subscription_response(&unsubscribe, &response)
            .unwrap();
        assert_eq!(
            inner
                .lock()
                .unwrap()
                .scopes
                .get(&scope.id)
                .unwrap()
                .subscription
                .as_deref(),
            Some("newer")
        );
        unsubscribe.body_base64 = Some(STANDARD.encode(r#"{"subscriptionId":"newer"}"#));
        inner
            .subscription_response(&unsubscribe, &response)
            .unwrap();
        assert!(
            inner
                .lock()
                .unwrap()
                .scopes
                .get(&scope.id)
                .unwrap()
                .subscription
                .is_none()
        );
    }

    #[tokio::test]
    async fn stream_delivery_waits_for_matching_ack_and_exceeds_old_lifetime_budget() {
        let inner = ready();
        let scope = inner.scope(1, "indexer").unwrap();
        let lease = register(&inner, &request(1, scope.id, "stream")).unwrap();
        let received = Arc::new(AtomicUsize::new(0));
        let count = received.clone();
        let channel = Channel::new(move |_| {
            count.fetch_add(1, Ordering::SeqCst);
            Ok(())
        });
        let chunk = STANDARD.encode(vec![0; super::super::policy::MAX_CHUNK]);
        lease.emit_data(&channel, chunk.clone()).await.unwrap();
        let next = lease.emit_data(&channel, chunk.clone());
        tokio::pin!(next);
        assert!(
            tokio::time::timeout(Duration::from_millis(10), &mut next)
                .await
                .is_err()
        );
        assert_eq!(received.load(Ordering::SeqCst), 1);
        assert!(inner.stream_ack(1, "stream", 2).is_err());
        inner.stream_ack(1, "stream", 1).unwrap();
        next.await.unwrap();
        inner.stream_ack(1, "stream", 2).unwrap();
        for sequence in 3..=144 {
            lease.emit_data(&channel, chunk.clone()).await.unwrap();
            inner.stream_ack(1, "stream", sequence).unwrap();
        }
        assert_eq!(received.load(Ordering::SeqCst), 144);
        lease.emit_data(&channel, chunk.clone()).await.unwrap();
        let blocked = lease.emit_data(&channel, chunk);
        inner.pause().unwrap();
        assert!(
            tokio::time::timeout(Duration::from_secs(1), blocked)
                .await
                .unwrap()
                .is_err()
        );
        assert!(inner.stream_ack(1, "stream", 145).is_err());
    }

    #[tokio::test]
    async fn scope_item_binding_rejects_a_second_script() {
        let inner = ready();
        let scope = inner.scope(1, "indexer").unwrap();
        let first = request(1, scope.id.clone(), "one");
        drop(register(&inner, &first).unwrap());
        let mut second = request(1, scope.id, "two");
        second.url = second.url.replace("scripts=aa", "scripts=bb");
        assert!(register(&inner, &second).is_err());
    }

    #[tokio::test]
    async fn adversarial_subscription_id_collision_preserves_first_binding() {
        let inner = ready();
        let mut scopes = Vec::new();
        let response = NativeResponse {
            generation: 1,
            status: 200,
            status_text: "OK".into(),
            headers: vec![],
            body_base64: STANDARD.encode(r#"{"subscriptionId":"same-server-id"}"#),
        };
        for (index, script) in ["aa", "bb"].iter().enumerate() {
            let scope = inner.scope(1, "indexer").unwrap();
            let mut request = request(1, scope.id.clone(), &format!("sub-{index}"));
            request.url = "https://mutinynet.arkade.sh/v1/indexer/script/subscribe".into();
            request.method = "POST".into();
            request.body_base64 = Some(STANDARD.encode(format!(r#"{{"scripts":["{script}"]}}"#)));
            drop(register(&inner, &request).unwrap());
            let result = inner.subscription_response(&request, &response);
            assert_eq!(result.is_ok(), index == 0);
            scopes.push(scope);
        }
        let session = inner.lock().unwrap();
        assert_eq!(
            session
                .subscriptions
                .get("same-server-id")
                .map(String::as_str),
            Some("scripts|aa")
        );
        assert_eq!(
            session
                .scopes
                .get(&scopes[0].id)
                .unwrap()
                .subscription
                .as_deref(),
            Some("same-server-id")
        );
        assert_eq!(
            session.scopes.get(&scopes[1].id).unwrap().subscription,
            None
        );
    }

    #[tokio::test]
    async fn failed_connect_rotates_only_its_scope_before_one_uncertain_post() {
        use bytes::Bytes;
        use http_body_util::Full;
        use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};

        let inner = ready();
        let scope = inner.scope(1, "indexer").unwrap();
        let unrelated = inner.scope(1, "indexer").unwrap();
        let lease = register(&inner, &request(1, scope.id.clone(), "recover")).unwrap();
        let other = register(&inner, &request(1, unrelated.id.clone(), "other")).unwrap();
        let original = lease.context.tor().unwrap().clone();
        let unrelated_client = other.context.tor().unwrap().clone();
        inner
            .lock()
            .unwrap()
            .scopes
            .get_mut(&scope.id)
            .unwrap()
            .subscription = Some("server-id".into());
        let (client, server) = tokio::io::duplex(4096);
        let mut client = Some(client);
        let mut attempts = Vec::new();
        let stream = lease
            .connect_with_recovery(|client_context| {
                attempts.push(client_context);
                std::future::ready(if attempts.len() == 1 {
                    Err(())
                } else {
                    Ok(client.take().unwrap())
                })
            })
            .await
            .unwrap();
        assert_eq!(attempts.len(), 2);
        assert!(Arc::ptr_eq(&attempts[0], &original));
        assert!(!Arc::ptr_eq(&attempts[1], &original));
        {
            let session = inner.lock().unwrap();
            let recovered = session.scopes.get(&scope.id).unwrap();
            assert!(Arc::ptr_eq(recovered.context.tor().unwrap(), &attempts[1]));
            assert_eq!(recovered.binding.as_deref(), Some("scripts|aa"));
            assert_eq!(recovered.subscription.as_deref(), Some("server-id"));
            assert!(Arc::ptr_eq(
                session
                    .scopes
                    .get(&unrelated.id)
                    .unwrap()
                    .context
                    .tor()
                    .unwrap(),
                &unrelated_client
            ));
        }
        other.check().unwrap();
        let peer = tokio::spawn(async move {
            let mut peer = BufReader::new(server);
            let mut headers = Vec::new();
            while !headers.ends_with(b"\r\n\r\n") {
                peer.read_until(b'\n', &mut headers).await.unwrap();
            }
            assert!(headers.starts_with(b"POST /spend HTTP/1.1"));
            let mut body = [0; 4];
            peer.read_exact(&mut body).await.unwrap();
            assert_eq!(&body, b"once");
        });
        let request = hyper::Request::builder()
            .method("POST")
            .uri("/spend")
            .header("host", "example.org")
            .body(Full::new(Bytes::from_static(b"once")))
            .unwrap();
        let result = super::super::wire::send_http(stream, request).await;
        assert!(matches!(result, Err(error) if error.contains("outcome may be unknown")));
        peer.await.unwrap();
        assert_eq!(attempts.len(), 2);
    }

    #[tokio::test]
    async fn two_failed_connections_exhaust_recovery_without_an_open_stream() {
        let inner = ready();
        let scope = inner.scope(1, "indexer").unwrap();
        let lease = register(&inner, &request(1, scope.id, "bounded")).unwrap();
        let mut attempts = 0;
        let result = lease
            .connect_with_recovery(|_| {
                attempts += 1;
                std::future::ready(Err::<(), _>(()))
            })
            .await;
        assert_eq!(attempts, 2);
        assert_eq!(result, Err("Tor connection failed".into()));
    }

    #[test]
    fn an_exhausted_tor_connect_names_the_kind_of_its_last_failure() {
        let kind = arti_client::ErrorKind::TorAccessFailed;
        assert_eq!(
            tor_failure("Tor connection failed".into(), Some(kind)),
            "Tor connection failed: error connecting to Tor"
        );
        assert_eq!(
            tor_failure("Tor connection failed".into(), None),
            "Tor connection failed"
        );
        assert_eq!(
            tor_failure("private request cancelled".into(), Some(kind)),
            "private request cancelled"
        );
    }

    #[tokio::test]
    async fn retired_or_closed_scope_cannot_recover_a_failed_connection() {
        for retire in ["pause", "scope", "cancel"] {
            let inner = ready();
            let scope = inner.scope(1, "indexer").unwrap();
            let lease = register(&inner, &request(1, scope.id.clone(), "retire")).unwrap();
            let mut attempts = 0;
            let result = lease
                .connect_with_recovery(|_| {
                    attempts += 1;
                    match retire {
                        "pause" => {
                            inner.pause().unwrap();
                        }
                        "scope" => {
                            inner.close_scope(1, &scope.id).unwrap();
                        }
                        _ => {
                            inner.cancel(1, "retire").unwrap();
                        }
                    }
                    std::future::ready(Err::<(), _>(()))
                })
                .await;
            assert!(result.is_err());
            assert_eq!(attempts, 1);
        }
    }

    #[tokio::test]
    async fn a_recovered_connection_arriving_after_pause_is_not_delivered() {
        let inner = ready();
        let scope = inner.scope(1, "indexer").unwrap();
        let lease = register(&inner, &request(1, scope.id, "late-connect")).unwrap();
        let mut attempts = 0;
        let result = lease
            .connect_with_recovery(|_| {
                attempts += 1;
                let result = if attempts == 1 {
                    Err(())
                } else {
                    inner.pause().unwrap();
                    Ok(())
                };
                std::future::ready(result)
            })
            .await;
        assert!(result.is_err());
        assert_eq!(attempts, 2);
    }

    #[tokio::test]
    async fn an_older_failed_lease_uses_the_current_replacement_without_overwriting_it() {
        let inner = ready();
        let scope = inner.scope(1, "indexer").unwrap();
        let first = register(&inner, &request(1, scope.id.clone(), "first-recovery")).unwrap();
        let older = register(&inner, &request(1, scope.id.clone(), "older-lease")).unwrap();
        let mut attempts = 0;
        first
            .connect_with_recovery(|_| {
                attempts += 1;
                std::future::ready(if attempts == 1 { Err(()) } else { Ok(()) })
            })
            .await
            .unwrap();
        let replacement = inner
            .lock()
            .unwrap()
            .scopes
            .get(&scope.id)
            .unwrap()
            .context
            .tor()
            .unwrap()
            .clone();
        let mut contexts = Vec::new();
        older
            .connect_with_recovery(|client| {
                contexts.push(client);
                std::future::ready(if contexts.len() == 1 { Err(()) } else { Ok(()) })
            })
            .await
            .unwrap();
        assert!(Arc::ptr_eq(&contexts[1], &replacement));
        assert!(Arc::ptr_eq(
            inner
                .lock()
                .unwrap()
                .scopes
                .get(&scope.id)
                .unwrap()
                .context
                .tor()
                .unwrap(),
            &replacement
        ));
    }

    #[tokio::test]
    async fn ordinary_background_keeps_the_ready_owner_and_its_existing_leases() {
        let inner = ready();
        let client = inner.lock().unwrap().client.clone().unwrap();
        let scope = inner.scope(1, "indexer").unwrap();
        let lease = register(&inner, &request(1, scope.id.clone(), "background")).unwrap();
        let background = inner.suspend(true).unwrap();
        assert_eq!(background.phase, "ready");
        assert_eq!(background.generation, 1);
        assert!(!background.foreground);
        assert!(!lease.cancel.is_cancelled());
        lease.check().unwrap();
        assert!(inner.lock().unwrap().warm.is_none());
        assert!(inner.start(NativeMode::Tor, false).await.is_err());
        inner.finish_update(1, || Ok(())).unwrap();
        assert!(Arc::ptr_eq(&client, inner.lock().unwrap().client.as_ref().unwrap()));
        inner.resumed().unwrap();
        assert_eq!(inner.status().unwrap().generation, 1);
        lease.check().unwrap();
        inner.pause().unwrap();
        assert!(lease.check().is_err());
        assert!(inner.finish_update(1, || Ok(())).is_err());
    }

    #[tokio::test]
    async fn warm_suspend_retires_every_old_capability_without_extending_the_deadline() {
        let inner = ready();
        let client = inner.lock().unwrap().client.clone().unwrap();
        let scope = inner.scope(1, "indexer").unwrap();
        let lease = register(&inner, &request(1, scope.id, "old")).unwrap();
        inner.suspend(true).unwrap();
        let paused = inner.suspend(false).unwrap();
        let first = inner.lock().unwrap().warm.clone().unwrap();
        assert_eq!(paused.phase, "paused");
        assert!(!paused.foreground);
        assert_eq!(paused.warm_from_generation, Some(1));
        assert!(lease.cancel.is_cancelled());
        assert!(lease.check().is_err());
        assert!(inner.lock().unwrap().scopes.is_empty());
        inner.suspend(false).unwrap();
        let session = inner.lock().unwrap();
        let second = session.warm.as_ref().unwrap();
        assert_eq!(first.id, second.id);
        assert_eq!(first.deadline, second.deadline);
        assert!(Arc::ptr_eq(&client, session.client.as_ref().unwrap()));
    }

    #[tokio::test]
    async fn native_resume_only_reports_visibility_and_cannot_start_an_inactive_activity() {
        let inner = ready();
        inner.suspend(true).unwrap();
        inner.suspend(false).unwrap();
        let paused = inner.status().unwrap();
        assert!(inner.start(NativeMode::Tor, false).await.is_err());
        let resumed = inner.resumed().unwrap();
        assert!(resumed.foreground);
        assert_eq!(resumed.phase, "paused");
        assert_eq!(resumed.generation, paused.generation);
        assert!(inner.scope(resumed.generation, "indexer").is_err());
    }

    // Continuity here cannot come from a warm pause: direct mode holds no Tor client to keep.
    #[tokio::test]
    async fn a_direct_app_switch_keeps_its_ready_generation_scopes_and_leases() {
        let inner = startup_inner();
        let started = inner.start(NativeMode::Direct, false).await.unwrap();
        let scope = inner.scope(started.generation, "indexer").unwrap();
        let across = request(started.generation, scope.id.clone(), "across");
        let lease = register(&inner, &across).unwrap();
        let suspended = inner.suspend(true).unwrap();
        assert_eq!(suspended.phase, "ready");
        assert_eq!(suspended.generation, started.generation);
        assert!(!suspended.foreground);
        assert!(suspended.warm_from_generation.is_none());
        assert!(inner.lock().unwrap().client.is_none());
        assert_eq!(inner.lock().unwrap().scopes.len(), 1);
        assert!(!lease.cancel.is_cancelled());
        assert!(lease.check().is_ok());
        let resumed = inner.resumed().unwrap();
        assert_eq!(resumed.phase, "ready");
        assert_eq!(resumed.generation, started.generation);
        assert!(resumed.foreground);
        assert!(register(&inner, &request(resumed.generation, scope.id, "after")).is_ok());
    }

    #[tokio::test]
    async fn warm_resume_still_drains_then_bootstraps_a_fresh_owner() {
        let inner = ready();
        let scope = inner.scope(1, "indexer").unwrap();
        let old_request = request(1, scope.id, "proof-finished-late");
        let old = register(&inner, &old_request).unwrap();
        inner.suspend(true).unwrap();
        inner.suspend(false).unwrap();
        inner.resumed().unwrap();
        let PreparedStart::Pending {
            waiter,
            work: Some(work),
        } = inner
            .prepare_start(NativeMode::Tor, DRAIN_TIMEOUT, false, false)
            .unwrap()
        else {
            panic!("fresh start required");
        };
        let calls = Arc::new(AtomicUsize::new(0));
        let count = calls.clone();
        let mut running = Box::pin(work.run_with_bootstrap(move |_, _, _, existing| {
            assert!(existing.is_some());
            count.fetch_add(1, Ordering::SeqCst);
            std::future::ready(Ok(()))
        }));
        assert!(
            tokio::time::timeout(Duration::from_millis(10), &mut running)
                .await
                .is_err()
        );
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        drop(old);
        running.await;
        let status = waiter.wait(&inner).await.unwrap();
        assert_eq!(status.phase, "ready");
        assert!(status.generation > 1);
        assert_eq!(status.warm_from_generation, Some(1));
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert!(register(&inner, &old_request).is_err());
    }

    #[tokio::test]
    async fn delayed_warm_expiry_cannot_dormant_a_resumed_or_newly_paused_client() {
        let inner = ready();
        inner.suspend(false).unwrap();
        let first = inner.lock().unwrap().warm.clone().unwrap();
        let PreparedStart::Pending {
            waiter,
            work: Some(work),
        } = inner
            .prepare_start(NativeMode::Tor, DRAIN_TIMEOUT, false, false)
            .unwrap()
        else {
            panic!("fresh start required");
        };
        work.run_with_bootstrap(|_, _, _, _| std::future::ready(Ok(())))
            .await;
        waiter.wait(&inner).await.unwrap();
        inner.expire_warm(first.id, first.deadline);
        assert_eq!(inner.status().unwrap().phase, "ready");
        inner.suspend(false).unwrap();
        let second = inner.lock().unwrap().warm.clone().unwrap();
        inner.expire_warm(first.id, second.deadline);
        assert_eq!(inner.lock().unwrap().warm.as_ref().unwrap().id, second.id);
        inner.expire_warm(second.id, second.deadline);
        assert!(inner.lock().unwrap().warm.is_none());
        assert_eq!(inner.status().unwrap().warm_from_generation, None);
    }

    #[tokio::test]
    async fn hard_pause_and_interrupted_startup_cannot_retain_warmth() {
        let inner = ready();
        inner.suspend(false).unwrap();
        inner.pause().unwrap();
        assert!(inner.lock().unwrap().warm.is_none());
        assert_eq!(inner.status().unwrap().warm_from_generation, None);
        let PreparedStart::Pending {
            work: Some(work), ..
        } = inner
            .prepare_start(NativeMode::Tor, DRAIN_TIMEOUT, false, false)
            .unwrap()
        else {
            panic!("fresh start required");
        };
        inner.suspend(true).unwrap();
        work.run_with_bootstrap(|_, _, _, _| std::future::ready(Ok(())))
            .await;
        assert_eq!(inner.status().unwrap().phase, "paused");
        assert!(inner.lock().unwrap().warm.is_none());
    }
    #[tokio::test]
    async fn warm_pause_can_schedule_warm_expiry_from_an_unentered_ui_thread() {
        let inner = ready();
        inner.suspend(true).unwrap();
        let status = std::thread::spawn(move || inner.suspend(false))
            .join()
            .unwrap()
            .unwrap();
        assert_eq!(status.phase, "paused");
        assert!(!status.foreground);
        assert_eq!(status.warm_from_generation, Some(1));
    }
}
