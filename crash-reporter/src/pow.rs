use crate::uploader::Failure;
use chrono::{DateTime, Utc};
use reqwest::{StatusCode, Url, blocking::{Client, Response}};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::time::{Duration, Instant};
use uuid::Uuid;

const CHALLENGE_FAILED: Failure = Failure::new(
    "无法取得验证挑战。请检查网络后重试。",
    "Could not get the verification challenge. Check your connection and retry.",
);
const CHALLENGE_EXPIRED: Failure = Failure::new(
    "验证挑战已过期，请重试。",
    "The verification challenge expired. Retry to request a new one.",
);

#[derive(Deserialize)]
struct Challenge {
    challenge: String,
    difficulty: u8,
    expires_at: DateTime<Utc>,
}

#[derive(Serialize)]
pub struct Proof {
    challenge: String,
    nonce: String,
    fp_hash: String,
}

pub fn solve(http: &Client, origin: &Url, observe: impl FnOnce(Option<StatusCode>)) -> Result<Proof, Failure> {
    let response = http.post(origin.join("/cgi/risk/challenge").expect("absolute API path"))
        .json(&json!({ "action": "support_ticket" }))
        .send();
    observe(response.as_ref().ok().map(Response::status));
    let response = response.map_err(|_| CHALLENGE_FAILED)?;
    if !response.status().is_success() {
        return Err(CHALLENGE_FAILED.with_status(response.status()));
    }
    let Challenge { challenge, difficulty, expires_at } = response.json().map_err(|_| CHALLENGE_FAILED)?;
    let ttl = (expires_at - Utc::now()).to_std().map_err(|_| CHALLENGE_EXPIRED)?;
    // A fresh random fingerprint satisfies the native proof format without collecting
    // a device identifier or inventing browser signals.
    let fp_hash = format!("{:x}", Sha256::digest(Uuid::new_v4().as_bytes()));
    let nonce = solve_nonce(&challenge, &fp_hash, difficulty, ttl).ok_or(CHALLENGE_EXPIRED)?;
    Ok(Proof { challenge, nonce, fp_hash })
}

fn solve_nonce(challenge: &str, fp_hash: &str, difficulty: u8, ttl: Duration) -> Option<String> {
    let start = Instant::now();
    let mut prefix = Sha256::new();
    prefix.update(challenge);
    prefix.update(b":");
    prefix.update(fp_hash);
    prefix.update(b":");
    let mut buf = itoa::Buffer::new();
    for nonce in 0..=u64::MAX {
        if nonce % 4096 == 0 && start.elapsed() >= ttl {
            return None;
        }
        let text = buf.format(nonce);
        let mut digest = prefix.clone();
        digest.update(text);
        if leading_zero_bits(&digest.finalize()) >= u32::from(difficulty) {
            return Some(text.to_owned());
        }
    }
    None
}

fn leading_zero_bits(digest: &[u8]) -> u32 {
    let mut total = 0;
    for &byte in digest {
        total += byte.leading_zeros();
        if byte != 0 {
            break;
        }
    }
    total
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn returns_first_nonce_satisfying_server_contract() {
        let nonce = solve_nonce("challenge", "fingerprint", 10, Duration::from_secs(1)).unwrap();
        for before in 0..nonce.parse::<u64>().unwrap() {
            let hash = Sha256::digest(format!("challenge:fingerprint:{before}"));
            assert!(leading_zero_bits(&hash) < 10);
        }
        let hash = Sha256::digest(format!("challenge:fingerprint:{nonce}"));
        assert!(leading_zero_bits(&hash) >= 10);
    }
}
