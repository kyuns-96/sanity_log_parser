"""Paged sequential review and resumable, non-model classification on WS_CLUSTER.

The mutable head owns a task; only a fully validated partition becomes an
immutable classification event. No company SDK or cross-bridge transport runs
here. Corporate mode remains explicitly unavailable.
"""
from collections import OrderedDict
import threading

from common.sanity_clustering import check
from common.sanity_ai_knowledge import shared_case_views
from common.sanity_common import ReviewError, digest
from common.sanity_db import json_value, lock_key, uuid_value
import common.sanity_workspace_rationale as rationale
from oa.sanity_ai_cases import CaseRetriever
from oa.sanity_workspace_core import record_id, utcnow
from oa.sanity_workspace_clustering import (
    ConfirmedPartitionAdvisor, WorkspaceClusteringStore, ai_job_active, apply_operation,
    evidence, identity_fields_valid, partition, reference_rationales, validate_clustering_advice,
)
from oa.sanity_workspace_sources import hydrate, hydrate_readonly, records_by_ids, records_page as source_records_page

ACTIVE = ("PENDING", "RUNNING", "FAILED", "STALE")
# Group anatomy is deterministic for (report source, classification event, group): reviewers revisit
# and pre-fetch groups, so keep recent results instead of re-reading the whole source per click.
# Bounded per process (~20 KB per entry without SDC snippets); access is still checked per request.
_ANATOMY_CACHE: "OrderedDict[tuple, dict]" = OrderedDict()
_ANATOMY_LOCK = threading.Lock()
_ANATOMY_MAX = 512
# Deterministic partition validation and per-group summary metadata for immutable (source_sha256, event_id).
_VERIFIED_PARTITIONS: "OrderedDict[tuple, bool]" = OrderedDict()
_VERIFIED_PARTITIONS_LOCK = threading.Lock()
_VERIFIED_PARTITIONS_MAX = 256
_GROUP_META_CACHE: "OrderedDict[tuple, dict]" = OrderedDict()
_GROUP_META_LOCK = threading.Lock()
_GROUP_META_MAX = 256
# Bounded cache of display-truncated, facet-tagged records for local-first reports (<= 50k records).
_LOCAL_PACK_CACHE: "OrderedDict[tuple, tuple[list[dict], int]]" = OrderedDict()
_LOCAL_PACK_LOCK = threading.Lock()
_LOCAL_PACK_MAX = 8
LOCAL_PACK_MAX_RECORDS = 50_000
LOCAL_PACK_MAX_BYTES = 64 * 1024 * 1024
LOCAL_PACK_MAX_EST_JSON_BYTES = 26 * 1024 * 1024
LOCAL_PACK_MAX_GROUPS = 300
CHUNK_SIZE = 500


def event_brief(event):
    if not event:
        return None
    return shared_case_views({**{key: value for key, value in event.items() if key not in ("groups", "command", "task", "rationales")},
            "rationale_counts": rationale.counts(event),
            "group_count": len(event["groups"]), "record_count": sum(len(group["record_ids"]) for group in event["groups"])})


def task_brief(task):
    return {key: value for key, value in task.items() if key not in ("groups", "command")}


def compact_review(value):
    """Keep audit facts; member IDs are retrieved through a revision-pinned page."""
    if isinstance(value, list):
        return [compact_review(item) for item in value]
    if not isinstance(value, dict):
        return value
    result = {key: compact_review(item) for key, item in value.items() if key != "command"}
    if "group_snapshot" in result:
        snapshot = result["group_snapshot"]
        if "record_ids" in snapshot:
            snapshot["record_count"] = len(snapshot.pop("record_ids"))
        else:
            snapshot.setdefault("record_count", 0)
    return result


def tool_status(records):
    values = {record["check_status"] for record in records}
    return "FAIL" if "FAIL" in values else "PASS" if values == {"PASS"} else "UNKNOWN"





SEVERITY_RANK = {"FATAL": 0, "ERROR": 1, "WARNING": 2, "INFO": 3}


def _severity_summary(rows):
    """Worst severity of the group (FATAL > ERROR > WARNING > INFO) and per-severity log counts."""
    counts = {}
    for row in rows:
        value = str((row.get("fields") or {}).get("severity") or "").strip().upper()
        value = {"ERR": "ERROR", "WARN": "WARNING"}.get(value, value)
        counts[value] = counts.get(value, 0) + 1
    known = sorted((key for key in counts if key in SEVERITY_RANK), key=SEVERITY_RANK.get)
    return {"severity": known[0] if known else "", "severity_counts": {key or "UNKNOWN": value for key, value in counts.items()}}

def _target_summary(patterns):
    """Group title = the largest target glob; other globs are counted, not merged into *."""
    shown = [row for row in patterns if row["pattern"]]
    more = sum(row.get("more", 0) for row in patterns)
    return {"target_pattern": shown[0]["pattern"] if shown else "",
            "target_variants": len(shown) - 1 + more if shown else 0,
            "target_patterns": shown}

class WorkspacePipelineStore(WorkspaceClusteringStore):
    def view_cases(self, context, event):
        """Validate displayed dependencies without reranking every source log.

        AI execution and human writes still use the complete catalog. A paged
        read only needs the pinned examples used by the displayed explanation.
        Keep the synthetic reference engine's existing catalog behavior.
        """
        if not self.ai_case_policy:
            return self.catalog(context)
        if not event or not event.get("references"):
            return []
        return CaseRetriever(self.db, self.ws).resolve_references(
            context, event["references"], stage="CLUSTER", require_evidence=False)["cases"]

    def judgments(self, report_id):
        rows = self.db.execute("SELECT e.payload->>'group_id' AS id,e.payload->>'conclusion' AS conclusion,"
            "(e.payload->>'revision')::int AS revision,e.payload->>'cluster_event_id' AS cluster_id,"
            "e.payload->'group_snapshot'->>'label' AS label,"
            "e.payload->'group_snapshot'->'record_ids' AS record_ids FROM {oa} h JOIN {oa} e "
            "ON e.record_id=h.workspace_pipeline_event_ref WHERE h.record_type='WS_GROUP_REVIEW' "
            "AND h.workspace_pipeline_report_ref=%s", (record_id("WS_REPORT", report_id),)).fetchall()
        result = {}
        for row in rows:
            saved_ids = row.get("record_ids")
            row["members_digest"] = digest(sorted(saved_ids)) if isinstance(saved_ids, list) and saved_ids else None
            result[row["id"]] = row
        return result

    @staticmethod
    def _decision_matches_group(decision, event, group):
        if decision["cluster_id"] == event["id"]:
            return True
        saved_digest = decision.get("members_digest")
        return bool(saved_digest and saved_digest == digest(sorted(group["record_ids"])))

    def summary(self, context, current, decisions, case_ids=None):
        valid = bool(current and current["confirmed"] and rationale.complete(current)
                     and context["ready"] and not self.stale(current, context))
        counts = {"PASS": 0, "FAIL": 0, "DEFER": 0, "PENDING": 0, "STALE": 0}
        for group in current["groups"] if current else []:
            decision = decisions.get(group["id"])
            state = ("STALE" if decision and (not valid or not self._decision_matches_group(decision, current, group))
                     else decision["conclusion"] if decision else "PENDING")
            counts[state] += 1
        total = sum(counts.values())
        reviewed = counts["PASS"] + counts["FAIL"]
        return {"confirmed": valid, "total": total, "reviewed": reviewed, "pending": total-reviewed,
                "rationale_counts": rationale.counts(current, case_ids),
                "counts": counts, "complete": bool(valid and total > 0 and reviewed == total)}

    def view_paged(self, user_id, block_id, version_id, report_id):
        context = self.reviews.context(user_id, block_id, version_id, report_id, hydrate_source=False)
        current, revision = self.current(report_id)
        if current:
            check(current["source_sha256"] == context["source_sha256"], "STATE_CORRUPT")
            part_key = (report_id, context["source_sha256"], current["id"])
            with _VERIFIED_PARTITIONS_LOCK:
                verified = part_key in _VERIFIED_PARTITIONS
                if verified:
                    _VERIFIED_PARTITIONS.move_to_end(part_key)
            if not verified:
                if context['report'].get('source_storage') == 'PARTS_V2':
                    records = evidence({**context, "report": hydrate_readonly(self.db, context['report'])})
                else:
                    records = evidence(context)
                partition(current["groups"], records)
                with _VERIFIED_PARTITIONS_LOCK:
                    _VERIFIED_PARTITIONS[part_key] = True
                    _VERIFIED_PARTITIONS.move_to_end(part_key)
                    while len(_VERIFIED_PARTITIONS) > _VERIFIED_PARTITIONS_MAX:
                        _VERIFIED_PARTITIONS.popitem(last=False)
        elif context['report'].get('source_storage') != 'PARTS_V2':
            evidence(context)
        cases = self.view_cases(context, current)
        head = self.reviews.row("WS_CLUSTER", report_id)
        task = head["state"].get("task") if head else None
        decisions = self.judgments(report_id)
        report = context["report"]
        case_ids = {case["id"] for case in cases}
        brief = event_brief(current)
        if brief:
            brief["rationale_counts"] = rationale.counts(current, case_ids)
        return shared_case_views({"report": {key: value for key, value in report.items() if key not in ("records", "raw_report")},
                "version": context["version"], "source_sha256": context["source_sha256"],
                "raw_line_count": report.get('raw_line_count',len((report.get("raw_report") or "").splitlines())),
                "current": brief, "revision": revision, "ready": context["ready"],
                "can_edit": context["can_review"], "stale": bool(current and self.stale(current, context)),
                "task": task_brief(task) if task else None, "summary": self.summary(context, current, decisions, case_ids),
                "case_count": len(cases), "reusable_count": sum(case["reusable"] for case in cases),
                "case_count_scope": "REFERENCED" if self.ai_case_policy else "CANDIDATES",
                "corporate_ai_connected": False, "record_count": report['record_count'],
                "removed_count": len(set(decisions) - {group["id"] for group in current["groups"]}) if current else 0})

    def selected_event(self, context, expected_revision, event_id=None):
        if event_id:
            row = self.reviews.row("WS_CLUSTER_EVENT", str(uuid_value(event_id)))
            check(row and row["payload"]["report_id"] == context["report"]["id"], "NOT_FOUND")
            event = rationale.unpack(row["payload"])
        else:
            event, revision = self.current(context["report"]["id"])
            check(revision == expected_revision, "REVISION_CONFLICT")
        if event:
            check(event["source_sha256"] == context["source_sha256"], "STATE_CORRUPT")
        return event

    def _group_metadata_map(self, context, event):
        if not event or not event.get("groups"):
            return {}
        report = context["report"]
        cache_key = (report["id"], context["source_sha256"], event["id"])
        with _GROUP_META_LOCK:
            cached = _GROUP_META_CACHE.get(cache_key)
            if cached is not None:
                _GROUP_META_CACHE.move_to_end(cache_key)
                return cached
        if report.get("source_storage") == "PARTS_V2":
            hydrated = hydrate_readonly(self.db, report)
            record_list = evidence({**context, "report": hydrated})
        else:
            record_list = evidence(context)
        records = {record["id"]: record for record in record_list}
        from common.sanity_precluster import hierarchy_prefix as _hier_prefix, _extract_object, target_patterns
        meta = {}
        report_rule = report.get("rule") or ""
        for group in event["groups"]:
            rids = group["record_ids"]
            first = records[rids[0]]
            fields = first.get("fields") or {}
            group_rows = [records[key] for key in rids]
            rc = str(fields.get("code") or fields.get("rule") or fields.get("check_point") or report_rule).strip()
            hpref = _hier_prefix(_extract_object(first))
            meta[group["id"]] = {
                "rule_code": rc,
                "hierarchy_prefix": hpref,
                "check_status": tool_status(group_rows),
                "target": _target_summary(target_patterns(group_rows)),
                "severity": _severity_summary(group_rows),
                "example": {key: fields[key] for key in ("code", "object", "mode", "severity") if key in fields},
                "first_fields_cf": str(fields).casefold(),
            }
        with _GROUP_META_LOCK:
            _GROUP_META_CACHE[cache_key] = meta
            _GROUP_META_CACHE.move_to_end(cache_key)
            while len(_GROUP_META_CACHE) > _GROUP_META_MAX:
                _GROUP_META_CACHE.popitem(last=False)
        return meta

    def groups_page(self, user_id, block_id, version_id, report_id, *, expected_revision, offset=0, limit=25,
                    search="", status="", event_id=None, rationale_status="", sort="", include_cluster_evidence=False):
        context = self.reviews.context(user_id, block_id, version_id, report_id, hydrate_source=False)
        event = self.selected_event(context, expected_revision, event_id)
        decisions = self.judgments(report_id)
        proposal_rows = self.db.execute(
            "SELECT DISTINCT ON (payload->>'group_id') "
            "payload->>'group_id' AS group_id, payload->>'conclusion' AS conclusion, "
            "left(COALESCE(payload->>'reason',''), 180) AS reason, "
            "payload->>'advisor' AS advisor, payload->>'cluster_event_id' AS cluster_event_id "
            "FROM {oa} WHERE record_type='WS_GROUP_REVIEW_PROPOSAL' "
            "AND workspace_pipeline_report_ref=%s "
            "ORDER BY payload->>'group_id', created_at DESC, workspace_key",
            (record_id("WS_REPORT", report_id),),
        ).fetchall() if event else []
        proposals = {r["group_id"]: r for r in proposal_rows if r["group_id"]}
        is_stale = bool(event and self.stale(event, context))
        valid = bool(event and event["confirmed"] and rationale.complete(event) and not event_id and not is_stale)
        case_ids = {case["id"] for case in self.view_cases(context, event)}
        meta_by_gid = self._group_metadata_map(context, event)
        items, needle = [], search.casefold()
        for ordinal, group in enumerate(event["groups"] if event else [], 1):
            group_rationale = rationale.brief(event, group, case_ids)
            if rationale_status and (group_rationale["status"] == "CONFIRMED" if rationale_status == "UNRESOLVED"
                                     else group_rationale["status"] != rationale_status):
                continue
            decision = decisions.get(group["id"])
            state = ("STALE" if decision and (not valid or not self._decision_matches_group(decision, event, group))
                     else decision["conclusion"] if decision else "PENDING")
            gmeta = meta_by_gid[group["id"]]
            if status and (state not in ("PENDING", "STALE", "DEFER") if status == "UNREVIEWED" else state != status):
                continue
            if needle and not (needle in (group["id"]+" "+group["label"]).casefold()
                               or needle in gmeta["first_fields_cf"]
                               or any(needle in key.casefold() for key in group["record_ids"])):
                continue
            prop = proposals.get(group["id"])
            prop_summary = (
                {
                    "conclusion": prop["conclusion"],
                    "reason": prop["reason"],
                    "advisor": prop["advisor"],
                    "stale": bool(event and prop["cluster_event_id"] and prop["cluster_event_id"] != event["id"]),
                }
                if prop else None
            )
            items.append({
                "id": group["id"], "ordinal": ordinal, "label": group["label"], "record_count": len(group["record_ids"]),
                "check_status": gmeta["check_status"],
                "status": state, "revision": decision["revision"] if decision else 0,
                "rationale": group_rationale,
                "rule_code": gmeta["rule_code"],
                "hierarchy_prefix": gmeta["hierarchy_prefix"],
                **gmeta["target"],
                **gmeta["severity"],
                "proposal": prop_summary,
                "example": gmeta["example"],
            })
        if sort == "COUNT":
            # Review queue: largest groups first; the ordinal keeps the original position.
            items.sort(key=lambda item: (-item["record_count"], item["ordinal"]))
        page_items = items[offset:offset+limit]
        if include_cluster_evidence and event and not event_id and page_items:
            from oa.sanity_ai_evidence_choices import EvidenceChoices
            head = self.reviews.row("WS_CLUSTER", report_id)
            ev_views = EvidenceChoices(self.db, self.ws).cluster_views_for_report(
                context, event, report_id, [item["id"] for item in page_items], head=head, is_stale=is_stale,
            )
            for item in page_items:
                if item["id"] in ev_views:
                    item["evidence_choice"] = ev_views[item["id"]]
        return {"items": page_items, "total": len(items), "offset": offset, "limit": limit,
                "cluster_revision": event["revision"] if event else 0, "event_id": event["id"] if event else None}

    def _diff_member_filter(self, user_id, block_id, version_id, report_id, diff_status, baseline_report_id):
        if not diff_status:
            return None, {}
        from oa.sanity_workspace_diff import compute_diff
        diff = compute_diff(
            self.ws, user_id, block_id, version_id, report_id,
            baseline_report_id=baseline_report_id, include_record_map=True,
        )
        rmap = diff.get("record_status") or {}
        if not diff.get("available"):
            return (None if diff_status == "NEW" else set()), rmap
        allowed = {rid for rid, info in rmap.items() if info.get("status") == diff_status}
        return allowed, rmap

    def records_page(self, user_id, block_id, version_id, report_id, *, expected_revision, offset=0, limit=50,
                     search="", group_id=None, event_id=None, code="", mode="", severity="", check_status="",
                     diff_status="", baseline_report_id=None, hierarchy_prefix="", pattern_key=""):
        context = self.reviews.context(user_id, block_id, version_id, report_id, hydrate_source=False)
        header = context['report']
        diff_ids, diff_map = self._diff_member_filter(
            user_id, block_id, version_id, report_id, diff_status, baseline_report_id
        )
        if hierarchy_prefix.strip() or pattern_key.strip():
            # Composition-proof drill-down: the same matcher the facet split uses, so the
            # listed logs are exactly the ones a split would move.
            facet_ids = set(self.matching_record_ids(
                user_id, block_id, version_id, report_id, expected_revision=expected_revision,
                source_group_id=None if event_id else group_id,
                hierarchy_prefix=hierarchy_prefix, pattern_key=pattern_key,
            ))
            diff_ids = (diff_ids & facet_ids) if diff_ids is not None else facet_ids
        if header.get('source_storage') == 'PARTS_V2':
            event = self.selected_event(context,expected_revision,event_id)
            group = next((g for g in event['groups'] if g['id']==group_id),None) if event and group_id else None
            check(not group_id or group is not None,'NOT_FOUND')
            ids = set(group['record_ids']) if group else None
            if diff_ids is not None:
                ids = (ids & diff_ids) if ids is not None else diff_ids
            result = source_records_page(
                self.db, header, offset=offset, limit=limit, search=search, member_ids=ids,
                code=code, mode=mode, severity=severity, check_status=check_status,
            )
            counts = result.pop('counts')
            if group and (search or code or mode or severity or check_status or diff_status or hierarchy_prefix or pattern_key):
                counts = source_records_page(self.db,header,offset=0,limit=1,member_ids=set(group['record_ids']))['counts']
            status = 'FAIL' if counts['FAIL'] else 'UNKNOWN' if counts['UNKNOWN'] else 'PASS'
            if diff_map:
                for item in result['items']:
                    info = diff_map.get(item['id'])
                    if info:
                        item['diff'] = info
            return {**result,'group':{'id':group['id'],'label':group['label'],'record_count':len(group['record_ids']),
                       'check_status':status} if group else None,'cluster_revision':event['revision'] if event else 0}
        original = evidence(context)
        event = self.selected_event(context, expected_revision, event_id)
        group = next((group for group in event["groups"] if group["id"] == group_id), None) if event and group_id else None
        check(not group_id or group is not None, "NOT_FOUND")
        ids = set(group["record_ids"]) if group else None
        if diff_ids is not None:
            ids = (ids & diff_ids) if ids is not None else diff_ids
        needle = search.casefold()
        code_f, mode_f, sev_f, status_f = code.casefold(), mode.casefold(), severity.upper(), check_status.upper()
        records = []
        for record in original:
            if ids is not None and record["id"] not in ids:
                continue
            fields = record.get("fields") or {}
            if code_f and str(fields.get("code") or fields.get("check_point") or "").casefold() != code_f:
                continue
            if mode_f and str(fields.get("mode") or fields.get("scenario") or "").casefold() != mode_f:
                continue
            if sev_f and str(fields.get("severity") or "").upper() != sev_f:
                continue
            if status_f and str(record.get("check_status") or "").upper() != status_f:
                continue
            if needle and needle not in (record["id"]+" "+record.get("raw", "")+" "+str(fields)).casefold():
                continue
            records.append(record)
        page = []
        for record in records[offset:offset+limit]:
            entry = {**record, "raw": record.get("raw", "")[:4096],
                     "raw_display_truncated": len(record.get("raw", "")) > 4096}
            if diff_map and record["id"] in diff_map:
                entry["diff"] = diff_map[record["id"]]
            page.append(entry)
        group_member_ids = set(group["record_ids"]) if group else None
        return {"items": page, "total": len(records), "offset": offset, "limit": limit,
                "group": {"id": group["id"], "label": group["label"], "record_count": len(group["record_ids"]),
                    "check_status": tool_status([record for record in original if record["id"] in group_member_ids])} if group else None,
                "cluster_revision": event["revision"] if event else 0}

    def matching_record_ids(self, user_id, block_id, version_id, report_id, *, expected_revision,
                            source_group_id=None, search="", code="", mode="", severity="", check_status="",
                            diff_status="", baseline_report_id=None, hierarchy_prefix="", pattern_key=""):
        context = self.context(user_id, block_id, version_id, report_id)
        event = self.selected_event(context, expected_revision)
        check(event is not None, "CLUSTER_NOT_READY")
        ids = None
        if source_group_id:
            grp = next((g for g in event["groups"] if g["id"] == source_group_id), None)
            check(grp is not None, "NOT_FOUND")
            ids = set(grp["record_ids"])
        diff_ids, _ = self._diff_member_filter(
            user_id, block_id, version_id, report_id, diff_status, baseline_report_id
        )
        if diff_ids is not None:
            ids = (ids & diff_ids) if ids is not None else diff_ids
        needle = search.casefold()
        code_f, mode_f, sev_f, status_f = code.casefold(), mode.casefold(), severity.upper(), check_status.upper()
        hier_f = hierarchy_prefix.strip()
        pat_f = pattern_key.strip()
        if hier_f or pat_f:
            from common.sanity_precluster import (
                _extract_object, hierarchy_prefix as _hier_prefix, record_pattern_signature,
            )
        report_obj = context["report"]
        matched = []
        for record in evidence(context):
            if ids is not None and record["id"] not in ids:
                continue
            fields = record.get("fields") or {}
            if code_f and str(fields.get("code") or fields.get("rule") or fields.get("check_point") or "").casefold() != code_f:
                continue
            if mode_f and str(fields.get("mode") or fields.get("scenario") or fields.get("corner") or fields.get("power_domain") or fields.get("domain") or fields.get("layer") or "").casefold() != mode_f:
                continue
            if sev_f and str(fields.get("severity") or "").upper() != sev_f:
                continue
            if status_f and str(record.get("check_status") or "").upper() != status_f:
                continue
            if hier_f:
                actual_hier = _hier_prefix(_extract_object(record)) or "(root)"
                if actual_hier != hier_f:
                    continue
            if pat_f and record_pattern_signature(record, report_obj) != pat_f:
                continue
            if needle and needle not in (record["id"] + " " + record.get("raw", "") + " " + str(fields)).casefold():
                continue
            matched.append(record["id"])
        return matched

    def _group_anatomy_for_event(self, light, event, group, *, snippets=True, preloaded_records=None):
        from common.sanity_group_anatomy import analyze_group_anatomy
        from oa.sanity_preserved_text import stream_preserved_evidence

        report_id = light["report"]["id"]
        group_id = group["id"]
        key = None
        if light["report"].get("source_storage") == "PARTS_V2":
            key = (report_id, light["source_sha256"], event["id"], group_id, bool(snippets))
            with _ANATOMY_LOCK:
                cached = _ANATOMY_CACHE.get(key)
                if cached is not None:
                    _ANATOMY_CACHE.move_to_end(key)
                    return cached

        if preloaded_records is not None:
            group_records = preloaded_records
        else:
            member_ids = set(group["record_ids"])
            if light["report"].get("source_storage") == "PARTS_V2":
                group_records = records_by_ids(self.db, light["report"], member_ids)
            else:
                group_records = [r for r in evidence(light) if r["id"] in member_ids]

        def _safe_stream(gen):
            try:
                yield from gen
            except Exception:
                return

        preserved_evidence = []
        try:
            preserved_evidence = [] if not snippets else [
                {"source_id": item["source_id"], "segments": _safe_stream(item["segments"])}
                for item in stream_preserved_evidence(self.db, light["report"])
            ]
        except Exception:
            preserved_evidence = []
        anatomy = analyze_group_anatomy(
            group_records, light["report"], preserved_evidence=preserved_evidence,
        )
        result = {
            "group_id": group_id,
            "label": group["label"],
            "cluster_revision": event["revision"],
            **anatomy,
            "snippets_included": bool(snippets),
        }
        if key is not None and key[2] == event["id"]:
            with _ANATOMY_LOCK:
                _ANATOMY_CACHE[key] = result
                _ANATOMY_CACHE.move_to_end(key)
                while len(_ANATOMY_CACHE) > _ANATOMY_MAX:
                    _ANATOMY_CACHE.popitem(last=False)
        return result

    def group_anatomy(self, user_id, block_id, version_id, report_id, group_id, *, expected_revision, event_id=None,
                      snippets=True):
        """Return deterministic homogeneity, facets, outlier samples, and (optionally) matched SDC snippets.

        ``snippets=False`` skips the full preserved-source scan; the workbench asks for snippets only
        when their tab is opened.
        """
        # Cheap header-only context: authorization, revision and source identity without hydrating logs.
        light = self.reviews.context(user_id, block_id, version_id, report_id, hydrate_source=False)
        event = self.selected_event(light, expected_revision, event_id)
        group = next((g for g in event["groups"] if g["id"] == group_id), None) if event else None
        check(group is not None, "NOT_FOUND")
        return self._group_anatomy_for_event(light, event, group, snippets=snippets)

    def history_page(self, user_id, block_id, version_id, report_id, *, offset=0, limit=25, removed=False):
        self.reviews.context(user_id, block_id, version_id, report_id, hydrate_source=False)
        if removed:
            current, _ = self.current(report_id)
            ids = {group["id"] for group in current["groups"]} if current else set()
            items = [{"id": key, "label": value["label"], "conclusion": value["conclusion"]}
                     for key, value in self.judgments(report_id).items() if key not in ids]
            return {"items": items[offset:offset+limit], "total": len(items), "offset": offset, "limit": limit}
        count = self.db.execute("SELECT count(*) AS n FROM {oa} WHERE record_type='WS_CLUSTER_EVENT' "
            "AND workspace_pipeline_report_ref=%s", (record_id("WS_REPORT", report_id),)).fetchone()["n"]
        rows = self.db.execute("SELECT payload-'groups'-'command'-'task'-'rationales'-'rationale_chunks'"
            "-'groups_encoding'-'group_members_packed'-'group_members_bytes' AS event,"
            "jsonb_array_length(payload->'groups') AS group_count FROM {oa} WHERE record_type='WS_CLUSTER_EVENT' "
            "AND workspace_pipeline_report_ref=%s ORDER BY created_at DESC,workspace_key LIMIT %s OFFSET %s",
            (record_id("WS_REPORT", report_id), limit, offset)).fetchall()
        return shared_case_views({"items": [{**row["event"], "group_count": row["group_count"]} for row in rows],
                "total": count, "offset": offset, "limit": limit})

    def _rationale_detail_for_event(self, context, event, group, *, offset=0, limit=10, preloaded_by_id=None):
        report_id = context["report"]["id"]
        group_id = group["id"]
        cases = self.view_cases(context, event)
        row = event.get("rationales", {}).get(group_id)
        ids = set(row["content"]["evidence_ids"]) & set(group["record_ids"]) if row else set()
        if not ids:
            matched_samples = []
        elif preloaded_by_id is not None:
            matched_samples = [preloaded_by_id[rid] for rid in group["record_ids"] if rid in ids and rid in preloaded_by_id]
        elif context["report"].get("source_storage") == "PARTS_V2":
            matched_samples = records_by_ids(self.db, context["report"], ids)
        else:
            matched_samples = [r for r in evidence(context) if r["id"] in ids]
        samples = [{**r, "raw": r.get("raw", "")[:4096], "raw_display_truncated": len(r.get("raw", "")) > 4096}
                   for r in matched_samples]
        # Only this group's rationale is materialized, including its deletion
        # history. Never transfer all partitions/rationales for the history panel.
        parameters = (record_id("WS_REPORT", report_id), group_id)
        condition = "record_type='WS_CLUSTER_EVENT' AND workspace_pipeline_report_ref=%s AND payload->'rationales' ? %s"
        history = self.db.execute("SELECT payload->>'id' AS id,(payload->>'revision')::int AS revision,"
            "payload->>'at' AS at,payload->'actor' AS actor,payload->'rationales'->%s AS rationale,"
            "payload->'rationale_chunks'->(payload->'rationales'->>%s) AS packed_rationale,"
            "count(*) OVER() AS _total FROM {oa} WHERE "
            + condition + " ORDER BY created_at DESC,workspace_key LIMIT %s OFFSET %s",
            (group_id, group_id, *parameters, limit, offset)).fetchall()
        if history:
            total = history[0]["_total"]
        elif offset == 0:
            total = 0
        else:
            total = self.db.execute("SELECT count(*) AS n FROM {oa} WHERE " + condition, parameters).fetchone()["n"]
        for item in history:
            item.pop("_total", None)
            packed = item.pop("packed_rationale")
            if isinstance(item["rationale"], str):
                item["rationale"] = rationale.unpack_group(group_id, item["rationale"], packed)
        return shared_case_views({"group_id": group_id, "cluster_revision": event["revision"], "event_id": event["id"],
                "status": rationale.state(event, group, {case["id"] for case in cases}), "rationale": rationale.materialized(row),
                "samples": samples, "history": {"items": history, "total": total, "offset": offset, "limit": limit},
                "references": [{"id": case["id"], "report_id": case["report_id"], "revision": case["revision"],
                    "scope": case.get("scope"), "source_version": case.get("source_version"),
                    "source_record_count": case.get("source_record_count"),
                    "group": {"id": g["id"], "label": g["label"]},
                    "rationale": case.get("rationales", {}).get(g["id"])}
                    for case in cases for g in case["groups"]
                    if row and any(ref["case_id"] == case["id"] and ref["group_id"] == g["id"]
                                   for ref in row["content"]["reference_groups"])]})

    def rationale_detail(self, user_id, block_id, version_id, report_id, group_id, *, expected_revision,
                         event_id=None, offset=0, limit=10):
        context = self.reviews.context(user_id, block_id, version_id, report_id, hydrate_source=False)
        event = self.selected_event(context, expected_revision, event_id)
        group = next((g for g in event["groups"] if g["id"] == group_id), None) if event else None
        check(group is not None, "NOT_FOUND")
        return self._rationale_detail_for_event(context, event, group, offset=offset, limit=limit)

    def _records_page0_from_group_records(self, group, event, group_records, *, limit=50):
        page = [
            {**r, "raw": r.get("raw", "")[:4096], "raw_display_truncated": len(r.get("raw", "")) > 4096}
            for r in group_records[:limit]
        ]
        return {
            "items": page,
            "total": len(group_records),
            "offset": 0,
            "limit": limit,
            "group": {
                "id": group["id"],
                "label": group["label"],
                "record_count": len(group["record_ids"]),
                "check_status": tool_status(group_records) if group_records else "UNKNOWN",
            },
            "cluster_revision": event["revision"] if event else 0,
        }

    def group_detail(
        self,
        user_id,
        block_id,
        version_id,
        report_id,
        group_id,
        *,
        expected_revision,
        event_id=None,
        step=1,
        include_records=True,
        include_cases=False,
        compact=True,
        review_enricher=None,
    ):
        """Composite single-RTT read for selecting a group (anatomy + optional records + rationale/review)."""
        context = self.reviews.context(user_id, block_id, version_id, report_id, hydrate_source=False)
        event = self.selected_event(context, expected_revision, event_id)
        group = next((g for g in event["groups"] if g["id"] == group_id), None) if event else None
        check(group is not None, "NOT_FOUND")
        return self._group_detail_for_event(
            context,
            event,
            group,
            user_id=user_id,
            block_id=block_id,
            version_id=version_id,
            report_id=report_id,
            event_id=event_id,
            step=step,
            include_records=include_records,
            include_cases=include_cases,
            compact=compact,
            review_enricher=review_enricher,
        )

    def _group_detail_for_event(
        self,
        context,
        event,
        group,
        *,
        user_id,
        block_id,
        version_id,
        report_id,
        event_id=None,
        step=1,
        include_records=True,
        include_cases=False,
        compact=True,
        review_enricher=None,
    ):
        group_id = group["id"]
        is_parts = context["report"].get("source_storage") == "PARTS_V2"
        anatomy_key = (report_id, context["source_sha256"], event["id"], group_id, False) if is_parts else None
        anatomy_cached = None
        if anatomy_key is not None:
            with _ANATOMY_LOCK:
                anatomy_cached = _ANATOMY_CACHE.get(anatomy_key)
                if anatomy_cached is not None:
                    _ANATOMY_CACHE.move_to_end(anatomy_key)

        need_group_records = bool(include_records or anatomy_cached is None)
        loaded_records = None
        loaded_by_id = None
        if need_group_records:
            member_ids = set(group["record_ids"])
            if is_parts:
                loaded_records = records_by_ids(self.db, context["report"], member_ids)
            else:
                loaded_records = [r for r in evidence(context) if r["id"] in member_ids]
            loaded_by_id = {r["id"]: r for r in loaded_records}

        anatomy = (
            anatomy_cached
            if anatomy_cached is not None
            else self._group_anatomy_for_event(context, event, group, snippets=False, preloaded_records=loaded_records)
        )
        records_payload = (
            self._records_page0_from_group_records(group, event, loaded_records, limit=50)
            if include_records and loaded_records is not None
            else None
        )
        rationale_payload = None
        review_payload = None
        if step == 1 or event_id is not None:
            rationale_payload = self._rationale_detail_for_event(
                context, event, group, offset=0, limit=5, preloaded_by_id=loaded_by_id
            )
        if step == 2 and event_id is None and event.get("confirmed"):
            from oa.sanity_workspace_group_review import WorkspaceGroupReviewStore
            review_val = WorkspaceGroupReviewStore(self.db, group_id, ws=self.ws).view(
                user_id, block_id, version_id, report_id, include_cases=include_cases
            )
            if review_enricher is not None:
                review_enricher(review_val, group_id)
            review_payload = compact_review(review_val) if compact else review_val
        return {
            "group_id": group_id,
            "cluster_revision": event["revision"],
            "event_id": event["id"],
            "anatomy": anatomy,
            "records": records_payload,
            "rationale": rationale_payload,
            "review": review_payload,
        }

    def _all_group_rationales_for_event(self, context, event, raw_by_id):
        """Build RationaleDetail for every group of an event in 1 batched history-count SQL query."""
        report_id = context["report"]["id"]
        cases = self.view_cases(context, event)
        case_ids = {case["id"] for case in cases}
        count_rows = self.db.execute(
            "SELECT k AS group_id, count(*)::int AS n "
            "FROM {oa}, LATERAL jsonb_object_keys(payload->'rationales') AS k "
            "WHERE record_type='WS_CLUSTER_EVENT' AND workspace_pipeline_report_ref=%s "
            "AND jsonb_typeof(payload->'rationales')='object' "
            "GROUP BY k",
            (record_id("WS_REPORT", report_id),),
        ).fetchall()
        hist_counts = {r["group_id"]: int(r["n"]) for r in count_rows}
        case_group_refs = [
            (
                case["id"],
                g["id"],
                {
                    "id": case["id"], "report_id": case["report_id"], "revision": case["revision"],
                    "scope": case.get("scope"), "source_version": case.get("source_version"),
                    "source_record_count": case.get("source_record_count"),
                    "group": {"id": g["id"], "label": g["label"]},
                    "rationale": case.get("rationales", {}).get(g["id"]),
                },
            )
            for case in cases
            for g in case["groups"]
        ]
        rationales_map = event.get("rationales") or {}
        out = {}
        for grp in event["groups"]:
            gid = grp["id"]
            row = rationales_map.get(gid)
            ids = set(row["content"]["evidence_ids"]) & set(grp["record_ids"]) if row else set()
            matched_samples = (
                [raw_by_id[rid] for rid in grp["record_ids"] if rid in ids and rid in raw_by_id]
                if ids else []
            )
            samples = [
                {**r, "raw": r.get("raw", "")[:4096], "raw_display_truncated": len(r.get("raw", "")) > 4096}
                for r in matched_samples
            ]
            ref_pairs = (
                {(ref["case_id"], ref["group_id"]) for ref in row["content"]["reference_groups"]}
                if row else set()
            )
            refs = [entry for cid, cgid, entry in case_group_refs if (cid, cgid) in ref_pairs] if ref_pairs else []
            hist_total = hist_counts.get(gid, 0)
            out[gid] = shared_case_views({
                "group_id": gid,
                "cluster_revision": event["revision"],
                "event_id": event["id"],
                "status": rationale.state(event, grp, case_ids),
                "rationale": rationale.materialized(row),
                "samples": samples,
                "history": {"items": [], "total": hist_total, "offset": 0, "limit": 5},
                "history_loaded": hist_total == 0,
                "references": refs,
            })
        return out

    def _all_group_reviews_for_event(
        self,
        context,
        event,
        *,
        report_id,
        grp_records_map,
        compact=True,
        review_batch_enricher=None,
    ):
        """Build ReportReview for every group of a confirmed production event in ~5 batched SQL queries."""
        from common.sanity_review_advice import report_facts, validate_stored_review_exception
        from oa.sanity_ai_criteria import load_criteria

        is_cluster_stale = bool(self.stale(event, context))
        valid_cluster = bool(event["confirmed"] and rationale.complete(event) and not is_cluster_stale)
        blocked_reason = None if valid_cluster else "CLUSTER_NOT_CONFIRMED"
        group_ready = bool(context["ready"] and valid_cluster)
        group_can_review = bool(context["can_review"] and valid_cluster)
        report_ref = record_id("WS_REPORT", report_id)
        head_key_to_gid = {"group-" + digest([report_id, g["id"]]): g["id"] for g in event["groups"]}

        head_rows = self.db.execute(
            "SELECT h.workspace_key, h.version, h.workspace_pipeline_event_ref, "
            "h.state->>'event_id' AS state_event_id, "
            "e.record_id AS event_record_id, e.payload AS event_payload "
            "FROM {oa} h LEFT JOIN {oa} e ON e.record_id=h.workspace_pipeline_event_ref "
            "WHERE h.record_type='WS_GROUP_REVIEW' AND h.workspace_pipeline_report_ref=%s",
            (report_ref,),
        ).fetchall()
        current_by_gid = {}
        rev_by_gid = {}
        for hrow in head_rows:
            gid = head_key_to_gid.get(hrow["workspace_key"])
            if gid is None:
                continue
            ev = hrow["event_payload"]
            if (not ev or ev.get("id") != hrow["state_event_id"]
                    or ev.get("revision") != hrow["version"]
                    or ev.get("report_id") != report_id
                    or hrow["event_record_id"] != hrow["workspace_pipeline_event_ref"]
                    or ev.get("group_id") != gid
                    or ev.get("source_sha256") != context["source_sha256"]):
                raise ReviewError("STATE_CORRUPT", "Review head and immutable event differ")
            validate_stored_review_exception(ev)
            current_by_gid[gid] = ev
            rev_by_gid[gid] = int(hrow["version"])

        hist_rows = self.db.execute(
            "SELECT group_id, payload FROM ("
            "  SELECT COALESCE(payload->>'group_id','') AS group_id, payload, "
            "         row_number() OVER ("
            "           PARTITION BY COALESCE(payload->>'group_id','') "
            "           ORDER BY (payload->>'revision')::int DESC, created_at DESC, workspace_key"
            "         ) AS rn "
            "  FROM {oa} WHERE record_type='WS_GROUP_REVIEW_EVENT' AND workspace_pipeline_report_ref=%s"
            ") sub WHERE rn <= 50",
            (report_ref,),
        ).fetchall()
        history_by_gid = {}
        for row in hist_rows:
            ev = row["payload"]
            validate_stored_review_exception(ev)
            history_by_gid.setdefault(row["group_id"], []).append(ev)

        prop_rows = self.db.execute(
            "SELECT DISTINCT ON (COALESCE(payload->>'group_id','')) "
            "COALESCE(payload->>'group_id','') AS group_id, payload "
            "FROM {oa} WHERE record_type='WS_GROUP_REVIEW_PROPOSAL' AND workspace_pipeline_report_ref=%s "
            "ORDER BY COALESCE(payload->>'group_id',''), created_at DESC, workspace_key",
            (report_ref,),
        ).fetchall()
        proposal_by_gid = {r["group_id"]: r["payload"] for r in prop_rows if r["group_id"]}

        def _decision_stale(ev, grp_sorted_ids):
            if blocked_reason:
                return True
            if (ev.get("cluster_event_id") == event["id"]
                    and ev.get("membership_sha256") == event["membership_sha256"]):
                return False
            saved_ids = sorted((ev.get("group_snapshot") or {}).get("record_ids") or [])
            return not saved_ids or saved_ids != grp_sorted_ids

        criteria_digest = None
        reviews_raw = {}
        for grp in event["groups"]:
            gid = grp["id"]
            grp_records = grp_records_map[gid]
            check(len(grp_records) == len(grp["record_ids"]), "STATE_CORRUPT")
            grp_sorted_ids = sorted(grp["record_ids"])
            facts = report_facts({**context["report"], "records": grp_records})
            cur_ev = current_by_gid.get(gid)
            rev = rev_by_gid.get(gid, 0)
            prop = proposal_by_gid.get(gid)
            prop_view = None
            if prop is not None:
                if (prop.get("source_sha256") != context["source_sha256"]
                        or prop.get("review_revision") != rev
                        or _decision_stale(prop, grp_sorted_ids)):
                    prop_stale = True
                elif prop.get("case_policy") == "OA_RETRIEVAL_V1":
                    prop_stale = False
                    if "criteria_sha256" in prop:
                        if criteria_digest is None:
                            criteria_digest = digest(load_criteria({
                                **context,
                                "scope": {**context["scope"], "target_type": "GROUP"},
                            }))
                        if prop["criteria_sha256"] != criteria_digest:
                            prop_stale = True
                    if not prop_stale and prop.get("references"):
                        gctx = {
                            **context,
                            "group_id": gid,
                            "group_snapshot": grp,
                            "cluster_revision": event["revision"],
                            "cluster_event_id": event["id"],
                            "membership_sha256": event["membership_sha256"],
                            "clustering_rationale": (event.get("rationales") or {}).get(gid),
                            "scope": {**context["scope"], "target_type": "GROUP"},
                            "facts": facts,
                            "group_evidence": grp_records,
                        }
                        resolved = CaseRetriever(self.db, self.ws).resolve_references(
                            gctx, prop["references"], stage="REVIEW"
                        )
                        prop_stale = bool(resolved["stale_ids"] or resolved["over_budget_ids"])
                else:
                    prop_stale = True
                prop_view = {**prop, "stale": prop_stale}

            reviews_raw[gid] = {
                "current": cur_ev,
                "revision": rev,
                "history": history_by_gid.get(gid, []),
                "facts": facts,
                "ready": group_ready,
                "can_review": group_can_review,
                "cases": [],
                "case_count": 0,
                "reusable_count": 0,
                "cases_displayed": 0,
                "cases_loaded": False,
                "proposal": prop_view,
                "corporate_ai_connected": False,
                "current_stale": bool(cur_ev and _decision_stale(cur_ev, grp_sorted_ids)),
                "blocked_reason": blocked_reason,
            }

        if review_batch_enricher is not None:
            review_batch_enricher(reviews_raw, context, event, is_stale=is_cluster_stale)

        return {
            gid: shared_case_views(compact_review(val) if compact else val)
            for gid, val in reviews_raw.items()
        }

    def local_pack(
        self,
        user_id,
        block_id,
        version_id,
        report_id,
        *,
        expected_revision=None,
        event_id=None,
        baseline_report_id=None,
        include_diff=False,
        include_groups=False,
        compact=True,
        review_batch_enricher=None,
    ):
        """Return local-first report records (<= 50k) plus optional all-groups anatomy/rationale/review/diff bundle."""
        context = self.reviews.context(user_id, block_id, version_id, report_id, hydrate_source=False)
        report = context["report"]
        rec_count = int(report.get("record_count") or 0)
        src_bytes = int(report.get("source_bytes") or 0)
        records_eligible = rec_count <= LOCAL_PACK_MAX_RECORDS and src_bytes <= LOCAL_PACK_MAX_BYTES

        event = None
        if expected_revision is not None or event_id is not None:
            event = self.selected_event(context, expected_revision if expected_revision is not None else 0, event_id)
        else:
            event, _ = self.current(report_id)
            if event:
                check(event["source_sha256"] == context["source_sha256"], "STATE_CORRUPT")

        groups_bundled = bool(include_groups and event and len(event["groups"]) <= LOCAL_PACK_MAX_GROUPS)
        if not records_eligible and not groups_bundled and not include_diff:
            return {
                "eligible": False,
                "report_id": report_id,
                "record_count": rec_count,
                "max_records": LOCAL_PACK_MAX_RECORDS,
            }

        raw_records_cache = None

        def _load_raw_records():
            nonlocal raw_records_cache
            if raw_records_cache is None:
                if report.get("source_storage") == "PARTS_V2":
                    hydrated = hydrate_readonly(self.db, report)
                    raw_records_cache = evidence({**context, "report": hydrated})
                else:
                    raw_records_cache = evidence(context)
            return raw_records_cache

        packed_records = None
        if records_eligible:
            cache_key = (report_id, context["source_sha256"])
            with _LOCAL_PACK_LOCK:
                cached_entry = _LOCAL_PACK_CACHE.get(cache_key)
                if cached_entry is not None:
                    _LOCAL_PACK_CACHE.move_to_end(cache_key)
            if cached_entry is not None:
                packed_records, est_bytes = cached_entry
            else:
                from common.sanity_precluster import (
                    _extract_object,
                    hierarchy_prefix as _hier_prefix,
                    record_pattern_signature,
                )
                raw_records = _load_raw_records()
                packed_records = []
                est_bytes = 0
                for r in raw_records:
                    raw_txt = r.get("raw") or ""
                    truncated_raw = raw_txt[:4096]
                    entry = {
                        "id": r["id"],
                        "fields": r.get("fields") or {},
                        "check_status": r.get("check_status") or "UNKNOWN",
                        "raw": truncated_raw,
                        "raw_display_truncated": len(raw_txt) > 4096,
                        "line_start": r.get("line_start", 0),
                        "line_end": r.get("line_end", 0),
                        "_h": _hier_prefix(_extract_object(r)) or "(root)",
                        "_p": record_pattern_signature(r, report),
                    }
                    if r.get("reasons"):
                        entry["reasons"] = r["reasons"]
                    if r.get("evaluation_status"):
                        entry["evaluation_status"] = r["evaluation_status"]
                    est_bytes += len(truncated_raw) + 320
                    packed_records.append(entry)
                with _LOCAL_PACK_LOCK:
                    _LOCAL_PACK_CACHE[cache_key] = (packed_records, est_bytes)
                    _LOCAL_PACK_CACHE.move_to_end(cache_key)
                    while len(_LOCAL_PACK_CACHE) > _LOCAL_PACK_MAX:
                        _LOCAL_PACK_CACHE.popitem(last=False)
            if est_bytes > LOCAL_PACK_MAX_EST_JSON_BYTES:
                records_eligible = False
                packed_records = None

        diff_payload = None
        diff_record_status = None
        if include_diff:
            from oa.sanity_workspace_diff import compute_diff
            diff_res = compute_diff(
                self.ws, user_id, block_id, version_id, report_id,
                baseline_report_id=baseline_report_id, include_record_map=records_eligible,
            )
            if records_eligible and diff_res.get("available"):
                diff_record_status = diff_res.pop("record_status", None) or {}
            else:
                diff_res.pop("record_status", None)
            diff_payload = diff_res

        anatomies = None
        rationales = None
        reviews = None
        if groups_bundled:
            raw_records = _load_raw_records()
            raw_by_id = {r["id"]: r for r in raw_records}
            grp_records_map = {
                grp["id"]: [raw_by_id[rid] for rid in grp["record_ids"] if rid in raw_by_id]
                for grp in event["groups"]
            }
            anatomies = {
                grp["id"]: self._group_anatomy_for_event(
                    context, event, grp, snippets=False, preloaded_records=grp_records_map[grp["id"]]
                )
                for grp in event["groups"]
            }
            rationales = self._all_group_rationales_for_event(context, event, raw_by_id)
            if event_id is None and event.get("confirmed") and self.ai_case_policy:
                reviews = self._all_group_reviews_for_event(
                    context,
                    event,
                    report_id=report_id,
                    grp_records_map=grp_records_map,
                    compact=compact,
                    review_batch_enricher=review_batch_enricher,
                )

        if not records_eligible:
            return {
                "eligible": False,
                "report_id": report_id,
                "record_count": rec_count,
                "max_records": LOCAL_PACK_MAX_RECORDS,
                "cluster_revision": event["revision"] if event else 0,
                "event_id": event["id"] if event else None,
                **({"diff": diff_payload} if include_diff else {}),
                **({"anatomies": anatomies, "rationales": rationales, "reviews": reviews, "groups_bundled": True}
                   if groups_bundled else {}),
            }

        group_record_ids = {}
        group_meta = {}
        if event:
            meta_by_gid = self._group_metadata_map(context, event)
            for grp in event["groups"]:
                gid = grp["id"]
                group_record_ids[gid] = grp["record_ids"]
                gmeta = meta_by_gid.get(gid) or {}
                group_meta[gid] = {
                    "id": gid,
                    "label": grp["label"],
                    "record_count": len(grp["record_ids"]),
                    "check_status": gmeta.get("check_status", "UNKNOWN"),
                }

        return {
            "eligible": True,
            "report_id": report_id,
            "source_sha256": context["source_sha256"],
            "cluster_revision": event["revision"] if event else 0,
            "event_id": event["id"] if event else None,
            "record_count": len(packed_records),
            "records": packed_records,
            "group_record_ids": group_record_ids,
            "group_meta": group_meta,
            "diff_record_status": diff_record_status,
            **({"diff": diff_payload} if include_diff else {}),
            **({"anatomies": anatomies, "rationales": rationales, "reviews": reviews, "groups_bundled": True}
               if groups_bundled else {}),
        }

    def workbench_bootstrap(
        self,
        user_id,
        block_id,
        version_id,
        report_id,
        *,
        initial_group_id=None,
        step=None,
        include_cluster_evidence=False,
        workbench_enricher=None,
        review_enricher=None,
    ):
        """Single-RTT workbench entry: workbench + first 200 groups + mode reports + initial group detail."""
        wb = self.view_paged(user_id, block_id, version_id, report_id)
        if workbench_enricher is not None:
            workbench_enricher(wb)

        groups = None
        initial_gid = None
        initial_detail = None
        if wb.get("current"):
            groups = self.groups_page(
                user_id,
                block_id,
                version_id,
                report_id,
                expected_revision=wb["revision"],
                offset=0,
                limit=200,
                include_cluster_evidence=include_cluster_evidence,
            )
            items = groups.get("items") or []
            if items:
                if initial_group_id and any(g["id"] == initial_group_id for g in items):
                    initial_gid = initial_group_id
                else:
                    best = min(
                        items,
                        key=lambda g: SEVERITY_RANK.get(
                            {"ERR": "ERROR", "WARN": "WARNING"}.get(
                                str(g.get("severity") or (g.get("example") or {}).get("severity") or "").strip().upper(),
                                str(g.get("severity") or (g.get("example") or {}).get("severity") or "").strip().upper(),
                            ),
                            len(SEVERITY_RANK),
                        ),
                    )
                    initial_gid = best["id"]
                task = wb.get("task")
                task_active = bool(task and task.get("status") in ACTIVE)
                ai_job = (wb.get("ai") or {}).get("job")
                ai_active = bool(ai_job and ai_job.get("status") in ("PENDING", "RUNNING", "RESULT_READY"))
                confirmed_step2 = bool(wb["summary"]["confirmed"] and not task_active and not ai_active)
                if step == 2 and confirmed_step2:
                    initial_step = 2
                elif step == 1:
                    initial_step = 1
                else:
                    initial_step = 2 if (initial_group_id and confirmed_step2) else 1
                initial_detail = self.group_detail(
                    user_id,
                    block_id,
                    version_id,
                    report_id,
                    initial_gid,
                    expected_revision=wb["revision"],
                    step=initial_step,
                    include_records=True,
                    include_cases=False,
                    compact=True,
                    review_enricher=review_enricher,
                )

        mode_reports = []
        rep = wb.get("report") or {}
        if rep.get("item_id"):
            try:
                reps = self.ws.reports(
                    user_id,
                    block_id,
                    version_id,
                    eco=rep.get("eco"),
                    item_id=rep.get("item_id"),
                    limit=100,
                )
                mode_reports = [
                    r for r in (reps.get("items") or [])
                    if r.get("is_current") is not False and r.get("item_id") == rep.get("item_id")
                ]
            except ReviewError:
                mode_reports = []

        return {
            "workbench": wb,
            "groups": groups,
            "mode_reports": mode_reports,
            "initial_group_id": initial_gid,
            "initial_group_detail": initial_detail,
        }

    def write_task(self, report_id, task, history=None):
        head = self.reviews.row("WS_CLUSTER", report_id)
        state = {**head["state"], "task": task}
        if history is not None:
            state["task_history"] = history
        self.db.execute("UPDATE {oa} SET state=%s,updated_at=clock_timestamp() WHERE record_type='WS_CLUSTER' "
                        "AND workspace_key=%s", (json_value(state), report_id))

    def start_task(self, user_id, block_id, version_id, report_id, *, expected_revision, request_id,
                   identity_fields=None, mode="CRITERIA"):
        context = self.context(user_id, block_id, version_id, report_id, write=True)
        check(mode == "CRITERIA", "AI_NOT_CONFIGURED")
        check(context["ready"], "CLUSTER_BLOCKED")
        rid = str(uuid_value(request_id))
        command = {"user_id": user_id, "block_id": block_id, "version_id": version_id, "report_id": report_id,
                   "action": "PROPOSE", "expected_revision": expected_revision, "reason": "", "groups": None,
                   "identity_fields": identity_fields, "reusable": False, "compatible_versions": False,
                   "criteria": "", "mode": mode}
        from oa.sanity_ai_store import report_lock
        report_lock(self.db, report_id)
        previous = self.reviews.row("WS_CLUSTER_EVENT", rid)
        if previous:
            check(previous["payload"]["command"] == command and "task" in previous["payload"], "REQUEST_CONFLICT")
            return previous["payload"]["task"]
        old, revision = self.current(report_id)
        head = self.reviews.row("WS_CLUSTER", report_id)
        prior_task = head["state"].get("task") if head else None
        check(not ai_job_active(head), "CLUSTER_TASK_ACTIVE")
        if prior_task and prior_task["id"] == rid:
            check(prior_task["command"] == command, "REQUEST_CONFLICT")
            return task_brief(prior_task)
        check(revision == expected_revision, "REVISION_CONFLICT")
        check(not old or old["source_sha256"] == context["source_sha256"], "STATE_CORRUPT")
        check(not prior_task or prior_task["status"] not in ACTIVE, "CLUSTER_TASK_ACTIVE")
        fields = identity_fields_valid(identity_fields if identity_fields is not None else
            old["identity_fields"] if old else ["object", "check_point", "mode"], evidence(context))
        cases = self.catalog(context)
        task = {"id": rid, "command": command, "status": "PENDING", "expected_revision": revision,
                "source_sha256": context["source_sha256"], "case_catalog_sha256": digest([case["id"] for case in cases]),
                "identity_fields": fields, "record_count": len(evidence(context)), "processed": 0, "next_chunk": 0,
                "chunks": [], "groups": {}, "reference_ids": [], "at": utcnow().isoformat(),
                "advisor": "CONFIRMED_PARTITION_V1", "model_called": False, "error": None}
        # Keep at most about 20 reference-engine ranges at larger scales. This
        # is not a model token budget; corporate execution has a separate budget.
        task["chunk_size"] = max(CHUNK_SIZE, (len(evidence(context))+19)//20)
        history = head["state"].get("task_history", []) if head else []
        if prior_task:
            check(len(history) < 1000, "CASE_LIMIT")
            history = [*history, task_brief(prior_task)]
        if not head:
            self.ws.put("WS_CLUSTER", report_id, self.reviews.metadata(context), project=context["report"]["project_id"], block=block_id)
        self.write_task(report_id, task, history)
        return task_brief(task)

    def advance_task(self, user_id, block_id, version_id, report_id, *, task_id, expected_chunk, action="ADVANCE"):
        context = self.context(user_id, block_id, version_id, report_id, write=True)
        from oa.sanity_ai_store import report_lock
        report_lock(self.db, report_id)
        head = self.reviews.row("WS_CLUSTER", report_id)
        task = head["state"].get("task") if head else None
        check(task and task["id"] == str(uuid_value(task_id)), "NOT_FOUND")
        check(task.get("command", {}).get("user_id", user_id) == user_id, "FORBIDDEN")
        if task["status"] == "COMPLETED":
            return task_brief(task)
        check(action in ("ADVANCE", "RESUME", "CANCEL"), "INVALID_REQUEST")
        if action == "CANCEL":
            task.update(status="CANCELLED", groups={})
            self.write_task(report_id, task)
            return task_brief(task)
        if expected_chunk < task["next_chunk"]:
            return task_brief(task)
        check(expected_chunk == task["next_chunk"], "REVISION_CONFLICT")
        check(task["status"] in ("PENDING", "RUNNING") or action == "RESUME" and task["status"] == "FAILED", "CLUSTER_TASK_ACTIVE")
        cases = self.catalog(context)
        if (context["source_sha256"] != task["source_sha256"] or self.current(report_id)[1] != task["expected_revision"]
                or digest([case["id"] for case in cases]) != task["case_catalog_sha256"]):
            task.update(status="STALE", error="PROPOSAL_STALE")
            self.write_task(report_id, task)
            return task_brief(task)
        records = evidence(context)
        start, stop = task["processed"], min(task["processed"]+task.get("chunk_size", CHUNK_SIZE), len(records))
        subset = {**context, "report": {**context["report"], "records": records[start:stop], "record_count": stop-start}}
        try:
            advice = validate_clustering_advice(ConfirmedPartitionAdvisor().propose(subset, cases, task["identity_fields"]), subset, cases)
            for group in advice["groups"]:
                task["groups"].setdefault(group["id"], []).extend(group["record_ids"])
            task["reference_ids"] = sorted(set(task["reference_ids"]) | set(advice["reference_ids"]))
            task["chunks"].append({"index": task["next_chunk"], "start": start, "stop": stop,
                "record_count": stop-start, "input_sha256": digest(records[start:stop]), "status": "COMPLETED"})
            task.update(processed=stop, next_chunk=task["next_chunk"]+1, status="RUNNING", error=None)
            if stop == len(records):
                groups = [{"id": key, "label": f"그룹 {index+1}", "record_ids": ids}
                          for index, (key, ids) in enumerate(sorted(task["groups"].items()))]
                value = {"groups": groups, "reference_ids": task["reference_ids"],
                    "reason": f"전체 로그 {len(records):,}건을 {len(task['chunks'])}개 작업으로 나누어 원본 필드와 확정 분류 사례를 대조한 초안입니다. 실제 AI 호출은 없습니다."}
                value["group_rationales"] = reference_rationales(groups, records, cases, task["identity_fields"],
                                                               context["scope"], context["report"].get("rule"))
                value["reference_ids"] = sorted({ref["case_id"] for row in value["group_rationales"]
                                                 for ref in row["reference_groups"]})
                validate_clustering_advice(value, context, cases)
                task["status"] = "COMPLETED"
                event = self.change(user_id, block_id, version_id, report_id, action="PROPOSE",
                    expected_revision=task["expected_revision"], request_id=task["id"],
                    identity_fields=task["command"]["identity_fields"], prepared=value, task=task_brief(task),
                    _task_context=context)
                return event["task"]
        except ReviewError as error:
            task.update(status="FAILED", error=error.code)
            # Failed output is never committed as a partial classification.
            self.write_task(report_id, task)
            return task_brief(task)
        self.write_task(report_id, task)
        return task_brief(task)
