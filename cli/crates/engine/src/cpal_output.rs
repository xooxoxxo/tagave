//! The sound-device output, through cpal.
//!
//! [`CpalOutput`] opens a device at its default configuration (rate,
//! channels, sample format) and runs the engine's render closure in cpal's
//! callback. The engine renders `f32`; for other device formats the callback
//! converts through a buffer allocated before the stream starts. When the
//! default format is one the engine cannot convert to, it takes an `f32`
//! configuration from the device's supported list instead (the default
//! rate when the device offers it, else the highest).
//!
//! Which device opened is reported through [`OpenedDevice`], a handle taken
//! before the output moves into the engine: after every successful open it
//! names the device and says whether the named device was missing and the
//! default output was used instead.
//!
//! Failures while the stream runs (the device was removed, the stream was
//! invalidated) go to the engine's [`ErrorTx`], which pauses every deck and
//! sends `OutputLost`. Recovery is `Engine::reopen_output` on the next play:
//! when the named device is gone, `open` falls back to the default output.
//! Glitch and route notices (an underrun, a refused real-time promotion, the
//! default device following a new route) are not failures and are ignored.

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use std::sync::{Arc, Mutex};

use cpal::{
    Device, ErrorKind, FromSample, SampleFormat, SizedSample, StreamConfig, SupportedStreamConfig,
    SupportedStreamConfigRange,
};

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
    opened: OpenedDevice,
}

/// The device a [`CpalOutput`] opened last: shared, so the daemon can read
/// it after handing the output to the engine.
#[derive(Clone, Default)]
pub struct OpenedDevice(Arc<Mutex<Option<Opened>>>);

/// What [`CpalOutput`] opened.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Opened {
    /// The device's name.
    pub name: String,
    /// The named device was not found; this is the default output.
    pub fell_back: bool,
}

impl OpenedDevice {
    /// The device of the last successful open; `None` before the first.
    pub fn get(&self) -> Option<Opened> {
        self.0.lock().ok().and_then(|o| o.clone())
    }

    fn set(&self, opened: Opened) {
        if let Ok(mut o) = self.0.lock() {
            *o = Some(opened);
        }
    }
}

impl CpalOutput {
    /// An output on `device` (see [`list_outputs`]), or on the default
    /// device. Nothing opens until the engine calls `open`.
    pub fn new(device: Option<String>) -> Self {
        Self {
            device,
            stream: None,
            channels: 2,
            opened: OpenedDevice::default(),
        }
    }

    /// The handle that reports which device opened (take it before giving
    /// the output to the engine).
    pub fn opened(&self) -> OpenedDevice {
        self.opened.clone()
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
        let named = self
            .device
            .as_deref()
            .and_then(|name| find_device(&host, name));
        let fell_back = self.device.is_some() && named.is_none();
        let device = named
            .or_else(|| host.default_output_device())
            .ok_or(OutputError::NoDevice)?;
        let default = device.default_output_config();
        let ranges: Vec<_> = device
            .supported_output_configs()
            .map(|r| r.collect())
            .unwrap_or_default();
        let supported = match pick_config(default.as_ref().ok().cloned(), &ranges) {
            Some(c) => c,
            None => {
                return Err(OutputError::Config(match default {
                    Ok(d) => format!("unsupported sample format {}", d.sample_format()),
                    Err(e) => e.to_string(),
                }));
            }
        };
        let config = supported.config();
        let rate = config.sample_rate;
        let stream = match supported.sample_format() {
            SampleFormat::F32 => build_f32(&device, config, render, errors),
            SampleFormat::I16 => build::<i16>(&device, config, render, errors),
            SampleFormat::I32 => build::<i32>(&device, config, render, errors),
            SampleFormat::U16 => build::<u16>(&device, config, render, errors),
            SampleFormat::F64 => build::<f64>(&device, config, render, errors),
            // pick_config only returns the formats above.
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
        self.opened.set(Opened {
            name: device_name(&device),
            fell_back,
        });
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

/// Sample formats the callback can write.
fn usable(f: SampleFormat) -> bool {
    matches!(
        f,
        SampleFormat::F32
            | SampleFormat::I16
            | SampleFormat::I32
            | SampleFormat::U16
            | SampleFormat::F64
    )
}

/// The device's default configuration when its format is usable, else an
/// `f32` one from `ranges`: at the default rate (and channel count) when a
/// range has it, else the highest `f32` rate.
fn pick_config(
    default: Option<SupportedStreamConfig>,
    ranges: &[SupportedStreamConfigRange],
) -> Option<SupportedStreamConfig> {
    if let Some(d) = &default
        && usable(d.sample_format())
    {
        return default;
    }
    let f32s = || {
        ranges
            .iter()
            .filter(|r| r.sample_format() == SampleFormat::F32)
    };
    if let Some(d) = &default {
        let fit = f32s()
            .filter(|r| r.channels() == d.channels())
            .chain(f32s())
            .find_map(|r| (*r).try_with_sample_rate(d.sample_rate()));
        if fit.is_some() {
            return fit;
        }
    }
    f32s()
        .max_by_key(|r| (r.max_sample_rate(), r.channels() == 2))
        .map(|r| (*r).with_max_sample_rate())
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

#[cfg(test)]
mod tests {
    use super::*;
    use cpal::{SupportedBufferSize, SupportedStreamConfig, SupportedStreamConfigRange};

    fn range(ch: u16, lo: u32, hi: u32, f: SampleFormat) -> SupportedStreamConfigRange {
        SupportedStreamConfigRange::new(ch, lo, hi, SupportedBufferSize::Unknown, f)
    }

    fn default(ch: u16, rate: u32, f: SampleFormat) -> SupportedStreamConfig {
        SupportedStreamConfig::new(ch, rate, SupportedBufferSize::Unknown, f)
    }

    #[test]
    fn a_usable_default_is_kept() {
        let d = default(2, 48_000, SampleFormat::I16);
        let got = pick_config(Some(d), &[range(2, 44_100, 96_000, SampleFormat::F32)]);
        assert_eq!(got, Some(d));
    }

    #[test]
    fn an_unusable_default_falls_back_to_f32_at_its_rate() {
        let d = default(2, 48_000, SampleFormat::U8);
        let ranges = [
            range(2, 44_100, 44_100, SampleFormat::F32),
            range(2, 44_100, 96_000, SampleFormat::F32),
            range(2, 44_100, 96_000, SampleFormat::U8),
        ];
        let got = pick_config(Some(d), &ranges).unwrap();
        assert_eq!(
            (got.channels(), got.sample_rate(), got.sample_format()),
            (2, 48_000, SampleFormat::F32)
        );
    }

    #[test]
    fn without_the_default_rate_the_highest_f32_rate_is_taken() {
        let ranges = [range(2, 44_100, 44_100, SampleFormat::F32)];
        let got = pick_config(Some(default(2, 48_000, SampleFormat::U8)), &ranges).unwrap();
        assert_eq!(got.sample_rate(), 44_100);
        let got = pick_config(None, &ranges).unwrap();
        assert_eq!(got.sample_rate(), 44_100);
        assert_eq!(pick_config(None, &[range(2, 1, 2, SampleFormat::U8)]), None);
    }
}
