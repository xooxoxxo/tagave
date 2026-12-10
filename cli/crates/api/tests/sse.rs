//! The event stream over a real connection. Reconnects are tested on the
//! paused clock in `src/sse.rs`.

use tagave_api::*;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// routes/extensions/playerDevices.ts: what the stream opens with, a ping, and
/// lib/playerPresence.ts' events (shared/playerDevices.ts).
const EVENTS: &str = concat!(
    "retry: 2000\n\n",
    "event: hello\ndata: {}\n\n",
    ": ping\n\n",
    r#"event: devices
data: {"devices":[{"deviceId":"kitchen-1","name":"Küche","track":null,"index":-1,"positionMs":0,"playing":false,"blocked":true,"volume":0.35,"hidden":false,"casting":null,"kind":"watch","online":true,"ageMs":12}],"active":{"deviceId":"kitchen-1","revision":9}}

event: later
data: {}

event: queue
data: {"deviceId":null,"revision":0,"mode":"clear"}

event: command
data: {"to":"desk-0001","from":null,"action":"dance","value":null,"index":null}

event: command
data: {"to":"desk-0001","from":null,"action":"transfer","value":90.5,"index":2,"revision":9}

event: command
data: {"to":"desk-0001","from":"kitchen-1","action":"volume","value":0.7,"index":null}

"#
);

fn needs_send<T: Send>(value: T) -> T {
    value
}

#[tokio::test]
async fn reads_events_split_anywhere() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap())
        .parse()
        .unwrap();
    let creds = Creds {
        token: Some(Secret::new("tok.sig")),
        access: None,
    };
    tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut request = vec![0; 4096];
        let n = socket.read(&mut request).await.unwrap();
        let request = String::from_utf8_lossy(&request[..n]).to_lowercase();
        assert!(request.starts_with("get /api/v1/me/player/events "));
        assert!(request.contains("authorization: bearer tok.sig\r\n"));
        socket
            .write_all(b"HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\n")
            .await
            .unwrap();
        // 7 bytes at a time: inside lines, frames and the two bytes of "ü"
        for piece in EVENTS.as_bytes().chunks(7) {
            socket
                .write_all(format!("{:x}\r\n", piece.len()).as_bytes())
                .await
                .unwrap();
            socket.write_all(piece).await.unwrap();
            socket.write_all(b"\r\n").await.unwrap();
        }
        std::future::pending::<()>().await;
    });

    let mut events = Client::new(base, creds).events().await.unwrap();
    // the daemon runs it in a spawned task
    assert_eq!(needs_send(events.next()).await, Ok(PlayerEvent::Hello));
    let Ok(PlayerEvent::Devices(devices)) = events.next().await else {
        panic!("devices")
    };
    let kitchen = &devices.devices[0];
    assert_eq!(
        (&*kitchen.state.name, kitchen.state.volume, kitchen.age_ms),
        ("Küche", 35, 12)
    );
    assert_eq!(kitchen.state.kind, DeviceKind::Other("watch".into()));
    assert_eq!(devices.active.unwrap().revision, 9);
    let clear = QueueEvent {
        device_id: None,
        revision: 0,
        mode: QueueChange::Clear,
    };
    assert_eq!(events.next().await, Ok(PlayerEvent::Queue(clear)));
    let transfer = CommandEvent {
        to: "desk-0001".into(),
        from: None,
        action: CommandAction::Transfer {
            index: 2,
            position_ms: 90_500,
        },
        revision: Some(9),
    };
    assert_eq!(events.next().await, Ok(PlayerEvent::Command(transfer)));
    let volume = CommandEvent {
        to: "desk-0001".into(),
        from: Some("kitchen-1".into()),
        action: CommandAction::Volume(70),
        revision: None,
    };
    assert_eq!(events.next().await, Ok(PlayerEvent::Command(volume)));
}
