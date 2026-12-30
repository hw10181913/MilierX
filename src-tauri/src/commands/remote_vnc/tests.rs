use super::*;
use tauri::ipc::InvokeResponseBody;
use tokio::{
    net::{TcpListener, TcpStream},
    sync::mpsc::{unbounded_channel, UnboundedReceiver},
    time::timeout,
};

async fn connected(state: &RemoteVnc, id: &str) -> (TcpStream, UnboundedReceiver<Vec<u8>>, UnboundedReceiver<String>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let (data, rx) = unbounded_channel();
    let (close, done) = unbounded_channel();
    let on_data = Channel::new(move |body| {
        let InvokeResponseBody::Raw(bytes) = body else { panic!("expected a binary packet") };
        data.send(bytes).unwrap();
        Ok(())
    });
    let on_close = Channel::new(move |body| {
        close.send(body.deserialize::<String>().unwrap()).unwrap();
        Ok(())
    });
    let lease = state.reserve("main", id.into()).unwrap();
    lease.connect("127.0.0.1", listener.local_addr().unwrap().port(), on_data, on_close).await.unwrap();
    let (peer, _) = listener.accept().await.unwrap();
    (peer, rx, done)
}

#[tokio::test]
async fn binary_traffic_is_ordered_and_close_follows_the_last_ack() {
    timeout(Duration::from_secs(5), async {
        let state = RemoteVnc::default();
        let (mut peer, mut rx, mut done) = connected(&state, "one").await;
        let session = state.session("main", "one").unwrap();
        assert!(session.ack().is_err());
        assert!(session.write(&[]).await.is_err());
        assert!(session.write(&vec![0; MAX_WRITE + 1]).await.is_err());
        let expected: Vec<u8> = (0..READ_SIZE * 3 + 11).map(|i| i as u8).collect();
        let mut input = vec![0; expected.len()];
        tokio::join!(
            async {
                session.write(&expected[..63]).await.unwrap();
                session.write(&expected[63..]).await.unwrap();
            },
            async { peer.read_exact(&mut input).await.unwrap() }
        );
        assert_eq!(input, expected);
        let sender = tokio::spawn(async move {
            peer.write_all(&input).await.unwrap();
            peer.shutdown().await.unwrap();
        });
        let mut output = Vec::new();
        while output.len() < expected.len() {
            let chunk = rx.recv().await.unwrap();
            assert!((1..=READ_SIZE).contains(&chunk.len()));
            output.extend_from_slice(&chunk);
            if output.len() < expected.len() {
                session.ack().unwrap();
            }
        }
        sender.await.unwrap();
        assert_eq!(output, expected);
        assert!(timeout(Duration::from_millis(50), done.recv()).await.is_err());
        session.ack().unwrap();
        assert_eq!(done.recv().await.as_deref(), Some(""));
        assert!(done.recv().await.is_none());
        assert!(state.session("main", "one").is_err());
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn slow_consumer_pauses_reads_and_window_cleanup_interrupts_them() {
    timeout(Duration::from_secs(5), async {
        let state = RemoteVnc::default();
        let (mut peer, mut rx, mut done) = connected(&state, "slow").await;
        for i in 0..MAX_IN_FLIGHT {
            peer.write_all(&[i as u8]).await.unwrap();
            assert_eq!(rx.recv().await.unwrap(), [i as u8]);
        }
        peer.write_all(&[255]).await.unwrap();
        assert!(timeout(Duration::from_millis(50), rx.recv()).await.is_err());
        assert!(state.session("other", "slow").is_err());
        assert!(state.close("other", "slow").is_err());
        state.cleanup_window("other");
        state.session("main", "slow").unwrap().ack().unwrap();
        assert_eq!(rx.recv().await.unwrap(), [255]);
        state.cleanup_window("main");
        assert_eq!(done.recv().await.as_deref(), Some(""));
        assert_eq!(peer.read(&mut [0]).await.unwrap(), 0);
        assert!(state.session("main", "slow").is_err());
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn late_cleanup_cannot_cancel_a_replacement_session() {
    let state = RemoteVnc::default();
    assert!(state.reserve("main", "bad\nid".into()).is_err());
    let old = state.reserve("main", "reused".into()).unwrap();
    assert!(state.reserve("main", "reused".into()).is_err());
    state.close("main", "reused").unwrap();
    state.close("main", "reused").unwrap();
    let next = state.reserve("main", "reused".into()).unwrap();
    let ignore = || Channel::new(|_| Ok(()));
    let result = old.connect("localhost", 0, ignore(), Channel::new(|_| Ok(()))).await;
    assert_eq!(result.unwrap_err(), CLOSED);
    assert!(Arc::ptr_eq(&state.session("main", "reused").unwrap(), &next.session));
    assert!(next.connect("not/a/host", 5900, ignore(), Channel::new(|_| Ok(()))).await.is_err());
    assert!(state.session("main", "reused").is_err());
    let a = state.reserve("main", "a".into()).unwrap();
    let b = state.reserve("another", "b".into()).unwrap();
    state.cleanup_all();
    assert!(a.session.cancel.is_cancelled() && b.session.cancel.is_cancelled());
    assert!(state.sessions.lock().unwrap().is_empty());
}
