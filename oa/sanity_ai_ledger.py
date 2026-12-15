"""Immutable batch-job ledger and round progression helpers."""
from __future__ import annotations

import base64
from datetime import timedelta
import re
from uuid import uuid4

from common.sanity_ai_projection import policy_for, source_policy_pin
from common.sanity_ai_retry import valid_receipt
from common.sanity_common import ReviewError, digest, pack_json, unpack_json
from common.sanity_preserved_ai import available, model_metadata, receipt
from common.sanity_submission import check
from common.sanity_validation_diagnostics import sanitize_retry_feedback, valid_validation_failure
from oa import sanity_ai_store as _ai_store
from oa.sanity_ai_batch_model import BatchModel, VERSION, valid_split_children
from oa.sanity_ai_evidence_batch import EvidenceBatchModel
from oa.sanity_ai_live import capture as live_capture
from oa.sanity_ws_config import verify_ws_config_row

NAMESPACE = 'oa-ai-batch-v1'
MAX_BYTES = 64 * 1024 * 1024


def attempts(state):
    values = [state.get('calls'), state.get('failed_calls', 0), state.get('unknown_calls', 0)]
    check(all(type(value) is int and 0 <= value <= 100000 for value in values), 'AI_BATCH_CORRUPT')
    return sum(values)


class Ledger:
    def __init__(self, service, parent):
        self.service, self.db, self.parent = service, service.db, parent
        self.prefix = 'ai2.' + parent['job_id'] + '.'
        self.binding = digest([parent['job_id'], parent['data']['command'], parent['data']['pins']])

    def put(self, key, body):
        packed = pack_json(body, max_bytes=MAX_BYTES)
        packed['payload_gzip'] = base64.b64encode(packed['payload_gzip']).decode('ascii')
        value = {'namespace': NAMESPACE, 'version': 1, 'job_id': self.parent['job_id'],
                 'binding': self.binding, 'key': key, 'packed': packed}
        value['sha256'] = digest(value)
        self.service.ws.put('WS_CONFIG', self.prefix + key, value)
        return {'key': key, 'sha256': value['sha256']}

    def decode(self, row):
        value = verify_ws_config_row(row, error_code='AI_BATCH_CORRUPT', message='Invalid immutable batch data')
        check(set(value) == {'namespace', 'version', 'job_id', 'binding', 'key', 'packed', 'sha256'}
              and value['namespace'] == NAMESPACE and type(value['version']) is int and value['version'] == 1
              and value['job_id'] == self.parent['job_id'] and value['binding'] == self.binding
              and isinstance(value['key'], str) and row['workspace_key'] == self.prefix + value['key']
              and value['sha256'] == digest({k: v for k, v in value.items() if k != 'sha256'}), 'AI_BATCH_CORRUPT')
        try:
            body = unpack_json({**value['packed'], 'payload_gzip': base64.b64decode(value['packed']['payload_gzip'], validate=True)}, max_bytes=MAX_BYTES)
        except (ReviewError, KeyError, TypeError, ValueError):
            raise ReviewError('AI_BATCH_CORRUPT', 'Invalid immutable batch data') from None
        return body, {'key': value['key'], 'sha256': value['sha256']}

    def get(self, key, expected=None):
        row = self.db.execute("SELECT * FROM {oa} WHERE record_type='WS_CONFIG' AND workspace_key=%s", (self.prefix + key,)).fetchone()
        check(row is not None, 'AI_BATCH_CORRUPT')
        body, ref = self.decode(row)
        check(expected is None or ref == expected, 'AI_BATCH_CORRUPT')
        return body, ref

    def rows(self, prefix):
        rows = self.db.execute("SELECT * FROM {oa} WHERE record_type='WS_CONFIG' AND workspace_key LIKE %s ORDER BY workspace_key",
                               (self.prefix + prefix + '%',)).fetchall()
        return [self.decode(r) for r in rows]

    def last(self):
        row = self.db.execute("SELECT * FROM {oa} WHERE record_type='WS_CONFIG' AND workspace_key LIKE %s ORDER BY workspace_key DESC LIMIT 1",
                              (self.prefix + 'step.%',)).fetchone()
        return self.decode(row) if row else (None, None)

    def step(self, previous, previous_ref, status, state, **extra):
        index = previous['sequence'] + 1 if previous else 1
        body = {'sequence': index, 'previous_sha256': previous_ref['sha256'] if previous_ref else None,
                'status': status, 'state': state, **extra}
        ref = self.put('step.' + str(index).zfill(8), body)
        live_capture(self.service, self.parent)
        return body, ref

    def plans(self, round_number, descriptors, input_count):
        # One compressed immutable round retains every descriptor. Separate
        # rows repeat the parent binding, envelope and DB indexes for each leaf.
        # Reservations still hash the exact descriptor and actual HTTP body.
        return self.put(f'round.{round_number:03d}', {'plan_format': 2,
            'count': len(descriptors), 'input_nodes': input_count, 'descriptors': descriptors})

    def round(self, round_number):
        expected = self.parent['data']['batch']['plan'] if round_number == 0 else None
        manifest, _ = self.get(f'round.{round_number:03d}', expected)
        check(isinstance(manifest, dict), 'AI_BATCH_CORRUPT')
        if 'plan_format' in manifest:
            check(set(manifest) == {'plan_format', 'count', 'input_nodes', 'descriptors'}
                  and type(manifest['plan_format']) is int and manifest['plan_format'] == 2,
                  'AI_BATCH_CORRUPT')
            entries = manifest['descriptors']
        else:
            # Checkpoint jobs retain their original rows and receipt hashes.
            check(set(manifest) == {'count', 'input_nodes', 'plans'}, 'AI_BATCH_CORRUPT')
            entries = manifest['plans']
        check(type(manifest['count']) is int and manifest['count'] > 0
              and type(manifest['input_nodes']) is int and manifest['input_nodes'] > 0
              and isinstance(entries, list) and len(entries) == manifest['count']
              and all(isinstance(entry, dict) for entry in entries), 'AI_BATCH_CORRUPT')
        return manifest

    def descriptor_at(self, round_number, index, *, manifest=None, get_fn=None):
        manifest = self.round(round_number) if manifest is None else manifest
        check(type(index) is int and 0 <= index < 1000000, 'AI_BATCH_CORRUPT')
        loader = self.get if get_fn is None else get_fn
        if index < manifest['count']:
            if 'descriptors' in manifest:
                return manifest['descriptors'][index]
            ref = manifest['plans'][index]
            return loader(ref['key'], ref)[0]
        record, _ = loader(f'desc.{round_number:03d}.{index:06d}', None)
        check(isinstance(record, dict)
              and set(record) == {'kind', 'round', 'index', 'parent_index', 'split', 'descriptor'}
              and record['kind'] == 'SPLIT_DESCRIPTOR'
              and record['round'] == round_number and record['index'] == index
              and type(record['parent_index']) is int and 0 <= record['parent_index'] < index
              and isinstance(record['split'], dict) and set(record['split']) == {'key', 'sha256'}
              and record['split']['key'] == f"split.{round_number:03d}.{record['parent_index']:06d}"
              and isinstance(record['descriptor'], dict), 'AI_BATCH_CORRUPT')
        split_body, _ = loader(record['split']['key'], record['split'])
        check(isinstance(split_body, dict) and split_body.get('kind') == 'SPLIT'
              and split_body.get('round') == round_number
              and split_body.get('parent_index') == record['parent_index']
              and any(isinstance(c, dict) and c.get('index') == index and c.get('descriptor') == record['descriptor']
                      for c in split_body.get('children') or []), 'AI_BATCH_CORRUPT')
        return record['descriptor']

    def descriptor(self, state):
        manifest = self.round(state['round'])
        index = state['index']
        total = state.get('round_total', manifest['count'])
        check(type(total) is int and manifest['count'] <= total <= 1000000
              and type(index) is int and 0 <= index < total, 'AI_BATCH_CORRUPT')
        return self.descriptor_at(state['round'], index, manifest=manifest)

    def record_split(self, round_number, parent_index, parent_descriptor, left_index, left_desc, right_index, right_desc):
        check(type(round_number) is int and 0 <= round_number <= 999
              and type(parent_index) is int and 0 <= parent_index < left_index
              and right_index == left_index + 1
              and valid_split_children(parent_descriptor, left_desc, right_desc), 'AI_BATCH_CORRUPT')
        split_ref = self.put(f'split.{round_number:03d}.{parent_index:06d}', {
            'kind': 'SPLIT', 'round': round_number, 'parent_index': parent_index,
            'parent_descriptor_sha256': digest(parent_descriptor),
            'children': [
                {'index': left_index, 'descriptor': left_desc},
                {'index': right_index, 'descriptor': right_desc},
            ],
        })
        for child_index, child_desc in ((left_index, left_desc), (right_index, right_desc)):
            self.put(f'desc.{round_number:03d}.{child_index:06d}', {
                'kind': 'SPLIT_DESCRIPTOR', 'round': round_number, 'index': child_index,
                'parent_index': parent_index, 'split': split_ref, 'descriptor': child_desc,
            })
        result_ref = self.put(f'result.{round_number:03d}.{parent_index:06d}', {
            'nodes': [], 'metadata': None, 'split': split_ref,
        })
        return split_ref, result_ref

    def verify_split_result(self, round_number, parent_index, result, *, get_fn=None, descriptor_fn=None):
        loader = self.get if get_fn is None else get_fn
        desc_loader = (lambda r, i: self.descriptor_at(r, i, get_fn=loader)) if descriptor_fn is None else descriptor_fn
        check(isinstance(result, dict) and set(result) == {'nodes', 'metadata', 'split'}
              and result['nodes'] == [] and result['metadata'] is None
              and isinstance(result['split'], dict) and set(result['split']) == {'key', 'sha256'}
              and result['split']['key'] == f'split.{round_number:03d}.{parent_index:06d}', 'AI_BATCH_CORRUPT')
        split_ref = result['split']
        split_body, _ = loader(split_ref['key'], split_ref)
        check(isinstance(split_body, dict)
              and set(split_body) == {'kind', 'round', 'parent_index', 'parent_descriptor_sha256', 'children'}
              and split_body['kind'] == 'SPLIT' and split_body['round'] == round_number
              and split_body['parent_index'] == parent_index
              and isinstance(split_body['children'], list) and len(split_body['children']) == 2, 'AI_BATCH_CORRUPT')
        parent_desc = desc_loader(round_number, parent_index)
        check(split_body['parent_descriptor_sha256'] == digest(parent_desc), 'AI_BATCH_CORRUPT')
        c0, c1 = split_body['children']
        check(isinstance(c0, dict) and isinstance(c1, dict)
              and set(c0) == {'index', 'descriptor'} and set(c1) == {'index', 'descriptor'}
              and type(c0['index']) is int and type(c1['index']) is int
              and parent_index < c0['index'] and c1['index'] == c0['index'] + 1
              and valid_split_children(parent_desc, c0['descriptor'], c1['descriptor']), 'AI_BATCH_CORRUPT')
        for child in (c0, c1):
            rec, _ = loader(f"desc.{round_number:03d}.{child['index']:06d}", None)
            check(isinstance(rec, dict) and rec.get('kind') == 'SPLIT_DESCRIPTOR'
                  and rec.get('round') == round_number and rec.get('index') == child['index']
                  and rec.get('parent_index') == parent_index and rec.get('split') == split_ref
                  and rec.get('descriptor') == child['descriptor'], 'AI_BATCH_CORRUPT')
        return split_body

    def nodes(self, refs):
        results = {}
        values = []
        for ref in refs:
            key = ref['result']['key']
            if key not in results: results[key] = self.get(key, ref['result'])[0]
            rows = results[key]['nodes']; index = ref['index']
            check(type(index) is int and 0 <= index < len(rows) and rows[index]['id'] == ref['id'], 'AI_BATCH_CORRUPT')
            values.append(rows[index])
        return values

    def completed_round(self, round_number):
        nodes, refs = [], []
        for result, result_ref in self.rows(f'result.{round_number:03d}.'):
            for i, node in enumerate(result['nodes']):
                nodes.append(node); refs.append({'result': result_ref, 'index': i, 'id': node['id']})
        check(len({n['id'] for n in nodes}) == len(nodes), 'AI_BATCH_CORRUPT')
        return nodes, refs

    def audit(self):
        previous = None; sequence = 0; pending = None
        for step, ref in self.rows('step.'):
            check(step['sequence'] == sequence + 1 and step['previous_sha256'] == previous
                  and step['status'] in ('READY', 'RESERVED'), 'AI_BATCH_CORRUPT')
            if isinstance(step.get('state'), dict) and 'retry_feedback' in step['state']:
                fb = step['state']['retry_feedback']
                check(sanitize_retry_feedback(fb) == fb, 'AI_BATCH_CORRUPT')
            previous = ref['sha256']; sequence += 1
            if step['status'] == 'RESERVED':
                check(pending is None and isinstance(step.get('input_sha256'), str), 'AI_BATCH_CORRUPT')
                pending = step
            if step['status'] == 'READY' and step.get('result'):
                result = self.get(step['result']['key'], step['result'])[0]
                if isinstance(result, dict) and 'split' in result:
                    match = re.fullmatch(r'result\.(\d{3})\.(\d{6})', step['result']['key'])
                    check(match is not None and pending is not None and 'failure' in step
                          and step['failure'].get('split') == result['split'], 'AI_BATCH_CORRUPT')
                    round_num, parent_idx = map(int, match.groups())
                    self.verify_split_result(round_num, parent_idx, result)
                elif result['metadata'] is not None:
                    check(pending is not None and result['metadata']['input_sha256'] == pending['input_sha256'], 'AI_BATCH_CORRUPT')
                    pending = None
                else: check(pending is None, 'AI_BATCH_CORRUPT')
            if step['status'] == 'READY' and 'unsent' in step:
                check(pending is not None and step['unsent'] == {'call_token': pending['call_token'],
                      'input_sha256': pending['input_sha256'], 'error': 'AI_CONNECT_FAILED'}, 'AI_BATCH_CORRUPT')
                pending = None
            if step['status'] == 'READY' and 'failure' in step:
                failure = step['failure']
                check(pending is not None and isinstance(failure, dict)
                    and {'call_token', 'input_sha256', 'receipt'} <= set(failure) <= {'call_token', 'input_sha256', 'receipt', 'validation_failure', 'split'}
                    and failure['call_token'] == pending['call_token'] and failure['input_sha256'] == pending['input_sha256']
                    and valid_receipt(failure['receipt']), 'AI_BATCH_CORRUPT')
                if 'validation_failure' in failure:
                    check(valid_validation_failure(failure['receipt']['error'], failure['validation_failure']), 'AI_BATCH_CORRUPT')
                if 'split' in failure:
                    check(step.get('result') is not None, 'AI_BATCH_CORRUPT')
                pending = None
            if step['status'] == 'READY' and 'unknown_resolution' in step:
                resolution = step['unknown_resolution']
                check(pending is not None and isinstance(resolution, dict)
                    and set(resolution) == {'actor_id', 'request_id', 'event_sha256', 'step_sha256', 'call_token', 'input_sha256', 'acknowledge_duplicate'}
                    and resolution['actor_id'] == self.parent['data']['command']['user_id']
                    and isinstance(resolution['request_id'], str) and re.fullmatch(r'[0-9a-f-]{36}', resolution['request_id'])
                    and isinstance(resolution['event_sha256'], str) and re.fullmatch(r'[0-9a-f]{64}', resolution['event_sha256'])
                    and resolution['step_sha256'] == step['previous_sha256']
                    and resolution['call_token'] == pending['call_token'] and resolution['input_sha256'] == pending['input_sha256']
                    and resolution['acknowledge_duplicate'] is True, 'AI_BATCH_CORRUPT')
                pending = None
        check(pending is None, 'AI_BATCH_CORRUPT')
        return previous


def build_batch_model(advisor, event, context, cases, criteria):
    if event['data']['batch']['version'] == 2:
        return EvidenceBatchModel(advisor, context, cases, event['data']['pins']['identity_fields'], criteria)
    return BatchModel(advisor, context, cases, event['data']['pins']['identity_fields'])


def record_plan(model):
    kind = 'REVIEW_LEAF' if getattr(model, 'review', False) else 'LEAF'
    return [{'kind': kind, **r} for r in model.leaf_plan()]


def bind_preserved(model, ledger, state):
    if state.get('preserved_ref'):
        model.bind_preserved(ledger.nodes([state['preserved_ref']])[0])


def prepare_batch_run(service, event, now, *, ledger_cls=Ledger, parallel=False):
    """Prepare a sequential or parallel batch run inside a short DB transaction (no HTTP)."""
    _, context, cases, criteria = service._inputs(event)
    advisor = service._job_advisor(event)
    revision = None
    if service._personal_tokens(event):
        token, revision = service._user_token(event['data']['command']['user_id'], event['data']['command'].get('connection_id'))
        advisor = advisor.with_user_token(token)
    model = build_batch_model(advisor, event, context, cases, criteria)
    ledger = ledger_cls(service, event)
    if event['status'] == 'PENDING':
        prebound_ref = None
        if getattr(model, 'segments', []):
            if hasattr(model, 'uses_targeted_snippets') and model.uses_targeted_snippets():
                snippet_node = model.targeted_preserved_node()
                model.bind_preserved(snippet_node)
                prebound_ref = ledger.put('preserved.snippets', {'nodes': [snippet_node], 'metadata': None})
                text_plan = []
            else:
                if hasattr(model, 'check_leaf_headroom'):
                    model.check_leaf_headroom()
                else:
                    model.leaf_plan()
                text_plan = model.text_plan() if hasattr(model, 'text_plan') else []
        else:
            text_plan = model.text_plan() if hasattr(model, 'text_plan') else []
        descriptors = text_plan or record_plan(model)
        plan = ledger.plans(0, descriptors, len(text_plan) or len(model.records))
        started = now or _ai_store.db_now(service.db)
        batch = {**event['data']['batch'], 'total_records': len(model.records), 'leaf_count': len(descriptors),
                 'plan': plan, 'credential_revision': revision}
        event = service._append(event, 'RUNNING', {**event['data'], 'batch': batch, 'call_token': str(uuid4()),
            'model_attempted': False, 'model_called': False, 'started_at': started.isoformat(),
            'deadline': (started + timedelta(seconds=model.settings.deadline_seconds)).isoformat()}, now=started)
        ledger = ledger_cls(service, event)
        phase = 'TEXT' if text_plan else 'REVIEW' if getattr(model, 'review', False) else 'CLASSIFY'
        state = {'round': 0, 'index': 0, 'records': 0, 'calls': 0, 'nodes': 0, 'stable': 0, 'actual_model': None,
                 'round_total': len(descriptors), 'round_seconds': 0, 'round_samples': 0, 'seconds': 0, 'record_seconds': 0,
                 'current_groups': 1 if getattr(model, 'review', False) else None if text_plan else 0}
        if prebound_ref is not None:
            state['preserved_ref'] = {'id': snippet_node['id'], 'result': prebound_ref, 'index': 0}
        if parallel:
            state.update(next_index=0, wave=[], phase=phase)
            if batch['version'] == 2:
                state['stage_round'] = 0
        elif batch['version'] == 2:
            state.update(phase=phase, stage_round=0)
        ledger.step(None, None, 'READY', state)
    bind_preserved(model, ledger, ledger.last()[0]['state'])
    return event, ledger, model, revision


def _text_round(ledger, model, step, ref, nodes, node_refs):
    state = step['state']; number = state['round'] + 1
    if len(nodes) == 1:
        model.bind_preserved(nodes[0])
        descriptors = record_plan(model)
        ledger.plans(number, descriptors, len(model.records))
        ledger.step(step, ref, 'READY', {**state, 'round': number, 'index': 0, 'nodes': 0, 'stage_round': 0,
            'round_total': len(descriptors), 'round_seconds': 0, 'round_samples': 0,
            'phase': 'REVIEW' if model.review else 'CLASSIFY', 'preserved_ref': node_refs[0],
            'current_groups': 1 if model.review else 0})
    else:
        check(state['stage_round'] < model.settings.max_rounds, 'AI_BATCH_LIMIT')
        groups = model.bounded_groups(nodes, text=True); by_id = {r['id']: r for r in node_refs}
        descriptors = [{'kind': 'TEXT_MERGE', 'nodes': g, 'node_refs': [by_id[k] for k in g]} for g in groups]
        ledger.plans(number, descriptors, len(nodes))
        ledger.step(step, ref, 'READY', {**state, 'round': number, 'index': 0, 'nodes': 0,
                                    'round_total': len(descriptors), 'round_seconds': 0, 'round_samples': 0,
                                    'stage_round': state['stage_round'] + 1, 'phase': 'TEXT_MERGE'})


def finish_round(service, event, ledger, model, step, ref):
    state = step['state']; round_number = state['round']
    nodes, node_refs = ledger.completed_round(round_number)
    manifest = ledger.round(round_number)
    check(nodes and len(nodes) == state['nodes'], 'AI_BATCH_CORRUPT')
    if state.get('phase') in ('TEXT', 'TEXT_MERGE'):
        _text_round(ledger, model, step, ref, nodes, node_refs)
        return event
    stage_round = state.get('stage_round', round_number)
    stable = state['stable'] + 1 if stage_round > 0 and len(nodes) == manifest['input_nodes'] else 0
    review = getattr(model, 'review', False)
    converged = len(nodes) == 1 or (not review and (stable >= 2 or model.rules_complete(nodes)))
    capped = not review and stage_round >= model.settings.max_rounds
    if converged or capped:
        check(state['records'] == len(model.records), 'INVALID_PARTITION')
        advice, citations = model.advice(nodes)  # Existing full-original partition and rationales.
        chain = ledger.audit()
        metadata = {**model.advisor.describe(), 'model': state['actual_model'], 'requested_model': model.advisor.settings.model,
            'prompt_version': getattr(model, 'version', VERSION), 'model_called': True, 'input_sha256': digest([event['data']['batch']['plan'], chain]),
            'input_hash_kind': 'BATCH_MANIFEST', 'output_sha256': digest(advice), 'batch_receipt': {
                'version': 1, 'root': chain, 'calls': state['calls'], 'records': state['records'],
                'plan': event['data']['batch']['plan']}}
        if capped and not converged: metadata['completion_reason'] = 'MAX_ITERATIONS'
        if not review: metadata['prompt_version'] += '.rule-code-v1'
        if policy_for(model.context):
            metadata['prompt_version'] += '.fields-v1'
            metadata.update(source_policy_pin(model.context))
        usage = {}; routing = {'primary_calls': 0, 'fallback_calls': 0, 'connect_failures': 0}
        for result, _ in ledger.rows('result.'):
            for key, value in (result['metadata'] or {}).get('usage', {}).items(): usage[key] = usage.get(key, 0) + value
            route = (result['metadata'] or {}).get('routing')
            if route:
                routing[route['endpoint'] + '_calls'] += 1
                routing['connect_failures'] += len(route['attempted_endpoints']) - 1
        metadata['usage'] = usage
        if model.advisor.settings.fallback_endpoint: metadata['routing_summary'] = routing
        metadata = model_metadata(metadata, citations if available(model.context) else None, advice, model.context)
        if event['data']['batch']['credential_revision'] is not None:
            metadata['credential_revision'] = event['data']['batch']['credential_revision']
        receipt(metadata, advice, model.context)
        # Recover by immutable node references, not a second full ID assignment
        # snapshot; apply_ai owns the sole published clustering event.
        final = ledger.put('final', {'nodes': node_refs, 'metadata': metadata})
        event = service._append(event, 'RESULT_READY', {**event['data'], 'result_ref': final, 'model_called': True, 'model_attempted': True,
            **({'completion_reason': 'MAX_ITERATIONS'} if capped and not converged else {})})
        return event
    check(stage_round < model.settings.max_rounds, 'AI_BATCH_LIMIT', 'Reduction has not stabilized within its call budget')
    groups = model.merge_plan(nodes, stage_round + 1)
    by_id = {r['id']: r for r in node_refs}
    descriptors = [{'kind': 'REVIEW_MERGE' if review else 'MERGE', 'nodes': g, 'node_refs': [by_id[k] for k in g]} for g in groups]
    ledger.plans(round_number + 1, descriptors, len(nodes))
    extra = {'stage_round': stage_round + 1, 'phase': 'REVIEW_MERGE' if review else 'MERGE'} if 'phase' in state else {}
    ledger.step(step, ref, 'READY', {**state, 'round': round_number + 1, 'index': 0, 'nodes': 0, 'stable': stable,
                                'round_total': len(descriptors), 'round_seconds': 0, 'round_samples': 0,
                                'current_groups': 1 if review else len(nodes), **extra})
    return event
