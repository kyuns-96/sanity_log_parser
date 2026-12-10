"""Complete, line-addressed UTF-8 source text; never execute report/SDC content."""
import hashlib
import re

from common.sanity_common import canonical_json, digest
from common.sanity_privacy import MASK, PATTERNS, PRIVATE_KEY, SecretGuard
from common.sanity_submission_core import HEX, check

PRODUCER = 'postgresql-source-2.4'
FORMAT = 'utf8-text-v1'
KIND = 'preserved-text-v1'
MAX_FILE_BYTES = 256 * 1024 * 1024
MAX_SEGMENT_BYTES = 128 * 1024
TARGET_SEGMENT_BYTES = 64 * 1024
MAX_PARTS = 2048
TEXT_PART_BYTES = 2 * 1024 * 1024
SEGMENTS_PER_PART = 64
EXTRACTION_KEYS = {'format', 'masking_version', 'source_sha256', 'source_bytes', 'line_count',
                   'text_sha256', 'text_bytes', 'redacted', 'parts'}


def sha(value):
    return hashlib.sha256(value).hexdigest()


_SECRET_TRIGGERS = (
    'password', 'passwd', 'pwd', 'secret', 'token', 'api_key', 'api-key',
    'bearer', 'basic', 'postgres', 'private key',
)
_CTRL = re.compile(r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]')


def mask_text(value, guard):
    # Mathematically exact ASCII fast-path matching SecretGuard.ensure_public_json:
    # if no known secret and no regex trigger substring appears, no rule can match.
    if (value.isascii() and not value.startswith('hex:')
            and not any(secret in value for secret in guard.known)):
        lowered = value.lower()
        if not any(word in lowered for word in _SECRET_TRIGGERS):
            return value
    # Preserve source line numbering, including multi-line credentials/private keys.
    def mask(text):
        return re.sub(r'[^\r\n]+', lambda _: MASK, text)
    for secret in guard.known:
        value = value.replace(secret, mask(secret))
    value = PRIVATE_KEY.sub(lambda m: mask(m[0]), value)
    for pattern in PATTERNS:
        value = pattern.sub(lambda m: m[1] + mask(m[2]), value)
    guard.ensure_public(value)
    return value


def _iter_utf8_lines_bounded(stream, max_bytes):
    """Yield `(raw_line_bytes, decoded_line_text)` incrementally without holding a 120MB+ file in RAM twice."""
    import codecs

    decoder = codecs.getincrementaldecoder('utf-8')(errors='strict')
    total = 0
    buf = ''
    pending_cr = False
    while True:
        chunk = stream.read(1024 * 1024)
        if not chunk:
            break
        total += len(chunk)
        check(total <= max_bytes, 'PRESERVED_TEXT_LIMIT')
        try:
            piece = decoder.decode(chunk, final=False)
        except UnicodeDecodeError:
            check(False, 'PRESERVED_TEXT_ENCODING')
        if not piece:
            continue
        if pending_cr:
            if piece.startswith('\n'):
                buf += '\n'
                piece = piece[1:]
                yield buf
                buf = ''
                pending_cr = False
            else:
                yield buf
                buf = ''
                pending_cr = False
        buf += piece
        if buf.endswith('\r'):
            pending_cr = True
            head = buf[:-1]
            lines = head.splitlines(keepends=True)
            if lines and not lines[-1].endswith(('\n', '\r')):
                buf = lines.pop() + '\r'
            else:
                buf = '\r'
            for ln in lines:
                yield ln
        else:
            lines = buf.splitlines(keepends=True)
            if lines and not lines[-1].endswith(('\n', '\r')):
                buf = lines.pop()
            else:
                buf = ''
            for ln in lines:
                yield ln
    try:
        tail = decoder.decode(b'', final=True)
    except UnicodeDecodeError:
        check(False, 'PRESERVED_TEXT_ENCODING')
    buf += tail
    if buf:
        for ln in buf.splitlines(keepends=True):
            yield ln


def extract_stream(file, stream, guard=None):
    """Stream-extract preserved text into bounded parts (handles 120MB+ SDC in ~seconds with low peak RAM)."""
    guard = guard or SecretGuard()
    check(0 <= file['size_bytes'] <= MAX_FILE_BYTES, 'PRESERVED_TEXT_LIMIT')
    src_hasher = hashlib.sha256()
    txt_hasher = hashlib.sha256()
    src_total = 0
    txt_total = 0
    line_count = 0
    redacted_any = False

    segments, offset, start = [], 0, 1
    chunk_lines, chunk_bytes = [], 0
    in_priv_key = False

    def _emit_segment(orig_lines_list, pub_lines_list, seg_start_line):
        nonlocal offset, start, redacted_any
        orig_bytes = ''.join(orig_lines_list).encode('utf-8')
        out_str = ''.join(pub_lines_list)
        out_bytes = out_str.encode('utf-8')
        is_red = out_bytes != orig_bytes
        redacted_any |= is_red
        end_line = seg_start_line + len(orig_lines_list) - 1
        value = {
            'source_id': file['id'], 'line_start': seg_start_line, 'line_end': end_line,
            'byte_start': offset, 'byte_end': offset + len(orig_bytes),
            'source_sha256': sha(orig_bytes), 'text': out_str,
            'text_sha256': sha(out_bytes), 'redacted': is_red,
        }
        segments.append({'id': 'pe-' + digest(value), **value})
        offset += len(orig_bytes)
        start = end_line + 1

    def _flush_chunk():
        nonlocal src_total, txt_total, chunk_bytes, offset, start
        if not chunk_lines:
            return
        combined = ''.join(chunk_lines)
        check(_CTRL.search(combined) is None, 'PRESERVED_TEXT_ENCODING')
        masked = mask_text(combined, guard)
        if masked == combined and (chunk_bytes <= TARGET_SEGMENT_BYTES or len(chunk_lines) == 1):
            orig_bytes = combined.encode('utf-8')
            b_len = len(orig_bytes)
            src_hasher.update(orig_bytes)
            txt_hasher.update(orig_bytes)
            src_total += b_len
            txt_total += b_len
            check(src_total <= MAX_FILE_BYTES and txt_total <= MAX_FILE_BYTES * 2, 'PRESERVED_TEXT_LIMIT')
            b_sha = sha(orig_bytes)
            end_line = start + len(chunk_lines) - 1
            value = {
                'source_id': file['id'], 'line_start': start, 'line_end': end_line,
                'byte_start': offset, 'byte_end': offset + b_len,
                'source_sha256': b_sha, 'text': combined,
                'text_sha256': b_sha, 'redacted': False,
            }
            segments.append({'id': 'pe-' + digest(value), **value})
            offset += b_len
            start = end_line + 1
            chunk_lines.clear()
            chunk_bytes = 0
            return
        orig_ls = chunk_lines
        pub_ls = masked.splitlines(keepends=True)
        check(len(orig_ls) == len(pub_ls), 'PRESERVED_TEXT_MASKING')

        cur_orig, cur_pub, cur_w, seg_start = [], [], 0, start
        for ol, pl in zip(orig_ls, pub_ls):
            ob = ol.encode('utf-8')
            pb = pl.encode('utf-8')
            src_hasher.update(ob)
            txt_hasher.update(pb)
            src_total += len(ob)
            txt_total += len(pb)
            check(src_total <= MAX_FILE_BYTES and txt_total <= MAX_FILE_BYTES * 2, 'PRESERVED_TEXT_LIMIT')
            size = max(len(ob), len(pb))
            check(size <= MAX_SEGMENT_BYTES, 'PRESERVED_TEXT_LINE_LIMIT')
            if cur_orig and cur_w + size > TARGET_SEGMENT_BYTES:
                _emit_segment(cur_orig, cur_pub, seg_start)
                cur_orig, cur_pub, cur_w, seg_start = [], [], 0, start
            cur_orig.append(ol)
            cur_pub.append(pl)
            cur_w += size
        if cur_orig:
            _emit_segment(cur_orig, cur_pub, seg_start)
        chunk_lines.clear()
        chunk_bytes = 0

    for lineno, orig_line in enumerate(_iter_utf8_lines_bounded(stream, MAX_FILE_BYTES), 1):
        line_count = lineno
        lb = len(orig_line) if orig_line.isascii() else len(orig_line.encode('utf-8'))
        check(lb <= MAX_SEGMENT_BYTES, 'PRESERVED_TEXT_LINE_LIMIT')
        if not in_priv_key and '-----BEGIN ' in orig_line and 'PRIVATE KEY-----' in orig_line:
            _flush_chunk()
            in_priv_key = True
            chunk_lines.append(orig_line)
            chunk_bytes += lb
            if '-----END ' in orig_line:
                _flush_chunk()
                in_priv_key = False
            continue
        if in_priv_key:
            chunk_lines.append(orig_line)
            chunk_bytes += lb
            if ('-----END ' in orig_line and 'PRIVATE KEY-----' in orig_line) or chunk_bytes >= TARGET_SEGMENT_BYTES * 2:
                _flush_chunk()
                in_priv_key = False
            continue
        if chunk_lines and chunk_bytes + lb > TARGET_SEGMENT_BYTES:
            _flush_chunk()
        chunk_lines.append(orig_line)
        chunk_bytes += lb

    _flush_chunk()

    check(src_total == file['size_bytes'] and src_hasher.hexdigest() == file['sha256'], 'FILE_INTEGRITY')

    # O(1) exact canonical JSON byte accounting per part so a 120MB+ SDC packs in milliseconds.
    envelope_base = len(canonical_json({'kind': KIND, 'source_id': file['id'], 'part_index': MAX_PARTS, 'segments': []}))
    parts, pending, pending_bytes = [], [], envelope_base
    for segment in segments:
        seg_bytes = len(canonical_json(segment)) + (1 if pending else 0)
        if pending and (len(pending) >= SEGMENTS_PER_PART or pending_bytes + seg_bytes > TEXT_PART_BYTES):
            parts.append({'kind': KIND, 'source_id': file['id'], 'part_index': len(parts), 'segments': pending})
            pending = [segment]
            pending_bytes = envelope_base + len(canonical_json(segment))
        else:
            pending.append(segment)
            pending_bytes += seg_bytes
    if pending:
        parts.append({'kind': KIND, 'source_id': file['id'], 'part_index': len(parts), 'segments': pending})
    check(len(parts) <= MAX_PARTS and all(len(canonical_json(p)) <= TEXT_PART_BYTES for p in parts), 'PRESERVED_TEXT_LIMIT')
    extraction = {
        'format': FORMAT, 'masking_version': 'secret-guard-lines-v1',
        'source_sha256': file['sha256'], 'source_bytes': src_total, 'line_count': line_count,
        'text_sha256': txt_hasher.hexdigest(), 'text_bytes': txt_total, 'redacted': redacted_any,
        'parts': [{'id': 'sp-' + digest(p), 'sha256': digest(p), 'count': len(p['segments'])} for p in parts],
    }
    return {**file, 'content_available_to_ai': True, 'extraction': extraction}, parts


def extract(file, raw, guard=None):
    """Return verified metadata and immutable masked parts, covering every byte."""
    import io

    check(len(raw) <= MAX_FILE_BYTES, 'PRESERVED_TEXT_LIMIT')
    check(len(raw) == file['size_bytes'] and sha(raw) == file['sha256'], 'FILE_INTEGRITY')
    return extract_stream(file, io.BytesIO(raw), guard=guard)


def validate_extraction(file):
    value = file.get('extraction')
    check(isinstance(value, dict) and set(value) == EXTRACTION_KEYS, 'PRESERVED_TEXT_CORRUPT')
    check(value['format'] == FORMAT and value['masking_version'] == 'secret-guard-lines-v1'
          and value['source_sha256'] == file['sha256'] and value['source_bytes'] == file['size_bytes']
          and type(value['source_bytes']) is int and 0 <= value['source_bytes'] <= MAX_FILE_BYTES
          and type(value['line_count']) is int and value['line_count'] >= 0
          and type(value['text_bytes']) is int and 0 <= value['text_bytes'] <= MAX_FILE_BYTES * 2
          and type(value['redacted']) is bool and isinstance(value['text_sha256'], str)
          and HEX.fullmatch(value['text_sha256']), 'PRESERVED_TEXT_CORRUPT')
    refs = value['parts']
    check(isinstance(refs, list) and len(refs) <= MAX_PARTS, 'PRESERVED_TEXT_CORRUPT')
    for ref in refs:
        check(isinstance(ref, dict) and set(ref) == {'id', 'sha256', 'count'}
              and isinstance(ref['sha256'], str) and HEX.fullmatch(ref['sha256'])
              and ref['id'] == 'sp-'+ref['sha256'] and type(ref['count']) is int and 1 <= ref['count'] <= SEGMENTS_PER_PART,
              'PRESERVED_TEXT_CORRUPT')
    check(len({r['id'] for r in refs}) == len(refs)
          and bool(refs) == bool(value['source_bytes']) == bool(value['line_count']), 'PRESERVED_TEXT_CORRUPT')
    return value


def validate_part(body, *, guard=None, _pre_encoded_len=None):
    check(isinstance(body, dict) and set(body) == {'kind', 'source_id', 'part_index', 'segments'}
          and body['kind'] == KIND and isinstance(body['source_id'], str)
          and body['source_id'].startswith('pf-') and HEX.fullmatch(body['source_id'][3:])
          and type(body['part_index']) is int and 0 <= body['part_index'] < MAX_PARTS
          and isinstance(body['segments'], list) and 1 <= len(body['segments']) <= SEGMENTS_PER_PART,
          'PRESERVED_TEXT_CORRUPT')
    body_len = _pre_encoded_len if _pre_encoded_len is not None else len(canonical_json(body))
    check(body_len <= TEXT_PART_BYTES, 'PRESERVED_TEXT_CORRUPT')
    for value in body['segments']:
        check(isinstance(value, dict) and set(value) == {'id', 'source_id', 'line_start', 'line_end',
              'byte_start', 'byte_end', 'source_sha256', 'text', 'text_sha256', 'redacted'}, 'PRESERVED_TEXT_CORRUPT')
        check(value['source_id'] == body['source_id'] and type(value['redacted']) is bool
              and all(type(value[k]) is int for k in ('line_start', 'line_end', 'byte_start', 'byte_end'))
              and 1 <= value['line_start'] <= value['line_end'] and 0 <= value['byte_start'] < value['byte_end']
              and value['byte_end'] - value['byte_start'] <= MAX_SEGMENT_BYTES
              and isinstance(value['text'], str), 'PRESERVED_TEXT_CORRUPT')
        enc = value['text'].encode('utf-8')
        enc_len = len(enc)
        enc_sha = sha(enc)
        check(0 < enc_len <= MAX_SEGMENT_BYTES * 2
              and len(value['text'].splitlines()) == value['line_end'] - value['line_start'] + 1
              and value['text_sha256'] == enc_sha
              and isinstance(value['source_sha256'], str) and HEX.fullmatch(value['source_sha256'])
              and value['id'] == 'pe-'+digest({k: v for k, v in value.items() if k != 'id'}), 'PRESERVED_TEXT_CORRUPT')
        if not value['redacted']:
            check(value['source_sha256'] == enc_sha
                  and value['byte_end'] - value['byte_start'] == enc_len, 'PRESERVED_TEXT_CORRUPT')
    (guard or SecretGuard()).ensure_public_json(body)
    return body


def iter_verified_segments(file, get_part):
    """Stream-verify ordered coverage part-by-part with bounded OA RAM."""
    meta = validate_extraction(file)
    guard = SecretGuard()
    line, offset, size, redacted = 1, 0, 0, False
    hashed, originals = hashlib.sha256(), hashlib.sha256()
    for index, ref in enumerate(meta['parts']):
        raw_body = get_part(ref)
        body_bytes = canonical_json(raw_body)
        body = validate_part(raw_body, guard=guard, _pre_encoded_len=len(body_bytes))
        check(sha(body_bytes) == ref['sha256'] and body['source_id'] == file['id']
              and body['part_index'] == index and len(body['segments']) == ref['count'], 'PRESERVED_TEXT_CORRUPT')
        for segment in body['segments']:
            check(segment['line_start'] == line and segment['byte_start'] == offset, 'PRESERVED_TEXT_CORRUPT')
            line, offset = segment['line_end'] + 1, segment['byte_end']
            encoded = segment['text'].encode('utf-8')
            size += len(encoded)
            hashed.update(encoded)
            if not segment['redacted']:
                originals.update(encoded)
            redacted |= segment['redacted']
            yield segment
    check(line - 1 == meta['line_count'] and offset == meta['source_bytes'] and size == meta['text_bytes']
          and hashed.hexdigest() == meta['text_sha256'] and redacted == meta['redacted'], 'PRESERVED_TEXT_CORRUPT')
    check(redacted or originals.hexdigest() == file['sha256'], 'PRESERVED_TEXT_CORRUPT')


def verify_parts(file, get_part):
    """Verify full ordered coverage before exposing any model input or download."""
    return list(iter_verified_segments(file, get_part))
