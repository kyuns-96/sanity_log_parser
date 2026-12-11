"""VWP-only submission spool receiver and PostgreSQL source outbox publisher."""
from __future__ import annotations

import argparse
import copy
import json
import os
from pathlib import Path
import signal
import sys
import time

from common.sanity_common import ReviewError, canonical_json, digest, pack_json
from common.sanity_db import Database, Queue, lock_key
from common.sanity_parsers import validate_builtin_evaluation
from common.sanity_privacy import SecretGuard
from common.sanity_submission import (PART_BYTES, PROTOCOL, VerifiedRemoteSubmitter, approved, check, identifier,
    message_id, submission_uuid, submission_receipt, validate_packet)
from common.sanity_submission_core import (canonical_catalog_scope, is_canonical_block_id, is_canonical_project_id)
from common.sanity_submission_files import (copy_bundle, directory, fsync_dir, load_config, read_json_file,
    remove_own_partial, storage, verify_bundle, verify_snapshot, write_json_file)
from common.sanity_submission_store import SubmissionStore
from common.sanity_shared_sources import GATE
from common.sanity_submission_intake import (UnverifiedSubmitter, PENDING_BLOCKER,
    require_pending_plan, tokenless, unverified)
from vwp_bridge.concurrency import (
    CORPORATE_REGISTRY_FACTORY,
    MAX_PARSE_WORKERS,
    MAX_SUBMISSION_WORKERS,
    resolve_worker_count,
    spawn_context,
)
from vwp_bridge.submission_analysis import build_transfer


def _lookup_area_catalog_scope(project_key, block_key):
    """Resolve registered native OA project/block IDs from Area/Power DB when configured."""
    if not (os.environ.get('AREA_POWER_DB_DSN', '').strip() and os.environ.get('AREA_POWER_DB_SCHEMA', '').strip()):
        return None
    try:
        import psycopg
        from common.area_power.atlas_bindings import active_area_catalog_rows, resolve_area_only_project_and_block
        from common.area_power.config import Settings as AreaSettings
        from common.area_power.db import Database as AreaDatabase
        from common.area_power.errors import ConfigurationError, DomainError
    except ImportError:
        return None
    try:
        area_db = AreaDatabase(AreaSettings.from_env())
        area_projects, area_blocks, _ = active_area_catalog_rows(area_db)
        area_project, area_block = resolve_area_only_project_and_block(
            area_projects, area_blocks, project=project_key, block=block_key,
        )
    except DomainError as exc:
        if exc.code == 'catalog_ambiguous':
            raise ReviewError('SOURCE_SCOPE_MISMATCH', 'Catalog project or block name is ambiguous') from None
        if exc.code in ('project_not_found', 'block_not_found'):
            return None
        raise ReviewError('DATABASE_UNAVAILABLE', 'Area catalog lookup failed') from None
    except ConfigurationError:
        return None
    except psycopg.Error as exc:
        if exc.sqlstate in ('42P01', '42501', '3F000'):
            return None
        raise ReviewError('DATABASE_UNAVAILABLE', 'Area catalog database is unavailable') from None
    native_pid = (area_project.get('payload') or {}).get('sanity_project_id')
    native_bid = (area_block.get('payload') or {}).get('sanity_block_id')
    if isinstance(native_pid, str) and isinstance(native_bid, str) and native_pid.strip() and native_bid.strip():
        return identifier(native_pid.strip()), identifier(native_bid.strip())
    return None


def resolve_submission_catalog_scope(project_key, block_key):
    """Resolve human project/block names to canonical OA catalog IDs on VWP-bridge."""
    raw_project, raw_block = project_key.strip(), block_key.strip()
    if is_canonical_project_id(raw_project) and is_canonical_block_id(raw_block):
        return raw_project, raw_block
    looked_up = _lookup_area_catalog_scope(raw_project, raw_block)
    if looked_up is not None:
        return looked_up
    return canonical_catalog_scope(raw_project, raw_block)


def normalize_catalog_scope(incoming, manifest):
    """Canonicalize project_key/block_key for tokenless intake while preserving raw content_sha256."""
    col = incoming['plan']['collection']
    resolved_pid, resolved_bid = resolve_submission_catalog_scope(col['project_key'], col['block_key'])
    if (resolved_pid, resolved_bid) == (col['project_key'], col['block_key']):
        return incoming, manifest
    updated_incoming = copy.deepcopy(incoming)
    updated_manifest = copy.deepcopy(manifest)
    updated_incoming['plan']['collection']['project_key'] = resolved_pid
    updated_incoming['plan']['collection']['block_key'] = resolved_bid
    updated_manifest['plan'] = copy.deepcopy(updated_incoming['plan'])
    if updated_incoming['plan']['schema_version'] >= 3:
        from common.sanity_preserved_sources import metadata as preserved_metadata
        updated_manifest['preserved_files'] = preserved_metadata(updated_incoming['plan'], updated_manifest['files'])
    return updated_incoming, updated_manifest


class SubmissionWorker:
    def __init__(self, db, config, authority, registry, *, parse_workers=None, registry_factory=None):
        self.db, self.config, self.authority, self.registry = db, config, authority, registry
        self.parse_workers = parse_workers
        self.registry_factory = registry_factory
        self.store = SubmissionStore(db)
        self.https = config.get('transport') == 'https'
        self.database_storage = config.get('storage') == 'postgresql'
        if self.database_storage:
            from common.sanity_raw_sources import RawSourceStore
            self.raw = RawSourceStore(db,config['node_id'],temp_root=config['temp_root'])
            return
        if self.https:
            from vwp_bridge.submission_uploads import UploadStore
            self.uploads = UploadStore(config)
            self.root = self.uploads.root
        else:
            self.root = storage(config)
        self.archive = directory(config['archive_root'])
        check(os.geteuid() == config['service_uid'] and self.archive.stat().st_uid == config['service_uid']
              and self.archive.stat().st_mode & 0o077 == 0, 'SUBMISSION_STORAGE_NOT_CONFIGURED')
        check(self.archive != self.root and self.root not in self.archive.parents,'UNSAFE_SUBMISSION_PATH')

    def write_receipt(self, row):
        submission, state = row['payload'], row['state']
        actor = submission['actor']
        key = digest([actor['issuer'],actor['subject']])
        value = submission_receipt(row)
        if self.database_storage:
            return value
        receipts = directory(self.root/submission['submission_id'] if self.https else self.root/'receipts'/key)
        write_json_file(receipts/('receipt.json' if self.https else submission['submission_id']+'.json'),value,
                        mode=0o600 if self.https else 0o640)
        return value

    def refresh_receipt(self, row):
        if self.database_storage:
            return
        actor = row['payload']['actor']
        key = digest([actor['issuer'],actor['subject']])
        path = (self.root/row['payload']['submission_id']/'receipt.json' if self.https else
                self.root/'receipts'/key/(row['payload']['submission_id']+'.json'))
        if path.exists() or path.is_symlink():
            old = read_json_file(path,65536)
            if (old.get('submission_id')==row['payload']['submission_id'] and old.get('actor_key')==key
                    and old.get('state_revision')==row['version']):
                return
        self.write_receipt(row)

    def inbox_actor(self, inbox):
        directory(inbox)
        actor = self.authority.inbox_owner(inbox)
        check(inbox.name==actor.key and inbox.stat().st_uid==actor.os_uid
              and inbox.stat().st_mode & 0o007==0,'FORBIDDEN')
        return actor

    def stored_actor(self, actor):
        if unverified(actor):
            check(tokenless(self.config),'SUBMISSION_CONFIG')
            return UnverifiedSubmitter(**actor)
        if self.https:
            verified = self.authority.resolve_actor(actor)
            check(isinstance(verified,VerifiedRemoteSubmitter) and verified.actor == actor,'FORBIDDEN')
            return verified
        return self.inbox_actor(self.root/'inbox'/digest([actor['issuer'],actor['subject']]))

    def receive_receipt(self):
        queue = Queue(self.db,'oa_to_vwp')
        message = queue.claim(('SOURCE_RECEIPT',))
        if not message:
            return False
        try:
            value = message['payload']
            check(set(value) == {'schema_version','protocol','submission_id','content_sha256','collection_id',
                'actor_key','delivery_state','review_readiness','blockers','workspace_links'},'INVALID_SOURCE_RECEIPT')
            check(value['schema_version'] == 2 and value['protocol'] == PROTOCOL
                  and value['delivery_state'] in ('OA_STORED','REJECTED','DB_QUEUED')
                  and value['review_readiness'] in ('READY','BLOCKED')
                  and isinstance(value['blockers'],list) and isinstance(value['workspace_links'],list),'INVALID_SOURCE_RECEIPT')
            sid = submission_uuid(value['submission_id'])
            check(message['message_id'] == message_id('SOURCE_RECEIPT',value)
                  and message['run_id'] is None and message['bundle_id'] is None,'INVALID_SOURCE_RECEIPT')
            with self.db.transaction():
                row = self.store.get('SUBMISSION',sid,lock=True)
                from common.sanity_removal import PRIVATE_REMOVED
                if row and row['payload'].get('namespace')==PRIVATE_REMOVED:
                    removed=row['payload']
                    check(removed['content_sha256']==value['content_sha256']
                          and removed['project_key']==message['project']
                          and digest([removed['actor']['issuer'],removed['actor']['subject']])==value['actor_key'],
                          'INVALID_SOURCE_RECEIPT')
                    queue.finish(message)
                    return True
                check(row and row['payload']['content_sha256'] == value['content_sha256']
                      and row['state'].get('collection_id') == value['collection_id']
                      and row['payload']['plan']['collection']['project_key'] == message['project']
                      and digest([row['payload']['actor']['issuer'],row['payload']['actor']['subject']]) == value['actor_key'],
                      'INVALID_SOURCE_RECEIPT')
                state = {**row['state'],'oa_receipt':value}
                if value['delivery_state'] == 'DB_QUEUED':
                    check(unverified(row['payload']['actor']) and value['review_readiness']=='BLOCKED'
                          and value['blockers']==[PENDING_BLOCKER],'INVALID_SOURCE_RECEIPT')
                    # A delayed staging receipt must never overwrite an OA decision.
                    if row['status'] in ('OA_STORED','REJECTED'):
                        queue.finish(message)
                        return True
                row = self.store.state(sid,value['delivery_state'],state)
                queue.finish(message)
            self.write_receipt(row)
            return True
        except ReviewError as exc:
            if exc.code != 'LEASE_LOST':
                with self.db.transaction():
                    queue.finish(message,'REJECTED',exc.code)
            raise

    def archive_bundle(self, ready, submission):
        sid = submission['submission_id']
        output, partial = self.archive/sid, self.archive/('.'+sid+'.partial')
        if output.exists():
            existing, _ = verify_bundle(output)
            check(existing == submission,'SUBMISSION_CONFLICT')
            return output
        if partial.exists() or partial.is_symlink():
            remove_own_partial(partial,self.config['service_uid'])
        copy_bundle(ready,partial)
        check(not output.exists(),'SUBMISSION_CONFLICT')
        os.rename(partial,output)
        fsync_dir(self.archive)
        return output

    def publication_packet(self, sid, position):
        outbox = self.store.get('SOURCE_OUTBOX',sid+'.'+str(position))
        check(outbox,'SUBMISSION_OUTBOX_INCOMPLETE')
        value = outbox['payload']
        packet = validate_packet(value['packet'])
        check(value['message_id'] == message_id(value['kind'],packet),'SUBMISSION_CONFLICT')
        return value, packet

    def publish(self, sid):
        row = self.store.get('SUBMISSION',sid)
        for unit in row['payload']['plan']['inventory']['units']:
            if unit['applicable']:
                validate_builtin_evaluation(unit.get('parser'),unit)
        positions = range(row['state']['next_publish'],row['state']['message_count'])
        guard = SecretGuard()
        # Preflight all remaining immutable packets, including old outboxes,
        # before publishing any of them. Keep memory bounded to one packet.
        for position in positions:
            _, packet = self.publication_packet(sid,position)
            guard.ensure_public(packet)
        for position in positions:
            value, packet = self.publication_packet(sid,position)
            packed = pack_json(packet,max_bytes=PART_BYTES)
            with self.db.transaction():
                queue = Queue(self.db, 'vwp_to_oa')
                staged = queue.get(value['message_id'])
                if staged and staged['payload'].get(GATE) is True:
                    check(self.store.shared.enabled and value['kind'] == 'SOURCE_PART', 'SHARED_SOURCE_SCHEMA_REQUIRED')
                    check(canonical_json(self.store.shared.packet(value['message_id'], gated=True)) == canonical_json(packet),
                          'SUBMISSION_CONFLICT')
                else:
                    queue.enqueue({'message_id':value['message_id'],'message_type':value['kind'],
                        'project':packet['scope']['project_key'],'run_id':None,'bundle_id':None,
                        'correlation_id':sid,'payload':{k:packet[k] for k in
                            ('schema_version','protocol','submission_id','content_sha256','collection_id')},**packed})
                current = self.store.get('SUBMISSION',sid,lock=True)
                self.store.state(sid,'DB_QUEUED',{**current['state'],'next_publish':position+1})
        return self.store.get('SUBMISSION',sid)

    def process(self, ready, actor, *, submission_id=None, _lock_held=False):
        sid = submission_uuid(submission_id or ready.name.removesuffix('.ready'))
        token = lock_key('submission-v2-'+sid)
        if not _lock_held:
            locked = self.db.conn.execute('SELECT pg_try_advisory_lock(%s) AS locked',(token,)).fetchone()['locked']
            if not locked:
                return False
        try:
            incoming, manifest = verify_bundle(ready)
            check(incoming['submission_id'] == sid and incoming['actor'] == actor.actor,'FORBIDDEN')
            raw_incoming = incoming
            if unverified(incoming['actor']):
                check(tokenless(self.config) and isinstance(actor,UnverifiedSubmitter),'FORBIDDEN')
                require_pending_plan(incoming['plan'])
                incoming, manifest = normalize_catalog_scope(incoming, manifest)
                confirmed = False
            else:
                self.authority.authorize(actor,incoming['plan']['collection'])
                confirmed = approved(incoming['plan'],self.authority)
            output = ready if self.database_storage else self.archive_bundle(ready,raw_incoming)
            with self.db.transaction():
                row = self.store.accept(incoming,node_id=self.config['node_id'])
            self.write_receipt(row)
            if row['status'] in ('OA_STORED','REJECTED'):
                return False
            if row['status'] in ('VWP_ACCEPTED','PARSING'):
                with self.db.transaction():
                    row = self.store.state(sid,'PARSING',row['state'])
                self.write_receipt(row)
                build_transfer(
                    self.db,
                    self.store,
                    incoming,
                    manifest,
                    output/'snapshot',
                    confirmed=confirmed,
                    registry=self.registry,
                    parse_workers=self.parse_workers,
                    registry_factory=self.registry_factory,
                )
                verify_snapshot(output/'snapshot')
            row = self.publish(sid)
            self.write_receipt(row)
            return True
        except ReviewError as exc:
            permanent = {
                'SOURCE_IDENTITY_CONFLICT','SOURCE_ORDER_CONFLICT','RECORD_TRANSFER_LIMIT','SOURCE_MESSAGE_LIMIT',
                'SOURCE_COVERAGE_MISMATCH','FILE_INTEGRITY','SOURCE_CHANGED','SOURCE_SCOPE_MISMATCH','SENSITIVE_CONTENT',
                'PARSER_SCOPE_MISMATCH','SUBMISSION_CONTRACT_MISMATCH','INVALID_SUBMISSION','SOURCE_REMOVED',
                'PRESERVED_TEXT_LIMIT','PRESERVED_TEXT_ENCODING','PRESERVED_TEXT_LINE_LIMIT','PRESERVED_TEXT_MASKING',
                'PRESERVED_TEXT_CORRUPT','PRESERVED_SOURCE_MISMATCH','SIZE_LIMIT','SUBMISSION_TEMP_LIMIT',
                'RAW_SOURCE_CORRUPT','RAW_SOURCE_INCOMPLETE','SUBMISSION_CONFLICT','EVIDENCE_CONFLICT',
                'INVALID_PLAN','INVALID_JSON','FORBIDDEN',
            }
            if exc.code in permanent or exc.code.startswith('PARSER_'):
                with self.db.transaction():
                    row = self.store.get('SUBMISSION',sid,lock=True)
                    if row and row['status'] in ('VWP_ACCEPTED','PARSING','DB_QUEUED'):
                        row = self.store.state(sid,'REJECTED',{**row['state'],'blockers':[exc.code]})
                if row:
                    self.write_receipt(row)
            raise
        finally:
            if not _lock_held:
                self.db.conn.execute('SELECT pg_advisory_unlock(%s)',(token,))

    def _reject_unaccepted_raw(self, sid, exc_code):
        """Record a terminal REJECTED SUBMISSION when a permanent raw failure happens before accept()."""
        raw_row = self.raw.get('RAW_SUBMISSION', 'raws.' + sid)
        if not raw_row:
            return
        incoming = (raw_row.get('payload') or {}).get('request', {}).get('submission')
        if not isinstance(incoming, dict) or incoming.get('submission_id') != sid:
            return
        try:
            with self.db.transaction():
                row = self.store.get('SUBMISSION', sid, lock=True)
                if row is None:
                    row = self.store.accept(incoming, node_id=self.config['node_id'])
                if row and row['status'] in ('VWP_ACCEPTED', 'PARSING', 'DB_QUEUED'):
                    row = self.store.state(sid, 'REJECTED', {**row['state'], 'blockers': [exc_code]})
            if row:
                self.write_receipt(row)
        except ReviewError:
            pass

    def once(self, limit=10):
        check(type(limit) is int and 1 <= limit <= 100)
        receipts = 0
        while receipts < 100 and self.receive_receipt():
            receipts += 1
        if self.database_storage:
            fetch_limit = min(100, max(limit, limit * 2))
            rows = self.db.execute("SELECT r.entity_key,r.payload#>'{{request,submission,actor}}' AS actor "
                "FROM {vwp} r LEFT JOIN {vwp} s ON s.record_type='SUBMISSION' "
                "AND s.entity_key=substring(r.entity_key from 6) WHERE r.record_type='RAW_SUBMISSION' "
                "AND r.status='VWP_UPLOADED' AND r.payload->>'node_id'=%s AND (s.record_id IS NULL "
                "OR s.status IN ('VWP_ACCEPTED','PARSING') OR (s.status='DB_QUEUED' "
                "AND (s.state->>'next_publish')::int < (s.state->>'message_count')::int)) "
                "ORDER BY r.created_at,r.entity_key LIMIT %s",(self.config['node_id'],fetch_limit)).fetchall()
            processed = 0
            errors = []
            permanent_pre = {'SUBMISSION_TEMP_LIMIT','RAW_SOURCE_CORRUPT','RAW_SOURCE_INCOMPLETE',
                             'FILE_INTEGRITY','INVALID_SUBMISSION','INVALID_PLAN','INVALID_JSON','FORBIDDEN',
                             'PRESERVED_SOURCE_MISMATCH','SUBMISSION_LIMIT','SIZE_LIMIT','SOURCE_SCOPE_MISMATCH'}
            for row in rows:
                if processed >= limit:
                    break
                sid = submission_uuid(row['entity_key'][5:])
                token = lock_key('submission-v2-' + sid)
                locked = self.db.conn.execute('SELECT pg_try_advisory_lock(%s) AS locked', (token,)).fetchone()['locked']
                if not locked:
                    continue
                try:
                    actor = self.stored_actor(row['actor'])
                    with self.raw.materialize(sid) as bundle:
                        processed += bool(self.process(bundle,actor,submission_id=sid,_lock_held=True))
                except ReviewError as exc:
                    if exc.code in permanent_pre or exc.code.startswith('PARSER_'):
                        self._reject_unaccepted_raw(sid, exc.code)
                    errors.append(exc)
                finally:
                    self.db.conn.execute('SELECT pg_advisory_unlock(%s)', (token,))
            if processed == 0 and receipts == 0 and errors:
                raise errors[0]
            return {'status':'SUBMISSIONS_PROCESSED' if processed or receipts else 'NO_MESSAGE',
                    'processed':processed,'receipts':receipts,
                    **({'failed':len(errors)} if errors else {})}
        processed = 0
        # Progress and final receipt repair must survive removal of a user's
        # shared .ready copy. Do not materialize every registered plan here.
        known = set()
        rows = self.db.execute("SELECT entity_key,status,state,version,updated_at,payload->'actor' AS actor "
            "FROM {vwp} WHERE record_type='SUBMISSION' AND payload->>'node_id'=%s ORDER BY created_at,entity_key",
            (self.config['node_id'],)).fetchall()
        for row in rows:
            sid = row['entity_key']
            known.add(sid)
            row['payload'] = {'submission_id':sid,'actor':row.pop('actor')}
            self.refresh_receipt(row)
            pending = (row['status'] in ('VWP_ACCEPTED','PARSING') or row['status']=='DB_QUEUED'
                       and row['state']['next_publish'] < row['state']['message_count'])
            if pending and processed < limit:
                actor = self.stored_actor(row['payload']['actor'])
                check(actor.actor==row['payload']['actor'],'FORBIDDEN')
                processed += bool(self.process(self.archive/sid,actor))
        # A crash between the durable archive rename and DB registration leaves
        # a verified orphan. Recover it from service storage, even without .ready.
        for archived in sorted(self.archive.iterdir()):
            if processed >= limit:
                break
            if archived.name.startswith('.'):
                continue
            sid = submission_uuid(archived.name)
            if sid in known or self.store.get('SUBMISSION',sid):
                continue
            incoming = read_json_file(archived/'submission.json')
            actor = self.stored_actor(incoming['actor'])
            processed += bool(self.process(archived,actor))
            known.add(sid)
        for inbox in ([] if self.https else sorted((self.root/'inbox').iterdir())):
            actor = self.inbox_actor(inbox)
            for ready in sorted(inbox.iterdir()):
                if ready.name.startswith('.') or not ready.name.endswith('.ready'):
                    continue
                if processed >= limit:
                    break
                sid = submission_uuid(ready.name.removesuffix('.ready'))
                old = self.store.get('SUBMISSION',sid)
                if old:
                    check(old['payload']['actor']==actor.actor,'FORBIDDEN')
                    continue
                processed += bool(self.process(ready,actor))
        return {'status':'SUBMISSIONS_PROCESSED' if processed or receipts else 'NO_MESSAGE',
                'processed':processed,'receipts':receipts}


def _worker_process_entry(config_path, once, interval, parse_workers, result_queue=None):
    def _handle_term(_signum, _frame):
        raise KeyboardInterrupt()

    signal.signal(signal.SIGTERM, _handle_term)
    try:
        from vwp_bridge.integration.corporate_submission import CorporateSubmissionAuthority
        from vwp_bridge.integration.corporate_parsers import create_parser_registry
        from common.sanity_workers import poll

        config = load_config(config_path, bridge=True)
        with Database('vwp') as db:
            worker = SubmissionWorker(
                db,
                config,
                CorporateSubmissionAuthority(),
                create_parser_registry(),
                parse_workers=parse_workers,
                registry_factory=CORPORATE_REGISTRY_FACTORY,
            )
            outcome = poll(worker.once, once, interval)
            if result_queue is not None:
                result_queue.put(('ok', outcome))
    except ReviewError as exc:
        if result_queue is not None:
            result_queue.put(('error', exc.code))
        else:
            print('code=' + exc.code, file=sys.stderr, flush=True)
        raise SystemExit(2)
    except (OSError, ValueError, TypeError):
        if result_queue is not None:
            result_queue.put(('error', 'SUBMISSION_IO_ERROR'))
        else:
            print('code=SUBMISSION_IO_ERROR', file=sys.stderr, flush=True)
        raise SystemExit(2)


def _terminate_children(children):
    for proc in children:
        if proc.is_alive():
            proc.terminate()
    deadline = time.monotonic() + 15.0
    for proc in children:
        remaining = max(0.0, deadline - time.monotonic())
        proc.join(timeout=remaining)
    for proc in children:
        if proc.is_alive():
            proc.kill()
            proc.join(timeout=2.0)


def _run_multi_workers(config_path, *, workers, parse_workers, once, interval):
    ctx = spawn_context()
    result_queue = ctx.Queue() if once else None
    children = [
        ctx.Process(
            target=_worker_process_entry,
            args=(config_path, once, interval, parse_workers, result_queue),
            name=f'vwp-submission-worker-{idx}',
        )
        for idx in range(workers)
    ]
    stopping = False

    def _on_signal(_signum, _frame):
        nonlocal stopping
        stopping = True

    prev_term = signal.signal(signal.SIGTERM, _on_signal)
    prev_int = signal.signal(signal.SIGINT, _on_signal)
    try:
        for proc in children:
            proc.start()
        if once:
            for proc in children:
                proc.join()
            processed = 0
            receipts = 0
            failed = 0
            error_codes = []
            for _ in range(len(children)):
                if result_queue is None:
                    break
                try:
                    kind, payload = result_queue.get(timeout=0.5)
                except Exception:
                    break
                if kind == 'ok':
                    processed += int(payload.get('processed', 0))
                    receipts += int(payload.get('receipts', 0))
                    failed += int(payload.get('failed', 0))
                else:
                    error_codes.append(payload)
            crashed = [proc.exitcode for proc in children if proc.exitcode not in (0, 2)]
            if crashed and processed == 0 and receipts == 0 and not error_codes:
                print('code=SUBMISSION_WORKER_FAILED', file=sys.stderr)
                return 2
            if processed == 0 and receipts == 0 and error_codes:
                print('code=' + error_codes[0], file=sys.stderr)
                return 2
            summary = {
                'status': 'SUBMISSIONS_PROCESSED' if processed or receipts else 'NO_MESSAGE',
                'processed': processed,
                'receipts': receipts,
                'workers': workers,
                **({'failed': failed + len(error_codes) + len(crashed)} if (failed or error_codes or crashed) else {}),
            }
            print(json.dumps(summary))
            return 0

        while not stopping:
            for proc in children:
                if not proc.is_alive():
                    code = proc.exitcode
                    _terminate_children(children)
                    return code if code not in (0, None) else 0
            time.sleep(0.5)
        _terminate_children(children)
        return 0
    finally:
        signal.signal(signal.SIGTERM, prev_term)
        signal.signal(signal.SIGINT, prev_int)
        if result_queue is not None:
            result_queue.close()


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config',default='/etc/sanity/vwp-bridge-submit.json')
    parser.add_argument('--once',action='store_true')
    parser.add_argument('--interval',type=int,default=2)
    parser.add_argument('--workers',type=int,default=None,help='Concurrent submission worker processes')
    parser.add_argument('--parse-workers',type=int,default=None,help='Parallel unit-parsing processes per submission')
    args = parser.parse_args(argv)
    try:
        from vwp_bridge.integration.corporate_submission import CorporateSubmissionAuthority
        from vwp_bridge.integration.corporate_parsers import create_parser_registry
        from common.sanity_workers import poll
        workers = resolve_worker_count(
            args.workers,
            'VWP_SUBMISSION_WORKERS',
            default_cap=2,
            maximum=MAX_SUBMISSION_WORKERS,
        )
        parse_workers = resolve_worker_count(
            args.parse_workers,
            'VWP_PARSE_WORKERS',
            default_cap=4,
            maximum=MAX_PARSE_WORKERS,
            divisor=workers,
        )
        config = load_config(args.config,bridge=True)
        if workers > 1:
            return _run_multi_workers(
                args.config,
                workers=workers,
                parse_workers=parse_workers,
                once=args.once,
                interval=args.interval,
            )
        with Database('vwp') as db:
            worker = SubmissionWorker(
                db,
                config,
                CorporateSubmissionAuthority(),
                create_parser_registry(),
                parse_workers=parse_workers,
                registry_factory=CORPORATE_REGISTRY_FACTORY,
            )
            print(poll(worker.once,args.once,args.interval))
        return 0
    except ReviewError as exc:
        print('code='+exc.code,file=sys.stderr)
    except (OSError,ValueError,TypeError):
        print('code=SUBMISSION_IO_ERROR',file=sys.stderr)
    return 2


if __name__ == '__main__':
    raise SystemExit(main())
