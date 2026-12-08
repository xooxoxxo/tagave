//! The table in the module's comment, without a player or a server.

use super::*;
use crate::player::shared::Handoff;

const ME: &str = "desk";
const OTHER: &str = "kitchen";

fn ms(ms: u64) -> Duration {
    Duration::from_millis(ms)
}

fn list(ids: &str) -> Vec<String> {
    ids.split_whitespace().map(String::from).collect()
}

fn read(device: Option<&str>, revision: u64, age: Option<i64>) -> QueueState {
    let mut queue: QueueState = serde_json::from_value(serde_json::json!({
        "items": [], "context": null, "index": 0, "positionMs": 0,
        "deviceId": device, "revision": revision,
    }))
    .unwrap();
    queue.age_ms = age;
    queue
}

/// `owner` had `a b c` at revision 5, as far as was known when play was
/// pressed, 10 s on the clock.
fn pressed(held: bool, owner: &str) -> Shared {
    let mut shared = Shared::default();
    shared.revision = 5;
    shared.known = Some(Known {
        device: owner.into(),
        context: None,
        ids: list("a b c"),
    });
    shared.new_claim(held, ms(10_000));
    shared
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum At {
    Ready,
    Sent,
    Check,
}

fn at(stage: At) -> Shared {
    let mut shared = pressed(stage == At::Check, ME);
    if stage == At::Sent {
        assert_eq!(shared.send_claim(ms(10_000)), Some(1));
    }
    shared
}

fn stage(shared: &Shared) -> Option<At> {
    shared.claim.as_ref().map(|claim| match claim.stage {
        Stage::Ready(_) => At::Ready,
        Stage::Sent => At::Sent,
        Stage::Check => At::Check,
    })
}

#[test]
fn what_an_event_does_to_a_claim() {
    use At::{Check, Ready, Sent};
    type Event = fn(&mut Shared);
    let handed: Event = |s| {
        s.handoff = Some(Handoff {
            n: 1,
            index: 0,
            position_ms: 0,
            revision: None,
        });
        s.claim_handed();
    };
    let rows: [(&str, Event, [Option<At>; 3]); 6] = [
        (
            "edit or save",
            |s| s.claim.as_mut().unwrap().note(6),
            [Some(Ready), Some(Sent), Some(Check)],
        ),
        (
            "play",
            |s| s.claim_heard(6),
            [Some(Check), Some(Sent), Some(Check)],
        ),
        ("handoff", handed, [None, Some(Sent), None]),
        (
            "clear",
            Shared::claim_cleared,
            [Some(Ready), Some(Sent), None],
        ),
        ("sign-out", Shared::let_go, [None, None, None]),
        (
            "new play",
            |s| s.new_claim(false, ms(10_100)),
            [Some(Ready); 3],
        ),
    ];
    for (name, event, wanted) in rows {
        for (from, wanted) in [Ready, Sent, Check].into_iter().zip(wanted) {
            let mut shared = at(from);
            event(&mut shared);
            assert_eq!(stage(&shared), wanted, "{name}, {from:?}");
        }
    }
    // the answer of a write that was already sent does not come
    for (name, event, wanted) in [
        ("nothing", (|_| {}) as Event, Some(Check)),
        ("play", |s| s.claim_heard(6), Some(Check)),
        ("handoff", handed, None),
        ("clear", Shared::claim_cleared, None),
    ] {
        let mut shared = at(Sent);
        event(&mut shared);
        shared.check_claim();
        assert_eq!(stage(&shared), wanted, "{name}");
    }
}

#[test]
fn a_heard_play_makes_the_read_under_way_too_old() {
    let mut shared = at(At::Check);
    let before = shared.claim.as_ref().unwrap().wants();
    shared.claim_heard(6);
    assert_ne!(shared.claim.as_ref().unwrap().wants(), before);
    // pressed again: that play is older
    shared.new_claim(true, ms(11_000));
    assert_eq!(shared.meanwhile, None);
}

/// The clock here counts sleep.
#[test]
fn a_claim_that_waited_is_not_sent_unread() {
    for (now, sent) in [
        (10_000, true),
        (15_000, true),
        (15_001, false),
        (9_000_000, false),
    ] {
        let mut shared = at(At::Ready);
        assert_eq!(shared.send_claim(ms(now)).is_some(), sent, "{now}");
        assert_eq!(
            stage(&shared),
            Some(if sent { At::Sent } else { At::Check })
        );
    }
    let mut shared = at(At::Ready);
    shared.claim_cleared();
    assert_eq!(shared.send_claim(ms(16_000)), None);
    assert_eq!(stage(&shared), None);
}

struct Case {
    held: bool,
    /// Who had the queue when play was pressed.
    owner: &'static str,
    playing: bool,
    heard: bool,
    /// How long ago play was pressed.
    since: u64,
}

#[test]
fn what_a_read_decides() {
    use Verdict::{Confirm, Merge, Send, Yield};
    const HELD: Case = Case {
        held: true,
        owner: ME,
        playing: true,
        heard: false,
        since: 100,
    };
    const LATE: Case = Case {
        since: 6000,
        ..HELD
    };
    const NEW: Case = Case {
        held: false,
        owner: OTHER,
        ..LATE
    };
    const MINE: Case = Case { owner: ME, ..NEW };
    let (me, other) = (Some(ME), Some(OTHER));
    // the queue here is `x y` for a new play, else `a b c`
    let rows = [
        (
            "held: nothing changed",
            HELD,
            me,
            5,
            "a b c",
            Some(9000),
            Confirm,
        ),
        ("held: edited", HELD, me, 6, "a b c d", Some(0), Merge),
        ("held: edited, late", LATE, me, 6, "d", Some(0), Merge),
        (
            "held: edited, paused again",
            Case {
                playing: false,
                ..LATE
            },
            me,
            6,
            "a b",
            Some(0),
            Merge,
        ),
        ("held: emptied", HELD, me, 6, "", Some(0), Yield),
        ("held: cleared unheard", HELD, None, 0, "", None, Send),
        (
            "held: cleared unheard, paused",
            Case {
                playing: false,
                ..HELD
            },
            None,
            0,
            "",
            None,
            Yield,
        ),
        ("held: unheard play", HELD, other, 6, "x", Some(0), Send),
        (
            "held: unheard play, no age",
            HELD,
            other,
            6,
            "x",
            None,
            Send,
        ),
        (
            "held: unheard play, paused",
            Case {
                playing: false,
                ..HELD
            },
            other,
            6,
            "x",
            Some(9000),
            Yield,
        ),
        (
            "held, late: newer unheard play",
            LATE,
            other,
            6,
            "x",
            Some(4000),
            Yield,
        ),
        (
            "held, late: older unheard play",
            LATE,
            other,
            6,
            "x",
            Some(6000),
            Send,
        ),
        (
            "held, 3 s: unheard play, saved since",
            Case {
                since: 3000,
                ..HELD
            },
            other,
            7,
            "x",
            Some(0),
            Send,
        ),
        ("held, late: no age", LATE, other, 6, "x", None, Yield),
        (
            "held: play heard, newer",
            Case {
                heard: true,
                ..HELD
            },
            other,
            6,
            "x",
            Some(50),
            Yield,
        ),
        (
            "held: play heard late, older",
            Case {
                heard: true,
                ..HELD
            },
            other,
            6,
            "x",
            Some(5000),
            Send,
        ),
        ("new: answer lost", NEW, me, 6, "x y", Some(0), Confirm),
        (
            "new: nothing happened",
            NEW,
            other,
            5,
            "a b c",
            Some(0),
            Send,
        ),
        (
            "new: paused",
            Case {
                playing: false,
                ..NEW
            },
            other,
            5,
            "a b c",
            Some(9000),
            Yield,
        ),
        (
            "new: its save or edit, unheard",
            NEW,
            other,
            7,
            "a b c d",
            Some(0),
            Send,
        ),
        (
            "new: played again, heard",
            Case { heard: true, ..NEW },
            other,
            7,
            "a b c",
            Some(0),
            Yield,
        ),
        (
            "new: newer play, unheard",
            NEW,
            other,
            6,
            "z",
            Some(4000),
            Yield,
        ),
        (
            "new: older play, unheard",
            NEW,
            other,
            6,
            "z",
            Some(6000),
            Send,
        ),
        (
            "new: older play, heard late",
            Case { heard: true, ..NEW },
            other,
            6,
            "z",
            Some(6000),
            Send,
        ),
        ("new: cleared unheard", NEW, None, 0, "", None, Send),
        (
            "new over mine: old queue edited",
            MINE,
            me,
            6,
            "a b c d",
            Some(0),
            Send,
        ),
        (
            "new over mine: old queue emptied",
            MINE,
            me,
            6,
            "",
            Some(0),
            Send,
        ),
        (
            "new over mine, paused",
            Case {
                playing: false,
                ..MINE
            },
            me,
            5,
            "a b c",
            Some(0),
            Send,
        ),
        (
            "new over mine: handed here since",
            MINE,
            me,
            6,
            "z",
            Some(1000),
            Merge,
        ),
    ];
    for (name, case, device, revision, theirs, age, wanted) in rows {
        let shared = pressed(case.held, case.owner);
        let ours = list(if case.held { "a b c" } else { "x y" });
        let here = Here {
            me: ME,
            ids: &ours,
            playing: case.playing,
            heard: case.heard,
            now: ms(10_000 + case.since),
        };
        let queue = read(device, revision, age);
        let verdict = shared.claim.unwrap().decide(&queue, &list(theirs), &here);
        assert_eq!(verdict, wanted, "{name}");
    }
}

/// Every write since the play was heard of, and none was a play.
#[test]
fn edits_and_saves_that_were_heard_are_no_play() {
    for (events, wanted) in [(vec![6, 7], Verdict::Send), (vec![7], Verdict::Yield)] {
        let mut claim = pressed(false, OTHER).claim.unwrap();
        for revision in events {
            claim.note(revision);
        }
        let here = Here {
            me: ME,
            ids: &list("x"),
            playing: true,
            heard: false,
            now: ms(15_000),
        };
        let queue = read(Some(OTHER), 7, Some(0));
        assert_eq!(claim.decide(&queue, &list("z"), &here), wanted);
    }
}

#[test]
fn an_older_play_that_got_through_takes_nothing_back() {
    let mut shared = pressed(false, OTHER);
    let claim = shared.claim.as_mut().unwrap();
    claim.older_done(6);
    assert_eq!(claim.heard, 6);
    claim.note(7);
    claim.older_done(6);
    assert_eq!(claim.heard, 7);
    // the revisions started again
    shared.claim_cleared();
    let claim = shared.claim.as_mut().unwrap();
    claim.older_done(8);
    assert_eq!(claim.heard, 0);
}
