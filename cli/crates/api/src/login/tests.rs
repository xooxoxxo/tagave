use serde_json::{Value, json};
use wiremock::matchers::path;
use wiremock::{Mock, MockServer, ResponseTemplate};

use super::*;
use crate::Creds;

/// Waits on tokio's clock, paused only for the wait: requests in between are
/// real, and a paused clock would time them out.
async fn fast(wait: Duration) {
    tokio::time::pause();
    tokio::time::sleep(wait).await;
    tokio::time::resume();
}

/// routes/core/deviceAuth.ts, the answer to /device/code.
fn code() -> Value {
    json!({ "device_code": "dev-code.device-signature", "user_code": "WDJBMJHT",
        "verification_uri": "https://music.example/device",
        "verification_uri_complete": "https://music.example/device?user_code=WDJB-MJHT",
        "expires_in": 600, "interval": 5 })
}

/// Better Auth's device-authorization errors (RFC 8628).
fn refused(error: &str) -> ResponseTemplate {
    ResponseTemplate::new(400).set_body_json(json!({ "error": error, "error_description": "…" }))
}

/// routes/core/deviceAuth.ts, the answer to /device/token.
fn token() -> ResponseTemplate {
    ResponseTemplate::new(200).set_body_json(json!({ "access_token": "row-token.sig+/x=",
        "token_type": "Bearer", "expires_in": 31536000, "scope": "" }))
}

struct Outcome {
    result: Result<Secret, LoginError>,
    /// Whole seconds waited before each poll.
    waits: Vec<u64>,
    server: MockServer,
}

/// Signs in against a server that gives these answers to the polls, the last
/// one again and again.
async fn sign_in(code: Value, answers: Vec<ResponseTemplate>) -> Outcome {
    let server = MockServer::start().await;
    Mock::given(path("/api/auth/device/code"))
        .respond_with(ResponseTemplate::new(200).set_body_json(code))
        .mount(&server)
        .await;
    let last = answers.len() - 1;
    for (i, answer) in answers.into_iter().enumerate() {
        let mock = Mock::given(path("/api/auth/device/token")).respond_with(answer);
        if i < last {
            mock.up_to_n_times(1)
        } else {
            mock
        }
        .mount(&server)
        .await;
    }
    // a token from an earlier sign-in, and an Access token
    let creds = Creds {
        token: Some(Secret::new("old.token")),
        access: Some(("id.access".into(), Secret::new("access-secret"))),
    };
    let client = Client::new(server.uri().parse().unwrap(), creds);
    let waits = std::sync::Mutex::new(Vec::new());
    let mut shown = None;
    let result = login_with(
        &client,
        "tagave on studio",
        |code| shown = Some(format!("{code:?}")),
        |wait| {
            waits.lock().unwrap().push(wait.as_secs());
            fast(wait)
        },
    )
    .await;
    let shown = shown.unwrap();
    assert!(
        shown.contains("WDJBMJHT") && !shown.contains("dev-code"),
        "{shown}"
    );
    Outcome {
        result,
        waits: waits.into_inner().unwrap(),
        server,
    }
}

#[tokio::test]
async fn polls_until_the_token_and_slows_down_when_told() {
    let pending = || refused("authorization_pending");
    let out = sign_in(
        code(),
        vec![
            pending(),
            pending(),
            refused("slow_down"),
            pending(),
            token(),
        ],
    )
    .await;
    assert_eq!(out.result.unwrap().expose(), "row-token.sig+/x=");
    assert_eq!(out.waits, [5, 5, 5, 10, 10]);
    let seen = out.server.received_requests().await.unwrap();
    let asked = json!({ "client_id": "tagave-cli", "client_name": "tagave on studio" });
    assert_eq!(seen[0].body_json::<Value>().unwrap(), asked);
    let poll = json!({ "grant_type": "urn:ietf:params:oauth:grant-type:device_code",
        "device_code": "dev-code.device-signature", "client_id": "tagave-cli" });
    assert_eq!(seen[1].body_json::<Value>().unwrap(), poll);
    for request in seen {
        assert_eq!(request.headers["content-type"], "application/json");
        assert_eq!(request.headers["cf-access-client-secret"], "access-secret");
        // the server refuses a sign-in that carries an old bearer
        assert!(!request.headers.contains_key("authorization"));
    }
}

#[tokio::test]
async fn too_many_requests_is_slow_down() {
    let limited = || ResponseTemplate::new(429);
    let out = sign_in(code(), vec![limited(), token()]).await;
    assert!(out.result.is_ok());
    assert_eq!(out.waits, [5, 10]);
    // RFC 9110's header, and Better Auth's own; a shorter one changes nothing
    for (name, value, wait) in [
        ("retry-after", "30", 30),
        ("x-retry-after", "20", 20),
        ("retry-after", "1", 10),
    ] {
        let out = sign_in(
            code(),
            vec![
                limited().insert_header(name, value),
                refused("authorization_pending"),
                token(),
            ],
        )
        .await;
        assert!(out.result.is_ok());
        assert_eq!(out.waits, [5, wait, 10], "{name}: {value}");
    }
}

/// Only `slow_down` and 429 slow the rest of the polling down.
#[tokio::test]
async fn a_failure_lengthens_one_wait() {
    let cut_off = ResponseTemplate::new(200)
        .insert_header("content-length", "50")
        .set_body_string("{");
    for failure in [ResponseTemplate::new(502), cut_off] {
        let pending = refused("authorization_pending");
        let out = sign_in(code(), vec![failure.clone(), failure, pending, token()]).await;
        assert!(out.result.is_ok());
        assert_eq!(out.waits, [5, 10, 10, 5]);
    }
}

async fn code_from(answer: Value) -> Result<DeviceCode, ApiError> {
    let server = MockServer::start().await;
    Mock::given(path("/api/auth/device/code"))
        .respond_with(ResponseTemplate::new(200).set_body_json(answer))
        .mount(&server)
        .await;
    let client = Client::new(server.uri().parse().unwrap(), Creds::default());
    request_code(&client, "x").await
}

#[tokio::test]
async fn what_the_terminal_shows_is_clean() {
    let mut answer = code();
    answer["user_code"] = json!("WDJB\u{1b}[2J\u{9b}MJHT\n");
    answer["verification_uri"] = json!("https://music.example/de\u{1b}vice\u{7}");
    answer["verification_uri_complete"] =
        json!("https://music.example/device?user_code=\u{9b}WDJB");
    let code = code_from(answer).await.unwrap();
    assert_eq!(code.user_code, "WDJB[2JMJHT");
    assert_eq!(code.verification_uri, "https://music.example/device");
    assert_eq!(
        code.verification_uri_complete,
        "https://music.example/device?user_code=WDJB"
    );
}

#[tokio::test]
async fn only_a_web_address_is_opened() {
    for field in ["verification_uri", "verification_uri_complete"] {
        for uri in [
            "file:///etc/hosts",
            "javascript:alert(1)",
            "vscode://x",
            "-a Calculator",
            "/device",
        ] {
            let mut answer = code();
            answer[field] = json!(uri);
            let refused = code_from(answer).await;
            assert!(
                matches!(refused, Err(ApiError::Http(200, _))),
                "{uri}: {refused:?}"
            );
        }
        let mut answer = code();
        answer[field] = json!("http://nas.local:8080/device");
        assert!(code_from(answer).await.is_ok());
    }
}

#[tokio::test]
async fn denied_expired_and_refused() {
    for (error, expected) in [
        ("access_denied", LoginError::Denied),
        ("expired_token", LoginError::Expired),
        ("invalid_grant", LoginError::Refused),
        ("dev-code.device-signature", LoginError::Refused),
    ] {
        let out = sign_in(code(), vec![refused(error)]).await;
        assert_eq!(out.result, Err(expected), "{error}");
        assert_eq!(out.waits.len(), 1);
    }
}

/// A poll that would come after the code runs out is not sent.
#[tokio::test]
async fn no_poll_after_the_code_runs_out() {
    let mut short = code();
    short["expires_in"] = json!(12);
    let out = sign_in(short, vec![refused("authorization_pending")]).await;
    assert_eq!(out.result, Err(LoginError::Expired));
    // polls at 5 and 10 s, then waits out the rest: the next poll would be
    // at 15, after the end at 12
    assert_eq!(out.waits.len(), 3, "{:?}", out.waits);
    assert_eq!(out.waits[..2], [5, 5]);
    let polls = out.server.received_requests().await.unwrap();
    assert_eq!(polls.len(), 1 + 2, "the code request and two polls");
}

#[tokio::test]
async fn stops_when_the_code_runs_out_whatever_the_server_says() {
    let mut short = code();
    short["expires_in"] = json!(12);
    let out = sign_in(short.clone(), vec![refused("authorization_pending")]).await;
    assert_eq!(out.result, Err(LoginError::Expired));
    assert!(
        out.waits.len() >= 3 && out.waits.iter().sum::<u64>() <= 12,
        "{:?}",
        out.waits
    );
    let forever = ResponseTemplate::new(429).insert_header("retry-after", "18446744073709551615");
    let out = sign_in(short, vec![forever.clone()]).await;
    assert_eq!(out.result, Err(LoginError::Expired));
    let mut endless = code();
    endless["expires_in"] = json!(u64::MAX);
    endless["interval"] = json!(u64::MAX);
    let out = sign_in(endless, vec![forever]).await;
    assert_eq!(out.result, Err(LoginError::Expired));
}

#[tokio::test]
async fn a_server_without_the_sign_in_is_too_old() {
    let server = MockServer::start().await;
    let client = Client::new(server.uri().parse().unwrap(), Creds::default());
    let result = login_with(&client, "x", |_| {}, fast).await;
    assert_eq!(result, Err(LoginError::Api(ApiError::ServerTooOld)));
}
