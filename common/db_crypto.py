"""Zero-DDL Application-Level DB Encryption at Rest (`DAENC1` + `_da_enc`).

Provides authenticated AES-256-GCM encryption for the 4 core design tables
(`di_design_artifact`, `di_design_cas_chunk`, `di_area_power_csv`,
`di_area_power_tracking_record`) with ZERO schema changes:

- **Seekable Chunked Binary AEAD (`DAENC1`)**:
  48-byte fixed header + 64 KiB plaintext chunks each authenticated with a
  16-byte GCM tag and unique per-chunk nonce (`base_nonce XOR chunk_idx`).
  Allows PostgreSQL `STORAGE EXTERNAL` `substring()` partial slice reads to
  fetch and decrypt ONLY the touched 64 KiB chunks (O(slice_size) RAM/IO on
  1 vCPU / 1 GB RAM OA servers).
- **JSONB Envelope (`_da_enc`)**:
  Preserves strictly enumerated non-sensitive SQL routing keys (UUIDs/enums)
  at top level while encrypting the complete JSONB payload inside `_da_enc`
  with AES-256-GCM. Transparently decrypted by psycopg's JSON loader on read.
- **Seamless Migration & Key Rotation**:
  - When `DESIGN_ATLAS_DB_ENCRYPTION_KEY` (or `DESIGN_ATLAS_DB_ENCRYPTION_KEY_FILE`)
    is unset, writes remain plaintext (local/test compatibility).
  - Existing plaintext rows are read transparently even after encryption is enabled.
  - Reading encrypted rows without a matching key fails closed (`503`).
  - Older keys can be supplied in `DESIGN_ATLAS_DB_ENCRYPTION_FALLBACK_KEYS` for
    zero-downtime key rotation.
"""
from __future__ import annotations

import base64
from dataclasses import dataclass
from hashlib import sha256
import hmac
import os
from pathlib import Path
import re
import struct
import time
from typing import Any, Iterable, Mapping, Sequence

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from common.area_power.errors import ConfigurationError, DomainError
from common.area_power.jsonutil import dumps as json_dumps, loads as json_loads

DB_ENC_KEY_ENV = "DESIGN_ATLAS_DB_ENCRYPTION_KEY"
DB_ENC_KEY_FILE_ENV = "DESIGN_ATLAS_DB_ENCRYPTION_KEY_FILE"
DB_ENC_FALLBACK_KEYS_ENV = "DESIGN_ATLAS_DB_ENCRYPTION_FALLBACK_KEYS"

DAENC1_MAGIC = b"DAENC1\x00\x01"
# magic(8), chunk_size(u32), plaintext_len(u64), kid_len(u8), flags(u8), reserved(u16), kid_padded(12), base_nonce(12)
DAENC1_HEADER_STRUCT = struct.Struct("<8sIQBBH12s12s")
DAENC1_HEADER_SIZE = DAENC1_HEADER_STRUCT.size  # 48 bytes
DAENC1_TAG_SIZE = 16
DAENC1_DEFAULT_CHUNK_SIZE = 65_536  # 64 KiB
DAENC1_MIN_CHUNK_SIZE = 4_096
DAENC1_MAX_CHUNK_SIZE = 4 * 1024 * 1024
DAENC1_FLAG_DETERMINISTIC = 1 << 0

JSON_ENC_FIELD = "_da_enc"
JSON_ENC_VERSION = 1

AAD_ARTIFACT_BYTES = b"di_design_artifact:artifact_bytes"
AAD_THUMBNAIL_BYTES = b"di_design_artifact:thumbnail_bytes"
AAD_AREA_CSV_BYTES = b"di_area_power_csv:csv_gzip"

_KID_RE = re.compile(r"^[A-Za-z0-9._-]{1,12}$")


@dataclass(frozen=True)
class _DerivedKeyEntry:
    kid: str
    blob_aes: AESGCM
    json_aes: AESGCM
    det_nonce_key: bytes
    lookup_hmac_key: bytes


@dataclass(frozen=True)
class _KeyRing:
    primary: _DerivedKeyEntry | None
    by_kid: dict[str, _DerivedKeyEntry]
    ordered: tuple[_DerivedKeyEntry, ...]


@dataclass(frozen=True)
class BlobHeader:
    chunk_size: int
    plaintext_len: int
    kid: str
    flags: int
    base_nonce: bytes
    raw_header: bytes

    @property
    def num_chunks(self) -> int:
        if self.plaintext_len == 0:
            return 1
        return (self.plaintext_len + self.chunk_size - 1) // self.chunk_size

    @property
    def total_ciphertext_len(self) -> int:
        return DAENC1_HEADER_SIZE + self.plaintext_len + self.num_chunks * DAENC1_TAG_SIZE


_KEYRING_CACHE_SIG: tuple[str, str, int | None, str] | None = None
_KEYRING_CACHE_VAL: _KeyRing | None = None
_KEYRING_STAT_AT: float = 0.0
_KEYRING_STAT_MTIME: int | None = None
_KEYRING_STAT_FILE: str = ""


def _b64u_encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _b64u_decode(text: str) -> bytes:
    pad = "=" * (-len(text) % 4)
    return base64.urlsafe_b64decode((text + pad).encode("ascii"))


def _decode_key_material(raw_value: str) -> bytes:
    token = raw_value.strip()
    if len(token) == 64 and re.fullmatch(r"[0-9a-fA-F]{64}", token):
        return bytes.fromhex(token)
    pad = "=" * (-len(token) % 4)
    for decoder in (base64.urlsafe_b64decode, base64.b64decode):
        try:
            decoded = decoder((token + pad).encode("ascii"))
            if len(decoded) == 32:
                return decoded
        except Exception:
            continue
    raise ConfigurationError(
        f"{DB_ENC_KEY_ENV} must be a 32-byte key encoded as base64/base64url or 64-char hex."
    )


def _parse_key_spec(spec: str, *, default_kid: str = "v1") -> tuple[str, bytes]:
    cleaned = spec.strip()
    if not cleaned:
        raise ConfigurationError(f"Empty key entry in {DB_ENC_KEY_ENV}.")
    if ":" in cleaned:
        kid, material = cleaned.split(":", 1)
        kid = kid.strip()
    else:
        kid, material = default_kid, cleaned
    if not _KID_RE.fullmatch(kid):
        raise ConfigurationError(f"Invalid encryption key ID {kid!r}; use 1..12 ASCII [A-Za-z0-9._-].")
    return kid, _decode_key_material(material)


def _derive_entry(kid: str, master_key: bytes) -> _DerivedKeyEntry:
    def _hkdf(info: bytes) -> bytes:
        return HKDF(
            algorithm=hashes.SHA256(),
            length=32,
            salt=b"design-atlas-db-crypto-v1",
            info=info,
        ).derive(master_key)

    return _DerivedKeyEntry(
        kid=kid,
        blob_aes=AESGCM(_hkdf(b"blob-aead-v1")),
        json_aes=AESGCM(_hkdf(b"json-aead-v1")),
        det_nonce_key=_hkdf(b"det-nonce-v1"),
        lookup_hmac_key=_hkdf(b"lookup-hmac-v1"),
    )


def _load_key_ring() -> _KeyRing:
    global _KEYRING_CACHE_SIG, _KEYRING_CACHE_VAL, _KEYRING_STAT_AT, _KEYRING_STAT_MTIME, _KEYRING_STAT_FILE
    env_key = os.environ.get(DB_ENC_KEY_ENV, "").strip()
    env_file = os.environ.get(DB_ENC_KEY_FILE_ENV, "").strip()
    env_fallback = os.environ.get(DB_ENC_FALLBACK_KEYS_ENV, "").strip()
    file_mtime: int | None = None
    if not env_key and env_file:
        now = time.monotonic()
        if _KEYRING_STAT_FILE == env_file and (now - _KEYRING_STAT_AT) < 5.0:
            file_mtime = _KEYRING_STAT_MTIME
        else:
            try:
                file_mtime = os.stat(env_file).st_mtime_ns
            except OSError as exc:
                raise ConfigurationError(f"Unable to read {DB_ENC_KEY_FILE_ENV}: {exc}") from None
            _KEYRING_STAT_FILE = env_file
            _KEYRING_STAT_MTIME = file_mtime
            _KEYRING_STAT_AT = now

    sig = (env_key, env_file, file_mtime, env_fallback)
    if _KEYRING_CACHE_SIG == sig and _KEYRING_CACHE_VAL is not None:
        return _KEYRING_CACHE_VAL

    primary_raw = env_key
    if not primary_raw and env_file:
        try:
            primary_raw = Path(env_file).read_text(encoding="utf-8").strip()
        except OSError as exc:
            raise ConfigurationError(f"Unable to read {DB_ENC_KEY_FILE_ENV}: {exc}") from None

    by_kid: dict[str, _DerivedKeyEntry] = {}
    ordered: list[_DerivedKeyEntry] = []
    primary: _DerivedKeyEntry | None = None
    if primary_raw:
        pkid, pmat = _parse_key_spec(primary_raw, default_kid="v1")
        primary = _derive_entry(pkid, pmat)
        by_kid[pkid] = primary
        ordered.append(primary)

    if env_fallback:
        for idx, raw_part in enumerate(env_fallback.split(","), start=1):
            part = raw_part.strip()
            if not part:
                continue
            fkid, fmat = _parse_key_spec(part, default_kid=f"fb{idx}")
            if fkid in by_kid:
                continue
            entry = _derive_entry(fkid, fmat)
            by_kid[fkid] = entry
            ordered.append(entry)

    ring = _KeyRing(primary=primary, by_kid=by_kid, ordered=tuple(ordered))
    _KEYRING_CACHE_SIG = sig
    _KEYRING_CACHE_VAL = ring
    return ring


def is_db_encryption_enabled() -> bool:
    """Return True when a primary DB encryption key is configured."""
    return _load_key_ring().primary is not None


def _require_key_entry(kid: str) -> _DerivedKeyEntry:
    ring = _load_key_ring()
    entry = ring.by_kid.get(kid)
    if entry is None:
        raise DomainError(
            "Database encryption key is not configured or does not match stored key ID.",
            code="db_encryption_key_required",
            status_code=503,
        )
    return entry


def lookup_hmac(scope: str, value: str) -> str | None:
    """Compute keyed HMAC-SHA256 hex digest under the primary key (or None if encryption disabled)."""
    entry = _load_key_ring().primary
    if entry is None:
        return None
    msg = f"{scope}|{value}".encode("utf-8")
    return hmac.new(entry.lookup_hmac_key, msg, sha256).hexdigest()


def lookup_hmac_candidates(scope: str, value: str) -> list[str]:
    """Compute keyed HMAC-SHA256 hex digests across primary + fallback keys (for rotation reads)."""
    ring = _load_key_ring()
    if not ring.ordered:
        return []
    msg = f"{scope}|{value}".encode("utf-8")
    return [hmac.new(entry.lookup_hmac_key, msg, sha256).hexdigest() for entry in ring.ordered]


def _xor_nonce(base_nonce: bytes, chunk_idx: int) -> bytes:
    nonce_int = int.from_bytes(base_nonce, "big") ^ chunk_idx
    return nonce_int.to_bytes(12, "big")


def is_encrypted_blob(data: bytes | bytearray | memoryview) -> bool:
    if len(data) < len(DAENC1_MAGIC):
        return False
    return bytes(data[: len(DAENC1_MAGIC)]) == DAENC1_MAGIC


def parse_blob_header(raw: bytes | bytearray | memoryview) -> BlobHeader:
    if len(raw) < DAENC1_HEADER_SIZE:
        raise DomainError("Encrypted blob header is truncated.", code="db_decrypt_failed", status_code=500)
    hdr_bytes = bytes(raw[:DAENC1_HEADER_SIZE])
    magic, chunk_size, plaintext_len, kid_len, flags, reserved, kid_padded, base_nonce = (
        DAENC1_HEADER_STRUCT.unpack(hdr_bytes)
    )
    if magic != DAENC1_MAGIC or reserved != 0:
        raise DomainError("Invalid encrypted blob header.", code="db_decrypt_failed", status_code=500)
    if not (DAENC1_MIN_CHUNK_SIZE <= chunk_size <= DAENC1_MAX_CHUNK_SIZE):
        raise DomainError("Invalid encrypted blob chunk size.", code="db_decrypt_failed", status_code=500)
    if not (1 <= kid_len <= 12):
        raise DomainError("Invalid encrypted blob key ID length.", code="db_decrypt_failed", status_code=500)
    try:
        kid = kid_padded[:kid_len].decode("ascii")
    except UnicodeDecodeError:
        raise DomainError("Invalid encrypted blob key ID.", code="db_decrypt_failed", status_code=500) from None
    return BlobHeader(
        chunk_size=chunk_size,
        plaintext_len=plaintext_len,
        kid=kid,
        flags=flags,
        base_nonce=base_nonce,
        raw_header=hdr_bytes,
    )


def encrypt_blob(
    plaintext: bytes | bytearray | memoryview,
    *,
    aad: bytes = b"",
    deterministic_scope: str | None = None,
    chunk_size: int = DAENC1_DEFAULT_CHUNK_SIZE,
) -> bytes:
    """Encrypt binary payload into seekable `DAENC1` format when encryption is enabled."""
    raw = bytes(plaintext)
    entry = _load_key_ring().primary
    if entry is None:
        return raw
    if is_encrypted_blob(raw):
        return raw
    if not (DAENC1_MIN_CHUNK_SIZE <= chunk_size <= DAENC1_MAX_CHUNK_SIZE):
        raise ValueError("Invalid chunk_size")

    flags = 0
    if deterministic_scope is not None:
        flags |= DAENC1_FLAG_DETERMINISTIC
        digest_input = deterministic_scope.encode("utf-8") + b"\x00" + sha256(raw).digest()
        base_nonce = hmac.new(entry.det_nonce_key, digest_input, sha256).digest()[:12]
    else:
        base_nonce = os.urandom(12)

    kid_bytes = entry.kid.encode("ascii")
    header = DAENC1_HEADER_STRUCT.pack(
        DAENC1_MAGIC,
        chunk_size,
        len(raw),
        len(kid_bytes),
        flags,
        0,
        kid_bytes.ljust(12, b"\x00"),
        base_nonce,
    )
    num_chunks = 1 if len(raw) == 0 else (len(raw) + chunk_size - 1) // chunk_size
    parts: list[bytes] = [header]
    for idx in range(num_chunks):
        start = idx * chunk_size
        chunk_pt = raw[start : start + chunk_size]
        is_last = 1 if idx == num_chunks - 1 else 0
        chunk_aad = header + struct.pack("<II", idx, is_last) + aad
        parts.append(entry.blob_aes.encrypt(_xor_nonce(base_nonce, idx), chunk_pt, chunk_aad))
    return b"".join(parts)


def decrypt_blob(data: bytes | bytearray | memoryview, *, aad: bytes = b"") -> bytes:
    """Decrypt `DAENC1` payload, or return legacy plaintext bytes unchanged."""
    raw = bytes(data)
    if not is_encrypted_blob(raw):
        return raw
    hdr = parse_blob_header(raw)
    if len(raw) != hdr.total_ciphertext_len:
        raise DomainError("Encrypted blob length mismatch.", code="db_decrypt_failed", status_code=500)
    entry = _require_key_entry(hdr.kid)
    out = bytearray(hdr.plaintext_len)
    ct_pos = DAENC1_HEADER_SIZE
    pt_pos = 0
    num_chunks = hdr.num_chunks
    for idx in range(num_chunks):
        pt_len = min(hdr.chunk_size, hdr.plaintext_len - pt_pos) if hdr.plaintext_len > 0 else 0
        ct_len = pt_len + DAENC1_TAG_SIZE
        chunk_ct = raw[ct_pos : ct_pos + ct_len]
        is_last = 1 if idx == num_chunks - 1 else 0
        chunk_aad = hdr.raw_header + struct.pack("<II", idx, is_last) + aad
        try:
            chunk_pt = entry.blob_aes.decrypt(_xor_nonce(hdr.base_nonce, idx), chunk_ct, chunk_aad)
        except InvalidTag:
            raise DomainError("Stored encrypted payload failed integrity check.", code="db_decrypt_failed", status_code=500) from None
        if pt_len:
            out[pt_pos : pt_pos + pt_len] = chunk_pt
        ct_pos += ct_len
        pt_pos += pt_len
    return bytes(out)


@dataclass(frozen=True)
class EncryptedChunkSpan:
    first_chunk: int
    last_chunk: int
    ct_offset: int
    ct_length: int


def plan_encrypted_chunk_spans(
    header: BlobHeader,
    slices: Sequence[tuple[int, int]],
) -> list[EncryptedChunkSpan]:
    """Coalesce plaintext `(offset, length)` slices into minimal ciphertext chunk spans."""
    if not slices:
        return []
    chunk_intervals: list[tuple[int, int]] = []
    for offset, length in slices:
        if offset < 0 or length <= 0 or offset + length > header.plaintext_len:
            raise DomainError("Requested byte range is out of bounds.", code="invalid_range", status_code=416)
        first = offset // header.chunk_size
        last = (offset + length - 1) // header.chunk_size
        chunk_intervals.append((first, last))
    chunk_intervals.sort()
    merged: list[tuple[int, int]] = [chunk_intervals[0]]
    for lo, hi in chunk_intervals[1:]:
        prev_lo, prev_hi = merged[-1]
        if lo <= prev_hi + 1:
            merged[-1] = (prev_lo, max(prev_hi, hi))
        else:
            merged.append((lo, hi))
    spans: list[EncryptedChunkSpan] = []
    ct_stride = header.chunk_size + DAENC1_TAG_SIZE
    for lo, hi in merged:
        ct_start = DAENC1_HEADER_SIZE + lo * ct_stride
        last_pt_len = min(header.chunk_size, header.plaintext_len - hi * header.chunk_size)
        ct_end = DAENC1_HEADER_SIZE + hi * ct_stride + last_pt_len + DAENC1_TAG_SIZE
        spans.append(EncryptedChunkSpan(first_chunk=lo, last_chunk=hi, ct_offset=ct_start, ct_length=ct_end - ct_start))
    return spans


def decrypt_encrypted_chunk_spans(
    header: BlobHeader,
    spans_with_bytes: Sequence[tuple[EncryptedChunkSpan, bytes]],
    slices: Sequence[tuple[int, int]],
    *,
    aad: bytes = b"",
) -> list[bytes]:
    """Decrypt fetched chunk spans once per touched chunk and extract requested plaintext slices."""
    entry = _require_key_entry(header.kid)
    num_chunks = header.num_chunks
    decrypted_chunks: dict[int, bytes] = {}
    for span, span_bytes in spans_with_bytes:
        if len(span_bytes) != span.ct_length:
            raise DomainError("Encrypted slice length mismatch.", code="db_decrypt_failed", status_code=500)
        pos = 0
        for idx in range(span.first_chunk, span.last_chunk + 1):
            pt_len = min(header.chunk_size, header.plaintext_len - idx * header.chunk_size)
            ct_len = pt_len + DAENC1_TAG_SIZE
            chunk_ct = span_bytes[pos : pos + ct_len]
            pos += ct_len
            is_last = 1 if idx == num_chunks - 1 else 0
            chunk_aad = header.raw_header + struct.pack("<II", idx, is_last) + aad
            try:
                decrypted_chunks[idx] = entry.blob_aes.decrypt(_xor_nonce(header.base_nonce, idx), chunk_ct, chunk_aad)
            except InvalidTag:
                raise DomainError("Stored encrypted slice failed integrity check.", code="db_decrypt_failed", status_code=500) from None

    results: list[bytes] = []
    for offset, length in slices:
        first = offset // header.chunk_size
        last = (offset + length - 1) // header.chunk_size
        if first == last:
            local = offset - first * header.chunk_size
            results.append(decrypted_chunks[first][local : local + length])
        else:
            buf = bytearray()
            rem = length
            cur_off = offset
            for idx in range(first, last + 1):
                local = cur_off - idx * header.chunk_size
                take = min(rem, len(decrypted_chunks[idx]) - local)
                buf.extend(decrypted_chunks[idx][local : local + take])
                cur_off += take
                rem -= take
            results.append(bytes(buf))
    return results


# ---------------------------------------------------------------------------
# JSONB Envelope Encryption (`_da_enc`)
# ---------------------------------------------------------------------------


def _set_nested_path(target: dict[str, Any], path: str, value: Any) -> None:
    parts = path.split(".")
    cur = target
    for key in parts[:-1]:
        nxt = cur.get(key)
        if not isinstance(nxt, dict):
            nxt = {}
            cur[key] = nxt
        cur = nxt
    cur[parts[-1]] = value


def _get_nested_path(source: Mapping[str, Any], path: str) -> tuple[bool, Any]:
    cur: Any = source
    for key in path.split("."):
        if not isinstance(cur, Mapping) or key not in cur:
            return False, None
        cur = cur[key]
    return True, cur


def encrypt_json_object(
    obj: dict[str, Any] | None,
    *,
    preserve: Mapping[str, Any] | Iterable[str] = (),
    merge_keys: Iterable[str] = (),
) -> dict[str, Any] | None:
    """Wrap a JSONB object in `_da_enc` when DB encryption is enabled."""
    if obj is None:
        return None
    if not isinstance(obj, dict):
        return obj
    entry = _load_key_ring().primary
    if entry is None or JSON_ENC_FIELD in obj:
        return obj

    plain_bytes = json_dumps(obj).encode("utf-8")
    nonce = os.urandom(12)
    aad = f"da-json-v{JSON_ENC_VERSION}:{entry.kid}".encode("ascii")
    ct = entry.json_aes.encrypt(nonce, plain_bytes, aad)

    env: dict[str, Any] = {
        "v": JSON_ENC_VERSION,
        "kid": entry.kid,
        "n": _b64u_encode(nonce),
        "ct": _b64u_encode(ct),
    }
    mkeys = [str(k) for k in merge_keys if k]
    if mkeys:
        env["m"] = mkeys

    out: dict[str, Any] = {}
    if isinstance(preserve, Mapping):
        for k, v in preserve.items():
            if k != JSON_ENC_FIELD and v is not None:
                out[str(k)] = v
    else:
        for k in preserve:
            if k != JSON_ENC_FIELD and k in obj and obj[k] is not None:
                out[str(k)] = obj[k]
    out[JSON_ENC_FIELD] = env
    return out


def decrypt_json_object(value: Any) -> Any:
    """Transparently decrypt `_da_enc` JSONB objects, leaving plaintext values intact."""
    if not isinstance(value, dict) or JSON_ENC_FIELD not in value:
        return value
    env = value.get(JSON_ENC_FIELD)
    if not isinstance(env, dict) or env.get("v") != JSON_ENC_VERSION:
        raise DomainError("Unsupported encrypted JSON envelope.", code="db_decrypt_failed", status_code=500)
    kid = str(env.get("kid") or "")
    nonce_s = env.get("n")
    ct_s = env.get("ct")
    if not kid or not isinstance(nonce_s, str) or not isinstance(ct_s, str):
        raise DomainError("Corrupt encrypted JSON envelope.", code="db_decrypt_failed", status_code=500)
    entry = _require_key_entry(kid)
    try:
        nonce = _b64u_decode(nonce_s)
        ct = _b64u_decode(ct_s)
        aad = f"da-json-v{JSON_ENC_VERSION}:{kid}".encode("ascii")
        plain = entry.json_aes.decrypt(nonce, ct, aad)
        decoded = json_loads(plain.decode("utf-8"))
    except (InvalidTag, ValueError, TypeError):
        raise DomainError("Stored encrypted JSON payload failed integrity check.", code="db_decrypt_failed", status_code=500) from None
    if not isinstance(decoded, dict):
        return decoded
    mkeys = env.get("m")
    if isinstance(mkeys, list):
        for path in mkeys:
            if isinstance(path, str) and path and path != JSON_ENC_FIELD:
                found, val = _get_nested_path(value, path)
                if found:
                    _set_nested_path(decoded, path, val)
    return decoded


def loads_maybe_decrypt(raw: str | bytes | bytearray) -> Any:
    """Drop-in psycopg `set_json_loads` decoder that transparently decrypts `_da_enc` envelopes."""
    parsed = json_loads(raw)
    return decrypt_json_object(parsed)


# ---------------------------------------------------------------------------
# Table-Specific Preserved SQL Routing Key Policies (Zero-DDL)
# ---------------------------------------------------------------------------


def encrypt_tracking_payload(record_type: str | None, payload: dict[str, Any] | None) -> dict[str, Any] | None:
    """Encrypt `di_area_power_tracking_record.payload` preserving ONLY SQL-queried routing keys."""
    if payload is None or not isinstance(payload, dict) or not is_db_encryption_enabled():
        return payload
    rt = str(record_type or "")
    preserve: dict[str, Any] = {}
    merge_keys: tuple[str, ...] = ()

    if rt == "metric_result":
        if "metric" in payload:
            preserve["metric"] = payload["metric"]
    elif rt == "mapping_proposal":
        if "max_depth" in payload:
            preserve["max_depth"] = payload["max_depth"]
    elif rt == "project":
        for k in ("sanity_project_id", "baseline_project_id"):
            if payload.get(k) is not None:
                preserve[k] = payload[k]
    elif rt == "block":
        if payload.get("sanity_block_id") is not None:
            preserve["sanity_block_id"] = payload["sanity_block_id"]
    elif rt == "tracking_slot":
        for k in ("upload_id", "latest_upload_id", "baseline_upload_id"):
            if payload.get(k) is not None:
                preserve[k] = payload[k]
    elif rt == "comparison":
        req = payload.get("request")
        if isinstance(req, dict):
            req_skel: dict[str, Any] = {}
            for k in ("current_upload_id", "baseline_upload_id"):
                if req.get(k) is not None:
                    req_skel[k] = req[k]
            pairs = req.get("power_pairs")
            if isinstance(pairs, list):
                req_skel["power_pairs"] = [
                    {pk: pv for pk, pv in ((k, p.get(k)) for k in ("current_upload_id", "baseline_upload_id")) if pv is not None}
                    for p in pairs
                    if isinstance(p, dict)
                ]
            if req_skel:
                preserve["request"] = req_skel
    elif rt == "tracking_block_config":
        ab = payload.get("approved_baselines")
        if isinstance(ab, list):
            preserve["approved_baselines"] = [
                {"upload_id": item["upload_id"]}
                for item in ab
                if isinstance(item, dict) and item.get("upload_id") is not None
            ]
    elif rt == "fp_artifact_tmp":
        for k in (
            "native_project_id", "native_block_id", "version_id", "design_stage",
            "artifact_kind", "view_name", "sha256_hex", "byte_length",
        ):
            if payload.get(k) is not None:
                preserve[k] = payload[k]
        meta = payload.get("metadata")
        if isinstance(meta, dict):
            meta_skel = {k: meta[k] for k in ("artifact_type", "pack_id", "pack_family") if meta.get(k) is not None}
            if meta_skel:
                preserve["metadata"] = meta_skel
        merge_keys = ("metadata.pack_id",)
    elif rt == "fp_cas_chunk_tmp":
        for k in ("project_id", "block_id", "pack_family", "sha256", "byte_length"):
            if payload.get(k) is not None:
                preserve[k] = payload[k]
    elif rt == "fp_temp_artifact":
        for k in ("project_id", "block_id", "version_id", "design_stage", "artifact_kind", "view_name", "sha256"):
            if payload.get(k) is not None:
                preserve[k] = payload[k]

    return encrypt_json_object(payload, preserve=preserve, merge_keys=merge_keys)


def encrypt_csv_json_column(column: str, value: dict[str, Any] | None) -> dict[str, Any] | None:
    """Encrypt JSONB columns of `di_area_power_csv`, preserving `base_upload_id` on `input_contract`."""
    if value is None or not isinstance(value, dict) or not is_db_encryption_enabled():
        return value
    if column == "input_contract":
        preserve = {"base_upload_id": value["base_upload_id"]} if value.get("base_upload_id") is not None else {}
        return encrypt_json_object(value, preserve=preserve)
    return encrypt_json_object(value)


def encrypt_artifact_metadata(
    metadata: dict[str, Any] | None,
    *,
    plain_hmac: str | None = None,
) -> dict[str, Any] | None:
    """Encrypt `di_design_artifact.metadata`, preserving SQL-queried pack routing keys."""
    if metadata is None or not isinstance(metadata, dict) or not is_db_encryption_enabled():
        return metadata
    preserve: dict[str, Any] = {}
    for k in ("artifact_type", "pack_id", "pack_family"):
        if metadata.get(k) is not None:
            preserve[k] = metadata[k]
    if plain_hmac:
        preserve["plain_hmac"] = plain_hmac
    return encrypt_json_object(metadata, preserve=preserve, merge_keys=("pack_id",))
