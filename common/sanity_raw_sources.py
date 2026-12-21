"""Private, immutable raw report chunks in the existing VWP PostgreSQL table.

No whole-file bytea, new table, DELETE, local archive or implicit DDL. Files are
visible only after their full hash is checked; a submission is published only
after every manifest file has been verified. Unreferenced chunks are harmless
and reusable after an interrupted request, never accepted as a finished file.
"""
from __future__ import annotations

from contextlib import contextmanager
import copy
import hashlib
import os
from pathlib import Path
import re
import shutil
import tempfile
import zlib

from common.binary_codec import (
    compress_zlib_deterministic,
    get_rust_accel_optional as get_rust_accel,
)
from common.sanity_common import ReviewError, canonical_json, digest
from common.sanity_db import Database, json_value, lock_key, stable_uuid
from common.sanity_submission import HEX, check, identifier, submission_receipt, submission_uuid
from common.sanity_submission_files import (directory, validate_submission, verify_bundle, write_json_file)
from common.sanity_submission_https import validate_https_config
from common.sanity_submission_intake import PENDING_BLOCKER, unverified

RAW_PROTOCOL = 'raw-source-v1'
RAW_CHUNK_ZLIB_CODEC = 'zlib-raw-chunk-v1'
CHUNK_BYTES = 1024 * 1024
MAX_FILE_CHUNKS = 16384
CDC_MIN_CHUNK_BYTES = 64 * 1024
CDC_LARGE_MIN_CHUNK_BYTES = 512 * 1024
CDC_LARGE_FILE_THRESHOLD = 256 * 1024 * 1024
CDC_AVG_MASK_SMALL = 0x3FF  # ~1 in 1024 lines (~128-256 KiB avg on SDC/GCA reports)
CDC_AVG_MASK_LARGE = 0xFFF
KINDS = ('RAW_SUBMISSION','RAW_FILE','RAW_CHUNK')


def _raw_key_predicate_matches(predicate):
    # pg_get_expr can cast the varchar array, each element, or fold to a text[] literal.
    # Recognize only this column/ANY expression and unbounded string casts;
    # stripping arbitrary casts or parentheses could accept a different filter.
    text = (predicate or "").strip()
    folded = re.fullmatch(
        r"\(\(?record_type(?:\)::text|\b) = ANY \('\{([A-Z_,]+)\}'::(?:text|character varying)\[\]\)\)",
        text,
    )
    if folded:
        return set(folded[1].split(',')) == set(KINDS)
    match = re.fullmatch(
        r"\(\(record_type\)::text = ANY \((?:"
        r"\(ARRAY\[(?P<array_cast>.+)\]\)::text\[\]|"
        r"ARRAY\[(?P<element_cast>.+)\])\)\)", text)
    if not match:
        return False
    kinds = set()
    for item in (match['array_cast'] or match['element_cast']).split(','):
        literal = re.fullmatch(
            r"(?:'([A-Z_]+)'::(?:character varying|text)|"
            r"\('([A-Z_]+)'::character varying\)::text)", item.strip())
        if not literal:
            return False
        kinds.add(literal[1] or literal[2])
    return kinds == set(KINDS)


def require_raw_schema(db):
    check(db.side == 'vwp','FORBIDDEN')
    base_common = {'sanity_vwp_submission_parent_v4','sanity_vwp_raw_scope_v4','sanity_vwp_raw_immutable_v4'}
    old_kind = {'sanity_vwp_kind_v4','sanity_vwp_status_v4'}
    paged_kind = {'sanity_vwp_kind_v5','sanity_vwp_status_v5','sanity_vwp_source_page_v1'}
    names = (base_common | old_kind | paged_kind
             | {'sanity_vwp_raw_payload_v4','sanity_vwp_raw_payload_v5',
                'sanity_vwp_payload_storage_v1','sanity_vwp_payload_storage_v2'})
    rows = db.conn.execute("SELECT c.conname FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid "
        "JOIN pg_namespace n ON n.oid=t.relnamespace WHERE n.nspname=%s AND t.relname='sanity_vwp_data' "
        "AND c.contype='c' AND c.convalidated AND NOT c.connoinherit AND c.conname=ANY(%s)",
        (db.schema,sorted(names))).fetchall()
    actual = {r['conname'] for r in rows}
    has_v5 = 'sanity_vwp_raw_payload_v5' in actual
    has_ps2 = 'sanity_vwp_payload_storage_v2' in actual
    check(has_v5 == has_ps2, 'RAW_SOURCE_SCHEMA_REQUIRED', 'DBA migration 014 must be complete')
    has_raw_payload = ('sanity_vwp_raw_payload_v4' in actual) or has_v5
    has_payload_storage = ('sanity_vwp_payload_storage_v1' in actual) or has_ps2
    old_ok = base_common <= actual and has_raw_payload and old_kind <= actual and not has_v5
    paged_ok = base_common <= actual and has_raw_payload and paged_kind <= actual and has_payload_storage
    check(old_ok or paged_ok,'RAW_SOURCE_SCHEMA_REQUIRED','DBA migration 010 is required')
    from common.sanity_evidence_pages import EvidencePageStorage
    pages = EvidencePageStorage(db)
    check(not pages.enabled or paged_ok, 'RAW_SOURCE_SCHEMA_REQUIRED')
    rows = db.conn.execute("SELECT i.indisunique,i.indisvalid,i.indisready,i.indislive,i.indimmediate,"
        "pg_get_expr(i.indpred,i.indrelid) AS predicate,"
        "ARRAY(SELECT a.attname::text FROM unnest(i.indkey) WITH ORDINALITY k(attnum,position) "
        "JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=k.attnum "
        "WHERE k.position <= i.indnkeyatts ORDER BY k.position) AS columns "
        "FROM pg_index i JOIN pg_class t ON t.oid=i.indrelid JOIN pg_namespace n ON n.oid=t.relnamespace "
        "WHERE n.nspname=%s AND t.relname='sanity_vwp_data' AND i.indexprs IS NULL",(db.schema,)).fetchall()
    check(any(all(r[k] for k in ('indisunique','indisvalid','indisready','indislive','indimmediate'))
              and tuple(r['columns']) == ('record_type','entity_key')
              and _raw_key_predicate_matches(r['predicate']) for r in rows),
          'RAW_SOURCE_SCHEMA_REQUIRED')
    return bool(has_v5 and has_ps2)


def _decode_raw_chunk_row(row, sha):
    """Restore and verify exact uncompressed chunk bytes from either 010 plain or 014 zlib RAW_CHUNK."""
    check(row is not None and isinstance(row.get('payload'), dict), 'RAW_SOURCE_CORRUPT')
    payload = row['payload']
    length = payload.get('size_bytes')
    check(type(length) is int and 1 <= length <= CHUNK_BYTES, 'RAW_SOURCE_CORRUPT')
    pbytes = row.get('payload_bytes')
    if pbytes is not None:
        comp = bytes(pbytes)
        meta = payload.get('__vwp_payload__')
        check(row.get('raw_bytes') is None and row.get('raw_sha256') is None
              and isinstance(meta, dict) and set(meta) == {'codec', 'sha256', 'uncompressed_bytes'}
              and meta['codec'] == RAW_CHUNK_ZLIB_CODEC
              and meta['uncompressed_bytes'] == length
              and meta['sha256'] == hashlib.sha256(comp).hexdigest()
              and payload == {'schema_version': 1, 'protocol': RAW_PROTOCOL, 'sha256': sha,
                              'size_bytes': length, '__vwp_payload__': meta},
              'RAW_SOURCE_CORRUPT')
        try:
            dec = zlib.decompressobj()
            raw = dec.decompress(comp, length + 1)
            check(len(raw) == length and dec.eof and not dec.unused_data and not dec.unconsumed_tail,
                  'RAW_SOURCE_CORRUPT')
        except zlib.error:
            check(False, 'RAW_SOURCE_CORRUPT')
        check(hashlib.sha256(raw).hexdigest() == sha, 'RAW_SOURCE_CORRUPT')
        return raw, length
    check(row.get('raw_bytes') is not None, 'RAW_SOURCE_CORRUPT')
    raw = bytes(row['raw_bytes'])
    check(payload == {'schema_version': 1, 'protocol': RAW_PROTOCOL, 'sha256': sha, 'size_bytes': length}
          and row.get('raw_sha256') == sha and len(raw) == length
          and hashlib.sha256(raw).hexdigest() == sha,
          'RAW_SOURCE_CORRUPT')
    return raw, length


def _submission_payload_matches(saved_payload, raw_submission, node_id):
    expected = {**raw_submission, 'node_id': node_id}
    if saved_payload == expected:
        return True
    if not (isinstance(saved_payload, dict) and unverified(raw_submission['actor'])):
        return False
    saved_plan = saved_payload.get('plan')
    saved_col = saved_plan.get('collection') if isinstance(saved_plan, dict) else None
    if not isinstance(saved_col, dict):
        return False
    pid, bid = saved_col.get('project_key'), saved_col.get('block_key')
    try:
        identifier(pid); identifier(bid)
    except ReviewError:
        return False
    normalized = copy.deepcopy(expected)
    normalized['plan']['collection']['project_key'] = pid
    normalized['plan']['collection']['block_key'] = bid
    return saved_payload == normalized


def raw_id(kind, key):
    return stable_uuid(RAW_PROTOCOL,kind,key)


class RawSourceStore:
    def __init__(self, db, node_id, *, temp_root=None):
        self.compressed_raw = require_raw_schema(db)
        self.db, self.node_id, self.temp_root = db,node_id,temp_root

    def get(self, kind, key):
        row = self.db.execute('SELECT * FROM {vwp} WHERE record_type=%s AND entity_key=%s',(kind,key)).fetchone()
        if row:
            check(row['record_id'] == raw_id(kind,key) and row['analysis_id'] is None and row['parent_id'] is None
                  and row['review_unit_id'] is None,'RAW_SOURCE_CORRUPT')
            if kind != 'RAW_SUBMISSION':
                check(row['state'] == {} and row['version'] == 0 and row['updated_at'] == row['created_at'],
                      'RAW_SOURCE_CORRUPT')
        return row

    def immutable(self, kind, key, payload, raw=None, *, payload_bytes=None):
        check(kind in ('RAW_FILE','RAW_CHUNK'))
        if payload_bytes is not None:
            check(kind == 'RAW_CHUNK' and self.compressed_raw and raw is None, 'RAW_SOURCE_CORRUPT')
            self.db.execute(
                "INSERT INTO {vwp}(record_id,record_type,analysis_id,entity_key,payload,status,raw_bytes,raw_sha256,payload_bytes) "
                "VALUES (%s,%s,NULL,%s,%s,'RECORDED',NULL,NULL,%s) ON CONFLICT DO NOTHING",
                (raw_id(kind,key),kind,key,json_value(payload),payload_bytes),
            )
            row = self.get(kind,key)
            check(row is not None, 'SUBMISSION_CONFLICT')
            if row.get('payload_bytes') is not None:
                if not (
                    row['payload'] == payload
                    and bytes(row['payload_bytes']) == payload_bytes
                    and row['raw_bytes'] is None
                    and row['raw_sha256'] is None
                ):
                    # Different zlib implementations (e.g. system libz vs static-libz) can produce
                    # different compressed bytes for identical content; verify decoded content equality.
                    check(row['raw_bytes'] is None and row['raw_sha256'] is None, 'SUBMISSION_CONFLICT')
                    _, existing_len = _decode_raw_chunk_row(row, payload['sha256'])
                    check(existing_len == payload['size_bytes'], 'SUBMISSION_CONFLICT')
            else:
                # Reuses an existing pre-014 uncompressed chunk with the exact same content hash.
                _, existing_len = _decode_raw_chunk_row(row, payload['sha256'])
                check(existing_len == payload['size_bytes'], 'SUBMISSION_CONFLICT')
            return row
        sha = hashlib.sha256(raw).hexdigest() if raw is not None else None
        self.db.execute("INSERT INTO {vwp}(record_id,record_type,analysis_id,entity_key,payload,status,raw_bytes,raw_sha256) "
            "VALUES (%s,%s,NULL,%s,%s,'RECORDED',%s,%s) ON CONFLICT DO NOTHING",
            (raw_id(kind,key),kind,key,json_value(payload),raw,sha))
        row = self.get(kind,key)
        if kind == 'RAW_CHUNK' and row is not None and row.get('payload_bytes') is not None:
            existing_raw, _ = _decode_raw_chunk_row(row, sha)
            check(existing_raw == raw, 'SUBMISSION_CONFLICT')
            return row
        check(row and row['payload'] == payload and row['raw_sha256'] == sha
              and (bytes(row['raw_bytes']) if row['raw_bytes'] is not None else None) == raw,'SUBMISSION_CONFLICT')
        return row

    def load(self, sid, actor=None):
        sid = submission_uuid(sid)
        from common.sanity_removal import check_private_submission
        check_private_submission(self.db.execute("SELECT payload FROM {vwp} WHERE record_type='SUBMISSION' "
            "AND entity_key=%s",(sid,)).fetchone())
        row = self.get('RAW_SUBMISSION','raws.'+sid)
        check(row,'NOT_FOUND')
        payload = row['payload']
        check(set(payload) == {'schema_version','protocol','node_id','request'} and payload['schema_version'] == 1
              and payload['protocol'] == RAW_PROTOCOL and payload['node_id'] == self.node_id,'RAW_SOURCE_CORRUPT')
        value = payload['request']
        check(isinstance(value,dict) and set(value) == {'submission','manifest'},'RAW_SOURCE_CORRUPT')
        validate_submission(value['submission'],value['manifest'])
        check(value['submission']['submission_id'] == sid,'RAW_SOURCE_CORRUPT')
        if actor is not None:
            check(value['submission']['actor'] == actor.actor,'NOT_FOUND')
        return value

    def initialize(self, sid, actor, value):
        sid = submission_uuid(sid)
        from common.sanity_removal import check_private_submission
        check_private_submission(self.db.execute("SELECT payload FROM {vwp} WHERE record_type='SUBMISSION' "
            "AND entity_key=%s",(sid,)).fetchone())
        check(isinstance(value,dict) and set(value) == {'submission','manifest'})
        validate_submission(value['submission'],value['manifest'])
        check(value['submission']['submission_id'] == sid and value['submission']['actor'] == actor.actor,'FORBIDDEN')
        payload = {'schema_version':1,'protocol':RAW_PROTOCOL,'node_id':self.node_id,'request':value}
        key = 'raws.'+sid
        self.db.execute("INSERT INTO {vwp}(record_id,record_type,analysis_id,entity_key,payload,status) "
            "VALUES (%s,'RAW_SUBMISSION',NULL,%s,%s,'UPLOADING') ON CONFLICT DO NOTHING",
            (raw_id('RAW_SUBMISSION',key),key,json_value(payload)))
        check(self.load(sid,actor) == value,'SUBMISSION_CONFLICT')
        return self.status(sid,actor)

    def file(self, sid, actor, index):
        value = self.load(sid,actor)
        files = value['manifest']['files']
        check(type(index) is int and 0 <= index < len(files),'NOT_FOUND')
        return None,files[index],self.get('RAW_SUBMISSION','raws.'+sid)['status'] == 'VWP_UPLOADED'

    @contextmanager
    def receiving(self, sid, actor, index):
        _,record,committed = self.file(sid,actor,index)
        check(not committed,'SUBMISSION_CONFLICT')
        writer = RawWriter(self,sid,index,record)
        try:
            yield writer,record
            writer.finish()
        finally:
            writer.buffer.clear()

    def file_record(self, sid, index, expected):
        key = f'rawf.{sid}.{index:05d}'
        row = self.get('RAW_FILE',key)
        check(row is not None,'RAW_SOURCE_INCOMPLETE')
        payload = row['payload']
        check(set(payload) == {'schema_version','protocol','submission_id','file_index','file','chunks'}
              and payload['schema_version'] == 1 and payload['protocol'] == RAW_PROTOCOL
              and payload['submission_id'] == sid and payload['file_index'] == index and payload['file'] == expected
              and isinstance(payload['chunks'],list),'RAW_SOURCE_CORRUPT')
        chunks_list = payload['chunks']
        if expected['size_bytes'] == 0:
            check(len(chunks_list) == 0, 'RAW_SOURCE_CORRUPT')
        else:
            min_parts = (expected['size_bytes'] + CHUNK_BYTES - 1) // CHUNK_BYTES
            check(min_parts <= len(chunks_list) <= MAX_FILE_CHUNKS, 'RAW_SOURCE_CORRUPT')
        check(all(isinstance(sha,str) and HEX.fullmatch(sha) for sha in chunks_list),'RAW_SOURCE_CORRUPT')
        return payload

    def iter_file(self, sid, index, expected):
        payload = self.file_record(sid,index,expected)
        total, whole = 0,hashlib.sha256()
        for position,sha in enumerate(payload['chunks']):
            row = self.get('RAW_CHUNK','rawc.'+sha)
            raw, length = _decode_raw_chunk_row(row, sha)
            check(total + length <= expected['size_bytes'], 'RAW_SOURCE_CORRUPT')
            total += length
            whole.update(raw)
            yield raw
        check(total == expected['size_bytes'] and whole.hexdigest() == expected['sha256'],'FILE_INTEGRITY')

    def commit(self, sid, actor):
        value = self.load(sid,actor)
        for index,record in enumerate(value['manifest']['files']):
            for _ in self.iter_file(sid,index,record):
                pass
        self.db.execute("UPDATE {vwp} SET status='VWP_UPLOADED',version=version+1,updated_at=clock_timestamp() "
            "WHERE record_id=%s AND status='UPLOADING'",(raw_id('RAW_SUBMISSION','raws.'+sid),))
        return self.status(sid,actor)

    def status(self, sid, actor):
        value = self.load(sid,actor)
        row = self.get('RAW_SUBMISSION','raws.'+sid)
        check(row['status'] in ('UPLOADING','VWP_UPLOADED') and row['state'] == {},'RAW_SOURCE_CORRUPT')
        files = self.db.execute("SELECT entity_key,payload FROM {vwp} WHERE record_type='RAW_FILE' "
            "AND payload->>'submission_id'=%s ORDER BY (payload->>'file_index')::int",(sid,)).fetchall()
        received = []
        for stored in files:
            index = stored['payload'].get('file_index')
            check(type(index) is int and 0 <= index < len(value['manifest']['files']),'RAW_SOURCE_CORRUPT')
            self.file_record(sid,index,value['manifest']['files'][index])
            received.append(index)
        check(len(set(received)) == len(received),'RAW_SOURCE_CORRUPT')
        if row['status'] == 'VWP_UPLOADED':
            check(len(received) == len(value['manifest']['files']),'RAW_SOURCE_CORRUPT')
        result = {'schema_version':1,'submission_id':sid,'actor_key':actor.key,'delivery_state':row['status'],
                  'verified_oa_state':False,'review_readiness':'BLOCKED',
                  'blockers':[PENDING_BLOCKER] if unverified(value['submission']['actor']) else [],'workspace_links':[]}
        saved = self.db.execute("SELECT * FROM {vwp} WHERE record_type='SUBMISSION' AND entity_key=%s",(sid,)).fetchone()
        if saved:
            check(_submission_payload_matches(saved['payload'], value['submission'], self.node_id), 'RAW_SOURCE_CORRUPT')
            if row['status'] == 'VWP_UPLOADED':
                result.update(submission_receipt(saved))
        result.update(content_sha256=value['submission']['content_sha256'],received_files=received,
                      total_files=len(value['manifest']['files']))
        return result

    @contextmanager
    def materialize(self, sid):
        value = self.load(sid)
        check(self.get('RAW_SUBMISSION','raws.'+sid)['status'] == 'VWP_UPLOADED','RAW_SOURCE_INCOMPLETE')
        parent = directory(self.temp_root or tempfile.gettempdir())
        total = sum(r['size_bytes'] for r in value['manifest']['files'])
        check(shutil.disk_usage(parent).free >= total+4*1024*1024,'SUBMISSION_TEMP_LIMIT')
        with tempfile.TemporaryDirectory(prefix='sanity-raw-',dir=parent) as temporary:
            bundle = Path(temporary)
            (bundle/'snapshot/reports').mkdir(parents=True,mode=0o700)
            write_json_file(bundle/'submission.json',value['submission'])
            write_json_file(bundle/'snapshot/collection.json',value['manifest'])
            for index,record in enumerate(value['manifest']['files']):
                path = bundle/'snapshot'/record['path']
                path.parent.mkdir(parents=True,mode=0o700,exist_ok=True)
                with path.open('xb') as output:
                    for chunk in self.iter_file(sid,index,record):
                        output.write(chunk)
            verify_bundle(bundle)
            yield bundle


class RawWriter:
    """Line-aligned Content-Defined Chunking (CDC) writer within 010's 1B..1MiB RAW_CHUNK contract.

    Cutting on deterministic content-defined newline boundaries lets subsequent ECO submissions
    resynchronize immediately after top-of-file edits and deduplicate 95-99% of RAW_CHUNK rows
    for large GCA reports and 120MB+ SDC files without any DDL changes.
    """
    def __init__(self, store, sid, index, expected):
        self.store,self.sid,self.index,self.expected = store,sid,index,expected
        self.buffer,self.parts,self.whole,self.total = bytearray(),[],hashlib.sha256(),0
        large = expected['size_bytes'] > CDC_LARGE_FILE_THRESHOLD
        self._min_chunk = CDC_LARGE_MIN_CHUNK_BYTES if large else CDC_MIN_CHUNK_BYTES
        self._cut_mask = CDC_AVG_MASK_LARGE if large else CDC_AVG_MASK_SMALL
        self._scan_pos = 0

    def _cdc_cut_point(self):
        """Find the earliest deterministic newline cut >= _min_chunk within buffer (<= CHUNK_BYTES)."""
        buf = self.buffer
        limit = min(len(buf), CHUNK_BYTES)
        if limit < self._min_chunk:
            return None
        pos = max(self._scan_pos, self._min_chunk)
        while pos < limit:
            nl = buf.find(b'\n', pos, limit)
            if nl == -1:
                self._scan_pos = limit
                break
            cut = nl + 1
            # Hash the trailing 64-byte line window for content-defined resynchronization.
            win_start = max(0, cut - 64)
            digest_bytes = hashlib.blake2b(buf[win_start:cut], digest_size=4).digest()
            if (int.from_bytes(digest_bytes, 'little') & self._cut_mask) == 0:
                return cut
            pos = cut
            self._scan_pos = cut
        if len(buf) >= CHUNK_BYTES:
            # Prefer a nearby newline boundary near 1 MiB before hard-cutting at CHUNK_BYTES.
            fallback_nl = buf.rfind(b'\n', max(self._min_chunk, CHUNK_BYTES - 16384), CHUNK_BYTES)
            return (fallback_nl + 1) if fallback_nl != -1 else CHUNK_BYTES
        return None

    def _emit_prefix(self, cut):
        raw = bytes(self.buffer[:cut])
        del self.buffer[:cut]
        self._scan_pos = 0
        sha = hashlib.sha256(raw).hexdigest()
        if getattr(self.store, 'compressed_raw', False):
            comp = compress_zlib_deterministic(raw, level=6)
            if len(comp) < len(raw):
                comp_sha = hashlib.sha256(comp).hexdigest()
                self.store.immutable(
                    'RAW_CHUNK',
                    'rawc.' + sha,
                    {
                        'schema_version': 1,
                        'protocol': RAW_PROTOCOL,
                        'sha256': sha,
                        'size_bytes': len(raw),
                        '__vwp_payload__': {
                            'codec': RAW_CHUNK_ZLIB_CODEC,
                            'sha256': comp_sha,
                            'uncompressed_bytes': len(raw),
                        },
                    },
                    payload_bytes=comp,
                )
                self.parts.append(sha)
                return
        self.store.immutable('RAW_CHUNK','rawc.'+sha,
            {'schema_version':1,'protocol':RAW_PROTOCOL,'sha256':sha,'size_bytes':len(raw)},raw)
        self.parts.append(sha)

    def _emit_packed_chunk(self, sha, raw_len, is_comp, comp_sha, payload_bytes):
        if is_comp:
            self.store.immutable(
                'RAW_CHUNK',
                'rawc.' + sha,
                {
                    'schema_version': 1,
                    'protocol': RAW_PROTOCOL,
                    'sha256': sha,
                    'size_bytes': raw_len,
                    '__vwp_payload__': {
                        'codec': RAW_CHUNK_ZLIB_CODEC,
                        'sha256': comp_sha,
                        'uncompressed_bytes': raw_len,
                    },
                },
                payload_bytes=payload_bytes,
            )
        else:
            self.store.immutable(
                'RAW_CHUNK',
                'rawc.' + sha,
                {'schema_version': 1, 'protocol': RAW_PROTOCOL, 'sha256': sha, 'size_bytes': raw_len},
                payload_bytes,
            )
        self.parts.append(sha)

    def _drain_rust(self, *, flush_tail: bool = False):
        rs = get_rust_accel()
        if rs is None or not hasattr(rs, 'cdc_split_and_pack_raw_rs'):
            return False
        if not self.buffer:
            return True
        if not flush_tail and len(self.buffer) < self._min_chunk:
            return True
        chunks, consumed, new_scan_pos = rs.cdc_split_and_pack_raw_rs(
            bytes(self.buffer),
            self._scan_pos,
            self._min_chunk,
            CHUNK_BYTES,
            self._cut_mask,
            bool(getattr(self.store, 'compressed_raw', False)),
            flush_tail,
            0,
        )
        if consumed:
            del self.buffer[:consumed]
        self._scan_pos = new_scan_pos
        for sha, raw_len, is_comp, comp_sha, payload_bytes in chunks:
            self._emit_packed_chunk(sha, raw_len, is_comp, comp_sha, payload_bytes)
        return True

    def write(self, data):
        check(self.total+len(data) <= self.expected['size_bytes'],'FILE_INTEGRITY')
        self.total += len(data)
        self.whole.update(data)
        rs = get_rust_accel()
        if rs is not None and hasattr(rs, 'cdc_split_and_pack_raw_rs'):
            # Feed bounded 16 MiB batches to Rust so Rayon parallelizes SHA-256 + zlib across CDC chunks.
            batch_limit = 16 * 1024 * 1024
            view = memoryview(data)
            offset = 0
            while offset < len(view):
                take = min(batch_limit, len(view) - offset)
                self.buffer.extend(view[offset:offset + take])
                offset += take
                if len(self.buffer) >= self._min_chunk:
                    self._drain_rust(flush_tail=False)
            return len(data)
        view = memoryview(data)
        offset = 0
        while offset < len(view):
            space = max(1, CHUNK_BYTES - len(self.buffer))
            count = min(space, len(view) - offset)
            self.buffer.extend(view[offset:offset+count])
            offset += count
            while True:
                cut = self._cdc_cut_point()
                if cut is None:
                    break
                self._emit_prefix(cut)
        return len(data)

    def flush(self):
        if self.buffer and self._drain_rust(flush_tail=True):
            return
        while self.buffer:
            self._emit_prefix(min(len(self.buffer), CHUNK_BYTES))

    def finish(self):
        check(self.total == self.expected['size_bytes'] and self.whole.hexdigest() == self.expected['sha256'],
              'FILE_INTEGRITY')
        self.flush()
        payload = {'schema_version':1,'protocol':RAW_PROTOCOL,'submission_id':self.sid,'file_index':self.index,
                   'file':self.expected,'chunks':self.parts}
        self.store.immutable('RAW_FILE',f'rawf.{self.sid}.{self.index:05d}',payload)


class DatabaseUploadStore:
    """Factory for per-request connections; never hold a transaction over HTTP I/O."""
    def __init__(self, config, database_factory=None):
        self.config = validate_https_config(config,bridge=True)
        check(config.get('storage') == 'postgresql' and os.geteuid() == config['service_uid'],'SUBMISSION_CONFIG')
        self.connect = database_factory or (lambda:Database('vwp'))
        with self.connect() as db:
            require_raw_schema(db)

    @contextmanager
    def session(self, sid):
        sid = submission_uuid(sid)
        with self.connect() as db:
            token = lock_key(RAW_PROTOCOL+':'+sid)
            check(db.conn.execute('SELECT pg_try_advisory_lock(%s) AS locked',(token,)).fetchone()['locked'],
                  'SUBMISSION_BUSY')
            try:
                yield RawSourceStore(db,self.config['node_id'],temp_root=self.config['temp_root'])
            finally:
                db.conn.execute('SELECT pg_advisory_unlock(%s)',(token,))
