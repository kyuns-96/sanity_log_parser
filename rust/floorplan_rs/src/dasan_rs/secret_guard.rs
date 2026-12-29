use memchr::memmem;

const PUBLIC_GUARD_TRIGGERS_LOWER: &[&[u8]] = &[
    b"password",
    b"passwd",
    b"pwd",
    b"secret",
    b"token",
    b"api_key",
    b"api-key",
    b"apikey",
    b"authorization",
    b"private_key",
    b"private-key",
    b"privatekey",
    b"private key",
    b"bearer",
    b"basic",
    b"postgres",
    b"hex:",
    b"raw_omitted_chars",
];

/// Returns `true` ONLY when `json_bytes` is mathematically guaranteed to pass `SecretGuard.ensure_public_json`:
/// - 100% pure ASCII bytes (`< 0x80`) and zero `\u` JSON Unicode escapes
/// - Zero occurrences of any known secret (falling back if any known secret has non-ASCII or JSON-escapable chars)
/// - Zero case-insensitive occurrences of any `SECRET_KEY` / `PATTERNS` / `PRIVATE_KEY` / `hex:` / `raw_omitted_chars` trigger.
/// Returns `false` whenever anything potentially sensitive or non-ASCII appears so the caller runs exact Python regex verification.
pub(super) fn is_json_bytes_guaranteed_public(
    json_bytes: &[u8],
    known_secrets: &[String],
) -> bool {
    if json_bytes.iter().any(|&b| b >= 0x80) {
        return false;
    }
    if memmem::find(json_bytes, b"\\u").is_some() {
        return false;
    }
    for sec in known_secrets {
        if sec.is_empty() {
            continue;
        }
        let sb = sec.as_bytes();
        if sb.iter().any(|&b| b >= 0x80 || b < 0x20 || b == b'"' || b == b'\\') {
            return false;
        }
        if memmem::find(json_bytes, sb).is_some() {
            return false;
        }
    }
    let lowered: Vec<u8> = json_bytes.iter().map(|b| b.to_ascii_lowercase()).collect();
    for &trig in PUBLIC_GUARD_TRIGGERS_LOWER {
        if memmem::find(&lowered, trig).is_some() {
            return false;
        }
    }
    true
}
