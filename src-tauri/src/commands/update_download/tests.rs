use super::*;
use axum::{http::HeaderMap, response::IntoResponse, routing::get, Router};
use std::sync::{Arc, Mutex};
use tokio::sync::{mpsc, oneshot, Notify};

// Unknown content length exercises the actual streamed byte counts.
fn streamed(status: StatusCode, range: &str, bytes: &'static [u8]) -> Response {
    let chunks = stream::once(async move { Ok::<_, std::io::Error>(bytes) });
    axum::http::Response::builder()
        .status(status)
        .header(header::CONTENT_RANGE, range)
        .body(reqwest::Body::wrap_stream(chunks))
        .unwrap()
        .into()
}

#[tokio::test]
async fn rejects_ignored_or_mismatched_ranges_and_incorrect_body_lengths() {
    let partial = StatusCode::PARTIAL_CONTENT;
    for response in [
        streamed(StatusCode::OK, "bytes 1-2/4", b"ab"),
        streamed(partial, "bytes 0-1/4", b"ab"),
        streamed(partial, "bytes 1-2/5", b"ab"),
        streamed(partial, "bytes 1-2/4", b"a"),
        streamed(partial, "bytes 1-2/4", b"abc"),
    ] {
        assert!(read_range(response, &(1..3), 4, |_| {}).await.is_err());
    }
    let valid = streamed(partial, "bytes 1-2/4", b"ab");
    assert_eq!(read_range(valid, &(1..3), 4, |_| {}).await.unwrap(), b"ab");
}

#[tokio::test]
async fn official_stream_checks_status_length_digest_and_download_limit() {
    let mut asset: Asset = serde_json::from_value(serde_json::json!({
        "id": 1, "name": "test.zip", "state": "uploaded", "size": 4,
        "digest": format!("sha256:{}", update_cache::digest(b"good"))
    }))
    .unwrap();
    let ok = |bytes| streamed(StatusCode::OK, "", bytes);
    assert!(has_digest(&asset));
    assert_eq!(complete(ok(b"good"), &asset, 4, |_, _| {}).await.unwrap(), b"good");
    for response in [ok(b"bad!"), ok(b"go"), streamed(StatusCode::FORBIDDEN, "", b"good")] {
        assert!(complete(response, &asset, 4, |_, _| {}).await.is_err());
    }
    asset.digest = Some("sha256:invalid".to_owned());
    assert!(!has_digest(&asset));
    asset.size = None;
    asset.digest = None;
    assert!(!has_digest(&asset));
    assert!(complete(ok(b"excess"), &asset, 4, |_, _| {}).await.is_err());
    assert_eq!(complete(ok(b"good"), &asset, 4, |_, _| {}).await.unwrap(), b"good");
}

#[tokio::test]
async fn early_failure_does_not_cancel_a_slower_success() {
    let failed = Notify::new();
    let fast = async {
        failed.notify_one();
        Err("status 503".to_owned())
    };
    let slow = async {
        failed.notified().await;
        Ok(42)
    };
    assert_eq!(first_success(fast, slow).await.unwrap(), 42);
}

async fn local_server(app: Router) -> (GitHub, Url, Url) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = Url::parse(&format!("http://{}/", listener.local_addr().unwrap())).unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let client = reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none()).build().unwrap();
    (GitHub::for_test(client), base.join("direct").unwrap(), base.join("mirror").unwrap())
}

#[tokio::test]
async fn two_unsuitable_probes_return_an_error_for_official_fallback() {
    let app = Router::new()
        .route("/direct", get(|| async { StatusCode::TOO_MANY_REQUESTS }))
        .route("/mirror", get(|| async { "<html>unsupported</html>" }));
    let (github, direct, mirror) = local_server(app).await;
    let transfer = segmented(&github, &direct, &mirror, BLOCK + 1, &|_, _, _| {});
    assert!(timeout(Duration::from_secs(5), transfer).await.unwrap().is_err());
}

#[tokio::test]
async fn preserves_out_of_order_tail_and_retries_only_the_failed_middle_range() {
    const TAIL: usize = PROBE + BLOCK;
    const SIZE: usize = TAIL + 3;
    let partial = |start, end, byte| {
        let range = format!("bytes {start}-{}/{SIZE}", end - 1);
        (StatusCode::PARTIAL_CONTENT, [(header::CONTENT_RANGE, range)], vec![byte; end - start]).into_response()
    };
    let received_tail = Arc::new(Notify::new());
    let signal = received_tail.clone();
    let mirror = get(move |headers: HeaderMap| {
        let received_tail = received_tail.clone();
        async move {
            let range = headers[header::RANGE].to_str().unwrap();
            if range == format!("bytes=0-{}", PROBE - 1) {
                return partial(0, PROBE, 1u8);
            }
            if range == format!("bytes={TAIL}-{}", SIZE - 1) {
                return partial(TAIL, SIZE, 3);
            }
            // The middle request fails only after the tail has actually arrived.
            received_tail.notified().await;
            StatusCode::BAD_GATEWAY.into_response()
        }
    });
    let direct = get(move |headers: HeaderMap| async move {
        if headers[header::RANGE] == format!("bytes={PROBE}-{}", TAIL - 1) {
            partial(PROBE, TAIL, 2)
        } else {
            StatusCode::SERVICE_UNAVAILABLE.into_response()
        }
    });
    let app = Router::new().route("/mirror", mirror).route("/direct", direct);
    let (github, direct, mirror) = local_server(app).await;
    let routes = Mutex::new(Vec::new());
    let progress = |n, total, route| {
        assert_eq!(total, Some(SIZE as u64));
        let mut seen = routes.lock().unwrap();
        if seen.last() != Some(&route) {
            seen.push(route);
        }
        if n == (PROBE + 3) as u64 && route == "mirror" {
            signal.notify_one();
        }
    };
    let transfer = segmented(&github, &direct, &mirror, SIZE, &progress);
    let bytes = timeout(Duration::from_secs(5), transfer).await.unwrap().unwrap();
    assert_eq!(*routes.lock().unwrap(), ["probing", "mirror", "mixed"]);
    assert!(bytes[..PROBE].iter().all(|&b| b == 1));
    assert!(bytes[PROBE..TAIL].iter().all(|&b| b == 2));
    assert_eq!(&bytes[TAIL..], &[3; 3]);
}

#[tokio::test]
async fn cancelling_the_download_closes_both_pending_probes() {
    let (started, mut requests) = mpsc::unbounded_channel();
    let app = Router::new().fallback(move || {
        let started = started.clone();
        async move {
            let (hold, pending) = oneshot::channel::<()>();
            started.send(hold).unwrap();
            let _ = pending.await;
            StatusCode::NO_CONTENT
        }
    });
    let (github, direct, mirror) = local_server(app).await;
    timeout(Duration::from_secs(5), async {
        let (mut a, mut b) = tokio::select! {
            _ = segmented(&github, &direct, &mirror, BLOCK, &|_, _, _| {}) => panic!("probes should still be pending"),
            pair = async { (requests.recv().await.unwrap(), requests.recv().await.unwrap()) } => pair,
        };
        // Dropping the transfer must also drop both HTTP requests at the server.
        tokio::join!(a.closed(), b.closed());
    })
    .await
    .unwrap();
}
