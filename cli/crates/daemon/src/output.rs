//! Where the sound goes. Tests put an offline output here.

#[cfg(debug_assertions)]
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(debug_assertions)]
use std::{sync::Arc, time::Duration};

use tagave_engine::{CpalOutput, Opened, Output, list_outputs};
#[cfg(debug_assertions)]
use tagave_engine::{ErrorTx, OfflineOutput, OutputError, RenderFn};

/// An output that the engine opens, and what it opened.
pub struct OpenOutput {
    pub output: Box<dyn Output>,
    pub opened: Box<dyn Fn() -> Option<Opened> + Send>,
}

pub trait Audio: Send {
    /// An output on the device named, or on the system's default.
    fn output(&self, device: Option<String>) -> OpenOutput;
    fn names(&self) -> Vec<String>;
}

/// This machine's sound devices.
pub struct SystemAudio;

impl Audio for SystemAudio {
    fn output(&self, device: Option<String>) -> OpenOutput {
        let output = CpalOutput::new(device);
        let opened = output.opened();
        OpenOutput {
            output: Box::new(output),
            opened: Box::new(move || opened.get()),
        }
    }

    fn names(&self) -> Vec<String> {
        list_outputs()
    }
}

/// Plays in real time to nowhere, for tests that run the whole program.
#[cfg(debug_assertions)]
pub struct SilentAudio;

#[cfg(debug_assertions)]
impl Audio for SilentAudio {
    fn output(&self, _device: Option<String>) -> OpenOutput {
        let opened = Opened {
            name: "Silence".into(),
            fell_back: false,
        };
        OpenOutput {
            output: Box::new(Silence {
                out: OfflineOutput::new(8000),
                open: Arc::default(),
            }),
            opened: Box::new(move || Some(opened.clone())),
        }
    }

    fn names(&self) -> Vec<String> {
        vec!["Silence".into()]
    }
}

#[cfg(debug_assertions)]
struct Silence {
    out: OfflineOutput,
    /// Of the last `open`; its thread ends with it.
    open: Arc<AtomicBool>,
}

#[cfg(debug_assertions)]
impl Output for Silence {
    fn open(&mut self, render: RenderFn, errors: ErrorTx) -> Result<u32, OutputError> {
        let rate = self.out.open(render, errors)?;
        self.open = Arc::new(AtomicBool::new(true));
        let (mut out, open) = (self.out.clone(), self.open.clone());
        std::thread::spawn(move || {
            while open.load(Ordering::Acquire) {
                out.render(rate as usize / 100);
                std::thread::sleep(Duration::from_millis(10));
            }
        });
        Ok(rate)
    }

    fn close(&mut self) {
        self.open.store(false, Ordering::Release);
        self.out.close();
    }

    fn channels(&self) -> u16 {
        2
    }
}
