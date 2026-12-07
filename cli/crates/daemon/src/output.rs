//! Where the sound goes. Tests put an offline output here.

use tagave_engine::{CpalOutput, Opened, Output, list_outputs};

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
