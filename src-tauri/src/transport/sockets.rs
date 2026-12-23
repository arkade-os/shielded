//! Arti's TCP layer, so the host can end every relay socket at once. After sleep, an app switch or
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
        atomic::{AtomicBool, Ordering},
    },
    task::{Context, Poll},
    time::Instant,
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

pub(super) struct Sockets(watch::Sender<u64>);

impl Sockets {
    pub(super) fn new() -> Arc<Self> {
        Arc::new(Self(watch::channel(0).0))
    }

    /// Every socket Arti holds ends with an error, and a dial that started before this one
    /// returned is born ended, so no request waits on a socket from before the cut.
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
) -> Result<SocketRuntime, String> {
    let real = PreferredRuntime::current().map_err(|_| "Tor runtime unavailable")?;
    let provider = SocketProvider {
        real: real.clone(),
        sockets,
        log,
        answered,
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
}

pub(super) struct Socket {
    inner: Real,
    ending: Mutex<Ending>,
    ended: bool,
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
    at: Instant,
    returned: bool,
}

impl Drop for Dialling<'_> {
    fn drop(&mut self) {
        if !self.returned {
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
        Pin::new(&mut self.inner).poll_read(context, buffer)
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
            let opened = *epoch.borrow();
            let mut dialling = Dialling {
                log: &self.log,
                at: Instant::now(),
                returned: false,
            };
            let inner = NetStreamProvider::<SocketAddr>::connect(&self.real, address, options).await;
            dialling.returned = true;
            self.log.relay(
                dialling.at.elapsed(),
                if inner.is_ok() { "open" } else { "failed" },
            );
            let inner = inner?;
            self.answered.store(true, Ordering::Relaxed);
            Ok(Socket {
                inner,
                ended: false,
                ending: Mutex::new(Box::pin(async move {
                    loop {
                        if *epoch.borrow() != opened {
                            return;
                        }
                        if epoch.changed().await.is_err() {
                            std::future::pending::<()>().await;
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
        SocketProvider {
            real: PreferredRuntime::current().unwrap(),
            sockets: sockets.clone(),
            log: log.clone(),
            answered: Arc::default(),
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
        drop(Dialling {
            log: &log,
            at: Instant::now(),
            returned: false,
        });
        assert!(log.report("bootstrapping", "tor", 1).contains("relay cancelled"));
    }
}
