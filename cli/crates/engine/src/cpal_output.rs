//! The sound-device output, through cpal.
//!
//! [`CpalOutput`] opens a device at its default configuration (rate,
//! channels, sample format) and runs the engine's render closure in cpal's
//! callback. The engine renders `f32`; for other device formats the callback
//! converts through a buffer allocated before the stream starts.
//!
//! Failures while the stream runs (the device was removed, the stream was
//! invalidated) go to the engine's [`ErrorTx`], which pauses every deck and
//! sends `OutputLost`. Recovery is `Engine::reopen_output` on the next play:
//! when the named device is gone, `open` falls back to the default output.
//! Glitch and route notices (an underrun, a refused real-time promotion, the
//! default device following a new route) are not failures and are ignored.

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{Device, ErrorKind, FromSample, SampleFormat, SizedSample, StreamConfig};

use crate::output::{ErrorTx, Output, OutputError, RenderFn};

/// Frames the conversion buffer holds; longer callbacks render in parts.
const CONVERT_FRAMES: usize = 4096;

/// A cpal output device.
pub struct CpalOutput {
    /// The device name (as [`list_outputs`] gives it) or cpal device id;
    /// `None` for the system default.
    pub device: Option<String>,
    stream: Option<cpal::Stream>,
    channels: u16,
}

impl CpalOutput {
    /// An output on `device` (see [`list_outputs`]), or on the default
    /// device. Nothing opens until the engine calls `open`.
    pub fn new(device: Option<String>) -> Self {
        Self {
            device,
            stream: None,
            channels: 2,
        }
    }
}

/// The names of the output devices of the default host.
pub fn list_outputs() -> Vec<String> {
    let host = cpal::default_host();
    let Ok(devices) = host.output_devices() else {
        return Vec::new();
    };
    devices.map(|d| device_name(&d)).collect()
}

fn device_name(d: &Device) -> String {
    match d.description() {
        Ok(desc) => desc.name().to_string(),
        Err(_) => d
            .id()
            .map_or_else(|_| "unknown".into(), |id| id.to_string()),
    }
}

fn find_device(host: &cpal::Host, wanted: &str) -> Option<Device> {
    host.output_devices()
        .ok()?
        .find(|d| device_name(d) == wanted || d.id().is_ok_and(|id| id.to_string() == wanted))
}

impl Output for CpalOutput {
    fn open(&mut self, render: RenderFn, errors: ErrorTx) -> Result<u32, OutputError> {
        self.close();
        let host = cpal::default_host();
        let device = self
            .device
            .as_deref()
            .and_then(|name| find_device(&host, name))
            .or_else(|| host.default_output_device())
            .ok_or(OutputError::NoDevice)?;
        let supported = device
            .default_output_config()
            .map_err(|e| OutputError::Config(e.to_string()))?;
        let config = supported.config();
        let rate = config.sample_rate;
        let stream = match supported.sample_format() {
            SampleFormat::F32 => build_f32(&device, config, render, errors),
            SampleFormat::I16 => build::<i16>(&device, config, render, errors),
            SampleFormat::I32 => build::<i32>(&device, config, render, errors),
            SampleFormat::U16 => build::<u16>(&device, config, render, errors),
            SampleFormat::F64 => build::<f64>(&device, config, render, errors),
            other => {
                return Err(OutputError::Config(format!(
                    "unsupported sample format {other}"
                )));
            }
        }?;
        stream
            .play()
            .map_err(|e| OutputError::Stream(e.to_string()))?;
        self.channels = config.channels;
        self.stream = Some(stream);
        Ok(rate)
    }

    fn close(&mut self) {
        // Dropping the stream stops the callbacks and drops the render
        // closure, which hands the renderer back to the engine.
        drop(self.stream.take());
    }

    fn channels(&self) -> u16 {
        self.channels
    }
}

/// Forwards stream failures to the engine; ignores glitch and route notices.
fn on_error(errors: ErrorTx) -> impl FnMut(cpal::Error) + Send + 'static {
    move |e: cpal::Error| match e.kind() {
        ErrorKind::Xrun | ErrorKind::RealtimeDenied | ErrorKind::DeviceChanged => {}
        _ => errors.send(OutputError::Stream(e.to_string())),
    }
}

fn build_f32(
    device: &Device,
    config: StreamConfig,
    mut render: RenderFn,
    errors: ErrorTx,
) -> Result<cpal::Stream, OutputError> {
    device
        .build_output_stream::<f32, _, _>(
            config,
            move |data: &mut [f32], _: &cpal::OutputCallbackInfo| render(data),
            on_error(errors),
            None,
        )
        .map_err(|e| OutputError::Config(e.to_string()))
}

fn build<T>(
    device: &Device,
    config: StreamConfig,
    mut render: RenderFn,
    errors: ErrorTx,
) -> Result<cpal::Stream, OutputError>
where
    T: SizedSample + FromSample<f32> + Send + 'static,
{
    let channels = usize::from(config.channels.max(1));
    let mut buf = vec![0.0f32; CONVERT_FRAMES * channels];
    device
        .build_output_stream::<T, _, _>(
            config,
            move |data: &mut [T], _: &cpal::OutputCallbackInfo| {
                for part in data.chunks_mut(buf.len()) {
                    let tmp = &mut buf[..part.len()];
                    render(tmp);
                    for (d, s) in part.iter_mut().zip(tmp.iter()) {
                        *d = T::from_sample(*s);
                    }
                }
            },
            on_error(errors),
            None,
        )
        .map_err(|e| OutputError::Config(e.to_string()))
}
