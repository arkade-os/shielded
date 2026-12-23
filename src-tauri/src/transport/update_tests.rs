use super::{
    NativeMode, NativeRequest, PrivacyTransport, UpdateDownload,
    policy::{check_request, http_request},
    routes::POOL,
    session::{Inner, Lease},
    update::{initial_url, package_limit, redirect_url},
    wire::{download_with, send_http},
};
use arti_client::{BootstrapBehavior, TorClient, config::TorClientConfigBuilder};
use sha2::{Digest, Sha256};
use std::{
    collections::VecDeque,
    future::Future,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader, DuplexStream},
    sync::oneshot,
    task::JoinHandle,
};
use url::Url;

const ASSET: &str = "https://github.com/arkade-os/shielded/releases/download/native-mutinynet-c4f30bb1be18-run98-attempt1/shielded-mutinynet-android-arm64-c4f30bb1be18-run98-attempt1.apk";
const MIRROR: &str = "https://shielded.mutinynet.arkade.sh/downloads/native/native-mutinynet-c4f30bb1be18-run98-attempt1/shielded-mutinynet-android-arm64-c4f30bb1be18-run98-attempt1.apk";
const CDN: &str = "https://release-assets.githubusercontent.com/github-production-release-asset/1398591288/e2d7640e-e4f8-4c70-ada3-e77e51cedb3b?sig=private-server-token";
const OK: &[u8] = b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok";

fn asset(body: &[u8]) -> UpdateDownload {
    UpdateDownload {
        url: ASSET.into(),
        bytes: body.len() as u64,
        sha256: Sha256::digest(body)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect(),
    }
}

fn github() -> Vec<Url> {
    vec![initial_url(ASSET).unwrap()]
}

fn sources() -> Vec<Url> {
    asset(b"ok").sources().unwrap()
}

fn served(bytes: &[u8]) -> Vec<u8> {
    let mut response =
        format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n", bytes.len()).into_bytes();
    response.extend_from_slice(bytes);
    response
}

struct Staging(PathBuf);
impl Staging {
    async fn create(&self) -> tokio::fs::File {
        tokio::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&self.0)
            .await
            .unwrap()
    }
    fn new() -> Self {
        Self(std::env::temp_dir().join(format!(
            "shielded-update-test-{}.part",
            uuid::Uuid::new_v4()
        )))
    }
}
impl Drop for Staging {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

async fn bounded<T>(work: impl Future<Output = T>) -> T {
    tokio::time::timeout(Duration::from_secs(3), work)
        .await
        .expect("Update test stalled")
}

fn ready() -> Arc<Inner> {
    let inner = Arc::new(Inner::new(
        std::env::temp_dir().join(format!("shielded-update-tor-{}", uuid::Uuid::new_v4())),
    ));
    let config = TorClientConfigBuilder::from_directories(
        inner.data_dir.join("state"),
        inner.data_dir.join("cache"),
    )
    .build()
    .unwrap();
    let client = TorClient::with_runtime(
        super::sockets::runtime(
            inner.sockets.clone(),
            inner.log.clone(),
            Arc::default(),
            Arc::default(),
            Arc::default(),
        )
        .unwrap(),
    )
        .config(config)
        .bootstrap_behavior(BootstrapBehavior::Manual)
        .create_unbootstrapped()
        .unwrap();
    {
        let mut session = inner.lock().unwrap();
        session.phase = "ready";
        session.generation = 1;
        session.client = Some(client);
    }
    inner
}

fn register(inner: &Arc<Inner>, id: &str) -> Lease {
    let scope = inner.scope(1, "update").unwrap();
    let request = NativeRequest {
        generation: 1,
        request_id: id.into(),
        scope: scope.id,
        url: ASSET.into(),
        method: "GET".into(),
        headers: Vec::new(),
        body_base64: None,
    };
    let checked = check_request(&request, false).unwrap();
    inner.register(&request, &checked, None).unwrap()
}

async fn headers(peer: &mut BufReader<DuplexStream>) -> Vec<u8> {
    let mut request = Vec::new();
    loop {
        assert_ne!(peer.read_until(b'\n', &mut request).await.unwrap(), 0);
        if request.ends_with(b"\r\n\r\n") {
            return request;
        }
    }
}

fn serve(response: Vec<u8>) -> (DuplexStream, JoinHandle<Vec<u8>>) {
    let (client, server) = tokio::io::duplex(8192);
    let task = tokio::spawn(async move {
        let mut peer = BufReader::new(server);
        let request = headers(&mut peer).await;
        let _ = peer.get_mut().write_all(&response).await;
        let _ = peer.get_mut().shutdown().await;
        assert_eq!(bounded(peer.read(&mut [0])).await.unwrap(), 0);
        request
    });
    (client, task)
}

#[test]
fn package_metadata_is_bounded_and_pinned_to_our_release_repository() {
    assert!(asset(b"ok").validate().is_ok());
    for value in [0, 128 * 1024 * 1024 + 1, u64::MAX] {
        let mut next = asset(b"ok");
        next.bytes = value;
        assert!(next.validate().is_err());
    }
    for value in ["x".repeat(64), "a".repeat(63), "A".repeat(64)] {
        let mut next = asset(b"ok");
        next.sha256 = value;
        assert!(next.validate().is_err());
    }
    for value in [
        ASSET.replace("https:", "http:"),
        ASSET.replace("github.com/", "github.com.evil.example/"),
        ASSET.replace("arkade-os/shielded/", "someone/shielded/"),
        ASSET.replace("native-mutinynet-", "mainnet-"),
        ASSET.replace(".apk", ".exe"),
        ASSET.replace("github.com/", "github.com:8443/"),
        ASSET.replace("github.com/", "user:password@github.com/"),
        ASSET.replace(".apk", "%2eapk"),
        format!("{ASSET}?token=renderer"),
        format!("{ASSET}#fragment"),
        CDN.into(),
        MIRROR.into(),
    ] {
        assert!(initial_url(&value).is_err(), "{value}");
    }
}

#[test]
fn desktop_installers_are_pinned_by_name_with_a_size_cap_per_format() {
    let release = "native-mutinynet-7a90ca067003-run44073476179-attempt1";
    for (platform, name, bytes, cap) in [
        ("windows-x86_64", "Shielded_0.1.0_x64-setup.exe", 226_613_350, 512),
        ("linux-x86_64", "Shielded_0.1.0_amd64.AppImage", 92_879_352, 256),
        ("macos-universal", "Shielded.app.zip", 25_331_770, 256),
    ] {
        let file = format!(
            "shielded-mutinynet-{platform}-7a90ca067003-run44073476179-attempt1-mutinynet-release-{name}"
        );
        let mut package = UpdateDownload {
            url: format!("https://github.com/arkade-os/shielded/releases/download/{release}/{file}"),
            bytes,
            sha256: "a".repeat(64),
        };
        assert_eq!(package.file().unwrap(), file);
        assert_eq!(
            package.mirror().unwrap().as_str(),
            format!("https://{POOL}/downloads/native/{release}/{file}")
        );
        assert_eq!(package_limit(&file), Some(cap * 1024 * 1024));
        package.bytes = cap * 1024 * 1024 + 1;
        assert!(package.validate().is_err(), "{file}");
    }
    for file in [
        "shielded-mutinynet-windows-x86_64-7a90ca067003-mutinynet-release-Shielded_0.1.0_x64.msi",
        "shielded-mutinynet-windows-x86_64-7a90ca067003-mutinynet-release-Shielded.exe",
        "shielded-mutinynet-linux-x86_64-7a90ca067003-mutinynet-release-Shielded_0.1.0_amd64.deb",
        "shielded-mutinynet-macos-universal-7a90ca067003-mutinynet-release-Shielded_0.1.0_universal.dmg",
        "shielded-mutinynet-ios-7a90ca067003-mutinynet-release-Shielded-simulator.app.zip",
        "shielded-mutinynet-linux-x86_64-7a90ca067003-mutinynet-release-Shielded-setup.exe",
        "shielded-mutinynet-windows-x86_64-setup.exe",
    ] {
        assert_eq!(package_limit(file), None, "{file}");
    }
}

#[test]
fn the_host_mirror_is_derived_from_the_pinned_release_and_accepted_for_nothing_else() {
    let package = asset(b"ok");
    assert_eq!(package.mirror().unwrap().as_str(), MIRROR);
    assert_eq!(
        package.sources().unwrap(),
        vec![Url::parse(MIRROR).unwrap(), Url::parse(ASSET).unwrap()]
    );
    for value in [MIRROR, ASSET] {
        assert!(
            package.start(&Url::parse(value).unwrap()).is_ok(),
            "{value}"
        );
    }
    for value in [
        MIRROR.replace("native-mutinynet-", "native-mutinynet-other-"),
        MIRROR.replace(
            "shielded-mutinynet-android-arm64-",
            "shielded-mutinynet-android-arm64-other-",
        ),
        MIRROR.replace("/downloads/native/", "/downloads/"),
        MIRROR.replace("/downloads/native/", "/api/native/"),
        format!("{MIRROR}?token=renderer"),
        MIRROR.replace("shielded.mutinynet.arkade.sh", "mutinynet.arkade.sh"),
        MIRROR.replace(
            "shielded.mutinynet.arkade.sh",
            "shielded.mutinynet.arkade.sh.evil.example",
        ),
        MIRROR.replace("https:", "http:"),
        CDN.into(),
    ] {
        assert!(
            package.start(&Url::parse(&value).unwrap()).is_err(),
            "{value}"
        );
    }
}

#[test]
fn only_native_github_redirects_to_our_asset_repository_are_allowed() {
    assert!(redirect_url(CDN).is_ok());
    // The host mirror answers 302 to the pinned release when it holds no copy yet.
    assert!(redirect_url(ASSET).is_ok());
    for value in [
        CDN.replace("https:", "http:"),
        CDN.replace("1398591288", "12345"),
        CDN.replace("release-assets.githubusercontent.com", "github.com"),
        CDN.replace(
            "release-assets.githubusercontent.com",
            "release-assets.githubusercontent.com.evil.example",
        ),
        CDN.replace("e2d7640e-e4f8-4c70-ada3-e77e51cedb3b", "../../another"),
        CDN.replace("/github-production-release-asset/", "/other/"),
        CDN.replace(".com/", ".com:8443/"),
        CDN.replace(".com/", ".com./"),
        format!("{CDN}#fragment"),
        MIRROR.into(),
        format!("{ASSET}?token=renderer"),
    ] {
        assert!(redirect_url(&value).is_err(), "{value}");
    }
}

#[tokio::test]
async fn direct_mode_can_check_download_and_publish_updates_until_revoked() {
    let inner = Arc::new(Inner::new(PathBuf::from("shielded-update-direct-unused")));
    let generation = inner.start(NativeMode::Direct, false).await.unwrap().generation;
    for (purpose, url) in [
        ("release", "https://shielded.mutinynet.arkade.sh/api/native/releases"),
        ("update", ASSET),
    ] {
        let request = NativeRequest {
            generation,
            request_id: purpose.into(),
            scope: inner.scope(generation, purpose).unwrap().id,
            url: url.into(),
            method: "GET".into(),
            headers: Vec::new(),
            body_base64: None,
        };
        let checked = check_request(&request, false).unwrap();
        inner.register(&request, &checked, None).unwrap().check().unwrap();
    }
    inner.finish_update(generation, || Ok(())).unwrap();
    inner.pause().unwrap();
    assert!(inner.finish_update(generation, || Ok(())).is_err());
    assert!(inner.scope(generation, "update").is_err());
}

#[tokio::test]
async fn pre_cancelled_operations_write_nothing_and_leave_no_scope() {
    let inner = ready();
    inner.cancel(1, "cancel-first").unwrap();
    let destination = Staging::new();
    let transport = PrivacyTransport {
        inner: inner.clone(),
    };
    assert!(
        transport
            .download_update(
                1,
                "cancel-first".into(),
                asset(b"ok"),
                destination.create().await,
                |_| {}
            )
            .await
            .is_err()
    );
    assert_eq!(std::fs::metadata(&destination.0).unwrap().len(), 0);
    assert!(inner.lock().unwrap().scopes.is_empty());
}

#[tokio::test]
async fn a_complete_verified_package_is_written_without_a_renderer_body_or_cached_connection() {
    let inner = ready();
    let lease = register(&inner, "complete");
    let destination = Staging::new();
    let (client, peer) = serve(OK.into());
    let mut client = Some(client);
    let progress = Mutex::new(Vec::new());
    bounded(download_with(
        &lease,
        &asset(b"ok"),
        &github(),
        &mut destination.create().await,
        &|event| progress.lock().unwrap().push(event.received),
        |checked| {
            let stream = lease.test_stream(client.take().unwrap());
            async move { send_http(stream, http_request(checked)?).await }
        },
    ))
    .await
    .unwrap();
    assert_eq!(std::fs::read(&destination.0).unwrap(), b"ok");
    assert_eq!(*progress.lock().unwrap(), vec![0, 2]);
    assert!(lease.take_http("github.com").unwrap().is_none());
    let headers = String::from_utf8(bounded(peer).await.unwrap()).unwrap();
    assert!(headers.starts_with("GET /arkade-os/shielded/releases/download/"));
    assert!(
        headers
            .to_ascii_lowercase()
            .contains("accept-encoding: identity")
    );
    for forbidden in ["cookie:", "authorization:", "referer:", "origin:"] {
        assert!(!headers.to_ascii_lowercase().contains(forbidden));
    }
}

#[tokio::test]
async fn package_bytes_reach_the_private_file_before_the_response_finishes() {
    let inner = ready();
    let lease = register(&inner, "stream-file");
    let destination = Staging::new();
    let file = destination.create().await;
    let body = vec![b'a'; 256 * 1024];
    let expected = asset(&body);
    let (client, server) = tokio::io::duplex(8192);
    let (first_half, received_half) = oneshot::channel();
    let (continue_body, finish_body) = oneshot::channel();
    let peer = tokio::spawn(async move {
        let mut peer = BufReader::new(server);
        headers(&mut peer).await;
        peer.get_mut()
            .write_all(
                format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n", body.len()).as_bytes(),
            )
            .await
            .unwrap();
        peer.get_mut()
            .write_all(&body[..body.len() / 2])
            .await
            .unwrap();
        first_half.send(()).unwrap();
        finish_body.await.unwrap();
        peer.get_mut()
            .write_all(&body[body.len() / 2..])
            .await
            .unwrap();
        peer.get_mut().shutdown().await.unwrap();
        assert_eq!(bounded(peer.read(&mut [0])).await.unwrap(), 0);
    });
    let task = tokio::spawn(async move {
        let mut file = file;
        let mut client = Some(client);
        download_with(
            &lease,
            &expected,
            &github(),
            &mut file,
            &|_| {},
            |checked| {
                let stream = lease.test_stream(client.take().unwrap());
                async move { send_http(stream, http_request(checked)?).await }
            },
        )
        .await
    });
    bounded(received_half).await.unwrap();
    bounded(async {
        loop {
            if std::fs::metadata(&destination.0).unwrap().len() > 0 {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await;
    assert!(std::fs::metadata(&destination.0).unwrap().len() < 256 * 1024);
    continue_body.send(()).unwrap();
    bounded(task).await.unwrap().unwrap();
    bounded(peer).await.unwrap();
    assert_eq!(
        std::fs::read(&destination.0).unwrap(),
        vec![b'a'; 256 * 1024]
    );
}

#[tokio::test]
async fn incomplete_oversized_encoded_or_changed_packages_never_finish() {
    let cases: Vec<(Vec<u8>, UpdateDownload)> = vec![
        (
            b"HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\nok".to_vec(),
            asset(b"ok"),
        ),
        (
            b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\no".to_vec(),
            asset(b"ok"),
        ),
        (
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n1\r\no\r\n0\r\n\r\n".to_vec(),
            asset(b"ok"),
        ),
        (
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\noka\r\n0\r\n\r\n".to_vec(),
            asset(b"ok"),
        ),
        (
            b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nContent-Encoding: gzip\r\n\r\nok".to_vec(),
            asset(b"ok"),
        ),
        (
            b"HTTP/1.1 206 Partial Content\r\nContent-Length: 2\r\n\r\nok".to_vec(),
            asset(b"ok"),
        ),
        (OK.to_vec(), asset(b"no")),
    ];
    for (index, (response, expected)) in cases.into_iter().enumerate() {
        let inner = ready();
        let lease = register(&inner, &format!("bad-{index}"));
        let destination = Staging::new();
        let (client, peer) = serve(response);
        let mut client = Some(client);
        let progress = Mutex::new(Vec::new());
        assert!(
            bounded(download_with(
                &lease,
                &expected,
                &github(),
                &mut destination.create().await,
                &|event| progress.lock().unwrap().push(event.received),
                |checked| {
                    let stream = lease.test_stream(client.take().unwrap());
                    async move { send_http(stream, http_request(checked)?).await }
                }
            ))
            .await
            .is_err(),
            "case {index}"
        );
        assert!(
            !progress.lock().unwrap().contains(&expected.bytes),
            "case {index}"
        );
        bounded(peer).await.unwrap();
    }
}

#[tokio::test]
async fn redirects_remain_in_one_fresh_operation_and_stop_at_the_approved_host_and_limit() {
    for (locations, success, connects) in [
        (vec![CDN], true, 2),
        (vec![CDN, CDN], true, 3),
        (vec![CDN, CDN, CDN], false, 3),
        (vec!["https://example.org/package.apk"], false, 1),
    ] {
        let inner = ready();
        let lease = register(&inner, "redirect");
        let destination = Staging::new();
        let mut servers = Vec::new();
        let mut clients = VecDeque::new();
        for index in 0..connects {
            let response = locations
                .get(index)
                .map(|location| {
                    format!(
                        "HTTP/1.1 302 Found\r\nLocation: {location}\r\nContent-Length: 0\r\n\r\n"
                    )
                    .into_bytes()
                })
                .unwrap_or_else(|| OK.to_vec());
            let (client, peer) = serve(response);
            clients.push_back(client);
            servers.push(peer);
        }
        let targets = Mutex::new(Vec::new());
        let result = bounded(download_with(
            &lease,
            &asset(b"ok"),
            &github(),
            &mut destination.create().await,
            &|_| {},
            |checked| {
                targets
                    .lock()
                    .unwrap()
                    .push(checked.url.host_str().unwrap().to_owned());
                let stream = lease.test_stream(clients.pop_front().unwrap());
                async move { send_http(stream, http_request(checked)?).await }
            },
        ))
        .await;
        assert_eq!(result.is_ok(), success);
        let targets = targets.lock().unwrap();
        assert_eq!(targets.len(), connects);
        assert_eq!(targets[0], "github.com");
        assert!(
            targets[1..]
                .iter()
                .all(|host| host == "release-assets.githubusercontent.com")
        );
        for server in servers {
            bounded(server).await.unwrap();
        }
    }
}

#[tokio::test]
async fn the_host_mirror_serves_the_package_without_reaching_github() {
    let inner = ready();
    let lease = register(&inner, "mirror-direct");
    let destination = Staging::new();
    let (client, peer) = serve(OK.into());
    let mut client = Some(client);
    let targets = Mutex::new(Vec::new());
    bounded(download_with(
        &lease,
        &asset(b"ok"),
        &sources(),
        &mut destination.create().await,
        &|_| {},
        |checked| {
            targets
                .lock()
                .unwrap()
                .push(checked.url.host_str().unwrap().to_owned());
            let stream = lease.test_stream(client.take().unwrap());
            async move { send_http(stream, http_request(checked)?).await }
        },
    ))
    .await
    .unwrap();
    assert_eq!(std::fs::read(&destination.0).unwrap(), b"ok");
    assert_eq!(*targets.lock().unwrap(), vec![POOL]);
    let headers = String::from_utf8(bounded(peer).await.unwrap()).unwrap();
    assert!(headers.starts_with("GET /downloads/native/"), "{headers}");
}

#[tokio::test]
async fn a_host_mirror_redirect_reaches_the_release_asset_within_the_limit() {
    let inner = ready();
    let lease = register(&inner, "mirror-redirect");
    let destination = Staging::new();
    let mut servers = Vec::new();
    let mut clients = VecDeque::new();
    for response in [
        format!("HTTP/1.1 302 Found\r\nLocation: {ASSET}\r\nContent-Length: 0\r\n\r\n")
            .into_bytes(),
        format!("HTTP/1.1 302 Found\r\nLocation: {CDN}\r\nContent-Length: 0\r\n\r\n").into_bytes(),
        OK.to_vec(),
    ] {
        let (client, peer) = serve(response);
        clients.push_back(client);
        servers.push(peer);
    }
    let targets = Mutex::new(Vec::new());
    let progress = Mutex::new(Vec::new());
    bounded(download_with(
        &lease,
        &asset(b"ok"),
        &sources(),
        &mut destination.create().await,
        &|event| progress.lock().unwrap().push(event.received),
        |checked| {
            targets
                .lock()
                .unwrap()
                .push(checked.url.host_str().unwrap().to_owned());
            let stream = lease.test_stream(clients.pop_front().unwrap());
            async move { send_http(stream, http_request(checked)?).await }
        },
    ))
    .await
    .unwrap();
    assert_eq!(std::fs::read(&destination.0).unwrap(), b"ok");
    // One attempt, so progress never restarts: the host's redirects were followed, not retried.
    assert_eq!(*progress.lock().unwrap(), vec![0, 2]);
    assert_eq!(
        *targets.lock().unwrap(),
        vec![POOL, "github.com", "release-assets.githubusercontent.com"]
    );
    for server in servers {
        bounded(server).await.unwrap();
    }
}

#[tokio::test]
async fn a_failing_host_mirror_falls_back_to_exactly_the_github_package() {
    let package = b"shielded-apk";
    for failure in [
        b"HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\n\r\n".to_vec(),
        served(b"wrong-bytes!"),
    ] {
        let inner = ready();
        let lease = register(&inner, "mirror-fallback");
        let destination = Staging::new();
        let (mirror, mirror_peer) = serve(failure);
        let (github, github_peer) = serve(served(package));
        let mut clients = VecDeque::from([mirror, github]);
        let targets = Mutex::new(Vec::new());
        let progress = Mutex::new(Vec::new());
        bounded(download_with(
            &lease,
            &asset(package),
            &sources(),
            &mut destination.create().await,
            &|event| progress.lock().unwrap().push(event.received),
            |checked| {
                targets
                    .lock()
                    .unwrap()
                    .push(checked.url.host_str().unwrap().to_owned());
                let stream = lease.test_stream(clients.pop_front().unwrap());
                async move { send_http(stream, http_request(checked)?).await }
            },
        ))
        .await
        .unwrap();
        assert_eq!(std::fs::read(&destination.0).unwrap(), package);
        assert_eq!(*targets.lock().unwrap(), vec![POOL, "github.com"]);
        assert_eq!(
            *progress.lock().unwrap(),
            vec![0, 0, package.len() as u64],
            "{targets:?}"
        );
        bounded(mirror_peer).await.unwrap();
        bounded(github_peer).await.unwrap();
    }
}

#[tokio::test(start_paused = true)]
async fn a_silent_host_mirror_falls_back_to_github_at_the_connect_timeout() {
    let package = b"shielded-apk";
    let inner = ready();
    let lease = register(&inner, "mirror-silent");
    let destination = Staging::new();
    let (github, github_peer) = serve(served(package));
    let mut github = Some(github);
    let targets = Mutex::new(Vec::new());
    let started = tokio::time::Instant::now();
    download_with(
        &lease,
        &asset(package),
        &sources(),
        &mut destination.create().await,
        &|_| {},
        |checked| {
            let host = checked.url.host_str().unwrap().to_owned();
            targets.lock().unwrap().push(host.clone());
            let stream = (host != POOL).then(|| lease.test_stream(github.take().unwrap()));
            async move {
                let Some(stream) = stream else {
                    return std::future::pending().await;
                };
                send_http(stream, http_request(checked)?).await
            }
        },
    )
    .await
    .unwrap();
    assert_eq!(std::fs::read(&destination.0).unwrap(), package);
    assert_eq!(*targets.lock().unwrap(), vec![POOL, "github.com"]);
    assert!(started.elapsed() >= Duration::from_secs(90));
    github_peer.await.unwrap();
}

#[tokio::test]
async fn a_cancelled_host_mirror_attempt_never_falls_back_to_github() {
    let inner = ready();
    let lease = register(&inner, "mirror-cancel");
    let destination = Staging::new();
    let file = destination.create().await;
    let (client, server) = tokio::io::duplex(4096);
    let (started, ready_body) = oneshot::channel();
    let peer = tokio::spawn(async move {
        let mut peer = BufReader::new(server);
        headers(&mut peer).await;
        peer.get_mut()
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\no")
            .await
            .unwrap();
        started.send(()).unwrap();
        assert_eq!(bounded(peer.read(&mut [0])).await.unwrap(), 0);
    });
    let targets = Arc::new(Mutex::new(Vec::new()));
    let task = tokio::spawn({
        let targets = targets.clone();
        async move {
            let mut file = file;
            let mut client = Some(client);
            download_with(
                &lease,
                &asset(b"ok"),
                &sources(),
                &mut file,
                &|_| {},
                |checked| {
                    targets
                        .lock()
                        .unwrap()
                        .push(checked.url.host_str().unwrap().to_owned());
                    let stream = lease.test_stream(client.take().unwrap());
                    async move { send_http(stream, http_request(checked)?).await }
                },
            )
            .await
        }
    });
    bounded(ready_body).await.unwrap();
    inner.cancel(1, "mirror-cancel").unwrap();
    let error = bounded(task).await.unwrap().unwrap_err();
    assert!(error.contains("cancelled"), "{error}");
    assert_eq!(*targets.lock().unwrap(), vec![POOL]);
    bounded(peer).await.unwrap();
}

#[tokio::test]
async fn cancellation_and_generation_retirement_close_the_physical_body_driver() {
    for pause in [false, true] {
        let inner = ready();
        let lease = register(&inner, "cancel-body");
        let destination = Staging::new();
        let file = destination.create().await;
        let (client, server) = tokio::io::duplex(4096);
        let (started, ready_body) = oneshot::channel();
        let peer = tokio::spawn(async move {
            let mut peer = BufReader::new(server);
            headers(&mut peer).await;
            peer.get_mut()
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\no")
                .await
                .unwrap();
            started.send(()).unwrap();
            assert_eq!(bounded(peer.read(&mut [0])).await.unwrap(), 0);
        });
        let task = tokio::spawn(async move {
            let mut file = file;
            let mut client = Some(client);
            download_with(
                &lease,
                &asset(b"ok"),
                &github(),
                &mut file,
                &|_| {},
                |checked| {
                    let stream = lease.test_stream(client.take().unwrap());
                    async move { send_http(stream, http_request(checked)?).await }
                },
            )
            .await
        });
        bounded(ready_body).await.unwrap();
        if pause {
            inner.pause().unwrap();
        } else {
            inner.cancel(1, "cancel-body").unwrap();
        }
        assert!(bounded(task).await.unwrap().is_err());
        bounded(peer).await.unwrap();
        assert_eq!(
            bounded(inner.start(NativeMode::Direct, false))
                .await
                .unwrap()
                .phase,
            "ready"
        );
    }
}

#[tokio::test(start_paused = true)]
async fn a_stalled_update_body_fails_at_the_native_idle_timeout() {
    let inner = ready();
    let lease = register(&inner, "stalled-body");
    let destination = Staging::new();
    let file = destination.create().await;
    let (client, server) = tokio::io::duplex(4096);
    let peer = tokio::spawn(async move {
        let mut peer = BufReader::new(server);
        headers(&mut peer).await;
        peer.get_mut()
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\no")
            .await
            .unwrap();
        let _ = peer.read(&mut [0]).await;
    });
    let started = tokio::time::Instant::now();
    let mut file = file;
    let mut client = Some(client);
    let error = download_with(
        &lease,
        &asset(b"ok"),
        &github(),
        &mut file,
        &|_| {},
        |checked| {
            let stream = lease.test_stream(client.take().unwrap());
            async move { send_http(stream, http_request(checked)?).await }
        },
    )
    .await
    .unwrap_err();
    assert!(error.contains("stopped responding"), "{error}");
    assert!(started.elapsed() >= Duration::from_secs(180));
    assert!(started.elapsed() < Duration::from_secs(30 * 60));
    peer.await.unwrap();
}

#[tokio::test]
async fn cancellation_at_final_progress_cannot_publish_a_ready_result() {
    let inner = ready();
    let lease = register(&inner, "cancel-final");
    let destination = Staging::new();
    let (client, peer) = serve(OK.into());
    let mut client = Some(client);
    let result = bounded(download_with(
        &lease,
        &asset(b"ok"),
        &github(),
        &mut destination.create().await,
        &|event| {
            if event.received == event.total {
                inner.cancel(1, "cancel-final").unwrap();
            }
        },
        |checked| {
            let stream = lease.test_stream(client.take().unwrap());
            async move { send_http(stream, http_request(checked)?).await }
        },
    ))
    .await;
    assert!(result.is_err());
    bounded(peer).await.unwrap();
}

#[tokio::test]
async fn publication_fence_rejects_a_retired_generation_in_any_mode() {
    let inner = ready();
    let transport = PrivacyTransport {
        inner: inner.clone(),
    };
    assert_eq!(transport.finish_update(1, || Ok(7)).unwrap(), 7);
    inner.pause().unwrap();
    assert!(
        transport
            .finish_update(1, || -> Result<(), String> {
                panic!("retired publication ran")
            })
            .is_err()
    );
    let started = inner.start(NativeMode::Direct, false).await.unwrap();
    assert_eq!(transport.finish_update(started.generation, || Ok(8)).unwrap(), 8);
    assert!(
        transport
            .finish_update(1, || -> Result<(), String> {
                panic!("a Tor-era publication ran in direct mode")
            })
            .is_err()
    );
}

#[tokio::test]
async fn release_scopes_only_allow_the_pinned_metadata_endpoint() {
    let inner = ready();
    let scope = inner.scope(1, "release").unwrap();
    let mut request = NativeRequest {
        generation: 1,
        request_id: "release-info".into(),
        scope: scope.id,
        url: "https://shielded.mutinynet.arkade.sh/api/native/releases".into(),
        method: "GET".into(),
        headers: Vec::new(),
        body_base64: None,
    };
    let lease = inner
        .register(&request, &check_request(&request, false).unwrap(), None)
        .unwrap();
    lease.check().unwrap();
    drop(lease);
    for path in ["/api/rollup/status", "/api/native/releases?item=wallet"] {
        request.request_id = uuid::Uuid::new_v4().to_string();
        request.url = format!("https://shielded.mutinynet.arkade.sh{path}");
        assert!(
            inner
                .register(&request, &check_request(&request, false).unwrap(), None)
                .is_err()
        );
    }
}

/// A phone on a slow line needs far longer than half an hour for a whole package, and the next try
/// starts from zero, so the whole download is given three hours.
#[tokio::test(start_paused = true)]
async fn a_download_that_brings_a_piece_every_two_minutes_finishes_after_forty() {
    let package = vec![b'p'; 20];
    let inner = ready();
    let lease = register(&inner, "update-slow");
    let destination = Staging::new();
    let (client, server) = tokio::io::duplex(4096);
    let peer = tokio::spawn(async move {
        let mut peer = BufReader::new(server);
        headers(&mut peer).await;
        peer.get_mut()
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 20\r\n\r\n")
            .await
            .unwrap();
        for _ in 0..20 {
            tokio::time::sleep(Duration::from_secs(120)).await;
            peer.get_mut().write_all(b"p").await.unwrap();
        }
    });
    let started = tokio::time::Instant::now();
    let mut client = Some(client);
    download_with(
        &lease,
        &asset(&package),
        &github(),
        &mut destination.create().await,
        &|_| {},
        |checked| {
            let stream = lease.test_stream(client.take().unwrap());
            async move { send_http(stream, http_request(checked)?).await }
        },
    )
    .await
    .unwrap();
    assert!(started.elapsed() >= Duration::from_secs(40 * 60));
    assert_eq!(std::fs::read(&destination.0).unwrap(), package);
    peer.await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn a_download_that_stops_is_ended_by_the_idle_limit() {
    let inner = ready();
    let lease = register(&inner, "update-stalled");
    let destination = Staging::new();
    let (client, server) = tokio::io::duplex(4096);
    let peer = tokio::spawn(async move {
        let mut peer = BufReader::new(server);
        headers(&mut peer).await;
        peer.get_mut()
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 20\r\n\r\np")
            .await
            .unwrap();
        std::future::pending::<()>().await;
    });
    let started = tokio::time::Instant::now();
    let mut client = Some(client);
    let failure = download_with(
        &lease,
        &asset(&vec![b'p'; 20]),
        &github(),
        &mut destination.create().await,
        &|_| {},
        |checked| {
            let stream = lease.test_stream(client.take().unwrap());
            async move { send_http(stream, http_request(checked)?).await }
        },
    )
    .await
    .unwrap_err();
    assert!(started.elapsed() < Duration::from_secs(10 * 60), "{failure}");
    peer.abort();
}
