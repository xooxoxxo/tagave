//! Plays an audio file on the default (or a named) output device.
//!
//! ```text
//! cargo run -p tagave-engine --example play -- --list
//! cargo run -p tagave-engine --example play -- crates/engine/tests/fixtures/sine.flac [device name]
//! ```
//!
//! `--list` prints the output devices and opens no stream.

use std::fs::File;
use std::path::Path;
use std::time::{Duration, Instant};

use tagave_engine::{
    At, CpalOutput, DeckCmd, DeckId, Engine, EngineEvent, list_outputs, open_source,
};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let Some(first) = args.first() else {
        eprintln!("usage: play --list | play <file> [device]");
        std::process::exit(2);
    };
    if first == "--list" {
        for name in list_outputs() {
            println!("{name}");
        }
        return Ok(());
    }
    let device = args.get(1).cloned();
    let (engine, mut events) = Engine::new(Box::new(CpalOutput::new(device)))?;
    let path = Path::new(first);
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
    let (src, info) = open_source(Box::new(File::open(path)?), ext, engine.rate(), 4.0)?;
    println!("{info:?} -> {} Hz", engine.rate());
    engine.load(DeckId::A, src)?;
    engine.send(DeckId::A, At::Now, DeckCmd::Start { ramp: true })?;
    let deadline = info
        .output_frames(engine.rate())
        .map(|f| {
            Duration::from_secs_f64(f as f64 / f64::from(engine.rate())) + Duration::from_secs(2)
        })
        .unwrap_or(Duration::from_secs(600));
    let start = Instant::now();
    while start.elapsed() < deadline {
        while let Some(e) = events.try_recv() {
            match e {
                EngineEvent::Position { .. } => {}
                EngineEvent::Ended { .. } => {
                    println!("{e:?}");
                    return Ok(());
                }
                other => println!("{other:?}"),
            }
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    Ok(())
}
