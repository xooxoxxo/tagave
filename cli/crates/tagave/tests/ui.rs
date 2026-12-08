//! The now-playing screen without a terminal or a daemon: what it draws, and
//! what its keys ask for.

use std::sync::Arc;
use std::time::{Duration, Instant};

use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use ratatui::Terminal;
use ratatui::backend::TestBackend;
use ratatui::buffer::Buffer;
use ratatui::layout::Rect;
use ratatui::style::Color;
use serde_json::{Value, json};
use tagave::ui::app::{App, Look, Request, Settings, To, View};
use tagave::ui::art::{self, Protocol};
use tagave::ui::draw;
use tagave::ui::input::{In, Parser};
use tagave::ui::keys::{Action, Keys, Scope};
use tagave::ui::link::Heard;
use tagave::ui::term::Env;
use tagave::ui::theme::{Colours, Depth, Theme};
use tagave_proto::{Command, ErrorBody, ErrorCode, EventBody, Status};

const COVER: &[u8] = include_bytes!("fixtures/cover.jpg");
const URL: &str = "/api/v1/images/album/a";

fn track(n: usize, title: &str) -> Value {
    json!({ "id": format!("t{n}"), "title": title, "artist": "Miles Davis",
        "album": "Kind of Blue", "year": 1959, "track_no": n,
        "duration_ms": 562_000, "cover_url": URL })
}

fn status(title: &str) -> Value {
    json!({ "state": "playing", "position_ms": 252_000, "volume": 70,
        "track": track(2, title), "index": 1,
        "device": { "id": "desk", "name": "Desk" }, "here": true })
}

fn queue() -> Value {
    let titles = [
        "So What",
        "Freddie Freeloader",
        "Blue in Green",
        "All Blues",
    ];
    let items: Vec<_> = (1..)
        .zip(titles)
        .map(|(n, title)| track(n, title))
        .collect();
    json!({ "revision": 3, "index": 1, "items": items })
}

fn devices() -> Value {
    let device = |n: u32, id: &str, name: &str, online: bool, playing: bool| {
        json!({ "n": n, "id": id, "name": name, "online": online, "playing": playing,
            "blocked": false, "here": id == "desk" })
    };
    json!({ "devices": [
        device(1, "desk", "Desk", true, true),
        device(2, "kitchen", "Kitchen", true, false),
        device(3, "phone", "Phone", false, false),
    ]})
}

struct Ui {
    app: App,
    now: Instant,
    size: (u16, u16),
}

impl Ui {
    /// Connected, playing the second of four tracks.
    fn new(width: u16, height: u16) -> Self {
        let mut ui = Self::empty(width, height, Look::default());
        ui.fill();
        ui
    }

    fn empty(width: u16, height: u16, look: Look) -> Self {
        let now = Instant::now();
        let mut app = App::new(look, now);
        app.resize(width, height);
        Self {
            app,
            now,
            size: (width, height),
        }
    }

    fn fill(&mut self) {
        self.heard(Heard::Up);
        self.reply(To::Status(0), Ok(status("Freddie Freeloader")));
        self.reply(To::Queue, Ok(queue()));
        self.reply(To::Devices(0), Ok(devices()));
        self.app.take();
    }

    fn heard(&mut self, heard: Heard) {
        self.app.heard(heard, self.now);
    }

    fn reply(&mut self, to: To, answer: Result<Value, ErrorBody>) {
        self.heard(Heard::Reply(to, answer));
    }

    fn state(&mut self, status: Value) {
        let status: Status = serde_json::from_value(status).unwrap();
        self.heard(Heard::Event(EventBody::State(status)));
    }

    /// The layout set to panes, and the cover there.
    fn panes(&mut self) {
        self.heard(Heard::Settings(Settings {
            panes: true,
            ..Settings::default()
        }));
        let cover = art::decode(COVER).unwrap();
        self.heard(Heard::Cover(URL.into(), Some(Arc::new(cover))));
        self.app.take();
    }

    /// True when the key leaves the screen.
    fn code(&mut self, code: KeyCode) -> bool {
        self.app
            .key(KeyEvent::new(code, KeyModifiers::NONE), self.now)
    }

    fn press(&mut self, keys: &str) -> bool {
        let mut left = false;
        for c in keys.chars() {
            left |= self.code(KeyCode::Char(c));
        }
        left
    }

    fn sent(&mut self) -> Vec<Value> {
        let wire = |request: Request| {
            let wire = tagave_proto::Request::new(1, &request.command);
            let wire = serde_json::to_value(wire).unwrap();
            json!([wire["cmd"], wire["args"]])
        };
        self.app.take().into_iter().map(wire).collect()
    }

    fn buffer(&self) -> Buffer {
        let mut terminal = Terminal::new(TestBackend::new(self.size.0, self.size.1)).unwrap();
        terminal
            .draw(|frame| {
                let area = frame.area();
                draw::draw(&self.app, area, frame.buffer_mut(), self.now);
            })
            .unwrap();
        terminal.backend().buffer().clone()
    }

    /// The rows, without the blanks at their ends.
    fn rows(&self) -> Vec<String> {
        let buffer = self.buffer();
        let width = usize::from(buffer.area.width);
        let rows = buffer.content.chunks(width.max(1));
        rows.map(|row| {
            let mut text = String::new();
            let mut skip = 0;
            for cell in row {
                if skip == 0 {
                    text += cell.symbol();
                    skip = unicode_width::UnicodeWidthStr::width(cell.symbol());
                }
                skip = skip.saturating_sub(1);
            }
            text.trim_end().to_owned()
        })
        .collect()
    }

    fn text(&self) -> String {
        self.rows().join("\n")
    }
}

/// Each row of `wanted` on the screen, in this order, rows without text left out.
#[track_caller]
fn same(ui: &Ui, wanted: &str) {
    let rows = ui.rows();
    let got: Vec<_> = rows.iter().filter(|row| !row.is_empty()).collect();
    let wanted: Vec<_> = wanted.lines().filter(|row| !row.is_empty()).collect();
    assert_eq!(got, wanted, "\n{}", ui.text());
}

const COLUMN: &str = "
                                            Kind of Blue
                                         Miles Davis · 1959
                                       2  Freddie Freeloader
                          ━━━━━━━━━━━━━━━━━━━━━━──────────────────────────
                          4:12                                        9:22
                                     ▶  This terminal   vol 70
              space play   n next   p prev   / search   tab queue   v devices   ? keys
";

const NARROW: &str = "
                   Kind of Blue
                Miles Davis · 1959
              2  Freddie Freeloader
  ━━━━━━━━━━━━━━━━━━━━━─────────────────────────
  4:12                                      9:22
            ▶  This terminal   vol 70
 space play   n next   p prev   / search   ? keys
";

#[test]
fn column_playing() {
    same(&Ui::new(100, 24), COLUMN);
    same(&Ui::new(50, 20), NARROW);
    // centred from top to bottom, in the rows above the keys
    let rows = Ui::new(100, 24).rows();
    assert!(rows[7].contains("Kind of Blue") && rows[14].contains("This terminal"));
}

#[test]
fn panes_playing() {
    let mut ui = Ui::new(100, 24);
    ui.panes();
    let rows = ui.rows();
    assert_eq!(
        rows[0],
        format!("┌{}┐ ┌ Queue {}┐", "─".repeat(47), "─".repeat(41))
    );
    let left = format!("│  {}           │", "▀".repeat(34));
    assert_eq!(
        rows[2],
        format!("{left} │ ▶  2  Freddie Freeloader                  9:22 │")
    );
    assert_eq!(rows[17].chars().take(49).collect::<String>(), left);
    let left = |row: usize| rows[row].chars().take(49).collect::<String>();
    assert_eq!(left(19), format!("│  {:<45}│", "Freddie Freeloader"));
    assert_eq!(
        left(20),
        format!("│  {:<45}│", "Miles Davis · Kind of Blue")
    );
    assert_eq!(
        left(21),
        format!("│  {}{} 4:12  │", "━".repeat(17), "─".repeat(21))
    );
    assert_eq!(
        rows[23],
        " ▶ This terminal · vol 70                         devices: Kitchen"
    );
    // the cover's four colours: red, green, blue, white
    let buffer = ui.buffer();
    let near = |x: u16, y: u16, wanted: (i32, i32, i32)| {
        let Color::Rgb(r, g, b) = buffer[(x, y)].bg else {
            panic!("no colour at {x},{y}");
        };
        let off = (i32::from(r) - wanted.0).abs()
            + (i32::from(g) - wanted.1).abs()
            + (i32::from(b) - wanted.2).abs();
        assert!(off < 60, "{:?} at {x},{y}", (r, g, b));
    };
    near(6, 4, (220, 40, 40));
    near(32, 4, (40, 200, 40));
    near(6, 14, (40, 40, 220));
    near(32, 14, (230, 230, 230));
}

#[test]
fn panes_need_sixty_columns() {
    let mut ui = Ui::new(50, 20);
    ui.panes();
    same(&ui, NARROW);
    assert!(ui.app.panes, "still set");
    assert_eq!(ui.sent(), [json!(null); 0]);
    ui.app.resize(60, 20);
    ui.size = (60, 20);
    assert!(ui.text().contains("┌ Queue "));
}

#[test]
fn queue_view() {
    for (width, height, wanted) in [
        (
            100,
            24,
            "
             1  So What                                                  Miles Davis  9:22
          ▶  2  Freddie Freeloader                                       Miles Davis  9:22
             3  Blue in Green                                            Miles Davis  9:22
             4  All Blues                                                Miles Davis  9:22
                            enter play   d remove   J/K move   esc back
",
        ),
        (
            50,
            20,
            "
   1  So What                                 9:22
▶  2  Freddie Freeloader                      9:22
   3  Blue in Green                           9:22
   4  All Blues                               9:22
   enter play   d remove   J/K move   esc back
",
        ),
    ] {
        let mut ui = Ui::new(width, height);
        ui.code(KeyCode::Tab);
        same(&ui, wanted);
    }
}

#[test]
fn devices_view() {
    for (width, height, wanted) in [
        (
            100,
            24,
            "
          ▶  1  Desk     this terminal
             2  Kitchen
             3  Phone    offline
                                enter play there   h here   esc back
",
        ),
        (
            50,
            20,
            "
▶  1  Desk     this terminal
   2  Kitchen
   3  Phone    offline
       enter play there   h here   esc back
",
        ),
    ] {
        let mut ui = Ui::new(width, height);
        ui.press("v");
        same(&ui, wanted);
    }
}

#[test]
fn another_device_plays() {
    let mut ui = Ui::new(100, 24);
    let mut status = status("So What");
    status["here"] = json!(false);
    status["index"] = json!(-1);
    status["device"] = json!({ "id": "kitchen", "name": "Kitchen" });
    status["position_ms"] = json!(10_000);
    ui.state(status);
    let text = ui.text();
    assert!(text.contains("▶  Kitchen   vol 70"), "{text}");
    ui.now += Duration::from_millis(5_500);
    assert!(ui.text().contains("0:15 "), "{}", ui.text());
    // as the commands do: the device that plays
    ui.press(" ");
    assert_eq!(ui.sent(), [json!(["toggle", { "on": null }])]);
    ui.code(KeyCode::Tab);
    assert!(!ui.text().contains('▶'), "nothing of this queue plays");
}

#[test]
fn the_position_moves() {
    let mut ui = Ui::new(100, 24);
    let wake = ui.app.wake(ui.now).unwrap() - ui.now;
    assert!(wake > Duration::from_millis(900) && wake < Duration::from_millis(1100));
    ui.now += Duration::from_secs(3);
    assert!(ui.text().contains("4:15 "));
    // never past the end
    ui.now += Duration::from_secs(3600);
    assert!(
        ui.text()
            .contains("9:22                                        9:22")
    );
    let mut paused = status("So What");
    paused["state"] = json!("paused");
    ui.state(paused);
    assert_eq!(ui.app.wake(ui.now), None, "nothing to draw");
    assert!(ui.text().contains("‖  This terminal"));
}

#[test]
fn an_answer_that_never_comes_does_not_spin() {
    let mut ui = Ui::new(100, 24);
    ui.code(KeyCode::Tab);
    ui.press("d");
    ui.press("vh");
    ui.now += Duration::from_secs(30);
    ui.app.tick(ui.now);
    ui.app.tick(ui.now);
    let wake = ui.app.wake(ui.now);
    assert!(wake.is_none_or(|at| at > ui.now));
    assert!(ui.text().contains("waiting…"));
}

#[test]
fn no_color() {
    let look = Look {
        light: false,
        depth: Depth::of(Some("1"), Some("truecolor")),
        art: Protocol::Off,
    };
    for panes in [false, true] {
        let mut ui = Ui::empty(100, 24, look);
        ui.fill();
        if panes {
            ui.panes();
        }
        ui.code(KeyCode::Tab);
        let buffer = ui.buffer();
        for cell in &buffer.content {
            assert_eq!((cell.fg, cell.bg), (Color::Reset, Color::Reset));
        }
        assert!(!ui.text().contains('▀'));
    }
    let set = Env {
        no_color: Some("1".into()),
        ..Env::default()
    };
    assert_eq!(set.protocol(true), Protocol::Off);
    let empty = Env {
        no_color: Some(String::new()),
        ..Env::default()
    };
    assert_eq!(
        empty.protocol(true),
        Protocol::Kitty,
        "empty does not count"
    );
}

#[test]
fn layout_key() {
    let mut ui = Ui::new(100, 24);
    ui.press("L");
    assert!(ui.text().contains("┌ Queue "));
    let set = |value| json!(["config.set", { "key": "layout", "value": value }]);
    let sent = ui.sent();
    assert_eq!(sent[0], set("panes"));
    assert_eq!(sent[1], json!(["cover", { "track": "t2" }]));
    ui.press("L");
    assert_eq!(ui.sent(), [set("column")]);
    same(&ui, COLUMN);
}

#[test]
fn keys_send_commands() {
    let mut ui = Ui::new(100, 24);
    for (keys, wanted) in [
        (" ", json!(["toggle", { "on": null }])),
        ("n", json!(["next", { "on": null }])),
        ("p", json!(["previous", { "on": null }])),
    ] {
        ui.press(keys);
        assert_eq!(ui.sent(), [wanted]);
    }
    ui.code(KeyCode::Right);
    ui.code(KeyCode::Left);
    ui.press("+-");
    let commands: Vec<_> = ui.app.take().into_iter().map(|r| r.command).collect();
    assert!(matches!(
        &commands[..],
        [
            Command::Seek(_),
            Command::Seek(_),
            Command::Volume(_),
            Command::Volume(_)
        ]
    ));
}

#[test]
fn leaving_sends_nothing() {
    for code in [KeyCode::Char('q'), KeyCode::Esc] {
        let mut ui = Ui::new(100, 24);
        assert!(ui.code(code));
        assert_eq!(ui.sent(), [json!(null); 0]);
    }
    let mut ui = Ui::new(100, 24);
    let ctrl_c = KeyEvent::new(KeyCode::Char('c'), KeyModifiers::CONTROL);
    ui.press("/x");
    assert!(ui.app.key(ctrl_c, ui.now), "in the search field too");
    assert_eq!(ui.sent(), [json!(null); 0]);
}

#[test]
fn esc_goes_back_first() {
    for key in ['v', '?', '/'] {
        let mut ui = Ui::new(100, 24);
        ui.press(&key.to_string());
        assert_ne!(ui.app.view, View::Main);
        assert!(!ui.code(KeyCode::Esc));
        assert_eq!(ui.app.view, View::Main);
        assert!(ui.code(KeyCode::Esc));
    }
}

#[test]
fn search() {
    let mut ui = Ui::new(100, 24);
    assert!(!ui.press("/q blue"), "q is text");
    assert!(ui.text().contains("/ q blue"));
    assert_eq!(ui.sent(), [json!(null); 0]);
    ui.code(KeyCode::Enter);
    let request = ui.app.take().remove(0);
    assert_eq!(request.to, To::Find(1));
    assert!(ui.text().contains("waiting…"));
    let choice = |n: u32, id: &str, title: &str| json!({ "n": n, "kind": "album", "id": id, "title": title, "sub": "Miles Davis", "year": 1959 });
    let results = [
        choice(1, "a", "Kind of Blue"),
        choice(2, "b", "Blue\u{1b}[31m Haze"),
    ];
    ui.reply(request.to, Ok(json!({ "results": results })));
    let text = ui.text();
    assert!(
        text.contains("1  Kind of Blue") && text.contains("Blue[31m Haze"),
        "{text}"
    );
    ui.press("2");
    let Command::Play(play) = ui.app.take().remove(0).command else {
        panic!("not a play");
    };
    let choice: tagave_proto::Choice = serde_json::from_value(results[1].clone()).unwrap();
    assert_eq!(play.item, Some(tagave_proto::ItemRef::from(&choice)));
    assert_eq!(play.on, None);

    // an answer to an older search is not shown
    ui.press("/x");
    ui.code(KeyCode::Enter);
    ui.reply(To::Find(1), Ok(json!({ "results": [] })));
    assert!(ui.text().contains("waiting…"));
}

#[test]
fn queue_edits_wait_for_each_other() {
    let mut ui = Ui::new(100, 24);
    ui.code(KeyCode::Tab);
    ui.press("jd");
    let remove = |index: u32, revision: u64| json!(["queue.remove", { "indexes": [index], "revision": revision }]);
    assert_eq!(ui.sent(), [remove(2, 3)]);
    ui.press("d");
    assert_eq!(ui.sent(), [json!(null); 0], "until the queue is read again");
    let mut after = queue();
    after["items"].as_array_mut().unwrap().remove(2);
    after["revision"] = json!(4);
    ui.reply(To::Queue, Ok(after));
    assert_eq!(ui.sent(), [remove(2, 4)], "the entry after it");
}

#[test]
fn a_queue_that_changed() {
    let mut ui = Ui::new(100, 24);
    ui.code(KeyCode::Tab);
    ui.press("dd");
    ui.app.take();
    ui.reply(To::Edit, Err(ErrorBody::new(ErrorCode::Busy, "Busy")));
    assert!(ui.text().contains("The queue changed"));
    assert_eq!(ui.sent(), [json!(["queue.list", {}])], "and no second edit");
    ui.now += Duration::from_secs(6);
    ui.app.tick(ui.now);
    assert!(!ui.text().contains("The queue changed"));
}

#[test]
fn music_goes_to_a_device() {
    let mut ui = Ui::new(100, 24);
    ui.press("vj");
    ui.app.take();
    ui.code(KeyCode::Enter);
    assert_eq!(ui.sent(), [json!(["devices.send", { "to": "kitchen" }])]);
    let kitchen = json!({ "id": "kitchen", "name": "Kit\u{202e}chen" });
    ui.reply(
        To::Go,
        Ok(json!({ "device": kitchen, "waiting_for_tap": true })),
    );
    assert!(
        ui.text().contains("Kitchen: waiting for a tap"),
        "{}",
        ui.text()
    );
}

#[test]
fn what_went_wrong_shows() {
    let mut ui = Ui::new(100, 24);
    ui.heard(Heard::Down("The player stopped".into()));
    let text = ui.text();
    assert!(
        text.contains("The player stopped") && !text.contains("Freddie"),
        "{text}"
    );
    assert_eq!(ui.sent(), [json!(null); 0], "nothing starts it");
    assert!(ui.press("q"));

    ui.heard(Heard::Up);
    let status_read = ui
        .app
        .take()
        .into_iter()
        .any(|r| matches!(r.command, Command::Status(_)));
    assert!(status_read && !ui.text().contains("The player stopped"));

    ui.reply(
        To::Status(0),
        Err(ErrorBody::new(ErrorCode::NotSignedIn, "Not signed in")),
    );
    assert!(ui.text().contains("Not signed in"));
    ui.reply(
        To::Devices(0),
        Err(ErrorBody::new(
            ErrorCode::Server,
            "No answer from music.example",
        )),
    );
    assert!(ui.text().contains("No answer from music.example"));
    let devices = serde_json::from_value(devices()).unwrap();
    ui.heard(Heard::Event(EventBody::Devices(devices)));
    assert!(!ui.text().contains("No answer"));
    assert_eq!(ui.sent(), [json!(["status", {}])]);
}

#[test]
fn server_text_is_cleaned_and_cut_by_width() {
    let title =
        "\u{1b}]0;x\u{7}\u{202e}東京の夜に降る雪の静かな歌と長い長い題名と続く続く続く続く続く";
    for (width, panes) in [
        (100, false),
        (100, true),
        (61, true),
        (50, false),
        (21, false),
    ] {
        let mut ui = Ui::new(width, 20);
        if panes {
            ui.panes();
        }
        ui.state(status(title));
        let mut list = queue();
        list["items"][1] = track(2, title);
        ui.reply(To::Queue, Ok(list));
        for view in ["", "\t"] {
            if !view.is_empty() {
                ui.code(KeyCode::Tab);
            }
            let text = ui.text();
            assert!(text.contains("東京"), "{text}");
            assert!(!text.contains(['\u{1b}', '\u{7}', '\u{202e}']));
            if panes {
                // the frames stay whole
                for row in &ui.rows()[1..18] {
                    assert!(
                        row.ends_with('│') && row.matches('│').count() == 4,
                        "{text}"
                    );
                }
            }
        }
    }
}

#[test]
fn every_size_draws() {
    for look in [
        Look::default(),
        Look {
            art: Protocol::Kitty,
            ..Look::default()
        },
    ] {
        for (width, height) in (0..70).flat_map(|w| (0..14).map(move |h| (w, h))) {
            let mut ui = Ui::empty(width, height, look);
            let draw = |ui: &Ui| {
                let area = Rect::new(0, 0, width, height);
                let drawn = draw::draw(&ui.app, area, &mut Buffer::empty(area), ui.now);
                if let Some((x, y)) = drawn.cursor {
                    assert!(x < width && y < height, "{width}x{height}");
                }
                if let Some(art) = drawn.art {
                    assert_eq!(art.intersection(area), art);
                }
            };
            draw(&ui);
            ui.fill();
            for panes in [false, true] {
                if panes {
                    ui.panes();
                }
                draw(&ui);
                for key in ["v", "?", "/東京 blue and then some"] {
                    ui.press(key);
                    draw(&ui);
                    ui.code(KeyCode::Esc);
                }
                ui.code(KeyCode::Tab);
                draw(&ui);
                ui.code(KeyCode::Esc);
            }
            ui.heard(Heard::Down("The player stopped".into()));
            draw(&ui);
        }
    }
}

#[test]
fn rebound_keys() {
    let set = |key: &str, value: &str| (key.to_owned(), value.to_owned());
    let mut ui = Ui::new(100, 24);
    ui.heard(Heard::Settings(Settings {
        keys: vec![set("toggle", "x"), set("next", "nonsense")],
        ..Settings::default()
    }));
    ui.press("x");
    assert_eq!(ui.sent(), [json!(["toggle", { "on": null }])]);
    ui.press("n");
    assert_eq!(
        ui.sent(),
        [json!(["next", { "on": null }])],
        "a wrong value changes nothing"
    );
    let text = ui.text();
    assert!(
        text.contains("x play") && text.contains("keys.next"),
        "{text}"
    );
    let key = KeyEvent::new(KeyCode::Char(' '), KeyModifiers::NONE);
    assert_eq!(
        Keys::default().action(key, Scope::Main),
        Some(Action::Toggle)
    );
}

#[test]
fn theme() {
    let none = Colours::default();
    let accent = |light, depth, set: &Colours| Theme::new(light, depth, set).0.accent().fg;
    let rgb = |r, g, b| Some(Color::Rgb(r, g, b));
    assert_eq!(accent(false, Depth::True, &none), rgb(0xe8, 0xa3, 0x3d));
    assert_ne!(accent(true, Depth::True, &none), rgb(0xe8, 0xa3, 0x3d));
    assert!(matches!(
        accent(false, Depth::Palette, &none),
        Some(Color::Indexed(_))
    ));
    let set = Colours {
        accent: Some("#102030".into()),
        ..none.clone()
    };
    assert_eq!(accent(false, Depth::True, &set), rgb(0x10, 0x20, 0x30));
    let wrong = Colours {
        accent: Some("orange-ish".into()),
        ..none
    };
    let (theme, said) = Theme::new(false, Depth::True, &wrong);
    assert_eq!((theme.accent().fg, said.len()), (rgb(0xe8, 0xa3, 0x3d), 1));
}

/// Every way to cut the terminal's answers into reads, also long after they
/// were asked for, gives no key.
#[test]
fn answers_are_never_keys() {
    let answers = b"\x1b_Gi=31;OK\x1b\\\x1b]11;rgb:ffff/ffff/ffff\x1b\\\x1b[?62;22c";
    for at in 0..=answers.len() {
        let mut parser = Parser::default();
        let mut found = parser.feed(&answers[..at]);
        found.extend(parser.feed(&answers[at..]));
        let wanted = [
            In::Kitty(true),
            In::Background(255, 255, 255),
            In::Attributes,
        ];
        assert_eq!(found, wanted, "cut at {at}");
    }
    let mut parser = Parser::default();
    let found = parser.feed(b"\x1b]11;rgb:00/00/00\x07q");
    let q = KeyEvent::new(KeyCode::Char('q'), KeyModifiers::NONE);
    assert_eq!(found, [In::Background(0, 0, 0), In::Key(q)]);
    assert_eq!(parser.feed(b"\x1b"), []);
    let esc = KeyEvent::new(KeyCode::Esc, KeyModifiers::NONE);
    assert_eq!(parser.idle(), [In::Key(esc)]);
}

#[test]
fn broken_covers() {
    let cover = art::decode(COVER).unwrap();
    assert_eq!((cover.width, cover.height), (32, 32));
    assert_eq!(art::decode(b""), None);
    assert_eq!(art::decode(b"<svg/>"), None);
    for end in 0..COVER.len() {
        let _ = art::decode(&COVER[..end]);
        let mut bent = COVER.to_vec();
        bent[end] ^= 0xff;
        let _ = art::decode(&bent);
    }
    // a small file that says it is 65500 × 65500
    let at = COVER
        .windows(4)
        .position(|w| w == [0xff, 0xc0, 0, 0x11])
        .unwrap();
    let mut large = COVER.to_vec();
    large[at + 5..at + 9].copy_from_slice(&[0xff, 0xdc, 0xff, 0xdc]);
    assert_eq!(art::decode(&large), None);

    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("a.jpg");
    std::fs::write(&file, COVER).unwrap();
    assert!(art::read(&file).is_some());
    let mut padded = COVER.to_vec();
    padded.resize(art::MAX_FILE as usize + 1, 0);
    std::fs::write(&file, padded).unwrap();
    assert_eq!(art::read(&file), None, "too large");
    assert_eq!(art::read(dir.path()), None);

    // the screen goes on without it
    let mut ui = Ui::new(100, 24);
    ui.panes();
    ui.heard(Heard::Cover(URL.into(), None));
    let text = ui.text();
    assert!(!text.contains('▀') && text.contains("Freddie Freeloader"));
}

#[test]
fn image_protocols() {
    let env = |term: &str, program: Option<&str>| Env {
        term: Some(term.into()),
        term_program: program.map(String::from),
        ..Env::default()
    };
    assert_eq!(env("xterm-kitty", None).protocol(true), Protocol::Kitty);
    assert_eq!(
        env("xterm-256color", Some("iTerm.app")).protocol(false),
        Protocol::Iterm
    );
    assert_eq!(
        env("xterm-256color", None).protocol(false),
        Protocol::Blocks
    );
    for term in ["tmux-256color", "screen"] {
        let env = env(term, Some("iTerm.app"));
        assert_eq!(env.protocol(true), Protocol::Blocks);
        assert!(!String::from_utf8(env.questions()).unwrap().contains("_G"));
    }
    assert!(!env("dumb", None).usable());

    let cover = art::decode(COVER).unwrap();
    let area = Rect::new(3, 1, 34, 17);
    let kitty = String::from_utf8(art::kitty(&cover, 7, area, (10, 20))).unwrap();
    assert!(
        kitty.starts_with("\x1b7\x1b[2;4H\x1b_Ga=T,f=24,s=300,v=300,i=7,q=2,C=1,c=34,r=17,m=1;")
    );
    assert!(kitty.ends_with("\x1b\\\x1b8"));
    let parts: Vec<_> = kitty.split("\x1b_G").skip(1).collect();
    for part in &parts {
        let data = part
            .split_once(';')
            .unwrap()
            .1
            .split('\x1b')
            .next()
            .unwrap();
        assert!(data.len() <= 4096);
    }
    assert!(parts.last().unwrap().starts_with("q=2,m=0;"));
    let iterm = String::from_utf8(art::iterm(&cover, area, (10, 20))).unwrap();
    // "BM" in base64: pixels of our own, not the server's file
    assert!(iterm.contains(";width=34;height=17;preserveAspectRatio=0:Qk"));
    assert!(iterm.ends_with("\x07\x1b8"));
}
