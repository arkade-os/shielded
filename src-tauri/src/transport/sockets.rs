//! Arti's TCP layer, so the host can end the relay sockets at once. After sleep, an app switch or
//! a change of network the sockets under Arti are dead and nobody closes them, so new requests wait
//! on them until Arti's own minute is over.
use super::diagnostics::Diagnostics;
use futures_util::io::{AsyncRead, AsyncWrite};
use std::{
    future::Future,
    io,
    net::SocketAddr,
    pin::Pin,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU32, Ordering},
    },
    task::{Context, Poll},
    time::{Duration, Instant, SystemTime},
};
use tokio::sync::watch;
use tor_rtcompat::{
    CompoundRuntime, NetStreamListener, NetStreamProvider, PreferredRuntime, RuntimeSubstExt,
    StreamOps,
};

type Real = <PreferredRuntime as NetStreamProvider<SocketAddr>>::Stream;
type Ending = Pin<Box<dyn Future<Output = ()> + Send>>;
pub(super) type SocketRuntime = CompoundRuntime<
    PreferredRuntime,
    PreferredRuntime,
    PreferredRuntime,
    SocketProvider,
    PreferredRuntime,
    PreferredRuntime,
    PreferredRuntime,
>;

/// When bytes last arrived on a socket.
type Heard = Arc<Mutex<Option<Instant>>>;

/// When the dials that are failing began to fail, on the clock a sleeping device cannot stop.
pub(super) type Failing = Arc<Mutex<Option<SystemTime>>>;

fn failed(failures: &AtomicU32, since: &Failing) {
    failures.fetch_add(1, Ordering::Relaxed);
    if let Ok(mut at) = since.lock() {
        at.get_or_insert(SystemTime::now());
    }
}

/// A socket that brought bytes this short a time before a cut has as long again to bring more. A
/// phone that wakes can find bytes from before its sleep, so a dead socket may live this much longer.
const HEARD: Duration = Duration::from_millis(1_500);

pub(super) struct Sockets(watch::Sender<u64>);

impl Sockets {
    pub(super) fn new() -> Arc<Self> {
        Arc::new(Self(watch::channel(0).0))
    }

    /// Every silent socket Arti holds ends with an error, and a dial that started before this one
    /// returned is born ended, so no request waits on a dead socket from before the cut. One that
    /// still brings bytes keeps what runs on it, such as a download.
    pub(super) fn cut(&self) {
        self.0.send_modify(|epoch| *epoch += 1);
    }

    #[cfg(test)]
    pub(super) fn cuts(&self) -> u64 {
        *self.0.borrow()
    }
}

pub(super) fn runtime(
    sockets: Arc<Sockets>,
    log: Arc<Diagnostics>,
    answered: Arc<AtomicBool>,
    failures: Arc<AtomicU32>,
    failing: Failing,
) -> Result<SocketRuntime, String> {
    let real = PreferredRuntime::current().map_err(|_| "Tor runtime unavailable")?;
    let provider = SocketProvider {
        real: real.clone(),
        sockets,
        log,
        answered,
        failures,
        failing,
    };
    Ok(real.with_tcp_provider(provider))
}

#[derive(Clone)]
pub(super) struct SocketProvider {
    real: PreferredRuntime,
    sockets: Arc<Sockets>,
    log: Arc<Diagnostics>,
    /// Set once a relay answered this client.
    answered: Arc<AtomicBool>,
    /// Dials that failed or were given up since the last one that opened. A device with no network
    /// fails every one of them, which is how the host tells an outage from one busy relay.
    failures: Arc<AtomicU32>,
    failing: Failing,
}

pub(super) struct Socket {
    inner: Real,
    ending: Mutex<Ending>,
    ended: bool,
    heard: Heard,
}

impl Socket {
    fn ended(&mut self, context: &mut Context<'_>) -> bool {
        if !self.ended
            && self
                .ending
                .get_mut()
                .is_ok_and(|ending| ending.as_mut().poll(context).is_ready())
        {
            self.ended = true;
        }
        self.ended
    }
}

fn cut() -> io::Error {
    io::ErrorKind::ConnectionReset.into()
}

/// A dial Arti gives up on is dropped, not returned, and a dial that hangs is the one a tester
/// most needs to see; without this the log holds nothing of it at all.
struct Dialling<'log> {
    log: &'log Diagnostics,
    failures: &'log AtomicU32,
    failing: &'log Failing,
    at: Instant,
    returned: bool,
}

impl Drop for Dialling<'_> {
    fn drop(&mut self) {
        if !self.returned {
            failed(self.failures, self.failing);
            self.log.relay(self.at.elapsed(), "cancelled");
        }
    }
}

impl AsyncRead for Socket {
    fn poll_read(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
        buffer: &mut [u8],
    ) -> Poll<io::Result<usize>> {
        if self.ended(context) {
            return Poll::Ready(Err(cut()));
        }
        let read = Pin::new(&mut self.inner).poll_read(context, buffer);
        if let (Poll::Ready(Ok(1..)), Ok(mut heard)) = (&read, self.heard.lock()) {
            *heard = Some(Instant::now());
        }
        read
    }
}

impl AsyncWrite for Socket {
    fn poll_write(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
        buffer: &[u8],
    ) -> Poll<io::Result<usize>> {
        if self.ended(context) {
            return Poll::Ready(Err(cut()));
        }
        Pin::new(&mut self.inner).poll_write(context, buffer)
    }

    fn poll_flush(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<io::Result<()>> {
        if self.ended(context) {
            return Poll::Ready(Err(cut()));
        }
        Pin::new(&mut self.inner).poll_flush(context)
    }

    fn poll_close(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<io::Result<()>> {
        if self.ended(context) {
            return Poll::Ready(Ok(()));
        }
        Pin::new(&mut self.inner).poll_close(context)
    }
}

impl StreamOps for Socket {
    fn set_tcp_notsent_lowat(&self, notsent_lowat: u32) -> io::Result<()> {
        self.inner.set_tcp_notsent_lowat(notsent_lowat)
    }

    fn new_handle(&self) -> Box<dyn StreamOps + Send + Unpin> {
        self.inner.new_handle()
    }
}

pub(super) struct NoListener;

impl NetStreamListener<SocketAddr> for NoListener {
    type Stream = Socket;
    type Incoming = futures_util::stream::Pending<io::Result<(Socket, SocketAddr)>>;

    fn incoming(self) -> Self::Incoming {
        futures_util::stream::pending()
    }

    fn local_addr(&self) -> io::Result<SocketAddr> {
        Err(io::ErrorKind::Unsupported.into())
    }
}

impl NetStreamProvider<SocketAddr> for SocketProvider {
    type Stream = Socket;
    type Listener = NoListener;
    type ConnectOptions = <PreferredRuntime as NetStreamProvider<SocketAddr>>::ConnectOptions;
    type ListenOptions = <PreferredRuntime as NetStreamProvider<SocketAddr>>::ListenOptions;

    fn connect<'provider, 'address, 'options, 'result>(
        &'provider self,
        address: &'address SocketAddr,
        options: &'options Self::ConnectOptions,
    ) -> Pin<Box<dyn Future<Output = io::Result<Socket>> + Send + 'result>>
    where
        'provider: 'result,
        'address: 'result,
        'options: 'result,
        Self: 'result,
    {
        Box::pin(async move {
            let mut epoch = self.sockets.0.subscribe();
            let mut opened = *epoch.borrow();
            let mut dialling = Dialling {
                log: &self.log,
                failures: &self.failures,
                failing: &self.failing,
                at: Instant::now(),
                returned: false,
            };
            let inner = NetStreamProvider::<SocketAddr>::connect(&self.real, address, options).await;
            dialling.returned = true;
            if inner.is_ok() {
                self.failures.store(0, Ordering::Relaxed);
                if let Ok(mut at) = self.failing.lock() {
                    *at = None;
                }
            } else {
                failed(&self.failures, &self.failing);
            }
            self.log.relay(
                dialling.at.elapsed(),
                if inner.is_ok() { "open" } else { "failed" },
            );
            let inner = inner?;
            self.answered.store(true, Ordering::Relaxed);
            let heard = Heard::default();
            Ok(Socket {
                inner,
                ended: false,
                heard: heard.clone(),
                ending: Mutex::new(Box::pin(async move {
                    let last = || heard.lock().ok().and_then(|at| *at);
                    // Also over when nobody is left to make a cut.
                    while epoch.wait_for(|now| *now != opened).await.is_ok() {
                        opened = *epoch.borrow();
                        let before = last();
                        if before.is_none_or(|at| at.elapsed() > HEARD) {
                            return;
                        }
                        tokio::time::sleep(HEARD).await;
                        if last() == before {
                            return;
                        }
                    }
                })),
            })
        })
    }

    fn listen<'provider, 'address, 'options, 'result>(
        &'provider self,
        _address: &'address SocketAddr,
        _options: &'options Self::ListenOptions,
    ) -> Pin<Box<dyn Future<Output = io::Result<NoListener>> + Send + 'result>>
    where
        'provider: 'result,
        'address: 'result,
        'options: 'result,
        Self: 'result,
    {
        Box::pin(async { Err(io::ErrorKind::Unsupported.into()) })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::io::AsyncReadExt;

    fn provider(sockets: &Arc<Sockets>, log: &Arc<Diagnostics>) -> SocketProvider {
        counting(sockets, log, Arc::default(), Arc::default())
    }

    fn counting(
        sockets: &Arc<Sockets>,
        log: &Arc<Diagnostics>,
        failures: Arc<AtomicU32>,
        failing: Failing,
    ) -> SocketProvider {
        SocketProvider {
            real: PreferredRuntime::current().unwrap(),
            sockets: sockets.clone(),
            log: log.clone(),
            answered: Arc::default(),
            failures,
            failing,
        }
    }

    #[tokio::test]
    async fn a_cut_ends_a_socket_that_was_waiting_to_read() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let accepting = tokio::spawn(async move { listener.accept().await.unwrap().0 });
        let (sockets, log) = (Sockets::new(), Diagnostics::new(None));
        let options = tor_rtcompat::TcpConnectOptions::default();
        let mut socket = NetStreamProvider::<SocketAddr>::connect(
            &provider(&sockets, &log),
            &address,
            &options,
        )
        .await
        .unwrap();
        let held = accepting.await.unwrap();
        let mut buffer = [0u8; 1];
        let mut reading = Box::pin(socket.read(&mut buffer));
        assert!(futures_util::poll!(reading.as_mut()).is_pending());
        sockets.cut();
        let ended = tokio::time::timeout(std::time::Duration::from_secs(5), reading)
            .await
            .expect("the cut leaves the read waiting");
        assert_eq!(ended.unwrap_err().kind(), io::ErrorKind::ConnectionReset);
        assert!(!log.report("ready", "tor", 1).contains("relay cancelled"));
        drop(held);
    }

    /// Someone who comes back to a running download finds it running: its socket brings bytes.
    #[tokio::test]
    async fn a_cut_spares_a_socket_that_still_brings_bytes_until_it_falls_silent() {
        use tokio::io::AsyncWriteExt;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let accepting = tokio::spawn(async move { listener.accept().await.unwrap().0 });
        let (sockets, log) = (Sockets::new(), Diagnostics::new(None));
        let options = tor_rtcompat::TcpConnectOptions::default();
        let mut socket = NetStreamProvider::<SocketAddr>::connect(
            &provider(&sockets, &log),
            &address,
            &options,
        )
        .await
        .unwrap();
        let mut relay = accepting.await.unwrap();
        let mut buffer = [0u8; 1];
        relay.write_all(b"1").await.unwrap();
        socket.read_exact(&mut buffer).await.unwrap();
        sockets.cut();
        relay.write_all(b"2").await.unwrap();
        socket.read_exact(&mut buffer).await.expect("the socket was alive");
        let quiet = std::time::Duration::from_secs(2);
        assert!(
            tokio::time::timeout(quiet, socket.read(&mut buffer)).await.is_err(),
            "a cut it outlived ends it no more"
        );
        relay.write_all(b"3").await.unwrap();
        socket.read_exact(&mut buffer).await.unwrap();
        sockets.cut();
        let ended = tokio::time::timeout(quiet * 3, socket.read(&mut buffer))
            .await
            .expect("a socket that fell silent ends");
        assert_eq!(ended.unwrap_err().kind(), io::ErrorKind::ConnectionReset);
        drop(relay);
    }

    /// A dial still in flight when the sockets end belongs to the network that has gone, so the
    /// socket it hands back must not carry a request.
    #[tokio::test]
    async fn a_socket_dialled_before_a_cut_comes_back_ended() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let accepting = tokio::spawn(async move { listener.accept().await.unwrap().0 });
        let (sockets, log) = (Sockets::new(), Diagnostics::new(None));
        let options = tor_rtcompat::TcpConnectOptions::default();
        let dialler = provider(&sockets, &log);
        let mut dialling = Box::pin(NetStreamProvider::<SocketAddr>::connect(
            &dialler, &address, &options,
        ));
        let first = futures_util::poll!(dialling.as_mut());
        sockets.cut();
        let mut socket = match first {
            Poll::Ready(socket) => socket.unwrap(),
            Poll::Pending => dialling.await.unwrap(),
        };
        let held = accepting.await.unwrap();
        let mut buffer = [0u8; 1];
        let ended = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            socket.read(&mut buffer),
        )
        .await
        .expect("a socket dialled before the cut answers at once");
        assert_eq!(ended.unwrap_err().kind(), io::ErrorKind::ConnectionReset);
        drop(held);
    }

    #[test]
    fn a_dial_that_never_returned_is_logged_when_it_is_dropped() {
        let log = Diagnostics::new(None);
        let (failures, failing) = (AtomicU32::new(0), Failing::default());
        drop(Dialling {
            log: &log,
            failures: &failures,
            failing: &failing,
            at: Instant::now(),
            returned: false,
        });
        assert!(log.report("bootstrapping", "tor", 1).contains("relay cancelled"));
        assert_eq!(failures.load(Ordering::Relaxed), 1);
        assert!(failing.lock().unwrap().is_some(), "a dial given up begins the failing");
    }

    /// The count the host reads to tell a network that is gone from one relay that is busy.
    #[tokio::test]
    async fn failed_dials_are_counted_until_one_opens() {
        let (sockets, log) = (Sockets::new(), Diagnostics::new(None));
        let (failures, failing) = (Arc::new(AtomicU32::new(0)), Failing::default());
        let dialler = counting(&sockets, &log, failures.clone(), failing.clone());
        let options = tor_rtcompat::TcpConnectOptions::default();
        let refused = {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            listener.local_addr().unwrap()
        };
        for expected in 1..=3 {
            assert!(
                NetStreamProvider::<SocketAddr>::connect(&dialler, &refused, &options)
                    .await
                    .is_err()
            );
            assert_eq!(failures.load(Ordering::Relaxed), expected);
            assert!(failing.lock().unwrap().is_some());
        }
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let accepting = tokio::spawn(async move { listener.accept().await.unwrap().0 });
        NetStreamProvider::<SocketAddr>::connect(&dialler, &address, &options)
            .await
            .unwrap();
        assert_eq!(failures.load(Ordering::Relaxed), 0);
        assert!(failing.lock().unwrap().is_none(), "one dial that opens ends the failing");
        drop(accepting.await.unwrap());
    }
}
