//! `events`.

use serde_json::Value;
use tagave::client::Client;
use tagave::out::{self, Failure};
use tagave_proto::{Command, Event, EventBody, EventName, SubscribeArgs};

/// Until it is interrupted, or the daemon stops.
pub fn events(json: bool) -> Result<(), Failure> {
    let mut client = Client::connect()?;
    client.call(&Command::Subscribe(SubscribeArgs::new(EventName::ALL)))?;
    while let Some(line) = client.line(None)? {
        if json {
            if let Ok(event) = serde_json::from_str::<Value>(&line) {
                out::line(out::json(&event));
            }
        } else if let Ok(event) = serde_json::from_str::<Event>(&line) {
            out::line(format!("{:<8}  {}", out::clean(&event.event), text(&event)).trim_end());
        }
    }
    Err(Failure::new("The player stopped"))
}

fn text(event: &Event) -> String {
    match EventBody::from_event(event) {
        Ok(Some(EventBody::State(status))) => out::now(&status),
        Ok(Some(EventBody::Track(event))) => match &event.track {
            Some(track) => out::track(track),
            None => "none".into(),
        },
        Ok(Some(EventBody::Queue(queue))) => queue.revision.to_string(),
        Ok(Some(EventBody::Devices(data))) => {
            let online = data.devices.iter().filter(|device| device.online);
            let names: Vec<_> = online.map(|device| out::clean(&device.name)).collect();
            names.join(", ")
        }
        Ok(Some(EventBody::Error(err))) => out::clean(&err.message),
        _ => String::new(),
    }
}
