//! The wire format of protocol v1: what is sent, accepted and refused.

use std::fmt::Debug;

use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use tagave_proto::*;

/// `value` serialises to exactly `wire`, and `wire` parses back to `value`.
#[track_caller]
fn round_trip<T: Serialize + DeserializeOwned + PartialEq + Debug>(value: T, wire: Value) {
    assert_eq!(serde_json::to_value(&value).unwrap(), wire);
    let line = serde_json::to_string(&value).unwrap();
    assert!(!line.contains('\n'), "a message is one line: {line}");
    assert_eq!(serde_json::from_str::<T>(&line).unwrap(), value);
}

fn request(cmd: &str, args: Value) -> Request {
    Request {
        v: PROTOCOL_VERSION,
        id: 1,
        cmd: cmd.into(),
        args,
    }
}

#[track_caller]
fn refused(cmd: &str, args: Value) {
    let err = Command::from_request(&request(cmd, args.clone()))
        .expect_err(&format!("{cmd} {args} must be refused"));
    assert_eq!(err.code, ErrorCode::BadArgs);
    assert!(err.message.starts_with(cmd), "{}", err.message);
}

fn words(text: &str) -> Vec<String> {
    text.split(' ').map(String::from).collect()
}

fn kitchen() -> DeviceRef {
    DeviceRef {
        id: "dev-kitchen".into(),
        name: "kitchen".into(),
    }
}

fn track() -> TrackView {
    TrackView {
        id: "t2".into(),
        title: "Freddie Freeloader".into(),
        artist: "Miles Davis".into(),
        album: "Kind of Blue".into(),
        year: Some(1959),
        track_no: Some(2),
        duration_ms: Some(586_000),
        cover_url: None,
    }
}

fn track_json() -> Value {
    json!({
        "id": "t2", "title": "Freddie Freeloader", "artist": "Miles Davis", "album": "Kind of Blue",
        "year": 1959, "track_no": 2, "duration_ms": 586_000, "cover_url": null,
    })
}

fn status() -> Status {
    Status {
        state: PlayState::Playing,
        position_ms: 252_000,
        volume: 70,
        track: Some(track()),
        index: 1,
        device: kitchen(),
        here: false,
        waiting: None,
    }
}

fn status_json() -> Value {
    json!({
        "state": "playing", "position_ms": 252_000, "volume": 70, "track": track_json(), "index": 1,
        "device": {"id": "dev-kitchen", "name": "kitchen"}, "here": false,
    })
}

fn choice() -> Choice {
    Choice {
        n: 1,
        kind: Kind::Album,
        id: Some("a1".into()),
        title: "Blue".into(),
        sub: "Joni Mitchell".into(),
        year: Some(1971),
    }
}

fn choice_json() -> Value {
    json!({"n": 1, "kind": "album", "id": "a1", "title": "Blue", "sub": "Joni Mitchell", "year": 1971})
}

fn device() -> DeviceView {
    DeviceView {
        n: 2,
        id: "dev-kitchen".into(),
        name: "kitchen".into(),
        online: true,
        playing: false,
        blocked: true,
        here: false,
    }
}

fn device_json() -> Value {
    json!({"n": 2, "id": "dev-kitchen", "name": "kitchen", "online": true, "playing": false,
           "blocked": true, "here": false})
}

#[test]
fn frames_round_trip() {
    round_trip(
        Request {
            v: 1,
            id: 7,
            cmd: "queue.add".into(),
            args: json!({"a": 1}),
        },
        json!({"v": 1, "id": 7, "cmd": "queue.add", "args": {"a": 1}}),
    );
    round_trip(
        Reply {
            id: 7,
            ok: true,
            data: Some(json!({"a": 1})),
            error: None,
        },
        json!({"id": 7, "ok": true, "data": {"a": 1}}),
    );
    round_trip(
        Reply {
            id: 7,
            ok: false,
            data: None,
            error: Some(ErrorBody {
                code: ErrorCode::Ambiguous,
                message: "blue".into(),
                choices: vec![choice()],
            }),
        },
        json!({"id": 7, "ok": false,
               "error": {"code": "ambiguous", "message": "blue", "choices": [choice_json()]}}),
    );
    round_trip(
        Event {
            event: "queue".into(),
            at: 1_796_000_000_000,
            data: json!({"revision": 4}),
        },
        json!({"event": "queue", "at": 1_796_000_000_000_i64, "data": {"revision": 4}}),
    );
}

#[test]
fn enums_round_trip() {
    for (code, wire) in [
        (ErrorCode::Version, "version"),
        (ErrorCode::Ambiguous, "ambiguous"),
        (ErrorCode::NotFound, "not_found"),
        (ErrorCode::NotSignedIn, "not_signed_in"),
        (ErrorCode::NoPlayer, "no_player"),
        (ErrorCode::DeviceOffline, "device_offline"),
        (ErrorCode::Server, "server"),
        (ErrorCode::Busy, "busy"),
        (ErrorCode::BadArgs, "bad_args"),
        (ErrorCode::OutputLost, "output_lost"),
        (ErrorCode::KeychainLocked, "keychain_locked"),
        (ErrorCode::Unknown, "unknown"),
    ] {
        round_trip(code, json!(wire));
    }
    for (kind, wire) in [
        (Kind::Album, "album"),
        (Kind::Artist, "artist"),
        (Kind::Playlist, "playlist"),
        (Kind::Track, "track"),
    ] {
        round_trip(kind, json!(wire));
    }
    for (state, wire) in [
        (PlayState::Playing, "playing"),
        (PlayState::Paused, "paused"),
        (PlayState::Stopped, "stopped"),
    ] {
        round_trip(state, json!(wire));
    }
    for (reason, wire) in [
        (TrackReason::Play, "play"),
        (TrackReason::Ended, "ended"),
        (TrackReason::Next, "next"),
        (TrackReason::Previous, "previous"),
        (TrackReason::Jump, "jump"),
        (TrackReason::Transfer, "transfer"),
        (TrackReason::Other, "other"),
    ] {
        round_trip(reason, json!(wire));
    }
}

#[test]
fn reply_data_round_trips() {
    round_trip(status(), status_json());
    let mut waiting = status_json();
    waiting["waiting"] = json!("Waiting for the server");
    round_trip(
        Status {
            waiting: Some("Waiting for the server".into()),
            ..status()
        },
        waiting,
    );
    round_trip(
        PlayData {
            device: kitchen(),
            waiting_for_tap: true,
            queued: Some(Queued {
                tracks: 300,
                total: Some(412),
                truncated: true,
            }),
        },
        json!({"device": {"id": "dev-kitchen", "name": "kitchen"}, "waiting_for_tap": true,
               "queued": {"tracks": 300, "total": 412, "truncated": true}}),
    );
    round_trip(
        QueueData {
            revision: 4,
            index: 0,
            items: vec![track()],
        },
        json!({"revision": 4, "index": 0, "items": [track_json()]}),
    );
    round_trip(
        ResolveData {
            play: Some(choice()),
            choices: vec![],
        },
        json!({"play": choice_json(), "choices": []}),
    );
    round_trip(
        SearchData {
            results: vec![choice()],
        },
        json!({"results": [choice_json()]}),
    );
    round_trip(
        ConfigData {
            key: "library".into(),
            value: None,
        },
        json!({"key": "library", "value": null}),
    );
    round_trip(
        SubscribeData::new(&[EventName::State]),
        json!({"events": ["state"]}),
    );
    assert_eq!(
        ItemRef::from(&choice()),
        ItemRef {
            kind: Kind::Album,
            id: Some("a1".into()),
            title: "Blue".into(),
        }
    );
    round_trip(
        OutputsData {
            outputs: vec![OutputView {
                name: "USB DAC".into(),
            }],
            active: Some("USB DAC".into()),
            missing: None,
        },
        json!({"outputs": [{"name": "USB DAC"}], "active": "USB DAC", "missing": null}),
    );
    // A tag-only artist has no id.
    round_trip(
        Choice {
            kind: Kind::Artist,
            id: None,
            ..choice()
        },
        json!({"n": 1, "kind": "artist", "id": null, "title": "Blue", "sub": "Joni Mitchell", "year": 1971}),
    );
}

/// Every command of the design, in its order, with its exact wire form.
#[test]
fn every_command_round_trips() {
    let target = || TargetArgs {
        on: Some("kitchen".into()),
    };
    let add = |next| QueueAddArgs {
        item: None,
        kind: Some(Kind::Artist),
        query: words("nina simone"),
        next,
        pick: None,
        first: true,
    };
    let add_json = |next: bool| json!({"item": null, "kind": "artist", "query": ["nina", "simone"], "next": next, "pick": null, "first": true});
    let on = json!({"on": "kitchen"});
    let cases = [
        (
            "login.check",
            Command::LoginCheck(LoginCheckArgs {
                fingerprint: [3; 32],
            }),
            json!({"fingerprint": vec![3u8; 32]}),
        ),
        ("status", Command::Status(Empty {}), json!({})),
        (
            "play",
            Command::Play(PlayArgs {
                item: None,
                kind: Some(Kind::Album),
                query: words("kind of blue"),
                shuffle: true,
                on: Some("kitchen".into()),
                pick: Some(3),
                first: false,
            }),
            json!({"item": null, "kind": "album", "query": ["kind", "of", "blue"], "shuffle": true,
                   "on": "kitchen", "pick": 3, "first": false}),
        ),
        ("pause", Command::Pause(target()), on.clone()),
        ("toggle", Command::Toggle(target()), on.clone()),
        ("next", Command::Next(target()), on.clone()),
        ("previous", Command::Previous(target()), on.clone()),
        (
            "seek",
            Command::Seek(SeekArgs {
                to: SeekTo::Rel(-10_000),
                on: None,
            }),
            json!({"to": {"rel": -10_000}, "on": null}),
        ),
        (
            "volume",
            Command::Volume(VolumeArgs {
                to: VolTo::Abs(100),
                on: None,
            }),
            json!({"to": {"abs": 100}, "on": null}),
        ),
        ("stop", Command::Stop(target()), on),
        ("queue.list", Command::QueueList(Empty {}), json!({})),
        ("queue.add", Command::QueueAdd(add(false)), add_json(false)),
        ("queue.next", Command::QueueNext(add(true)), add_json(true)),
        (
            "queue.remove",
            Command::QueueRemove(QueueRemoveArgs {
                indexes: vec![0, 4],
                revision: Some(4),
            }),
            json!({"indexes": [0, 4], "revision": 4}),
        ),
        (
            "queue.move",
            Command::QueueMove(QueueMoveArgs {
                from: 4,
                to: 0,
                revision: None,
            }),
            json!({"from": 4, "to": 0, "revision": null}),
        ),
        (
            "queue.jump",
            Command::QueueJump(QueueJumpArgs {
                index: 2,
                revision: None,
            }),
            json!({"index": 2, "revision": null}),
        ),
        ("queue.clear", Command::QueueClear(Empty {}), json!({})),
        (
            "resolve",
            Command::Resolve(FindArgs {
                kind: None,
                query: words("blue"),
            }),
            json!({"kind": null, "query": ["blue"]}),
        ),
        (
            "search",
            Command::Search(FindArgs {
                kind: Some(Kind::Track),
                query: words("blue"),
            }),
            json!({"kind": "track", "query": ["blue"]}),
        ),
        ("devices.list", Command::DevicesList(Empty {}), json!({})),
        (
            "devices.send",
            Command::DevicesSend(SendArgs {
                to: "kitchen".into(),
            }),
            json!({"to": "kitchen"}),
        ),
        ("devices.here", Command::DevicesHere(Empty {}), json!({})),
        (
            "config.get",
            Command::ConfigGet(ConfigGetArgs { key: "name".into() }),
            json!({"key": "name"}),
        ),
        (
            "config.set",
            Command::ConfigSet(ConfigSetArgs {
                key: "name".into(),
                value: "Desk".into(),
            }),
            json!({"key": "name", "value": "Desk"}),
        ),
        ("outputs.list", Command::OutputsList(Empty {}), json!({})),
        (
            "cover",
            Command::Cover(CoverArgs { track: "t2".into() }),
            json!({"track": "t2"}),
        ),
        ("quit", Command::Quit(Empty {}), json!({})),
        (
            "subscribe",
            Command::Subscribe(SubscribeArgs::new(&[EventName::State, EventName::Underrun])),
            json!({"events": ["state", "underrun"]}),
        ),
    ];

    let names: Vec<_> = cases.iter().map(|(name, ..)| *name).collect();
    let all: Vec<_> = CommandName::ALL.iter().map(|n| n.as_str()).collect();
    assert_eq!(names, all);

    for (name, command, args) in cases {
        let request = Request::new(7, &command);
        assert_eq!(
            serde_json::to_value(&request).unwrap(),
            json!({"v": 1, "id": 7, "cmd": name, "args": args})
        );
        assert_eq!(command.name().as_str(), name);
        assert_eq!(CommandName::parse(name), Some(command.name()));
        assert_eq!(Command::from_request(&request).unwrap(), command);
    }
}

#[test]
fn every_event_round_trips() {
    let cases = [
        ("state", EventBody::State(status()), status_json()),
        (
            "track",
            EventBody::Track(TrackEvent {
                track: Some(track()),
                index: 1,
                reason: TrackReason::Ended,
            }),
            json!({"track": track_json(), "index": 1, "reason": "ended"}),
        ),
        (
            "queue",
            EventBody::Queue(QueueEvent { revision: 4 }),
            json!({"revision": 4}),
        ),
        (
            "devices",
            EventBody::Devices(DevicesData {
                devices: vec![device()],
                away: None,
            }),
            json!({"devices": [device_json()]}),
        ),
        ("underrun", EventBody::Underrun(Empty {}), json!({})),
        (
            "error",
            EventBody::Error(ErrorBody::new(ErrorCode::NotSignedIn, "Not signed in")),
            json!({"code": "not_signed_in", "message": "Not signed in", "choices": []}),
        ),
    ];

    let names: Vec<_> = cases.iter().map(|(name, ..)| *name).collect();
    let all: Vec<_> = EventName::ALL.iter().map(|n| n.as_str()).collect();
    assert_eq!(names, all);

    for (name, body, data) in cases {
        let event = Event::new(5, &body);
        assert_eq!(
            serde_json::to_value(&event).unwrap(),
            json!({"event": name, "at": 5, "data": data})
        );
        assert_eq!(EventBody::from_event(&event).unwrap(), Some(body));
    }
}

#[test]
fn newer_version_parses_and_is_refused() {
    let request: Request =
        serde_json::from_value(json!({"v": 2, "id": 7, "cmd": "deck.warp", "args": [1]})).unwrap();
    assert_eq!(check_version(request.v), Err(ErrorCode::Version));
    // The version is checked before the command and its arguments.
    let err = Command::from_request(&request).unwrap_err();
    assert_eq!(err.code, ErrorCode::Version);

    assert_eq!(check_version(PROTOCOL_VERSION), Ok(()));
    assert_eq!(check_version(0), Err(ErrorCode::Version));
}

#[test]
fn exit_codes() {
    for (code, exit) in [
        (ErrorCode::Version, 1),
        (ErrorCode::Ambiguous, 2),
        (ErrorCode::NotFound, 1),
        (ErrorCode::NotSignedIn, 5),
        (ErrorCode::NoPlayer, 4),
        (ErrorCode::DeviceOffline, 6),
        (ErrorCode::Server, 1),
        (ErrorCode::Busy, 1),
        (ErrorCode::BadArgs, 1),
        (ErrorCode::OutputLost, 1),
        (ErrorCode::KeychainLocked, 1),
        (ErrorCode::Unknown, 1),
    ] {
        assert_eq!(exit_code(&code), exit, "{code:?}");
    }
}

/// A newer v1 peer may add fields anywhere.
#[test]
fn unknown_fields_are_accepted() {
    /// `wire` with a field no v1.0 reader knows in every object.
    fn extended(wire: &Value) -> Value {
        match wire {
            Value::Object(map) => {
                let mut map: serde_json::Map<_, _> = map
                    .iter()
                    .map(|(key, value)| (key.clone(), extended(value)))
                    .collect();
                map.insert("from_the_future".into(), json!({"x": [1]}));
                Value::Object(map)
            }
            Value::Array(items) => items.iter().map(extended).collect(),
            other => other.clone(),
        }
    }
    #[track_caller]
    fn reads<T: DeserializeOwned + PartialEq + Debug>(value: T, wire: Value) {
        assert_eq!(serde_json::from_value::<T>(extended(&wire)).unwrap(), value);
    }

    reads(status(), status_json());
    reads(choice(), choice_json());
    reads(device(), device_json());
    let reply: Reply = serde_json::from_value(extended(&json!({"id": 1, "ok": false,
            "error": {"code": "ambiguous", "message": "blue", "choices": [choice_json()]}})))
    .unwrap();
    assert_eq!(reply.error.unwrap().choices, [choice()]);

    // Commands: with arguments, and with none in v1.0.
    let pause: Request = serde_json::from_value(json!({"v": 1, "id": 1, "cmd": "pause",
        "args": {"on": "kitchen", "fade_ms": 500}, "trace": "x"}))
    .unwrap();
    assert_eq!(
        Command::from_request(&pause).unwrap(),
        Command::Pause(TargetArgs {
            on: Some("kitchen".into())
        })
    );
    assert_eq!(
        Command::from_request(&request("quit", json!({"drain": true}))).unwrap(),
        Command::Quit(Empty {})
    );

    let event: Event = serde_json::from_value(
        json!({"event": "underrun", "at": 1, "data": {"deck": "a"}, "sample": 9}),
    )
    .unwrap();
    assert_eq!(
        EventBody::from_event(&event).unwrap(),
        Some(EventBody::Underrun(Empty {}))
    );
}

/// A newer v1 daemon may add events, error codes and track reasons.
#[test]
fn unknown_events_codes_and_reasons_are_readable() {
    let event: Event =
        serde_json::from_value(json!({"event": "beat", "at": 1, "data": {"n": 64}})).unwrap();
    assert_eq!(EventBody::from_event(&event).unwrap(), None);

    let error: ErrorBody =
        serde_json::from_value(json!({"code": "no_analysis", "message": "No beat grid"})).unwrap();
    assert_eq!(
        error,
        ErrorBody::new(ErrorCode::Unknown, "No beat grid"),
        "choices may be left out"
    );

    assert_eq!(
        serde_json::from_value::<TrackReason>(json!("autopilot")).unwrap(),
        TrackReason::Other
    );
}

/// A known event with data that does not fit is an error, not an unknown event.
#[test]
fn malformed_event_data_is_an_error() {
    let event = Event {
        event: "queue".into(),
        at: 1,
        data: json!({"revision": "four"}),
    };
    assert!(EventBody::from_event(&event).is_err());
}

#[test]
fn arguments_may_be_left_out() {
    // `{"cmd":"play"}` resumes.
    let play: Request = serde_json::from_value(json!({"v": 1, "id": 1, "cmd": "play"})).unwrap();
    assert_eq!(
        Command::from_request(&play).unwrap(),
        Command::Play(PlayArgs::default())
    );
    let status: Request =
        serde_json::from_value(json!({"v": 1, "id": 1, "cmd": "status"})).unwrap();
    assert_eq!(
        Command::from_request(&status).unwrap(),
        Command::Status(Empty {})
    );
    assert_eq!(
        Command::from_request(&request(
            "queue.add",
            json!({"kind": "track", "query": ["so what"]})
        ))
        .unwrap(),
        Command::QueueAdd(QueueAddArgs {
            kind: Some(Kind::Track),
            query: vec!["so what".into()],
            ..Default::default()
        })
    );
}

#[test]
fn volume_range() {
    for to in [
        json!({"abs": 0}),
        json!({"abs": 100}),
        json!({"rel": -5}),
        json!({"rel": 5}),
    ] {
        Command::from_request(&request("volume", json!({"to": to}))).unwrap();
    }
    for to in [
        json!({"abs": 101}),
        json!({"abs": 256}),
        json!({"abs": -1}),
        json!({"abs": 70.5}),
        json!({"rel": 128}),
        json!({"rel": -129}),
        json!({"abs": 5, "rel": 5}),
        json!(70),
    ] {
        refused("volume", json!({"to": to}));
    }
    let mut loud = status_json();
    loud["volume"] = json!(101);
    assert!(serde_json::from_value::<Status>(loud).is_err());
}

#[test]
fn bad_arguments_are_refused() {
    refused("deck.load", json!({}));
    refused("status", json!([]));
    refused("play", json!("blue"));
    refused("play", json!(["album", ["blue"]]));
    refused("play", json!({"kind": "label", "query": ["ecm"]}));
    refused("play", json!({"query": [""]}));
    for pick in [0, 10] {
        refused("play", json!({"query": ["blue"], "pick": pick}));
        refused(
            "queue.add",
            json!({"kind": "album", "query": ["blue"], "pick": pick}),
        );
    }
    refused("seek", json!({"to": {"abs": -1}}));
    refused("seek", json!({}));
    refused("queue.add", json!({"query": ["blue"]}));
    refused("queue.add", json!({"kind": "album", "query": []}));
    refused("search", json!({"query": [" "]}));
    refused("resolve", json!({}));
    refused("queue.remove", json!({"indexes": []}));
    refused("queue.remove", json!({"indexes": [-1]}));
    refused("queue.jump", json!({"index": -1}));
    refused("subscribe", json!({"events": ["beat"]}));
    refused("subscribe", json!({"events": []}));
}

/// `schema.json` is what scripts in other languages follow. After a protocol
/// change: `UPDATE_SCHEMA=1 cargo test -p tagave-proto`, then commit the file.
#[test]
fn schema_matches_the_committed_file() {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/schema.json");
    let schema = schema();
    if std::env::var_os("UPDATE_SCHEMA").is_some() {
        let text = serde_json::to_string_pretty(&schema).unwrap() + "\n";
        std::fs::write(path, text).unwrap();
    }
    let committed: Value =
        serde_json::from_str(&std::fs::read_to_string(path).expect("schema.json")).unwrap();
    assert!(
        committed == schema,
        "schema.json is out of date: UPDATE_SCHEMA=1 cargo test -p tagave-proto"
    );
}
