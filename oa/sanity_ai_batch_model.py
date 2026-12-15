"""Complete leaf classification and bounded semantic reduction; no DB writes."""
from itertools import groupby

from common.sanity_common import ReviewError, canonical_json, digest
from common.sanity_clustering_advice import (
    evidence, normalize_clustering_reply, partition, validate_clustering_advice,
)
from common.sanity_ai_knowledge import shared_case
from common.sanity_ai_retry import annotate
from common.sanity_precluster import (
    extract_technical_tokens, precluster_records, should_precluster,
)
from common.sanity_rule_groups import rule_code, group_code, model_context as rule_context
from common.sanity_preserved_ai import split_reply, model_metadata
from common.sanity_submission import check
from common.sanity_ai_projection import policy_for, project_rows, instruction as projection_instruction, alias_rows, restore_clustering
from common.sanity_validation_diagnostics import sanitize_retry_feedback
from oa.sanity_ai_budget import TokenBudget, BATCH_PROMPT_VERSION
from oa.sanity_ai_model import CLUSTER_PROMPT, source_instruction, project_context_facts

VERSION = BATCH_PROMPT_VERSION
# Each preclustered bucket already represents a distinct deduplicated violation template.
# Bounding leaf fan-out keeps set-partition accuracy high across weak and thinking models.
PRECLUSTER_MAX_BUCKETS_PER_LEAF = 20
LEAF_PROMPT = CLUSTER_PROMPT + """
이번 요청은 고정된 전체 report의 일부를 빠짐없이 소유하는 leaf 배치입니다.
모든 report.records를 검토하고 이번 배치의 짧은 record ID(r0, r1, ...)로 정확히 배정하세요.
batch.record_aliases가 원본 ID와의 대응입니다. 배치 밖 원본을 배정하지 마세요.
groups 각 항목은 정확히 {id, label, record_ids} 3개 키만 포함하고 label은 120자 이하로 작성하세요.
범위 축약(r0..r10 등)을 쓰지 말고 모든 ID를 개별 문자열로 빠짐없이 단 한 그룹에만 배정하세요.
이번 결과는 중간 분류이며 전체 report 완료나 사람 확정이 아닙니다.
그룹별 이유는 공통 조건, 구분 기준, 반례/예외/미확인을 빠뜨리지 않고 간결하게 작성하세요.
"""
PRECLUSTER_LEAF_PROMPT = CLUSTER_PROMPT + """
이번 요청은 동일 rule_code·mode·정규화 메시지 템플릿 기준으로 1차 결정적 압축된 패턴 버킷(p0, p1, ...) 배치입니다.
각 레코드의 fields.count는 해당 패턴에 속한 원본 위반 건수, fields.template은 정규화 패턴, fields.sample_objects/sample_records는 대표 원본입니다.
이번 배치의 모든 패턴 버킷 ID(p0, p1, ...)를 정확히 한 그룹에 한 번씩 개별 문자열로 배정하세요(범위 축약 금지).
groups 각 항목은 정확히 {id, label, record_ids} 3개 키만 포함하고 label은 120자 이하로 작성하세요.
evidence_ids에는 해당 그룹에 배정한 패턴 버킷 ID(p0 등)를 1~20개 인용하세요.
그룹별 이유는 공통 원인·패턴·조건 차이·예외/미확인을 간결하게 작성하세요.
"""
MERGE_PROMPT = CLUSTER_PROMPT + """
이번 records는 원본 로그가 아니라 앞선 AI가 전체 구성원을 읽고 만든 중간 그룹입니다.
각 record의 fields에는 이전 분류 근거·조건·예외·대표 원본 참조가 있습니다.
이번 요청은 중간 group ID(짧은 ID g0, g1, ...) 전체를 유지하거나 의미상 같은 그룹으로 통합하는 작업입니다.
각 ID를 정확히 한 번씩 개별 문자열로 배정하고, 이름/code/비슷한 문구만으로 병합하지 마세요.
groups 각 항목은 정확히 {id, label, record_ids} 3개 키만 포함하고 label은 120자 이하로 작성하세요.
각 원본 전체를 이번 호출에서 다시 읽었다고 주장하지 마세요. 이전 검토의 근거를 비교하세요.
합쳐질 그룹 전체의 조건·mode·구분 이유·반례·미확인을 확인하세요. A-B, B-C 유사성만으로 전이 병합하지 마세요.
의미가 다르거나 확인할 수 없으면 별도 그룹을 유지하세요. 입력 그룹 내부의 구성원을 재배정하지 마세요.
병합 근거에는 예외·충돌·조건 차이를 보존하세요. evidence_ids는 실제 참고한 이번 중간 group ID(g0 등)입니다.
reference_groups에는 이번 입력 cases에 제공된 과거 사람 확정 사례만 인용하세요.
"""


def leaf_item_count(descriptor):
    if not isinstance(descriptor, dict) or descriptor.get('kind') != 'LEAF':
        return 0
    if 'record_indices' in descriptor:
        idxs = descriptor.get('record_indices')
        return len(idxs) if isinstance(idxs, list) else 0
    start, stop = descriptor.get('start'), descriptor.get('stop')
    if type(start) is int and type(stop) is int and stop > start:
        return stop - start
    return 0


def valid_split_children(parent, left, right):
    """Verify two child LEAF descriptors form an exact, disjoint partition of parent."""
    if not (isinstance(parent, dict) and isinstance(left, dict) and isinstance(right, dict)):
        return False
    if parent.get('kind') != 'LEAF' or left.get('kind') != 'LEAF' or right.get('kind') != 'LEAF':
        return False
    if any(not isinstance(d.get('records_sha256'), str) or len(d['records_sha256']) != 64 for d in (left, right)):
        return False
    if parent.get('preclustered'):
        if not (left.get('preclustered') is True and right.get('preclustered') is True):
            return False
        if any('record_indices' in d for d in (left, right)):
            return False
        return (type(parent.get('start')) is int and type(parent.get('stop')) is int
                and type(left.get('start')) is int and type(left.get('stop')) is int
                and type(right.get('start')) is int and type(right.get('stop')) is int
                and left['start'] == parent['start']
                and left['start'] < left['stop'] == right['start'] < right['stop'] == parent['stop']
                and type(parent.get('member_count')) is int
                and type(left.get('member_count')) is int and type(right.get('member_count')) is int
                and left['member_count'] > 0 and right['member_count'] > 0
                and left['member_count'] + right['member_count'] == parent['member_count'])
    if 'record_indices' in parent:
        p_idx, l_idx, r_idx = parent.get('record_indices'), left.get('record_indices'), right.get('record_indices')
        if not (isinstance(p_idx, list) and isinstance(l_idx, list) and isinstance(r_idx, list)):
            return False
        if not (l_idx and r_idx and l_idx + r_idx == p_idx):
            return False
        if any(d.get('preclustered') for d in (left, right)):
            return False
        return (type(left.get('start')) is int and type(left.get('stop')) is int
                and type(right.get('start')) is int and type(right.get('stop')) is int
                and left['start'] == parent.get('start')
                and left['stop'] == left['start'] + len(l_idx) == right['start']
                and right['stop'] == right['start'] + len(r_idx) == parent.get('stop'))
    if any(d.get('preclustered') or 'record_indices' in d for d in (left, right)):
        return False
    return (type(parent.get('start')) is int and type(parent.get('stop')) is int
            and type(left.get('start')) is int and type(left.get('stop')) is int
            and type(right.get('start')) is int and type(right.get('stop')) is int
            and left['start'] == parent['start']
            and left['start'] < left['stop'] == right['start'] < right['stop'] == parent['stop'])


def format_retry_feedback(feedback, expected_ids):
    """Build concise, non-content corrective instructions for a model retry."""
    clean = sanitize_retry_feedback(feedback)
    if clean is None:
        return ''
    lines = ['[이전 시도 검증 오류 수정 지시]']
    code_part = f"{clean['error']} / {clean['code']}" if clean.get('code') else clean['error']
    lines.append(f"직전 응답이 검증에 실패했습니다(원인: {code_part}).")
    if clean.get('missing'):
        extra = f" 외 {clean['missing_count'] - len(clean['missing'])}건" if clean.get('missing_count', 0) > len(clean['missing']) else ''
        lines.append(f"- 누락된 ID: {', '.join(clean['missing'])}{extra}")
    elif clean.get('missing_count'):
        lines.append(f"- 누락된 ID가 {clean['missing_count']}건 있습니다.")
    if clean.get('duplicates'):
        extra = f" 외 {clean['duplicate_count'] - len(clean['duplicates'])}건" if clean.get('duplicate_count', 0) > len(clean['duplicates']) else ''
        lines.append(f"- 여러 그룹에 중복 배정된 ID: {', '.join(clean['duplicates'])}{extra}")
    elif clean.get('duplicate_count'):
        lines.append(f"- 여러 그룹에 중복 배정된 ID가 {clean['duplicate_count']}건 있습니다.")
    if clean.get('unknown_count'):
        lines.append(f"- 이번 배치에 없는 ID가 {clean['unknown_count']}건 포함되었습니다.")
    if clean.get('code') == 'PARTITION_LABEL':
        lines.append('- 그룹 label은 1~120자로 간결하게 작성하세요.')
    elif clean.get('code') in ('PARTITION_GROUP_ID', 'PARTITION_GROUP_ID_DUPLICATE'):
        lines.append('- 각 그룹 id는 영숫자로 시작하는 고유한 짧은 식별자(예: g1, g2)만 사용하세요.')
    elif clean.get('code') == 'PARTITION_GROUP_SHAPE':
        lines.append('- groups 배열의 각 객체는 정확히 id, label, record_ids 3개 키만 포함해야 합니다.')
    if expected_ids:
        id_hint = f"{expected_ids[0]}..{expected_ids[-1]}" if len(expected_ids) > 2 else ', '.join(expected_ids)
        lines.append(
            f"이번 배치의 모든 ID 총 {len(expected_ids)}건({id_hint})을 빠짐없이 개별 문자열로 정확히 한 그룹에만 배정하고, "
            "모든 그룹에 대응하는 group_rationales를 정확히 작성하세요."
        )
    return '\n'.join(lines)


class BatchModel:
    def __init__(self, advisor, context, cases, fields):
        self.advisor, self.context, self.cases, self.fields = advisor, context, cases, fields
        self.settings = advisor.settings.batch
        self.budget = TokenBudget(self.settings)
        self.records = evidence(context)
        self.policy = policy_for(context)
        self.buckets = precluster_records(self.records, self.context['report']) if not getattr(self, 'review', False) else []
        self.preclustered = (not getattr(self, 'review', False)
                             and should_precluster(self.records, self.buckets))

    def _bucket_row(self, bucket, *, alias=None):
        return {
            'id': alias or bucket['id'],
            'raw': f"[{bucket['rule_code']}] (x{bucket['count']}) {bucket['template']}",
            'fields': {
                'code': bucket['rule_code'],
                'mode': bucket['mode'],
                'severity': bucket['severity'],
                'hierarchy_prefix': bucket['hierarchy_prefix'],
                'count': bucket['count'],
                'template': bucket['template'],
                'sample_objects': bucket['sample_objects'],
                'sample_records': [
                    {'object': s['object'], 'mode': s['mode'], 'raw_excerpt': s['raw_excerpt']}
                    for s in bucket['sample_records']
                ],
            },
        }

    def model_context(self):
        return self.context

    def instruction(self, context, stage):
        if stage == 'LEAF' and self.preclustered:
            prompt = PRECLUSTER_LEAF_PROMPT
        else:
            prompt = LEAF_PROMPT if stage == 'LEAF' else MERGE_PROMPT
        if self.policy is not None and stage == 'LEAF' and not self.preclustered:
            prompt = prompt.replace('batch.record_aliases가 원본 ID와의 대응입니다. 배치 밖 원본을 배정하지 마세요.',
                                    '제공된 짧은 ID는 이번 배치의 식별자입니다. 제공되지 않은 ID를 배정하지 마세요.')
        prompt, version = source_instruction(context, prompt, VERSION+'.'+stage.lower())
        version += '.rule-code-v1'
        if self.preclustered and stage == 'LEAF':
            version += '.precluster-v1'
        return projection_instruction(self.policy, prompt, version) if self.policy is not None else (prompt, version)

    def citation_context(self, context):
        return context

    def check_citations(self, citations):
        pass

    def packet(self, rows, *, stage, details, original_for_rules=None):
        context = self.advisor._context(self.model_context())
        if self.policy is not None: context = project_context_facts(context, self.policy)
        report = {**context['report'], 'records':rows, 'record_count':len(rows)}
        # SOURCE_PART manifests remain audit metadata on the server; they are
        # not another copy of the original records for the model to classify.
        report.pop('source_parts',None)
        context = {**context,'report':report, **({'ai_input_policy':self.policy} if self.policy is not None else {})}
        if original_for_rules is not None:
            original = original_for_rules
        elif stage == 'LEAF' and not self.preclustered:
            indices = details.get('record_indices')
            original = [self.records[i] for i in indices] if indices is not None else self.records[details['start']:details['stop']]
        else:
            original = rows
        context = rule_context(context, original)
        packet = {'context':context,'cases':[shared_case(c) for c in self.cases],
                  'identity_fields':self.fields,'batch':{'version':getattr(self,'version',VERSION),'stage':stage,
                  'source_record_count':len(self.records),'source_sha256':self.context['source_sha256'],**details}}
        instruction, version = self.instruction(context, stage)
        return packet, instruction, version, context

    def _leaf_items(self, start, stop, record_indices=None):
        if self.preclustered:
            selected = self.buckets[start:stop]
            rows = [self._bucket_row(b, alias=f'p{i}') for i, b in enumerate(selected)]
            return self.packet(rows, stage='LEAF', details={'start': start, 'stop': stop, 'preclustered': True},
                               original_for_rules=rows)
        subset = [self.records[i] for i in record_indices] if record_indices is not None else self.records[start:stop]
        details = {'start': start, 'stop': stop}
        if record_indices is not None:
            details['record_indices'] = list(record_indices)
        if self.policy is not None:
            rows, _ = alias_rows(project_rows(subset, self.policy))
            return self.packet(rows, stage='LEAF', details=details, original_for_rules=subset)
        aliases = {'r'+str(i):r['id'] for i,r in enumerate(subset)}
        rows = [{**r,'id':'r'+str(i)} for i,r in enumerate(subset)]
        return self.packet(rows, stage='LEAF', details={**details, 'record_aliases': aliases}, original_for_rules=subset)

    def leaf(self, start, stop, record_indices=None):
        return self._leaf_items(start, stop, record_indices=record_indices)

    def summary(self, node, *, alias=None):
        code = group_code([self.records[i]['id'] for i in node['members']],
                          {self.records[i]['id']: self.records[i] for i in node['members']}, self.context['report'])
        return {'id': alias or node['id'],'raw':node['label'],'fields':{
            'code':code,
            **({'summary':node['summary']} if 'summary' in node else {}),
            'reason':node['reason'],'record_count':len(node['members']),
            'evidence_indices':node['evidence'], 'reference_groups':node['references'],
            'conditions':node['conditions'], 'membership_sha256':digest(node['members'])}}

    def merge(self, nodes):
        aliases = {f'g{i}': n['id'] for i, n in enumerate(nodes)}
        rows = [self.summary(n, alias=f'g{i}') for i, n in enumerate(nodes)]
        return self.packet(rows, stage='MERGE', details={'group_count': len(nodes), 'node_aliases': aliases},
                           original_for_rules=rows)

    def rules_complete(self, nodes):
        index = {row['id']:row for row in self.records}
        codes = [group_code([self.records[i]['id'] for i in node['members']],index,self.context['report']) for node in nodes]
        return len(codes) == len(set(codes))

    def fits(self, prepared):
        packet, instruction = prepared[:2]
        # Bound the nested JSON string and gateway envelope before dispatch.
        # _call also checks the exact final body, including its actual session ID.
        raw = canonical_json(packet)
        wire_bound = 2*(len(raw)+len(instruction.encode('utf-8')))+4096
        return wire_bound <= self.advisor.settings.max_input_bytes and self.budget.measure_serialized(raw,instruction) <= self.settings.input_limit

    def leaf_plan(self):
        result = []
        try_full = self.budget.tokenizer is None and self.policy is None
        limit = min(self.settings.max_records, max(1, self.settings.output_tokens // 192))
        if self.preclustered:
            pre_limit = min(limit, PRECLUSTER_MAX_BUCKETS_PER_LEAF)
            start = 0
            while start < len(self.buckets):
                code = self.buckets[start]['rule_code']
                end = start + 1
                while end < min(start + pre_limit, len(self.buckets)) and self.buckets[end]['rule_code'] == code:
                    end += 1
                lo, hi, count = 1, end - start, 0
                if try_full:
                    if self.fits(self.leaf(start, start + hi)):
                        count = hi
                    else:
                        try_full = False
                if not count:
                    while lo <= hi:
                        mid = (lo + hi) // 2
                        if self.fits(self.leaf(start, start + mid)):
                            count = mid; lo = mid + 1
                        else:
                            hi = mid - 1
                check(count > 0, 'AI_INPUT_LIMIT', 'A complete pattern bucket and its required context exceed the batch budget')
                member_count = sum(b['count'] for b in self.buckets[start:start + count])
                result.append({
                    'start': start, 'stop': start + count, 'preclustered': True,
                    'member_count': member_count,
                    'records_sha256': digest([b['signature'] for b in self.buckets[start:start + count]]),
                })
                start += count
            check(0 < len(result) <= self.settings.max_calls, 'AI_BATCH_LIMIT')
            return result

        # Group non-review records by rule_code so interleaved GCA reports do not shatter into 1-record leaves.
        if not getattr(self, 'review', False):
            codes_by_idx = [rule_code(rec, self.context['report']) for rec in self.records]
            # Check if already grouped into contiguous runs per rule_code
            seen_codes, prev_code, contiguous = set(), None, True
            for c in codes_by_idx:
                if c != prev_code:
                    if c in seen_codes:
                        contiguous = False
                        break
                    seen_codes.add(c)
                    prev_code = c
            if not contiguous:
                ordered_groups: dict[str, list[int]] = {}
                for idx, c in enumerate(codes_by_idx):
                    ordered_groups.setdefault(c, []).append(idx)
                pos = 0
                for _, idxs in ordered_groups.items():
                    offset = 0
                    while offset < len(idxs):
                        chunk_max = min(limit, len(idxs) - offset)
                        lo, hi, count = 1, chunk_max, 0
                        if try_full:
                            if self.fits(self.leaf(pos, pos + hi, record_indices=idxs[offset:offset + hi])):
                                count = hi
                            else:
                                try_full = False
                        if not count:
                            while lo <= hi:
                                mid = (lo + hi) // 2
                                if self.fits(self.leaf(pos, pos + mid, record_indices=idxs[offset:offset + mid])):
                                    count = mid; lo = mid + 1
                                else:
                                    hi = mid - 1
                        check(count > 0, 'AI_INPUT_LIMIT', 'A complete record and its required context exceed the batch budget')
                        chosen = idxs[offset:offset + count]
                        result.append({
                            'start': pos, 'stop': pos + count,
                            'record_indices': chosen,
                            'records_sha256': digest([self.records[i] for i in chosen]),
                        })
                        offset += count
                        pos += count
                check(0 < len(result) <= self.settings.max_calls, 'AI_BATCH_LIMIT')
                return result

        start = 0
        while start < len(self.records):
            end = min(start + limit, len(self.records))
            if not getattr(self, 'review', False):
                code = rule_code(self.records[start], self.context['report'])
                end = start + 1
                while end < min(start + limit, len(self.records)) and rule_code(self.records[end], self.context['report']) == code:
                    end += 1
            lo, hi, count = 1, end-start, 0
            if try_full:
                if self.fits(self.leaf(start,start+hi)): count=hi
                else: try_full=False
            if not count:
                while lo <= hi:
                    mid = (lo+hi)//2
                    if self.fits(self.leaf(start,start+mid)): count=mid; lo=mid+1
                    else: hi=mid-1
            check(count > 0, 'AI_INPUT_LIMIT','A complete record and its required context exceed the batch budget')
            result.append({'start':start,'stop':start+count,
                           'records_sha256':digest(self.records[start:start+count])})
            start += count
        check(0 < len(result) <= self.settings.max_calls,'AI_BATCH_LIMIT')
        return result

    def merge_plan(self, nodes, round_number=1):
        # Group merge candidates by (rule_code, mode/conditions, shared technical tokens)
        # rather than alphabetical Korean label order alone so equivalent groups meet.
        fields=('label','reason') if round_number%2 else ('reason','label')
        index = {row['id']:row for row in self.records}
        codes = {node['id']:group_code([self.records[i]['id'] for i in node['members']], index, self.context['report']) for node in nodes}
        def sort_key(n):
            cond_key = ",".join(n.get('conditions') or [])
            tech = tuple(extract_technical_tokens(f"{n.get('label','')} {n.get('reason','')}", limit=4))
            if round_number % 2 == 1:
                return (codes[n['id']], cond_key, tech, n[fields[0]].casefold(), n['id'])
            return (codes[n['id']], tech, cond_key, n[fields[0]].casefold(), n['id'])
        ordered = sorted(nodes, key=sort_key)
        groups, current = [], []
        limit = min(self.settings.merge_groups,max(2,self.settings.output_tokens//192))
        shift=min(len(ordered),limit//2) if round_number%2==0 else 0
        if shift:
            buckets = [list(values) for _,values in groupby(ordered,key=lambda n:codes[n['id']])]
            ordered = [node for bucket in buckets for node in bucket[shift%len(bucket):]+bucket[:shift%len(bucket)]]
        for node in ordered:
            candidate = current+[node]
            if current and (codes[current[0]['id']] != codes[node['id']] or len(candidate)>limit or not self.fits(self.merge(candidate))):
                groups.append([n['id'] for n in current]); current=[]
            check(self.fits(self.merge([node])), 'AI_INPUT_LIMIT','Complete intermediate group exceeds the reduction budget')
            current.append(node)
        if current: groups.append([n['id'] for n in current])
        check(any(len(g)>1 for g in groups) or len(set(codes.values()))==len(nodes),'AI_INPUT_LIMIT','No pair of groups fits the reduction budget')
        return groups

    def can_split(self, descriptor):
        return leaf_item_count(descriptor) >= 2

    def split_descriptor(self, descriptor):
        """Bisect a repeatedly failing LEAF descriptor into two exact, disjoint child descriptors."""
        check(self.can_split(descriptor), 'AI_BATCH_CORRUPT')
        if descriptor.get('preclustered'):
            start, stop = descriptor['start'], descriptor['stop']
            check(digest([b['signature'] for b in self.buckets[start:stop]]) == descriptor['records_sha256'], 'AI_INPUT_STALE')
            mid = start + (stop - start) // 2
            left_b, right_b = self.buckets[start:mid], self.buckets[mid:stop]
            left = {
                'kind': 'LEAF', 'start': start, 'stop': mid, 'preclustered': True,
                'member_count': sum(b['count'] for b in left_b),
                'records_sha256': digest([b['signature'] for b in left_b]),
            }
            right = {
                'kind': 'LEAF', 'start': mid, 'stop': stop, 'preclustered': True,
                'member_count': sum(b['count'] for b in right_b),
                'records_sha256': digest([b['signature'] for b in right_b]),
            }
        elif 'record_indices' in descriptor:
            idxs = descriptor['record_indices']
            check(digest([self.records[i] for i in idxs]) == descriptor['records_sha256'], 'AI_INPUT_STALE')
            mid_n = len(idxs) // 2
            start = descriptor['start']
            l_idx, r_idx = list(idxs[:mid_n]), list(idxs[mid_n:])
            left = {
                'kind': 'LEAF', 'start': start, 'stop': start + len(l_idx),
                'record_indices': l_idx, 'records_sha256': digest([self.records[i] for i in l_idx]),
            }
            right = {
                'kind': 'LEAF', 'start': start + len(l_idx), 'stop': descriptor['stop'],
                'record_indices': r_idx, 'records_sha256': digest([self.records[i] for i in r_idx]),
            }
        else:
            start, stop = descriptor['start'], descriptor['stop']
            check(digest(self.records[start:stop]) == descriptor['records_sha256'], 'AI_INPUT_STALE')
            mid = start + (stop - start) // 2
            left = {'kind': 'LEAF', 'start': start, 'stop': mid, 'records_sha256': digest(self.records[start:mid])}
            right = {'kind': 'LEAF', 'start': mid, 'stop': stop, 'records_sha256': digest(self.records[mid:stop])}
        check(valid_split_children(descriptor, left, right), 'AI_BATCH_CORRUPT')
        return left, right

    def _with_retry_feedback(self, prepared, retry_feedback):
        if not retry_feedback:
            return prepared
        packet, instruction, version, context = prepared
        expected_ids = [row['id'] for row in context.get('report', {}).get('records', []) if isinstance(row, dict) and isinstance(row.get('id'), str)]
        note = format_retry_feedback(retry_feedback, expected_ids)
        if not note:
            return prepared
        candidate = (packet, instruction + '\n' + note, version, context)
        return candidate if self.fits(candidate) else prepared

    def prepare(self, descriptor, nodes=None, *, retry_feedback=None):
        if descriptor['kind'] == 'LEAF':
            prepared = self.leaf(descriptor['start'], descriptor['stop'], record_indices=descriptor.get('record_indices'))
        else:
            prepared = self.merge(nodes)
        prepared = self._with_retry_feedback(prepared, retry_feedback)
        request = self.advisor._request(prepared[0], prepared[1], budget=self.budget)
        return prepared, request

    def execute(self, descriptor, *, nodes=None, prepared_call=None):
        leaf = descriptor['kind'] == 'LEAF'
        prepared, request = self.prepare(descriptor, nodes) if prepared_call is None else prepared_call
        packet, instruction, version, context = prepared
        check(self.fits(prepared), 'AI_INPUT_LIMIT')
        if leaf:
            if descriptor.get('preclustered'):
                check(digest([b['signature'] for b in self.buckets[descriptor['start']:descriptor['stop']]]) == descriptor['records_sha256'], 'AI_INPUT_STALE')
            elif 'record_indices' in descriptor:
                check(digest([self.records[i] for i in descriptor['record_indices']]) == descriptor['records_sha256'], 'AI_INPUT_STALE')
            else:
                check(digest(self.records[descriptor['start']:descriptor['stop']]) == descriptor['records_sha256'], 'AI_INPUT_STALE')
        else:
            check([n['id'] for n in nodes] == descriptor['nodes'], 'AI_BATCH_CORRUPT')
        attempt = {'model_called': False}
        try:
            value, metadata = self.advisor._call(packet, instruction, version, attempt, budget=self.budget, prepared_request=request)
            citation_context = self.citation_context(context)
            value, citations = split_reply(value, citation_context)
            self.check_citations(citations)
            selected_buckets = self.buckets[descriptor['start']:descriptor['stop']] if leaf and descriptor.get('preclustered') else []
            real_to_alias = None
            if not leaf:
                node_aliases = packet['batch'].get('node_aliases') or {}
                real_to_alias = {real: alias for alias, real in node_aliases.items()}
            elif descriptor.get('preclustered'):
                real_to_alias = {b['id']: f'p{i}' for i, b in enumerate(selected_buckets)}
            elif self.policy is None:
                record_aliases = packet['batch'].get('record_aliases') or {}
                real_to_alias = {real: alias for alias, real in record_aliases.items()}
            value, citations = normalize_clustering_reply(
                value, context['report']['records'], real_to_alias=real_to_alias, citations=citations
            )
            advice = validate_clustering_advice(value, context, self.cases, require_rationales=True)
            if leaf and self.policy is not None and not descriptor.get('preclustered'):
                original = ([self.records[i] for i in descriptor['record_indices']] if 'record_indices' in descriptor
                            else self.records[descriptor['start']:descriptor['stop']])
                _, aliases = alias_rows(project_rows(original, self.policy))
                source_context = {**context, 'report': {**context['report'], 'records': original, 'record_count': len(original)}}
                validate_clustering_advice(restore_clustering(advice, aliases), source_context, self.cases, require_rationales=True)
            metadata = model_metadata(metadata, citations, advice, citation_context)
            rationales = {r['group_id']: r for r in advice['group_rationales']}
            cites = {c['target_id']: c for c in citations or []}
            node_aliases = packet['batch'].get('node_aliases') or {}
            by_id = {n['id']: n for n in nodes or []}
            by_alias = {alias: by_id[real] for alias, real in node_aliases.items() if real in by_id}
            by_lookup = {**by_id, **by_alias}
            rec_indices = descriptor.get('record_indices')
            subset = ([self.records[i] for i in rec_indices] if rec_indices is not None
                      else self.records[descriptor['start']:descriptor['stop']]) if leaf and not descriptor.get('preclustered') else None
            visible_rows = project_rows(subset, self.policy) if subset is not None and self.policy is not None else None
            bucket_by_id = {f'p{i}': b for i, b in enumerate(selected_buckets)} if selected_buckets else {}
            results = []
            for group in advice['groups']:
                rationale = rationales[group['id']]
                if leaf and descriptor.get('preclustered'):
                    members = sorted(i for bk in group['record_ids'] for i in bucket_by_id[bk]['member_indices'])
                    selected = list(dict.fromkeys(
                        s['index'] for bk in rationale['evidence_ids'] for s in bucket_by_id[bk]['sample_records']
                    ))[:20]
                    if not selected:
                        selected = members[:20]
                    conditions = sorted({m for bk in group['record_ids'] for m in bucket_by_id[bk]['modes']})
                elif leaf:
                    def index(key):
                        pos = int(key[1:])
                        return rec_indices[pos] if rec_indices is not None else descriptor['start'] + pos
                    members = sorted(index(k) for k in group['record_ids'])
                    selected = [index(k) for k in rationale['evidence_ids']]
                    if visible_rows is not None:
                        pos_by_idx = {(rec_indices[p] if rec_indices is not None else descriptor['start'] + p): p for p in range(len(visible_rows))}
                        conditions = sorted({str(visible_rows[pos_by_idx[i]]['fields']['mode']) for i in members
                                             if 'mode' in visible_rows[pos_by_idx[i]]['fields']})
                    else:
                        conditions = sorted({str(self.records[i]['fields'].get('mode','')) for i in members})
                else:
                    members = sorted(i for key in group['record_ids'] for i in by_lookup[key]['members'])
                    selected = list(dict.fromkeys(i for key in rationale['evidence_ids'] for i in by_lookup[key]['evidence']))[:20]
                    conditions = sorted({v for key in group['record_ids'] for v in by_lookup[key]['conditions']})
                check(len(members)==len(set(members)), 'INVALID_PARTITION')
                key = 'bg-'+digest([self.context['source_sha256'],members])[:48]
                cite = cites.get(group['id'])
                results.append({'id':key,'label':group['label'],'members':members,'reason':rationale['reason'],
                    **({'summary':rationale['summary'].strip()} if 'summary' in rationale else {}),
                    'evidence':selected,'references':rationale['reference_groups'],'conditions':conditions,
                    'citation':{**cite,'target_id':key} if cite else None})
            return {'nodes':results,'metadata':metadata,'reason':advice['reason']}
        except ReviewError as error:
            annotate(error,attempt)
            raise

    def advice(self, nodes):
        groups, rationales, citations, refs = [], [], [], set()
        for node in nodes:
            check(all(type(i)is int and 0<=i<len(self.records) for i in node['members']),'AI_BATCH_CORRUPT')
            groups.append({'id':node['id'],'label':node['label'],'record_ids':[self.records[i]['id'] for i in node['members']]})
            rationales.append({'group_id':node['id'],'reason':node['reason'],
                **({'summary':node['summary']} if 'summary' in node else {}),
                'evidence_ids':[self.records[i]['id'] for i in node['evidence']], 'reference_groups':node['references']})
            refs.update(r['case_id'] for r in node['references'])
            if node['citation']: citations.append(node['citation'])
        value = {'groups':groups,'group_rationales':rationales,'reference_ids':sorted(refs),
                 'reason':'전체 로그의 배치별 AI 분류와 중간 그룹의 의미 비교를 통합한 제안입니다. 사람이 구성·조건·예외를 검토해 확정해야 합니다.'}
        value = validate_clustering_advice(value,self.context,self.cases,require_rationales=True)
        return value,citations
