use wiremock::matchers::{method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

use super::*;

fn hop(configured: &str, location: &str) -> Option<String> {
    let configured: Url = configured.parse().unwrap();
    let from = configured.join("/api/v1/auth/me").unwrap();
    next_hop(&configured, &from, location).map(String::from)
}

#[test]
fn only_the_configured_https_origin_is_followed() {
    let home = "https://music.example";
    assert_eq!(
        hop(home, "/b?c=1").as_deref(),
        Some("https://music.example/b?c=1")
    );
    assert_eq!(
        hop(home, "https://music.example:443/b").as_deref(),
        Some("https://music.example/b")
    );
    for elsewhere in [
        "http://music.example/b",
        "https://music.example:8443/b",
        "https://other.example/b",
        "//other.example/b",
        "https://music.example@other.example/b",
        "https://ada:pw@music.example/b",
        "https://[",
    ] {
        assert_eq!(hop(home, elsewhere), None, "{elsewhere}");
    }
    // a plain http address follows none, not even to https
    assert_eq!(hop("http://music.example", "/b"), None);
    assert_eq!(hop("http://music.example", "https://music.example/b"), None);
}

/// The mock server has no TLS, so these tests let its http origin count as
/// the configured https one.
fn same_origin(configured: &Url, from: &Url, location: &str) -> Option<Url> {
    from.join(location)
        .ok()
        .filter(|to| to.origin() == configured.origin())
}

async fn redirecting(status: u16, to: &str) -> (MockServer, Client) {
    let server = MockServer::start().await;
    Mock::given(path("/api/v1/me/player/queue"))
        .respond_with(ResponseTemplate::new(status).insert_header("location", to))
        .mount(&server)
        .await;
    Mock::given(path("/moved"))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(serde_json::json!({ "revision": 3 })),
        )
        .mount(&server)
        .await;
    let creds = Creds {
        token: Some(crate::Secret::new("tok.sig")),
        access: None,
    };
    let mut client = Client::new(server.uri().parse().unwrap(), creds);
    Arc::get_mut(&mut client.0).unwrap().next_hop = same_origin;
    (server, client)
}

fn write() -> QueueWrite {
    QueueWrite {
        items: vec![],
        context: None,
        index: -1,
        position_ms: 0,
        device_id: "desk-0001".into(),
        mode: crate::WriteMode::Play,
        revision: None,
    }
}

#[tokio::test]
async fn a_followed_redirect_keeps_the_method_body_and_headers() {
    let (server, client) = redirecting(307, "/moved").await;
    assert_eq!(client.put_queue(&write()).await.unwrap().revision, 3);
    let seen = server.received_requests().await.unwrap();
    assert_eq!(seen[1].method.as_str(), "PUT");
    assert_eq!(seen[1].body, seen[0].body);
    assert_eq!(seen[1].headers["authorization"], "Bearer tok.sig");
}

/// 301 to 303 would turn a write into a read.
#[tokio::test]
async fn a_write_is_not_turned_into_a_read() {
    for status in [301, 302, 303] {
        let (server, client) = redirecting(status, "/moved").await;
        assert_eq!(client.put_queue(&write()).await, Err(ApiError::Redirect));
        assert_eq!(server.received_requests().await.unwrap().len(), 1);
    }
}

#[tokio::test]
async fn a_redirect_loop_ends() {
    let (server, client) = redirecting(302, "/api/v1/me/player/queue").await;
    Mock::given(method("GET"))
        .respond_with(ResponseTemplate::new(500))
        .mount(&server)
        .await;
    assert_eq!(client.queue().await, Err(ApiError::Redirect));
    assert_eq!(
        server.received_requests().await.unwrap().len(),
        1 + MAX_REDIRECTS
    );
}

/// An oversized answer fails the call instead of filling memory.
#[tokio::test]
async fn an_oversized_answer_is_refused() {
    let server = MockServer::start().await;
    let body = serde_json::json!({ "revision": 3, "pad": "x".repeat(4096) });
    Mock::given(path("/big"))
        .respond_with(ResponseTemplate::new(200).set_body_json(body))
        .mount(&server)
        .await;
    let url = format!("{}/big", server.uri());
    let response = reqwest::get(&url).await.unwrap();
    let small: Result<serde_json::Value> = read_json_within(response, 1024).await;
    assert_eq!(
        small,
        Err(ApiError::Http(200, "an answer over 1024 bytes".into()))
    );
    let response = reqwest::get(&url).await.unwrap();
    let fits: serde_json::Value = read_json_within(response, 8192).await.unwrap();
    assert_eq!(fits["revision"], 3);
}
