//! tagave server HTTP client: the API calls, the device-code sign-in, the
//! event stream and credential storage.
//!
//! Positions are milliseconds and volumes 0 to 100 everywhere in this crate's
//! types; the server's seconds and 0 to 1 are converted here.

mod access;
mod client;
mod creds;
mod error;
mod login;
mod sse;
mod types;
mod when;

pub use client::Client;
pub use creds::{
    Creds, CredsError, Secret, Storage, StoredCreds, delete_creds, delete_creds_from, load_creds,
    load_creds_each, save_creds, save_creds_to,
};
pub use error::{ApiError, Result};
pub use login::{DeviceCode, LoginError, device_login};
/// The address and response types in this crate's signatures.
pub use reqwest::{Response, Url};
pub use sse::SseStream;
pub use types::*;
