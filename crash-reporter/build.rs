// Embeds the client's committed API seeds (ADR 0015, ADR 0093): the crash reporter runs while the core service is down and
// cannot ask it where the API lives, so the same build-time list the client dials must be inside the binary. The list is
// read from the cgscli checkout the web build already resolves `@cgs/wire` from (CGSCLI_DIR in CI, ../cgscli locally).
use std::{
    env, fs,
    path::{Path, PathBuf},
};

const DOMAINS: &str = "packages/connect/src/domains.generated.ts";

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-env-changed=CGSCLI_DIR");
    let manifest = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let source = domains_file(&manifest);
    println!("cargo:rerun-if-changed={}", source.display());
    let text = fs::read_to_string(&source).unwrap_or_else(|error| {
        panic!(
            "cannot read {}: {error}\nThe crash reporter embeds the client's API seeds; check out cgscli next to this \
             repository or point CGSCLI_DIR at it (the CI packaging workflow does the same for @cgs/wire).",
            source.display()
        )
    });
    let seeds = parse_seeds(&text).unwrap_or_else(|error| panic!("{}: {error}", source.display()));
    let body = seeds.iter().map(|seed| format!("    {seed:?},\n")).collect::<String>();
    let out = PathBuf::from(env::var_os("OUT_DIR").expect("OUT_DIR")).join("seeds.rs");
    fs::write(out, format!("&[\n{body}]")).expect("write seeds.rs");
}

fn domains_file(manifest: &Path) -> PathBuf {
    let root = manifest.parent().expect("repository root");
    let path = match env::var_os("CGSCLI_DIR") {
        Some(dir) if Path::new(&dir).is_absolute() => PathBuf::from(dir).join(DOMAINS),
        Some(dir) => root.join(dir).join(DOMAINS),
        None => root.join("../cgscli").join(DOMAINS),
    };
    if path.is_file() {
        return path;
    }
    // Cargo may run build.rs from the package directory; a relative CGSCLI_DIR can still be relative to the workspace root.
    if let Some(dir) = env::var_os("CGSCLI_DIR") {
        let alternate = manifest.join(dir).join(DOMAINS);
        if alternate.is_file() {
            return alternate;
        }
    }
    path
}

/// The exact `DISCOVERED_SEEDS` string literals. Wildcard login patterns are not seeds and never appear in the array.
fn parse_seeds(text: &str) -> Result<Vec<String>, String> {
    let marker = "export const DISCOVERED_SEEDS = [";
    let start = text.find(marker).ok_or("DISCOVERED_SEEDS is missing")? + marker.len();
    let rest = &text[start..];
    let end = rest.find("] as const;").ok_or("DISCOVERED_SEEDS is not closed")?;
    let mut seeds = Vec::new();
    for line in rest[..end].lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let literal = line
            .strip_suffix(',')
            .ok_or_else(|| format!("unexpected seed line: {line}"))?
            .trim();
        let seed = literal
            .strip_prefix('"')
            .and_then(|value| value.strip_suffix('"'))
            .ok_or_else(|| format!("seed is not a plain string literal: {line}"))?;
        let host = seed
            .strip_prefix("https://")
            .ok_or_else(|| format!("seed is not an https origin: {seed}"))?;
        if host.is_empty()
            || host.contains('/')
            || host.chars().any(|c| c.is_whitespace() || matches!(c, '"' | '\'' | '\\'))
        {
            return Err(format!("seed is not a bare https origin: {seed}"));
        }
        seeds.push(seed.to_owned());
    }
    if seeds.is_empty() {
        return Err("DISCOVERED_SEEDS is empty".into());
    }
    Ok(seeds)
}
