//! The device-code sign-in (RFC 8628).

use std::fmt;
use std::time::Duration;

use reqwest::StatusCode;
use reqwest::header::HeaderMap;
use serde::Deserialize;
use serde_json::json;
use tokio::time::Instant;

use crate::client::read_json;
use crate::{ApiError, Client, Secret};

#[cfg(test)]
mod tests;

const CLIENT_ID: &str = "tagave-cli";
const GRANT: &str = "urn:ietf:params:oauth:grant-type:device_code";
/// RFC 8628: the interval when the server names none, and a `slow_down`'s step.
const STEP: Duration = Duration::from_secs(5);
/// No code is waited for longer than this, whatever the server says.
const LONGEST: Duration = Duration::from_secs(30 * 60);

/// What the person needs to approve this terminal.
#[derive(Debug, Clone)]
pub struct DeviceCode {
    pub user_code: String,
    pub verification_uri: String,
    /// With the code filled in, for a QR code.
    pub verification_uri_complete: String,
    /// How long the code lasts.
    pub expires_in: Duration,
    device_code: Secret,
    interval: Duration,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LoginError {
    /// The person chose Deny.
    Denied,
    /// Nobody approved the code in time.
    Expired,
    /// The server no longer accepts the code; a new sign-in is needed.
    Refused,
    Api(ApiError),
}

impl fmt::Display for LoginError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Denied => f.write_str("Sign-in denied"),
            Self::Expired => f.write_str("The code expired"),
            Self::Refused => f.write_str("The server refused the code"),
            Self::Api(err) => err.fmt(f),
        }
    }
}

impl std::error::Error for LoginError {}

impl From<ApiError> for LoginError {
    fn from(err: ApiError) -> Self {
        Self::Api(err)
    }
}

/// Signs this terminal in: shows the code through `on_code`, then waits until
/// the person approves it in a browser. Returns the terminal's token.
///
/// Uses the client's Access token and never its tagave token.
pub async fn device_login(
    client: &Client,
    terminal_name: &str,
    on_code: impl FnOnce(&DeviceCode),
) -> Result<Secret, LoginError> {
    login_with(client, terminal_name, on_code, tokio::time::sleep).await
}

async fn login_with<F: Future<Output = ()>>(
    client: &Client,
    terminal_name: &str,
    on_code: impl FnOnce(&DeviceCode),
    wait: impl Fn(Duration) -> F,
) -> Result<Secret, LoginError> {
    let code = request_code(client, terminal_name).await?;
    let deadline = Instant::now() + code.expires_in;
    on_code(&code);
    let mut interval = code.interval;
    let mut next = interval;
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err(LoginError::Expired);
        }
        wait(next.min(left)).await;
        match poll(client, &code.device_code).await? {
            Poll::Token(token) => return Ok(token),
            Poll::Pending => next = interval,
            Poll::SlowDown { retry_after } => {
                interval = interval.saturating_add(STEP);
                next = interval.max(retry_after);
            }
        }
    }
}

async fn request_code(client: &Client, terminal_name: &str) -> Result<DeviceCode, ApiError> {
    #[derive(Deserialize)]
    struct Answer {
        device_code: String,
        user_code: String,
        verification_uri: String,
        verification_uri_complete: String,
        expires_in: u64,
        interval: Option<u64>,
    }
    let body = json!({ "client_id": CLIENT_ID, "client_name": terminal_name });
    let response = client.post_sign_in("/api/auth/device/code", &body).await?;
    match response.status() {
        StatusCode::OK => {}
        StatusCode::NOT_FOUND => return Err(ApiError::ServerTooOld),
        status => return Err(ApiError::Http(status.as_u16(), String::new())),
    }
    let answer: Answer = read_json(response).await?;
    Ok(DeviceCode {
        user_code: answer.user_code,
        verification_uri: answer.verification_uri,
        verification_uri_complete: answer.verification_uri_complete,
        expires_in: Duration::from_secs(answer.expires_in).min(LONGEST),
        device_code: Secret::new(answer.device_code),
        interval: answer
            .interval
            .filter(|s| *s > 0)
            .map_or(STEP, Duration::from_secs),
    })
}

enum Poll {
    Token(Secret),
    Pending,
    /// Told to slow down, or the server did not answer properly.
    SlowDown {
        retry_after: Duration,
    },
}

async fn poll(client: &Client, device_code: &Secret) -> Result<Poll, LoginError> {
    #[derive(Deserialize)]
    struct Granted {
        access_token: String,
    }
    #[derive(Deserialize)]
    struct Refusal {
        error: String,
    }
    let slow_down = |retry_after| Ok(Poll::SlowDown { retry_after });
    let body =
        json!({ "grant_type": GRANT, "device_code": device_code.expose(), "client_id": CLIENT_ID });
    let response = match client.post_sign_in("/api/auth/device/token", &body).await {
        Err(ApiError::Net(_)) => return slow_down(Duration::ZERO),
        other => other?,
    };
    let status = response.status();
    if status == StatusCode::TOO_MANY_REQUESTS || status.is_server_error() {
        return slow_down(retry_after(response.headers()));
    }
    if status.is_success() {
        return match read_json::<Granted>(response).await {
            Ok(granted) => Ok(Poll::Token(Secret::new(granted.access_token))),
            Err(ApiError::Net(_)) => slow_down(Duration::ZERO),
            Err(err) => Err(err.into()),
        };
    }
    let refusal: Refusal = match read_json(response).await {
        Ok(refusal) => refusal,
        Err(ApiError::Net(_)) => return slow_down(Duration::ZERO),
        Err(_) => return Err(ApiError::Http(status.as_u16(), String::new()).into()),
    };
    match refusal.error.as_str() {
        "authorization_pending" => Ok(Poll::Pending),
        "slow_down" => slow_down(Duration::ZERO),
        "access_denied" => Err(LoginError::Denied),
        "expired_token" => Err(LoginError::Expired),
        _ => Err(LoginError::Refused),
    }
}

/// In seconds. Better Auth's limiter names its header `X-Retry-After`.
fn retry_after(headers: &HeaderMap) -> Duration {
    let value = headers
        .get("retry-after")
        .or_else(|| headers.get("x-retry-after"));
    let seconds = value.and_then(|value| value.to_str().ok()?.parse().ok());
    Duration::from_secs(seconds.unwrap_or(0))
}
