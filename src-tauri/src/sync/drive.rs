//! Google Drive backend + OAuth (installed-app loopback flow with PKCE).
//! Uses only the `drive.file` scope: sekanote can see and touch only files it created itself.

use super::engine::{Remote, RemoteEntry};
use anyhow::{anyhow, bail, Context, Result};
use base64::Engine;
use rand::Rng;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::net::TcpListener;
use std::time::{Duration, Instant};

pub const SCOPE: &str = "https://www.googleapis.com/auth/drive.file";
const AUTH_URL: &str = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
const API: &str = "https://www.googleapis.com/drive/v3";
const UPLOAD: &str = "https://www.googleapis.com/upload/drive/v3";
const FOLDER_MIME: &str = "application/vnd.google-apps.folder";
/// Drive folder holding one subfolder per vault. Vaults synced before the rename stay where they are.
const TOP: &str = "sekanote";
const OLD_TOP: &str = "mymind";
const FIELDS: &str = "id,name,md5Checksum,modifiedTime,appProperties";

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Credentials {
    pub client_id: String,
    pub client_secret: String,
    pub refresh_token: Option<String>,
    pub account: Option<String>,
}

fn http() -> Result<reqwest::blocking::Client> {
    Ok(reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(60))
        .user_agent(concat!("sekanote/", env!("CARGO_PKG_VERSION")))
        .build()?)
}

fn b64url(data: &[u8]) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(data)
}

fn random_token(n: usize) -> String {
    let mut b = vec![0u8; n];
    rand::thread_rng().fill(&mut b[..]);
    b64url(&b)
}

fn check(resp: reqwest::blocking::Response) -> Result<reqwest::blocking::Response> {
    let status = resp.status();
    if status.is_success() {
        return Ok(resp);
    }
    let body = resp.text().unwrap_or_default();
    let msg = serde_json::from_str::<Value>(&body)
        .ok()
        .and_then(|v| {
            v.pointer("/error/message")
                .or_else(|| v.get("error_description"))
                .or_else(|| v.get("error"))
                .and_then(|m| m.as_str().map(String::from))
        })
        .unwrap_or(body);
    bail!("Google returned {}: {}", status.as_u16(), msg.chars().take(300).collect::<String>())
}

/// Interactive sign-in. `open_url` opens the system browser. Returns the refresh token.
pub fn sign_in(client_id: &str, client_secret: &str, open_url: &dyn Fn(&str) -> Result<()>) -> Result<String> {
    let listener = TcpListener::bind("127.0.0.1:0").context("cannot open a local port for sign-in")?;
    let port = listener.local_addr()?.port();
    let redirect = format!("http://127.0.0.1:{port}");
    let verifier = random_token(48);
    let challenge = b64url(&Sha256::digest(verifier.as_bytes()));
    let state = random_token(16);
    let mut url = url::Url::parse(AUTH_URL)?;
    url.query_pairs_mut()
        .append_pair("client_id", client_id)
        .append_pair("redirect_uri", &redirect)
        .append_pair("response_type", "code")
        .append_pair("scope", SCOPE)
        .append_pair("code_challenge", &challenge)
        .append_pair("code_challenge_method", "S256")
        .append_pair("access_type", "offline")
        .append_pair("prompt", "consent")
        .append_pair("state", &state);
    open_url(url.as_str())?;

    listener.set_nonblocking(true)?;
    let deadline = Instant::now() + Duration::from_secs(300);
    let code = loop {
        if Instant::now() > deadline {
            bail!("sign-in timed out after 5 minutes");
        }
        match listener.accept() {
            Ok((mut stream, _)) => {
                stream.set_nonblocking(false)?;
                stream.set_read_timeout(Some(Duration::from_secs(5)))?;
                let mut buf = [0u8; 8192];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let path = req.split_whitespace().nth(1).unwrap_or("/");
                let u = url::Url::parse(&format!("http://localhost{path}"))?;
                let q: std::collections::HashMap<_, _> = u.query_pairs().into_owned().collect();
                let (ok, body) = match (q.get("code"), q.get("error"), q.get("state")) {
                    (Some(c), _, Some(s)) if s == &state => (Some(c.clone()), "You're signed in. You can close this tab and go back to sekanote."),
                    (_, Some(_), _) => (None, "Sign-in was cancelled. You can close this tab."),
                    _ => {
                        // favicon or stray request: answer and keep waiting
                        let _ = stream.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                        continue;
                    }
                };
                let html = format!(
                    "<!doctype html><meta charset=utf-8><title>sekanote</title><body style=\"font-family:system-ui;background:#0f0f0e;color:#edece9;display:grid;place-items:center;height:100vh;margin:0\"><div style=\"text-align:center\"><div style=\"width:48px;height:48px;border-radius:14px;background:#ff6a3d;margin:0 auto 18px\"></div><h2 style=\"font-weight:600\">{body}</h2></div>"
                );
                let _ = stream.write_all(
                    format!("HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{html}", html.len()).as_bytes(),
                );
                match ok {
                    Some(c) => break c,
                    None => bail!("sign-in was cancelled"),
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => std::thread::sleep(Duration::from_millis(150)),
            Err(e) => return Err(e.into()),
        }
    };

    let resp: Value = check(
        http()?
            .post(TOKEN_URL)
            .form(&[
                ("code", code.as_str()),
                ("client_id", client_id),
                ("client_secret", client_secret),
                ("redirect_uri", redirect.as_str()),
                ("grant_type", "authorization_code"),
                ("code_verifier", verifier.as_str()),
            ])
            .send()?,
    )?
    .json()?;
    resp.get("refresh_token")
        .and_then(|v| v.as_str())
        .map(String::from)
        .ok_or_else(|| anyhow!("Google did not return a refresh token"))
}

pub struct Drive {
    client: reqwest::blocking::Client,
    creds: Credentials,
    token: Option<(String, Instant)>,
    pub folder_id: Option<String>,
    folder_name: String,
}

impl Drive {
    /// `folder_id`: the Drive folder this vault synced with before, if any.
    pub fn new(creds: Credentials, vault_name: &str, folder_id: Option<String>) -> Result<Self> {
        Ok(Drive { client: http()?, creds, token: None, folder_id, folder_name: vault_name.to_string() })
    }

    fn access_token(&mut self) -> Result<String> {
        if let Some((t, exp)) = &self.token {
            if Instant::now() < *exp {
                return Ok(t.clone());
            }
        }
        let rt = self.creds.refresh_token.clone().ok_or_else(|| anyhow!("not signed in"))?;
        let v: Value = check(
            self.client
                .post(TOKEN_URL)
                .form(&[
                    ("client_id", self.creds.client_id.as_str()),
                    ("client_secret", self.creds.client_secret.as_str()),
                    ("refresh_token", rt.as_str()),
                    ("grant_type", "refresh_token"),
                ])
                .send()?,
        )?
        .json()?;
        let t = v["access_token"].as_str().ok_or_else(|| anyhow!("no access token"))?.to_string();
        let secs = v["expires_in"].as_u64().unwrap_or(3600).saturating_sub(120);
        self.token = Some((t.clone(), Instant::now() + Duration::from_secs(secs)));
        Ok(t)
    }

    fn get(&mut self, url: &str, query: &[(&str, &str)]) -> Result<reqwest::blocking::Response> {
        let t = self.access_token()?;
        check(self.client.get(url).bearer_auth(t).query(query).send()?)
    }

    pub fn account_email(&mut self) -> Result<String> {
        let v: Value = self.get(&format!("{API}/about"), &[("fields", "user(emailAddress)")])?.json()?;
        Ok(v.pointer("/user/emailAddress").and_then(|e| e.as_str()).unwrap_or("").to_string())
    }

    fn find_folder(&mut self, name: &str, parent: &str) -> Result<Option<String>> {
        let q = format!(
            "name = '{}' and mimeType = '{FOLDER_MIME}' and '{parent}' in parents and trashed = false",
            name.replace('\\', "\\\\").replace('\'', "\\'")
        );
        let v: Value = self.get(&format!("{API}/files"), &[("q", &q), ("fields", "files(id)"), ("spaces", "drive")])?.json()?;
        Ok(v.pointer("/files/0/id").and_then(|x| x.as_str()).map(String::from))
    }

    fn create_folder(&mut self, name: &str, parent: &str) -> Result<String> {
        let t = self.access_token()?;
        let v: Value = check(
            self.client
                .post(format!("{API}/files"))
                .bearer_auth(t)
                .query(&[("fields", "id")])
                .json(&json!({"name": name, "mimeType": FOLDER_MIME, "parents": [parent]}))
                .send()?,
        )?
        .json()?;
        Ok(v["id"].as_str().ok_or_else(|| anyhow!("folder not created"))?.to_string())
    }

    /// Whether a folder still exists and isn't in Drive's bin.
    fn folder_alive(&mut self, id: &str) -> Result<bool> {
        let t = self.access_token()?;
        let resp = self.client.get(format!("{API}/files/{id}")).bearer_auth(t).query(&[("fields", "trashed")]).send()?;
        if resp.status().as_u16() == 404 {
            return Ok(false);
        }
        let v: Value = check(resp)?.json()?;
        Ok(!v["trashed"].as_bool().unwrap_or(false))
    }

    fn find_top(&mut self) -> Result<Vec<String>> {
        let mut out = vec![];
        for name in [TOP, OLD_TOP] {
            out.extend(self.find_folder(name, "root")?);
        }
        Ok(out)
    }

    /// The vault's folder: Drive root / "sekanote" (or the older "mymind") / <vault name>.
    pub fn folder(&mut self) -> Result<String> {
        if let Some(f) = &self.folder_id {
            return Ok(f.clone());
        }
        let name = self.folder_name.clone();
        let tops = self.find_top()?;
        let mut found = None;
        for top in &tops {
            found = self.find_folder(&name, top)?;
            if found.is_some() {
                break;
            }
        }
        let id = match found {
            Some(id) => id,
            None => {
                let top = match tops.first() {
                    Some(t) => t.clone(),
                    None => self.create_folder(TOP, "root")?,
                };
                self.create_folder(&name, &top)?
            }
        };
        self.folder_id = Some(id.clone());
        Ok(id)
    }

    /// Names of all vaults stored in this Drive.
    pub fn vaults(&mut self) -> Result<Vec<String>> {
        let mut out = vec![];
        for top in self.find_top()? {
            let q = format!("'{top}' in parents and mimeType = '{FOLDER_MIME}' and trashed = false");
            let mut page: Option<String> = None;
            loop {
                let mut query = vec![("q", q.as_str()), ("fields", "nextPageToken,files(name)"), ("pageSize", "1000"), ("spaces", "drive")];
                if let Some(p) = &page {
                    query.push(("pageToken", p.as_str()));
                }
                let v: Value = self.get(&format!("{API}/files"), &query)?.json()?;
                for f in v["files"].as_array().into_iter().flatten() {
                    out.extend(f["name"].as_str().map(String::from));
                }
                match v["nextPageToken"].as_str() {
                    Some(t) => page = Some(t.to_string()),
                    None => break,
                }
            }
        }
        out.sort_by_key(|n| n.to_lowercase());
        out.dedup();
        Ok(out)
    }

    /// Rename this vault's Drive folder (only if it already has one).
    pub fn rename_folder(&mut self, name: &str) -> Result<()> {
        let Some(id) = self.folder_id.clone() else { return Ok(()) };
        let t = self.access_token()?;
        check(self.client.patch(format!("{API}/files/{id}")).bearer_auth(t).json(&json!({"name": name})).send()?)?;
        Ok(())
    }

    fn entry(v: &Value) -> Option<RemoteEntry> {
        let id = v.get("id")?.as_str()?.to_string();
        let path = v
            .pointer("/appProperties/path")
            .and_then(|p| p.as_str())
            .or_else(|| v.get("name").and_then(|n| n.as_str()))?
            .to_string();
        Some(RemoteEntry {
            id,
            path,
            md5: v.get("md5Checksum").and_then(|m| m.as_str()).unwrap_or("").to_string(),
            modified: v.get("modifiedTime").and_then(|m| m.as_str()).unwrap_or("").to_string(),
        })
    }
}

fn multipart(meta: &Value, data: &[u8]) -> (String, Vec<u8>) {
    let boundary = format!("sekanote-{}", random_token(12));
    let mut body = Vec::with_capacity(data.len() + 512);
    body.extend_from_slice(format!("--{boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n{meta}\r\n").as_bytes());
    body.extend_from_slice(format!("--{boundary}\r\nContent-Type: application/octet-stream\r\n\r\n").as_bytes());
    body.extend_from_slice(data);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    (format!("multipart/related; boundary={boundary}"), body)
}

impl Remote for Drive {
    fn identity(&mut self) -> Result<String> {
        // A folder deleted in Drive must not look like "every note was deleted": find or make
        // another one, which has a new id, so the notes are uploaded again.
        if let Some(id) = self.folder_id.clone() {
            if !self.folder_alive(&id)? {
                self.folder_id = None;
            }
        }
        self.folder()
    }

    fn list(&mut self) -> Result<Vec<RemoteEntry>> {
        let folder = self.folder()?;
        let q = format!("'{folder}' in parents and trashed = false and mimeType != '{FOLDER_MIME}'");
        let fields = format!("nextPageToken,files({FIELDS})");
        let mut out = vec![];
        let mut page: Option<String> = None;
        loop {
            let mut query = vec![("q", q.as_str()), ("fields", fields.as_str()), ("pageSize", "1000"), ("spaces", "drive")];
            if let Some(p) = &page {
                query.push(("pageToken", p.as_str()));
            }
            let v: Value = self.get(&format!("{API}/files"), &query)?.json()?;
            if let Some(files) = v.get("files").and_then(|f| f.as_array()) {
                out.extend(files.iter().filter_map(Drive::entry));
            }
            match v.get("nextPageToken").and_then(|t| t.as_str()) {
                Some(t) => page = Some(t.to_string()),
                None => break,
            }
        }
        Ok(out)
    }

    fn download(&mut self, id: &str) -> Result<Vec<u8>> {
        Ok(self.get(&format!("{API}/files/{id}"), &[("alt", "media")])?.bytes()?.to_vec())
    }

    fn upload(&mut self, path: &str, data: &[u8], existing: Option<&str>) -> Result<RemoteEntry> {
        let t = self.access_token()?;
        let resp = match existing {
            Some(id) => self
                .client
                .patch(format!("{UPLOAD}/files/{id}"))
                .bearer_auth(t)
                .query(&[("uploadType", "media"), ("fields", FIELDS)])
                .header("Content-Type", "application/octet-stream")
                .body(data.to_vec())
                .send()?,
            None => {
                let folder = self.folder()?;
                let meta = json!({"name": path, "parents": [folder], "appProperties": {"path": path}});
                let (ct, body) = multipart(&meta, data);
                self.client
                    .post(format!("{UPLOAD}/files"))
                    .bearer_auth(self.access_token()?)
                    .query(&[("uploadType", "multipart"), ("fields", FIELDS)])
                    .header("Content-Type", ct)
                    .body(body)
                    .send()?
            }
        };
        let v: Value = check(resp)?.json()?;
        Drive::entry(&v).ok_or_else(|| anyhow!("unexpected upload response"))
    }

    fn delete(&mut self, id: &str) -> Result<()> {
        // Trash rather than delete, so it can be recovered from Drive's bin.
        let t = self.access_token()?;
        check(self.client.patch(format!("{API}/files/{id}")).bearer_auth(t).json(&json!({"trashed": true})).send()?)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn multipart_body_shape() {
        let (ct, body) = multipart(&json!({"name": "a.md"}), b"hello");
        let b = String::from_utf8(body).unwrap();
        let boundary = ct.split("boundary=").nth(1).unwrap();
        assert!(b.starts_with(&format!("--{boundary}\r\nContent-Type: application/json")));
        assert!(b.contains("\r\n\r\nhello\r\n"));
        assert!(b.ends_with(&format!("--{boundary}--\r\n")));
    }

    #[test]
    fn parses_entries() {
        let v = json!({"id": "1", "name": "x", "md5Checksum": "abc", "modifiedTime": "t", "appProperties": {"path": "A/b.md"}});
        let e = Drive::entry(&v).unwrap();
        assert_eq!(e.path, "A/b.md");
        assert_eq!(e.md5, "abc");
    }

    #[test]
    fn pkce_challenge_is_base64url_sha256() {
        // RFC 7636 appendix B test vector.
        let c = b64url(&Sha256::digest(b"dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"));
        assert_eq!(c, "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
    }
}
