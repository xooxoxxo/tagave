//! `schema.json`, for scripts in other languages.

use schemars::{Schema, SchemaGenerator};
use serde_json::{Value, json};

use crate::{Command, Event, EventBody, PROTOCOL_VERSION, Reply, Request};

/// A JSON Schema that accepts any message of the protocol. `x-commands` maps
/// each command to the schemas of its `args` and, if it answers with data, its
/// `reply`. `x-events` maps each event to the schema of its `data`.
pub fn schema() -> Value {
    let mut types = SchemaGenerator::default();
    let messages = [
        types.subschema_for::<Request>(),
        types.subschema_for::<Reply>(),
        types.subschema_for::<Event>(),
    ];
    let commands = Command::schemas(&mut types);
    let events = EventBody::schemas(&mut types);
    json!({
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "title": "tagave daemon socket protocol",
        "x-version": PROTOCOL_VERSION,
        "anyOf": messages,
        "x-commands": commands,
        "x-events": events,
        "$defs": types.take_definitions(true),
    })
}

/// Opens a string enum: the known values stay listed, any other string is
/// valid too.
pub(crate) fn open(schema: &mut Schema) {
    let Some(Value::Array(mut values)) = schema.remove("oneOf") else {
        panic!("an enum with described values has a oneOf");
    };
    values.push(json!({ "description": "Added later.", "type": "string" }));
    schema.insert("anyOf".into(), values.into());
}
