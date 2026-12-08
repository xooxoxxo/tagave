//! A daemon on temporary paths, with an offline output that the test renders
//! and a clock that it moves.

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Value, json};
use tagave_api::{Creds, Secret};
use tagave_daemon::{
    Audio, Clock, DaemonError, DaemonOpts, OpenOutput, Paths, Probe, Settled, Tuning, run,
};
use tagave_engine::{ErrorTx, OfflineOutput, Opened, Output, OutputError, RenderFn};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;
use tokio::net::unix::{OwnedReadHalf, OwnedWriteHalf};
use tokio::time::timeout;

use crate::fake::{Fake, TOKEN, Track, track_id};

/// Frames per second, of the output and of the tracks.
pub const RATE: u32 = 8000;
/// Only a hang takes this long.
const PATIENCE: Duration = Duration::from_secs(30);
pub const TUNING: Tuning = Tuning {
    stall: Duration::from_millis(300),
    give_up: Duration::from_secs(60),
    backoff: Duration::from_millis(10),
    flush: Duration::from_secs(60),
    heartbeat: Duration::from_millis(200),
    respond: PATIENCE,
    save: Duration::from_millis(50),
    call: Duration::from_secs(10),
    lookup: PATIENCE,
    reconnect: Duration::from_millis(50),
};

/// A stereo WAV: left counts the frames, right is the track's number.
pub fn wav(n: u32, frames: u32) -> Vec<u8> {
    wav_of(frames, |i| ((i % 20_000) as i16, n as i16 * 100))
}

pub fn wav_of(frames: u32, sample: impl Fn(u32) -> (i16, i16)) -> Vec<u8> {
    let mut out = b"RIFF".to_vec();
    out.extend((36 + frames * 4).to_le_bytes());
    out.extend(b"WAVEfmt ");
    out.extend(16u32.to_le_bytes());
    out.extend([1, 0, 2, 0]);
    out.extend(RATE.to_le_bytes());
    out.extend((RATE * 4).to_le_bytes());
    out.extend([4, 0, 16, 0]);
    out.extend(b"data");
    out.extend((frames * 4).to_le_bytes());
    for i in 0..frames {
        let (left, right) = sample(i);
        out.extend(left.to_le_bytes());
        out.extend(right.to_le_bytes());
    }
    out
}

/// Track `n` of `album`, `ms` long.
pub fn track(n: u32, album: &str, track_no: u32, ms: u32) -> Track {
    Track {
        n,
        album: album.into(),
        track_no,
        codec: "PCM".into(),
        available: true,
        duration_ms: ms.into(),
        file: wav(n, ms * RATE / 1000),
        etag: format!("\"{n}\""),
        measured: None,
    }
}

/// The offline output, with its opens counted.
#[derive(Clone)]
pub struct Sound {
    out: OfflineOutput,
    pub opens: Arc<AtomicUsize>,
    pub closes: Arc<AtomicUsize>,
    /// It does not open.
    pub refuses: Arc<AtomicBool>,
    /// How long it takes to open, or not to.
    pub slow_ms: Arc<AtomicU64>,
    /// Asking for the device names panics, on the player's thread.
    pub panics: Arc<AtomicBool>,
    errors: Arc<Mutex<Option<ErrorTx>>>,
    pub devices: Arc<Mutex<Vec<&'static str>>>,
}

impl Sound {
    fn new() -> Self {
        Self {
            out: OfflineOutput::new(RATE),
            opens: Arc::default(),
            closes: Arc::default(),
            refuses: Arc::default(),
            slow_ms: Arc::default(),
            panics: Arc::default(),
            errors: Arc::default(),
            devices: Arc::new(Mutex::new(vec!["Speakers", "USB DAC"])),
        }
    }

    /// Opened and not closed.
    pub fn is_open(&self) -> bool {
        self.opens.load(Ordering::Acquire) > self.closes.load(Ordering::Acquire)
    }

    /// The device is unplugged.
    pub fn lose(&self) {
        let errors = self.errors.lock().unwrap().clone();
        errors
            .unwrap()
            .send(OutputError::Stream("unplugged".into()));
    }
}

impl Output for Sound {
    fn open(&mut self, render: RenderFn, errors: ErrorTx) -> Result<u32, OutputError> {
        let slow = self.slow_ms.load(Ordering::Acquire);
        std::thread::sleep(Duration::from_millis(slow));
        if self.refuses.load(Ordering::Acquire) {
            return Err(OutputError::NoDevice);
        }
        *self.errors.lock().unwrap() = Some(errors.clone());
        let rate = self.out.open(render, errors);
        self.opens.fetch_add(1, Ordering::AcqRel);
        rate
    }

    fn close(&mut self) {
        // the engine closes once more when it is dropped
        if self.is_open() {
            self.out.close();
            self.closes.fetch_add(1, Ordering::AcqRel);
        }
    }

    fn channels(&self) -> u16 {
        2
    }
}

impl Audio for Sound {
    fn output(&self, device: Option<String>) -> OpenOutput {
        let found = device
            .as_deref()
            .is_none_or(|name| self.devices.lock().unwrap().contains(&name));
        let name = device.filter(|_| found).unwrap_or("Speakers".into());
        let opened = Opened {
            name,
            fell_back: !found,
        };
        OpenOutput {
            output: Box::new(self.clone()),
            opened: Box::new(move || Some(opened.clone())),
        }
    }

    fn names(&self) -> Vec<String> {
        if self.panics.load(Ordering::Acquire) {
            std::panic::resume_unwind(Box::new("no names"));
        }
        let devices = self.devices.lock().unwrap();
        devices.iter().map(|name| name.to_string()).collect()
    }
}

pub struct Rig {
    pub dir: tempfile::TempDir,
    pub paths: Paths,
    pub fake: Fake,
    pub sound: Sound,
    pub clock: Clock,
    pub token: Arc<Mutex<Option<String>>>,
    probe: Probe,
    /// What the daemon ends with.
    pub daemon: tokio::task::JoinHandle<Result<(), DaemonError>>,
}

impl Drop for Rig {
    fn drop(&mut self) {
        if !std::thread::panicking() {
            assert!(!self.fake.world().over, "more than two streams at once");
        }
    }
}

impl Rig {
    /// A signed-in daemon with these tracks on its server.
    pub async fn new(tracks: Vec<Track>) -> Self {
        Self::with(tracks, "").await
    }

    /// `config` is the rest of config.toml.
    pub async fn with(tracks: Vec<Track>, config: &str) -> Self {
        Self::tuned(tracks, config, PATIENCE * 2).await
    }

    /// `give_up`: how long the daemon waits for audio that does not come.
    pub async fn tuned(tracks: Vec<Track>, config: &str, give_up: Duration) -> Self {
        let fake = Fake::default();
        fake.world().tracks = tracks;
        Self::join(fake, config, Tuning { give_up, ..TUNING }).await
    }

    /// One more terminal of the same person.
    pub async fn join(fake: Fake, config: &str, tuning: Tuning) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let paths = paths(dir.path());
        Self::at(dir, paths, fake, config, tuning).await
    }

    /// With its files at `paths`, in `dir`.
    pub async fn at(
        dir: tempfile::TempDir,
        paths: Paths,
        fake: Fake,
        config: &str,
        tuning: Tuning,
    ) -> Self {
        let server = fake.serve().await;
        let config = format!("server = \"{server}\"\n{config}\n");
        std::fs::create_dir_all(paths.config.parent().unwrap()).unwrap();
        std::fs::write(&paths.config, config).unwrap();
        let sound = Sound::new();
        let (clock, probe) = (Clock::default(), Probe::default());
        let token = Arc::new(Mutex::new(Some(TOKEN.to_string())));
        let opts = DaemonOpts {
            paths: paths.clone(),
            audio: Box::new(sound.clone()),
            clock: clock.clone(),
            probe: probe.clone(),
            tuning,
            ..opts(dir.path(), &token)
        };
        let daemon = tokio::spawn(run(opts));
        let rig = Self {
            dir,
            paths,
            fake,
            sound,
            clock,
            token,
            probe,
            daemon,
        };
        until(|| rig.socket().exists()).await;
        rig
    }

    pub fn socket(&self) -> PathBuf {
        self.paths.socket.clone()
    }

    pub async fn client(&self) -> Client {
        Client::connect(&self.socket()).await
    }

    /// One command on a connection of its own.
    pub async fn call(&self, cmd: &str, args: Value) -> Result<Value, (String, String)> {
        self.client().await.call(cmd, args).await
    }

    pub async fn ok(&self, cmd: &str, args: Value) -> Value {
        let answer = self.call(cmd, args.clone()).await;
        answer.unwrap_or_else(|err| panic!("{cmd} {args}: {err:?}"))
    }

    pub async fn code(&self, cmd: &str, args: Value) -> String {
        match self.call(cmd, args.clone()).await {
            Ok(data) => panic!("{cmd} {args} worked: {data}"),
            Err((code, _)) => code,
        }
    }

    pub async fn play_album(&self, album: &str) -> Value {
        self.ok("play", json!({ "item": item("album", album) }))
            .await
    }

    /// Waits until the player has nothing to do before more audio is heard.
    pub async fn settle(&self) {
        let settled = async {
            let mut silent = 0;
            loop {
                assert!(!self.fake.world().over, "more than two streams at once");
                match self.probe.settled().await {
                    Settled::Yes => return,
                    Settled::No => {}
                    // a device never stops asking for audio
                    Settled::Silent => {
                        silent += 1;
                        if silent > 50 {
                            self.render(1);
                        }
                    }
                }
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        };
        timeout(PATIENCE, settled)
            .await
            .expect("the player settles");
    }

    /// Plays `ms` of audio, in steps the player can follow.
    pub async fn hear(&self, ms: u32) -> Vec<(f32, f32)> {
        let mut heard = Vec::new();
        for _ in 0..ms / 10 {
            self.settle().await;
            heard.extend(self.render(10));
        }
        self.settle().await;
        heard
    }

    /// Plays `ms` of audio, ready or not.
    pub fn render(&self, ms: u32) -> Vec<(f32, f32)> {
        let buf = self.sound.out.clone().render((ms * RATE / 1000) as usize);
        buf.chunks(2).map(|frame| (frame[0], frame[1])).collect()
    }

    pub fn events(&self) -> Vec<String> {
        self.fake.world().events.clone()
    }

    /// Waits for the play events: they are sent behind the player's back.
    pub async fn reported(&self, wanted: &[&str]) {
        for _ in 0..3000 {
            if self.events().len() >= wanted.len() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(self.events(), wanted);
    }

    /// `2 playing 1500`: the queue index, state and position.
    pub async fn now(&self) -> String {
        let status = self.ok("status", json!({})).await;
        let state = status["state"].as_str().unwrap();
        format!("{} {state} {}", status["index"], status["position_ms"])
    }
}

pub fn paths(dir: &Path) -> Paths {
    Paths {
        socket: dir.join("run/daemon.sock"),
        config: dir.join("config.toml"),
        cache: dir.join("cache"),
        creds: dir.join("credentials"),
        servers: dir.join("servers"),
        volume: dir.join("volume"),
    }
}

pub fn opts(dir: &Path, token: &Arc<Mutex<Option<String>>>) -> DaemonOpts {
    let token = token.clone();
    DaemonOpts {
        paths: paths(dir),
        audio: Box::new(Sound::new()),
        creds: Arc::new(move |_| {
            Ok(Creds {
                token: token.lock().unwrap().clone().map(Secret::new),
                access: None,
            })
        }),
        clock: Clock::default(),
        tuning: TUNING,
        signals: false,
        probe: Probe::default(),
    }
}

pub fn item(kind: &str, id: &str) -> Value {
    json!({ "kind": kind, "id": id, "title": id })
}

pub fn track_item(n: u32) -> Value {
    item("track", &track_id(n))
}

pub async fn until(done: impl Fn() -> bool) {
    let waiting = async {
        while !done() {
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
    };
    timeout(PATIENCE, waiting).await.expect("it happens");
}

/// A socket client.
pub struct Client {
    from: BufReader<OwnedReadHalf>,
    pub to: OwnedWriteHalf,
    events: VecDeque<Value>,
    id: u64,
}

impl Client {
    pub async fn connect(socket: &Path) -> Self {
        let (from, to) = UnixStream::connect(socket).await.unwrap().into_split();
        Self {
            from: BufReader::new(from),
            to,
            events: VecDeque::new(),
            id: 0,
        }
    }

    /// The next line; `None` when the daemon closed the connection.
    pub async fn line(&mut self) -> Option<Value> {
        let mut line = String::new();
        let read = timeout(PATIENCE, self.from.read_line(&mut line)).await;
        match read.expect("a line comes") {
            Ok(0) | Err(_) => None,
            Ok(_) => Some(serde_json::from_str(&line).unwrap()),
        }
    }

    pub async fn call(&mut self, cmd: &str, args: Value) -> Result<Value, (String, String)> {
        self.id += 1;
        let request = json!({ "v": 1, "id": self.id, "cmd": cmd, "args": args });
        let line = format!("{request}\n");
        self.to.write_all(line.as_bytes()).await.unwrap();
        loop {
            let reply = self.line().await.expect("a reply");
            if reply.get("event").is_some() {
                self.events.push_back(reply);
                continue;
            }
            assert_eq!(reply["id"], self.id);
            if reply["ok"] == true {
                return Ok(reply.get("data").cloned().unwrap_or(Value::Null));
            }
            let text = |key: &str| reply["error"][key].as_str().unwrap().to_owned();
            return Err((text("code"), text("message")));
        }
    }

    pub async fn subscribe(&mut self, events: &[&str]) -> Value {
        let answer = self.call("subscribe", json!({ "events": events })).await;
        answer.unwrap()
    }

    pub async fn event(&mut self) -> Value {
        match self.events.pop_front() {
            Some(event) => event,
            None => self.line().await.expect("an event"),
        }
    }

    /// Skips to the next event of this name; returns its data.
    pub async fn next(&mut self, name: &str) -> Value {
        loop {
            let event = self.event().await;
            if event["event"] == name {
                return event["data"].clone();
            }
        }
    }
}
