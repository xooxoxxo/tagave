//! Rules of protocol v1 that a script in any language relies on, as raw JSON.

use serde_json::{Value, json};
use tagave_proto::*;

const DAY_MS: i64 = 86_400_000;

fn parse(cmd: &str, args: &Value) -> Result<Command, ErrorBody> {
    Command::from_request(&Request {
        v: PROTOCOL_VERSION,
        id: 1,
        cmd: cmd.into(),
        args: args.clone(),
    })
}

/// `args` is accepted, and the daemon reads `key` as it was sent.
#[track_caller]
fn carries(cmd: &str, key: &str, args: Value) {
    let command = parse(cmd, &args).unwrap_or_else(|e| panic!("{cmd} {args}: {}", e.message));
    assert_eq!(
        Request::new(1, &command).args[key],
        args[key],
        "{cmd} {args}"
    );
}

#[track_caller]
fn refused(cmd: &str, args: Value) {
    match parse(cmd, &args) {
        Ok(command) => panic!("{cmd} {args} was read as {command:?}"),
        Err(e) => assert_eq!(e.code, ErrorCode::BadArgs, "{cmd} {args}"),
    }
}

fn blue() -> Value {
    json!({"kind": "album", "id": "a1", "title": "Blue"})
}

#[test]
fn an_item_is_an_exact_reference() {
    for cmd in ["play", "queue.add", "queue.next"] {
        carries(cmd, "item", json!({"item": blue()}));
        carries(
            cmd,
            "item",
            json!({"item": {"kind": "artist", "id": null, "title": "Nina Simone"}}),
        );
    }
    carries(
        "play",
        "item",
        json!({"item": blue(), "shuffle": true, "on": "kitchen"}),
    );
}

#[test]
fn an_item_excludes_a_name() {
    for cmd in ["play", "queue.add", "queue.next"] {
        refused(cmd, json!({"item": blue(), "query": ["blue"]}));
        refused(
            cmd,
            json!({"item": blue(), "kind": "album", "query": ["blue"]}),
        );
        refused(cmd, json!({"item": blue(), "kind": "album"}));
        refused(cmd, json!({"item": blue(), "pick": 1}));
        refused(cmd, json!({"item": blue(), "first": true}));
    }
}

#[test]
fn only_an_artist_item_may_lack_an_id() {
    for cmd in ["play", "queue.add"] {
        for kind in ["album", "playlist", "track"] {
            refused(
                cmd,
                json!({"item": {"kind": kind, "id": null, "title": "Blue"}}),
            );
        }
        refused(
            cmd,
            json!({"item": {"kind": "artist", "id": null, "title": " "}}),
        );
        refused(
            cmd,
            json!({"item": {"kind": "album", "id": "", "title": "Blue"}}),
        );
    }
}

#[test]
fn play_without_a_name_only_resumes() {
    for args in [
        json!({"kind": "album"}),
        json!({"pick": 1}),
        json!({"first": true}),
        json!({"shuffle": true}),
    ] {
        refused("play", args);
    }
    carries("play", "on", json!({"on": "kitchen"}));
}

#[test]
fn blank_devices_are_refused() {
    for blank in ["", "  "] {
        for cmd in ["play", "pause", "toggle", "next", "previous", "stop"] {
            refused(cmd, json!({"on": blank}));
        }
        refused("seek", json!({"to": {"abs": 0}, "on": blank}));
        refused("volume", json!({"to": {"abs": 0}, "on": blank}));
        refused("devices.send", json!({"to": blank}));
    }
}

#[test]
fn seek_stays_within_a_day() {
    for to in [
        json!({"abs": DAY_MS}),
        json!({"rel": DAY_MS}),
        json!({"rel": -DAY_MS}),
    ] {
        carries("seek", "to", json!({"to": to}));
    }
    for to in [
        json!({"abs": DAY_MS + 1}),
        json!({"rel": DAY_MS + 1}),
        json!({"rel": -DAY_MS - 1}),
        json!({"rel": i64::MIN}),
    ] {
        refused("seek", json!({"to": to}));
    }
}

#[test]
fn queue_edits_may_name_a_revision() {
    for (cmd, mut args) in [
        ("queue.remove", json!({"indexes": [1]})),
        ("queue.move", json!({"from": 1, "to": 0})),
        ("queue.jump", json!({"index": 1})),
    ] {
        parse(cmd, &args).unwrap();
        args["revision"] = json!(4);
        carries(cmd, "revision", args);
    }
}

#[test]
fn subscribe_skips_unknown_events() {
    let asked = json!({"events": ["queue", "beat", "state", "queue"]});
    let Ok(Command::Subscribe(args)) = parse("subscribe", &asked) else {
        panic!("{asked} was refused");
    };
    assert_eq!(args.accepted(), [EventName::State, EventName::Queue]);
}

#[test]
fn subscribe_answers_with_the_accepted_events() {
    assert_eq!(
        schema()["x-commands"]["subscribe"]["reply"],
        json!({"$ref": "#/$defs/SubscribeData"})
    );
}

/// The fixed values in `def`, and whether it also takes any other string.
fn values(def: &str) -> (Vec<String>, bool) {
    fn collect(schema: &Value, known: &mut Vec<String>, open: &mut bool) {
        if let Some(branches) = schema.get("anyOf").or(schema.get("oneOf")) {
            for branch in branches.as_array().unwrap() {
                collect(branch, known, open);
            }
        } else if let Some(value) = schema.get("const") {
            known.push(value.as_str().unwrap().into());
        } else if let Some(all) = schema.get("enum") {
            known.extend(
                all.as_array()
                    .unwrap()
                    .iter()
                    .map(|v| v.as_str().unwrap().into()),
            );
        } else {
            *open |= schema["type"] == "string";
        }
    }
    let (mut known, mut open) = (Vec::new(), false);
    collect(&schema()["$defs"][def], &mut known, &mut open);
    known.sort();
    (known, open)
}

/// The schema is open exactly where the Rust reader is.
#[test]
fn schema_and_reader_agree_on_open_enums() {
    let (codes, open) = values("ErrorCode");
    assert!(open, "a future error code must validate");
    assert_eq!(codes.len(), 10);
    assert!(
        !codes.contains(&"unknown".into()),
        "`unknown` is never sent"
    );
    serde_json::from_value::<ErrorCode>(json!("from_the_future")).unwrap();

    let (reasons, open) = values("TrackReason");
    assert!(open, "a future reason must validate");
    assert_eq!(reasons.len(), 7);
    serde_json::from_value::<TrackReason>(json!("from_the_future")).unwrap();

    assert_eq!(
        values("PlayState"),
        (
            ["paused", "playing", "stopped"].map(String::from).into(),
            false
        )
    );
    serde_json::from_value::<PlayState>(json!("from_the_future")).unwrap_err();
    assert_eq!(
        values("Kind"),
        (
            ["album", "artist", "playlist", "track"]
                .map(String::from)
                .into(),
            false
        )
    );
    serde_json::from_value::<Kind>(json!("from_the_future")).unwrap_err();
}
