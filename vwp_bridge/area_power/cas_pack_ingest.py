"""Unified Floorplan + Circuit CAS chunk, `DAFPDLT1` Reverse-Delta, & Overlay Anchor ingestion."""
from __future__ import annotations

import base64
from hashlib import sha256
from typing import Any, Callable, Sequence
from uuid import UUID

from psycopg import sql

from common.area_power.analysis import advisory_lock, existing_dedupe
from common.area_power.atlas_bindings import (
    active_area_catalog_rows,
    resolve_area_only_project_and_block,
)
from common.area_power.errors import DomainError
from common.design_steps import format_catalog_fp_ver
from common.floorplan import (
    CasChunkWriteItem,
    NET_ROUTE_ARTIFACT_TYPE_CHUNK,
    NET_ROUTE_ARTIFACT_TYPE_DIGEST,
    NET_ROUTE_ARTIFACT_TYPE_INDEX,
    NET_ROUTE_ARTIFACT_TYPE_TOMBSTONE,
    decode_net_route_index_artifact,
    decode_net_route_tombstone_artifact,
    find_existing_cas_chunks,
    pack_cas_chunk_batch,
    put_cas_chunks_batch,
    reject_raw_def_or_lef,
    unpack_cas_chunk_batch,
    unpack_net_route_frame,
    validate_net_route_digest_artifact,
)
from common.floorplan.artifact_store import resolve_floorplan_scope
from common.floorplan.cas_chunk_store import (
    cas_artifact_kind,
    read_cas_chunk_bytes,
    read_raw_cas_l0_chunks,
)
from common.floorplan.cas_delta import (
    apply_reverse_deltas_batch,
    inspect_cas_delta_header,
    is_cas_delta_bytes,
    plan_index_reverse_delta,
    plan_reverse_deltas,
    resolve_cas_artifact_bytes,
)
from common.floorplan.temp_artifact_fallback import should_write_temp_fallback
from .floorplan_ingest_schemas import (
    FloorplanCasBatchInput,
    FloorplanCasFetchInput,
    FloorplanCasMissingInput,
    FloorplanCasReverseDeltaInput,
    FloorplanNetRouteAnchorsInput,
    FloorplanNetRoutePackInput,
    _version_record_dedupe_key,
    is_net_route_pack_enabled,
)
from .floorplan_standard_pack_ingest import (
    _STANDARD_PACK_SPECS_BY_FAMILY,
    _archive_and_prune_superseded_packs,
    _find_or_reactivate_pack_index,
    _insert_pack_artifact_row,
    _require_cas_pack_family_enabled,
)


# ── Shared Floorplan + Circuit CAS / Reverse-Delta Primitives ─────────────────

def resolve_project_block_loose(
    db: Any,
    body: Any,
) -> tuple[UUID, UUID, str, str, str | None, str | None, str | None] | None:
    """Resolve `(area_pid, area_bid, native_pid, native_bid, net_ver, revision, eco_num)` even before version registration."""
    try:
        scope = resolve_floorplan_scope(
            db,
            project=body.project,
            block=body.block,
            version=body.version,
            net_ver=body.net_ver,
            revision=body.revision,
            layout=body.layout,
            eco_num=body.eco_num,
            source_namespace=body.source_namespace,
        )
        return (
            scope["area_project_id"],
            scope["area_block_id"],
            scope["native_project_id"],
            scope["native_block_id"],
            scope["net_ver"],
            scope["revision"],
            scope["eco_num"],
        )
    except DomainError:
        pass
    try:
        area_projects, area_blocks, _ = active_area_catalog_rows(db)
        ap, ab = resolve_area_only_project_and_block(
            area_projects, area_blocks, project=body.project, block=body.block
        )
        ap_id = UUID(str(ap["id"]))
        ab_id = UUID(str(ab["id"]))
        native_pid = str((ap.get("payload") or {}).get("sanity_project_id") or ap_id)
        native_bid = str((ab.get("payload") or {}).get("sanity_block_id") or ab_id)
        return (ap_id, ab_id, native_pid, native_bid, body.net_ver, body.revision, body.eco_num)
    except DomainError:
        return None


def verify_overlay_anchor_candidates(
    conn: Any,
    schema: str,
    *,
    native_project_id: str,
    native_block_id: str,
    pack_family: str,
    raw_cands: Sequence[tuple[int, int, dict[str, Any]]],
    all_check_shas: Sequence[str],
) -> list[dict[str, Any]]:
    """Batch-verify index + digest CAS reachability and sort anchor candidates deepest-first."""
    if not raw_cands:
        return []
    _, existing_shas = find_existing_cas_chunks(
        conn,
        schema,
        project_id=native_project_id,
        block_id=native_block_id,
        pack_family=pack_family,
        sha256_hexes=list(dict.fromkeys(all_check_shas)),
    )
    valid: list[dict[str, Any]] = []
    for _, _, cand in sorted(raw_cands, key=lambda x: (x[0], -x[1]), reverse=True):
        if cand["index_sha256"] in existing_shas and all(s in existing_shas for s in cand["digest_shas"]):
            valid.append(cand)
    return valid


def check_missing_cas_chunks_common(
    db: Any,
    settings: Any,
    *,
    area_project_id: UUID,
    area_block_id: UUID,
    native_project_id: str,
    native_block_id: str,
    net_ver: str | None,
    revision: str | None,
    eco_num: str | None,
    pack_family: str,
    unique_shas: Sequence[str],
    want_reverse_plan: bool,
    want_index_plan: bool,
    checkpoint_stride: int,
    part_sketches: dict[str, list[str]] | None,
    part_sizes: dict[str, int] | None,
    index_sha256: str | None,
    find_prev_targets: Callable[[Any], tuple[list[str], dict[str, Any] | None, dict[str, Any] | None, Any]],
) -> tuple[str, set[str], list[str], dict[str, Any] | None, dict[str, Any] | None, Any]:
    """Shared Step-1 CAS missing-check + Reverse-Delta / Index-Reverse-Delta planning."""
    reverse_plan: dict[str, Any] | None = None
    index_plan: dict[str, Any] | None = None
    extra_seed: Any = None
    ak = cas_artifact_kind(pack_family)
    with db.connect() as conn:
        backend, existing = find_existing_cas_chunks(
            conn,
            settings.db_schema,
            project_id=native_project_id,
            block_id=native_block_id,
            pack_family=pack_family,
            sha256_hexes=unique_shas,
        )
        missing = [h for h in unique_shas if h not in existing]
        pref_shas, prev_idx, ckpt_idx, extra_seed = find_prev_targets(conn)
        if want_reverse_plan:
            tbl_ok = conn.execute(
                "SELECT to_regclass(%s) IS NOT NULL AS ok", (f"{settings.db_schema}.di_design_artifact",)
            ).fetchone()
            use_fb = should_write_temp_fallback(bool(tbl_ok and tbl_ok["ok"]))
            reverse_plan = plan_reverse_deltas(
                conn,
                settings.db_schema,
                project_id=native_project_id,
                block_id=native_block_id,
                pack_family=pack_family,
                all_requested_shas=unique_shas,
                missing_shas=missing,
                part_sketches=part_sketches,
                part_sizes=part_sizes,
                preferred_target_shas=pref_shas,
                artifact_kind=ak,
                use_temp_fallback=use_fb,
                checkpoint_stride=checkpoint_stride,
            )
        if want_index_plan:
            index_plan = plan_index_reverse_delta(
                prev_index=prev_idx,
                ckpt_index=ckpt_idx,
                new_index_sha=index_sha256,
                checkpoint_stride=checkpoint_stride,
            )
    return backend, existing, missing, reverse_plan, index_plan, extra_seed


def ingest_cas_chunks_batch_common(
    db: Any,
    settings: Any,
    *,
    raw_bytes: bytes,
    body: Any,
    pack_family: str,
    actor: str,
    validate_entry: Callable[[int, str, bytes], tuple[int, dict[str, Any] | None]],
) -> tuple[int, dict[str, Any]]:
    """Shared Step-2 `DAFPBAT1` CAS chunk batch unpack, frame validation, and `put_cas_chunks_batch` write."""
    entries = unpack_cas_chunk_batch(raw_bytes)
    write_items: list[CasChunkWriteItem] = []
    extra_meta_by_sha: dict[str, dict[str, Any]] = {}
    for idx_i, (sha_hex, chunk_payload) in enumerate(entries):
        codec_code, item_extra = validate_entry(idx_i, sha_hex, chunk_payload)
        if item_extra:
            extra_meta_by_sha[sha_hex.lower()] = item_extra
        write_items.append(
            CasChunkWriteItem(
                sha256_hex=sha_hex,
                chunk_bytes=chunk_payload,
                codec=codec_code,
                raw_byte_length=len(chunk_payload),
            )
        )

    scope = resolve_floorplan_scope(
        db,
        project=body.project,
        block=body.block,
        version=body.version,
        net_ver=body.net_ver,
        revision=body.revision,
        layout=body.layout,
        eco_num=body.eco_num,
        source_namespace=body.source_namespace,
    )
    with db.connect() as conn:
        res = put_cas_chunks_batch(
            conn,
            settings.db_schema,
            project_id=scope["native_project_id"],
            block_id=scope["native_block_id"],
            area_project_id=scope.get("area_project_id"),
            pack_family=pack_family,
            items=write_items,
            actor=actor,
            skip_server_delta=bool(body.skip_server_delta),
            part_sketches=body.part_sketches,
            part_chain_lens=body.part_chain_lens,
            extra_meta_by_sha=extra_meta_by_sha or None,
        )
    return len(write_items), res


def fetch_cas_chunks_or_digests_common(
    db: Any,
    settings: Any,
    *,
    body: Any,
    scope_not_found_msg: str,
    allowed_digest_family: str,
    digest_only_msg: str,
    digest_not_found_prefix: str,
    forbidden_digest_msg: str,
    is_valid_digest_frame: Callable[[bytes], bool],
    index_artifact_kind: str | None = None,
) -> bytes:
    """Shared CAS batch fetch serving either L0 targets (`purpose='reverse_delta'`) or overlay digest shards (`purpose='digest'`)."""
    resolved = resolve_project_block_loose(db, body)
    if resolved is None:
        raise DomainError(scope_not_found_msg, code="scope_not_found", status_code=404)
    _, _, native_pid, native_bid, _, _, _ = resolved
    req_shas = list(dict.fromkeys(s.strip().lower() for s in body.sha256s if isinstance(s, str) and len(s.strip()) == 64))
    req_aids: list[UUID] = []
    for raw_aid in body.artifact_ids or ():
        try:
            req_aids.append(UUID(str(raw_aid)))
        except (ValueError, TypeError):
            pass

    if body.purpose == "reverse_delta":
        if not req_shas and not req_aids:
            raise DomainError("At least one valid SHA-256 or artifact_id is required.", code="invalid_request", status_code=422)
        entries: list[tuple[str, bytes]] = []
        seen_shas: set[str] = set()
        with db.connect() as conn:
            if req_shas:
                found = read_raw_cas_l0_chunks(
                    conn,
                    settings.db_schema,
                    project_id=native_pid,
                    block_id=native_bid,
                    pack_family=body.pack_family,
                    sha256_hexes=req_shas,
                )
                for sh in req_shas:
                    raw = found.get(sh)
                    if raw is not None and sh not in seen_shas:
                        seen_shas.add(sh)
                        entries.append((sh, raw))
            if req_aids:
                tbl_ok = conn.execute(
                    "SELECT to_regclass(%s) IS NOT NULL AS ok", (f"{settings.db_schema}.di_design_artifact",)
                ).fetchone()
                use_fb = should_write_temp_fallback(bool(tbl_ok and tbl_ok["ok"]))
                if not use_fb and tbl_ok and tbl_ok["ok"]:
                    tbl = sql.Identifier(settings.db_schema, "di_design_artifact")
                    if index_artifact_kind:
                        irows = conn.execute(
                            sql.SQL(
                                "SELECT encode(sha256, 'hex') AS sha_hex, artifact_bytes FROM {} "
                                "WHERE id = ANY(%s) AND project_id=%s AND block_id=%s AND artifact_kind=%s "
                                "AND state='active' AND COALESCE(metadata->>'delta_magic', '') <> 'DAFPDLT1'"
                            ).format(tbl),
                            (req_aids, native_pid, native_bid, index_artifact_kind),
                        ).fetchall()
                    else:
                        irows = conn.execute(
                            sql.SQL(
                                "SELECT encode(sha256, 'hex') AS sha_hex, artifact_bytes FROM {} "
                                "WHERE id = ANY(%s) AND project_id=%s AND block_id=%s "
                                "AND state='active' AND COALESCE(metadata->>'delta_magic', '') <> 'DAFPDLT1'"
                            ).format(tbl),
                            (req_aids, native_pid, native_bid),
                        ).fetchall()
                    for ir in irows:
                        raw = bytes(ir["artifact_bytes"]) if ir.get("artifact_bytes") is not None else b""
                        sh = str(ir.get("sha_hex") or "").lower()
                        if raw and len(sh) == 64 and not is_cas_delta_bytes(raw) and sh not in seen_shas:
                            seen_shas.add(sh)
                            entries.append((sh, raw))
                else:
                    tr_ok = conn.execute(
                        "SELECT to_regclass(%s) IS NOT NULL AS ok", (f"{settings.db_schema}.di_area_power_tracking_record",)
                    ).fetchone()
                    if tr_ok and tr_ok["ok"]:
                        tr_tbl = sql.Identifier(settings.db_schema, "di_area_power_tracking_record")
                        trows = conn.execute(
                            sql.SQL(
                                "SELECT payload FROM {} WHERE id = ANY(%s) AND record_type='fp_temp_artifact' AND state='active' "
                                "AND payload->>'project_id'=%s AND payload->>'block_id'=%s "
                                "AND COALESCE(payload->'metadata'->>'delta_magic', '') <> 'DAFPDLT1'"
                            ).format(tr_tbl),
                            (req_aids, native_pid, native_bid),
                        ).fetchall()
                        for tr in trows:
                            p = tr.get("payload") or {}
                            if index_artifact_kind and p.get("artifact_kind") != index_artifact_kind:
                                continue
                            b64 = p.get("artifact_bytes_b64")
                            sh = str(p.get("sha256") or "").lower()
                            if isinstance(b64, str) and len(sh) == 64 and sh not in seen_shas:
                                raw = base64.b64decode(b64.encode("ascii"))
                                if raw and not is_cas_delta_bytes(raw):
                                    seen_shas.add(sh)
                                    entries.append((sh, raw))
        return pack_cas_chunk_batch(entries)

    if body.pack_family != allowed_digest_family:
        raise DomainError(digest_only_msg, code="invalid_request", status_code=422)
    if not req_shas:
        raise DomainError("At least one valid SHA-256 is required.", code="invalid_request", status_code=422)

    with db.connect() as conn:
        found = read_cas_chunk_bytes(
            conn,
            settings.db_schema,
            project_id=native_pid,
            block_id=native_bid,
            pack_family=body.pack_family,
            sha256_hexes=req_shas,
        )

    entries = []
    for sh in req_shas:
        raw = found.get(sh)
        if raw is None:
            raise DomainError(f"{digest_not_found_prefix} {sh[:12]} not found.", code="digest_not_found", status_code=404)
        if not is_valid_digest_frame(raw):
            raise DomainError(forbidden_digest_msg, code="forbidden_artifact_type", status_code=403)
        entries.append((sh, raw))
    return pack_cas_chunk_batch(entries)


def ingest_cas_reverse_deltas_batch_common(
    db: Any,
    settings: Any,
    *,
    raw_bytes: bytes,
    body: Any,
    actor: str,
) -> dict[str, Any]:
    """Shared Step-3 VWP-computed `DAFPDLT1` reverse-delta commit onto active L0 parts & pack indices."""
    unpacked = unpack_cas_chunk_batch(raw_bytes)
    by_phys_sha: dict[str, bytes] = {psh.lower(): dbytes for psh, dbytes in unpacked}
    consumed_phys: set[str] = set()
    index_entries: list[tuple[UUID, UUID, bytes]] = []
    for lk in body.index_links or ():
        if not isinstance(lk, dict):
            continue
        try:
            t_uid = UUID(str(lk.get("target_artifact_id") or ""))
            b_uid = UUID(str(lk.get("base_artifact_id") or ""))
        except (ValueError, TypeError):
            continue
        d_sha = str(lk.get("delta_sha256") or "").lower()
        dbytes = by_phys_sha.get(d_sha)
        if dbytes is not None and is_cas_delta_bytes(dbytes):
            consumed_phys.add(d_sha)
            index_entries.append((t_uid, b_uid, dbytes))

    part_entries: list[tuple[str, bytes]] = []
    for psh, dbytes in unpacked:
        if psh.lower() in consumed_phys or not is_cas_delta_bytes(dbytes):
            continue
        _, _, orig_sha = inspect_cas_delta_header(dbytes)
        part_entries.append((orig_sha, dbytes))

    freeze_idx_uids: list[UUID] = []
    for raw_fid in body.freeze_index_ids or ():
        try:
            freeze_idx_uids.append(UUID(str(raw_fid)))
        except (ValueError, TypeError):
            pass

    scope = resolve_floorplan_scope(
        db,
        project=body.project,
        block=body.block,
        version=body.version,
        net_ver=body.net_ver,
        revision=body.revision,
        layout=body.layout,
        eco_num=body.eco_num,
        source_namespace=body.source_namespace,
    )
    ak = cas_artifact_kind(body.pack_family)
    with db.connect() as conn:
        tbl_ok = conn.execute(
            "SELECT to_regclass(%s) IS NOT NULL AS ok", (f"{settings.db_schema}.di_design_artifact",)
        ).fetchone()
        use_fb = should_write_temp_fallback(bool(tbl_ok and tbl_ok["ok"]))
        res = apply_reverse_deltas_batch(
            conn,
            settings.db_schema,
            project_id=scope["native_project_id"],
            block_id=scope["native_block_id"],
            pack_family=body.pack_family,
            delta_entries=part_entries,
            freeze_shas=body.freeze_shas,
            index_delta_entries=index_entries,
            freeze_index_ids=freeze_idx_uids,
            artifact_kind=ak,
            use_temp_fallback=use_fb,
            actor=actor,
        )
    return {"pack_family": body.pack_family, **res}


# ── Floorplan CAS & `net_route_pack` Entrypoints ──────────────────────────────

def _find_prev_floorplan_pack_targets(
    conn: Any,
    schema: str,
    *,
    area_project_id: UUID,
    area_block_id: UUID,
    native_project_id: str,
    native_block_id: str,
    net_ver: str | None,
    revision: str | None,
    cur_eco: str | None,
    pack_family: str,
    want_index_plan: bool = False,
    want_net_route_seed: bool = False,
) -> tuple[list[str], dict[str, Any] | None, dict[str, Any] | None, dict[str, Any] | None]:
    """Return `(preferred_target_shas, prev_index_info, ckpt_index_info, net_route_seed)` from same-revision ECO history."""
    payload_key = "net_route_pack" if pack_family == "net_route" else pack_family
    nv_norm = (net_ver or "").strip()
    rev_norm = (revision or "").strip()
    cur_eco_norm = (cur_eco or "").strip().lower()

    tr_tbl = sql.Identifier(schema, "di_area_power_tracking_record")
    rows = conn.execute(
        sql.SQL(
            "SELECT id, payload FROM {} "
            "WHERE record_type='fp_version' AND state='active' "
            "AND project_id=%s AND block_id=%s "
            "ORDER BY COALESCE(updated_at, created_at) DESC LIMIT 80"
        ).format(tr_tbl),
        (area_project_id, area_block_id),
    ).fetchall()

    art_exists_row = conn.execute("SELECT to_regclass(%s) IS NOT NULL AS ok", (f"{schema}.di_design_artifact",)).fetchone()
    has_art = bool(art_exists_row and art_exists_row["ok"])
    art_tbl = sql.Identifier(schema, "di_design_artifact") if has_art else None

    preferred_shas: list[str] = []
    net_route_seed: dict[str, Any] | None = None
    candidate_index_ids: list[UUID] = []

    for r in rows:
        p = r.get("payload") or {}
        if not isinstance(p, dict):
            continue
        if nv_norm and str(p.get("net_ver") or "").strip() != nv_norm:
            continue
        if rev_norm and str(p.get("revision") or "").strip() != rev_norm:
            continue
        row_eco = str(p.get("eco_num") or p.get("design_stage") or "").strip().lower()
        if cur_eco_norm and row_eco == cur_eco_norm:
            continue
        pk = p.get(payload_key)
        if not isinstance(pk, dict):
            continue

        raw_idx_id = pk.get("index_artifact_id")
        if raw_idx_id:
            try:
                candidate_index_ids.append(UUID(str(raw_idx_id)))
            except (ValueError, TypeError):
                pass

        if not preferred_shas:
            if pack_family == "net_route":
                if raw_idx_id and has_art and art_tbl is not None:
                    try:
                        idx_uid = UUID(str(raw_idx_id))
                        arow = conn.execute(
                            sql.SQL("SELECT id, metadata, artifact_bytes FROM {} WHERE id=%s AND state='active'").format(art_tbl),
                            (idx_uid,),
                        ).fetchone()
                        if arow and arow.get("artifact_bytes"):
                            idx_b = bytes(arow["artifact_bytes"])
                            if is_cas_delta_bytes(idx_b):
                                idx_b = resolve_cas_artifact_bytes(
                                    conn,
                                    schema,
                                    raw_bytes=idx_b,
                                    metadata=arow.get("metadata") if isinstance(arow.get("metadata"), dict) else None,
                                    artifact_id=arow["id"],
                                    project_id=native_project_id,
                                    block_id=native_block_id,
                                    pack_family="net_route",
                                )
                            parsed_nr = decode_net_route_index_artifact(idx_b)
                            preferred_shas = [ck.sha256 for ck in parsed_nr.chunks]
                            if want_net_route_seed:
                                net_route_seed = {
                                    "via_masters": list(parsed_nr.via_masters),
                                    "taper_widths_um": list(parsed_nr.taper_widths_um),
                                    "ndr_names": [rule.name for rule in parsed_nr.ndr_rules],
                                }
                    except Exception:
                        pass
            else:
                parts_list = pk.get("parts") or ()
                direct_shas: list[str] = []
                need_ids: list[UUID] = []
                for part in parts_list:
                    if not isinstance(part, dict):
                        continue
                    sh = str(part.get("sha256") or "").lower()
                    if len(sh) == 64:
                        direct_shas.append(sh)
                    elif part.get("artifact_id"):
                        try:
                            need_ids.append(UUID(str(part["artifact_id"])))
                        except (ValueError, TypeError):
                            pass
                if direct_shas:
                    preferred_shas = direct_shas
                elif need_ids and has_art and art_tbl is not None:
                    prows = conn.execute(
                        sql.SQL(
                            "SELECT COALESCE(metadata->>'sha256', encode(sha256, 'hex')) AS logical_sha "
                            "FROM {} WHERE id = ANY(%s) AND state='active'"
                        ).format(art_tbl),
                        (need_ids,),
                    ).fetchall()
                    preferred_shas = [
                        str(pr["logical_sha"]).lower()
                        for pr in prows
                        if pr.get("logical_sha") and len(str(pr["logical_sha"])) == 64
                    ]
        if preferred_shas and not want_index_plan:
            break

    prev_index_info: dict[str, Any] | None = None
    ckpt_index_info: dict[str, Any] | None = None
    if want_index_plan and candidate_index_ids and has_art and art_tbl is not None:
        uniq_ids = list(dict.fromkeys(candidate_index_ids))
        irows = conn.execute(
            sql.SQL(
                "SELECT id, encode(sha256, 'hex') AS sha_hex, byte_length, metadata FROM {} "
                "WHERE id = ANY(%s) AND state='active' "
                "AND COALESCE(metadata->>'delta_magic', '') <> 'DAFPDLT1'"
            ).format(art_tbl),
            (uniq_ids,),
        ).fetchall()
        by_uid = {r["id"]: r for r in irows}
        for uid in uniq_ids:
            ir = by_uid.get(uid)
            if ir is None:
                continue
            m = ir.get("metadata") if isinstance(ir.get("metadata"), dict) else {}
            info = {
                "id": str(ir["id"]),
                "sha256": str(m.get("sha256") or ir.get("sha_hex") or "").lower(),
                "byte_length": int(m.get("logical_byte_length") or ir.get("byte_length") or 0),
                "rev_chain_len": max(0, int(m.get("rev_chain_len") or 0)),
                "rev_checkpoint": bool(m.get("rev_checkpoint", False)),
            }
            if info["rev_checkpoint"]:
                if ckpt_index_info is None:
                    ckpt_index_info = info
            elif prev_index_info is None:
                prev_index_info = info
            if prev_index_info is not None and ckpt_index_info is not None:
                break

    return preferred_shas, prev_index_info, ckpt_index_info, net_route_seed


def check_missing_floorplan_cas_chunks(
    db: Any,
    settings: Any,
    body: FloorplanCasMissingInput,
) -> dict[str, Any]:
    """Step 1 of CAS chunk upload: return missing SHAs plus optional lightweight VWP reverse-delta & index plan."""
    _require_cas_pack_family_enabled(body.pack_family)
    try:
        scope = resolve_floorplan_scope(
            db,
            project=body.project,
            block=body.block,
            version=body.version,
            net_ver=body.net_ver,
            revision=body.revision,
            layout=body.layout,
            eco_num=body.eco_num,
            source_namespace=body.source_namespace,
        )
        area_pid = scope["area_project_id"]
        area_bid = scope["area_block_id"]
        native_pid = scope["native_project_id"]
        native_bid = scope["native_block_id"]
        net_ver = scope["net_ver"]
        revision = scope["revision"]
        eco_num = scope["eco_num"]
    except DomainError:
        if not body.want_net_route_seed:
            raise
        resolved = resolve_project_block_loose(db, body)
        if resolved is None:
            return {
                "backend": "design_artifact",
                "pack_family": body.pack_family,
                "total": 0,
                "existing_count": 0,
                "missing_count": 0,
                "existing_sha256s": [],
                "missing_sha256s": [],
                "net_route_seed": None,
            }
        area_pid, area_bid, native_pid, native_bid, net_ver, revision, eco_num = resolved

    unique_shas = list(dict.fromkeys(s.strip().lower() for s in body.sha256s if s and len(s.strip()) == 64))
    want_prev = bool(body.want_reverse_plan or body.want_index_plan or body.want_net_route_seed)

    def _find_prev(conn: Any) -> tuple[list[str], dict[str, Any] | None, dict[str, Any] | None, dict[str, Any] | None]:
        if not want_prev:
            return [], None, None, None
        return _find_prev_floorplan_pack_targets(
            conn,
            settings.db_schema,
            area_project_id=area_pid,
            area_block_id=area_bid,
            native_project_id=native_pid,
            native_block_id=native_bid,
            net_ver=net_ver,
            revision=revision,
            cur_eco=eco_num,
            pack_family=body.pack_family,
            want_index_plan=body.want_index_plan,
            want_net_route_seed=body.want_net_route_seed,
        )

    backend, existing, missing, reverse_plan, index_plan, net_route_seed = check_missing_cas_chunks_common(
        db,
        settings,
        area_project_id=area_pid,
        area_block_id=area_bid,
        native_project_id=native_pid,
        native_block_id=native_bid,
        net_ver=net_ver,
        revision=revision,
        eco_num=eco_num,
        pack_family=body.pack_family,
        unique_shas=unique_shas,
        want_reverse_plan=body.want_reverse_plan,
        want_index_plan=body.want_index_plan,
        checkpoint_stride=body.checkpoint_stride,
        part_sketches=body.part_sketches,
        part_sizes=body.part_sizes,
        index_sha256=body.index_sha256,
        find_prev_targets=_find_prev,
    )
    out: dict[str, Any] = {
        "backend": backend,
        "pack_family": body.pack_family,
        "total": len(unique_shas),
        "existing_count": len(existing),
        "missing_count": len(missing),
        "existing_sha256s": sorted(existing),
        "missing_sha256s": missing,
    }
    if reverse_plan is not None:
        out["reverse_plan"] = reverse_plan
    if index_plan is not None:
        out["index_plan"] = index_plan
    if body.want_net_route_seed:
        out["net_route_seed"] = net_route_seed
    return out


def ingest_floorplan_cas_chunks_batch(
    db: Any,
    settings: Any,
    raw_bytes: bytes,
    filename: str,
    body: FloorplanCasBatchInput,
    actor: str,
) -> dict[str, Any]:
    """Step 2 of CAS chunk upload: validate & store a `DAFPBAT1` batch of missing chunks idempotently."""
    _require_cas_pack_family_enabled(body.pack_family)
    reject_raw_def_or_lef(raw_bytes, filename)
    std_spec = _STANDARD_PACK_SPECS_BY_FAMILY.get(body.pack_family)

    def _validate(_idx: int, _sha_hex: str, chunk_payload: bytes) -> tuple[int, dict[str, Any] | None]:
        if body.pack_family == "net_route":
            _, atype, codec_code, _ = unpack_net_route_frame(chunk_payload)
            if atype == NET_ROUTE_ARTIFACT_TYPE_CHUNK:
                return codec_code, None
            if atype == NET_ROUTE_ARTIFACT_TYPE_TOMBSTONE:
                decode_net_route_tombstone_artifact(chunk_payload)
                return codec_code, {"artifact_type": "tombstone"}
            if atype == NET_ROUTE_ARTIFACT_TYPE_DIGEST:
                validate_net_route_digest_artifact(chunk_payload)
                return codec_code, {"artifact_type": "digest"}
            raise DomainError(
                "CAS net_route batch entry is not a valid DAFPNET1 chunk/tombstone/digest artifact.",
                code="invalid_net_route_pack",
                status_code=422,
            )
        if std_spec is not None:
            reject_raw_def_or_lef(chunk_payload, filename)
            _, frame_type, _ = std_spec.unpack_frame(chunk_payload)
            if frame_type != std_spec.part_frame_type:
                raise DomainError(
                    f"CAS {body.pack_family} batch entry is not a valid {std_spec.label_lower} part artifact.",
                    code=std_spec.invalid_code,
                    status_code=422,
                )
        return 1, None

    cnt, res = ingest_cas_chunks_batch_common(
        db,
        settings,
        raw_bytes=raw_bytes,
        body=body,
        pack_family=body.pack_family,
        actor=actor,
        validate_entry=_validate,
    )
    return {
        "pack_family": body.pack_family,
        "chunk_count": cnt,
        **res,
    }


def _trim_superseded_net_route_digests(
    db: Any,
    conn: Any,
    schema: str,
    *,
    area_project_id: UUID,
    area_block_id: UUID,
    keep_fp_id: UUID,
    net_ver: str | None,
    revision: str | None,
    includes_clock_nets: bool,
    new_depth: int,
    actor: str,
) -> None:
    """Detach superseded `digest_shas` on older anchor fp_versions in the same revision (rolling GC)."""
    tr_tbl = sql.Identifier(schema, "di_area_power_tracking_record")
    rows = conn.execute(
        sql.SQL(
            "SELECT id, version_id, upload_id, payload FROM {} "
            "WHERE record_type='fp_version' AND state='active' "
            "AND project_id=%s AND block_id=%s AND id <> %s"
        ).format(tr_tbl),
        (area_project_id, area_block_id, keep_fp_id),
    ).fetchall()
    nv_norm = (net_ver or "").strip()
    rev_norm = (revision or "").strip()
    for r in rows:
        p = r.get("payload") or {}
        if not isinstance(p, dict):
            continue
        if (str(p.get("net_ver") or "").strip() != nv_norm) or (str(p.get("revision") or "").strip() != rev_norm):
            continue
        nrp = p.get("net_route_pack")
        if not isinstance(nrp, dict) or not nrp.get("digest_shas"):
            continue
        if bool(nrp.get("includes_clock_nets", False)) != bool(includes_clock_nets):
            continue
        old_depth = int(nrp.get("overlay_depth") or 0)
        if new_depth == 0 or old_depth >= new_depth:
            new_nrp = dict(nrp, digest_shas=[])
            new_p = dict(p, net_route_pack=new_nrp)
            db.update_record(
                conn,
                r["id"],
                actor,
                version_id=r["version_id"],
                upload_id=r["upload_id"],
                payload=new_p,
            )


def ingest_floorplan_net_route_pack(
    db: Any,
    settings: Any,
    raw_bytes: bytes,
    filename: str,
    body: FloorplanNetRoutePackInput,
    actor: str,
) -> dict[str, Any]:
    """Step 3: Validate and commit a `DAFPNET1` v1 index manifest after verifying all referenced CAS chunks exist."""
    if not is_net_route_pack_enabled():
        raise DomainError("Floorplan net-route pack ingestion is disabled.", code="net_route_pack_disabled", status_code=503)

    reject_raw_def_or_lef(raw_bytes, filename)
    _, frame_type, _, _ = unpack_net_route_frame(raw_bytes)
    if frame_type != NET_ROUTE_ARTIFACT_TYPE_INDEX:
        raise DomainError("Expected DAFPNET1 index artifact.", code="invalid_net_route_pack", status_code=422)

    digest_bytes = sha256(raw_bytes).digest()
    actual_sha = digest_bytes.hex()
    if actual_sha != body.sha256:
        raise DomainError("Net-route pack SHA-256 checksum mismatch.", code="sha256_mismatch", status_code=422)

    scope = resolve_floorplan_scope(
        db,
        project=body.project,
        block=body.block,
        version=body.version,
        net_ver=body.net_ver,
        revision=body.revision,
        layout=body.layout,
        eco_num=body.eco_num,
        source_namespace=body.source_namespace,
    )
    stage = scope["stage"]
    stage_db = stage or ""
    fp_ver_tag = format_catalog_fp_ver(
        net_ver=scope["net_ver"],
        revision=scope["revision"],
        layout=scope["layout"],
        eco_num=scope["eco_num"],
    )

    parsed_index = decode_net_route_index_artifact(raw_bytes)
    if parsed_index.pack_id != body.pack_id:
        raise DomainError("Net-route pack index pack_id does not match metadata.", code="invalid_net_route_pack", status_code=422)
    if parsed_index.fp_ver != fp_ver_tag:
        raise DomainError("Net-route pack index version label does not match resolved catalog version.", code="invalid_net_route_pack", status_code=422)
    if (parsed_index.design_stage or "") != stage_db:
        raise DomainError("Net-route pack index design_stage does not match resolved eco_num stage.", code="invalid_net_route_pack", status_code=422)
    if len(parsed_index.chunks) != body.chunk_count:
        raise DomainError("Net-route pack index chunk_count does not match metadata.", code="invalid_net_route_pack", status_code=422)

    view_name = f"net_route_pack:{body.pack_id}:index"
    fp_key = _version_record_dedupe_key(scope["area_project_id"], scope["area_block_id"], scope["area_version_id"])
    version_tag = scope["native_version_id"]
    art_meta = {
        "fp_ver": fp_ver_tag,
        "design_stage": stage,
        "pack_id": body.pack_id,
        "pack_family": "net_route",
        "artifact_type": "index",
        "chunk_count": len(parsed_index.chunks),
        "format_version": body.format_version,
        "sha256": actual_sha,
        "logical_byte_length": len(raw_bytes),
        "delta_depth": 0,
        "rev_chain_len": max(0, int(body.rev_chain_len or 0)),
    }

    with db.connect() as conn:
        advisory_lock(conn, fp_key)
        existing_fp = existing_dedupe(db, conn, "fp_version", fp_key, lock=True)
        if existing_fp is None:
            raise DomainError(
                "Master scene for this catalog version must be uploaded before net-route pack artifacts.",
                code="fp_version_not_found",
                status_code=409,
            )

        schema = settings.db_schema
        chunk_shas = [c.sha256 for c in parsed_index.chunks]
        clean_digest_shas = list(
            dict.fromkeys(s.strip().lower() for s in (body.digest_shas or []) if isinstance(s, str) and len(s.strip()) == 64)
        )
        required_shas: list[str] = list(chunk_shas)
        if parsed_index.overlay is not None:
            required_shas.append(parsed_index.overlay.parent_index_sha256)
            required_shas.append(parsed_index.overlay.base_index_sha256)
            if parsed_index.overlay.tombstone_sha256:
                required_shas.append(parsed_index.overlay.tombstone_sha256)
        required_shas.extend(clean_digest_shas)
        required_unique = list(dict.fromkeys(required_shas))
        cas_backend, existing_chunks = find_existing_cas_chunks(
            conn,
            schema,
            project_id=scope["native_project_id"],
            block_id=scope["native_block_id"],
            pack_family="net_route",
            sha256_hexes=required_unique,
        )
        missing_shas = [h for h in required_unique if h not in existing_chunks]
        if missing_shas:
            raise DomainError(
                f"Net-route pack is missing {len(missing_shas)} CAS artifact(s); upload missing chunks/tombstones/digests via /chunks/batch first.",
                code="net_route_pack_incomplete",
                status_code=409,
            )

        if parsed_index.overlay is not None or clean_digest_shas:
            put_cas_chunks_batch(
                conn,
                schema,
                project_id=scope["native_project_id"],
                block_id=scope["native_block_id"],
                area_project_id=scope["area_project_id"],
                pack_family="net_route",
                items=[
                    CasChunkWriteItem(
                        sha256_hex=actual_sha,
                        chunk_bytes=raw_bytes,
                        codec=1,
                        raw_byte_length=len(raw_bytes),
                    )
                ],
                actor=actor,
                skip_server_delta=True,
                extra_meta_by_sha={actual_sha: {"artifact_type": "index"}},
            )

        tbl_exists_row = conn.execute("SELECT to_regclass(%s) IS NOT NULL AS ok", (f"{schema}.di_design_artifact",)).fetchone()
        table_exists = bool(tbl_exists_row and tbl_exists_row["ok"])
        use_temp = should_write_temp_fallback(table_exists)

        reused_idx = _find_or_reactivate_pack_index(
            conn,
            schema,
            use_temp=use_temp,
            native_project_id=scope["native_project_id"],
            native_block_id=scope["native_block_id"],
            version_tag=version_tag,
            stage_db=stage_db,
            artifact_kind="routing",
            view_name=view_name,
            digest_bytes=digest_bytes,
        )
        art = reused_idx if reused_idx is not None else _insert_pack_artifact_row(
            conn,
            schema,
            scope=scope,
            fp_ver_tag=fp_ver_tag,
            version_tag=version_tag,
            stage=stage,
            tool_name=body.tool_name,
            artifact_kind="routing",
            view_name=view_name,
            title=f"Net route pack index ({fp_ver_tag})",
            metadata=art_meta,
            filename=filename,
            raw_bytes=raw_bytes,
            actor=actor,
        )

        prune_res = _archive_and_prune_superseded_packs(
            conn,
            schema,
            table_exists=table_exists,
            use_temp=use_temp,
            native_project_id=scope["native_project_id"],
            native_block_id=scope["native_block_id"],
            version_tag=version_tag,
            stage_db=stage_db,
            artifact_kind="routing",
            pack_prefix="net_route_pack",
            keep_pack_id=body.pack_id,
            keep_ids=[art["id"]],
            actor=actor,
        )

        t = parsed_index.totals
        ov = parsed_index.overlay
        ov_depth = int(ov.depth) if ov is not None else 0
        tomb_bytes_len = int(ov.tombstone_byte_length) if ov is not None else 0
        own_net_cnt = int(ov.own_net_count) if ov is not None else int(t.net_count)
        net_route_pack_summary = {
            "pack_id": body.pack_id,
            "format_version": parsed_index.format_version,
            "design_stage": stage,
            "index_artifact_id": str(art["id"]),
            "index_sha256": actual_sha,
            "cas_backend": cas_backend,
            "source_tool": parsed_index.source_tool,
            "includes_clock_nets": parsed_index.includes_clock_nets,
            "die_bbox_um": list(parsed_index.die_bbox_um),
            "dbu_per_micron": float(parsed_index.dbu_per_micron),
            "metal_layers": parsed_index.metal_layers,
            "ndr_rule_count": len(parsed_index.ndr_rules),
            "chunk_count": t.chunk_count,
            "net_count": t.net_count,
            "own_net_count": own_net_cnt,
            "segment_count": t.segment_count,
            "via_total_count": t.via_total_count,
            "via_exception_count": t.via_exception_count,
            "ndr_net_count": t.ndr_net_count,
            "taper_exception_count": t.taper_exception_count,
            "compressed_chunk_bytes": t.compressed_chunk_bytes,
            "uncompressed_chunk_bytes": t.uncompressed_chunk_bytes,
            "tombstone_bytes": tomb_bytes_len,
            "index_bytes": len(raw_bytes),
            "total_bytes": len(raw_bytes) + t.compressed_chunk_bytes + tomb_bytes_len,
            "total_wirelength_um": t.total_wirelength_um,
            "overlay_depth": ov_depth,
            "parent_index_sha256": ov.parent_index_sha256 if ov is not None else None,
            "base_index_sha256": ov.base_index_sha256 if ov is not None else actual_sha,
            "tombstone_sha256": ov.tombstone_sha256 if ov is not None else None,
            "ancestor_layer_net_counts": list(ov.ancestor_layer_net_counts) if ov is not None else [],
            "parent_fp_ver": ov.parent_fp_ver if ov is not None else None,
            "digest_shas": clean_digest_shas,
        }
        updated_payload = dict(existing_fp["payload"] or {})
        updated_payload["net_route_pack"] = net_route_pack_summary
        prev_kpi = dict(updated_payload.get("step_kpi") or {})
        prev_kpi.update(
            has_net_route_pack=True,
            net_route_net_count=int(t.net_count),
            net_route_segment_count=int(t.segment_count),
            net_route_chunk_count=int(t.chunk_count),
        )
        updated_payload["step_kpi"] = prev_kpi
        db.update_record(
            conn,
            existing_fp["id"],
            actor,
            version_id=existing_fp["version_id"],
            upload_id=existing_fp["upload_id"],
            payload=updated_payload,
        )

        if clean_digest_shas:
            _trim_superseded_net_route_digests(
                db,
                conn,
                schema,
                area_project_id=scope["area_project_id"],
                area_block_id=scope["area_block_id"],
                keep_fp_id=existing_fp["id"],
                net_ver=scope["net_ver"],
                revision=scope["revision"],
                includes_clock_nets=bool(parsed_index.includes_clock_nets),
                new_depth=ov_depth,
                actor=actor,
            )

        return {
            "fp_version_id": existing_fp["id"],
            "version_id": scope["area_version_id"],
            "eco_num": scope["eco_num"],
            "stage": stage,
            "fp_ver": fp_ver_tag,
            "artifact_id": art["id"],
            "pack_id": body.pack_id,
            "cas_backend": cas_backend,
            "artifact_type": "index",
            "activated": True,
            "deduplicated": art["deduplicated"],
            "pruned_count": prune_res["pruned_count"],
            "pruned_bytes": prune_res["pruned_bytes"],
            "net_route_pack": net_route_pack_summary,
        }


def list_floorplan_net_route_anchors(
    db: Any,
    settings: Any,
    body: FloorplanNetRouteAnchorsInput,
) -> dict[str, Any]:
    """Return active overlay anchor candidates (with rolling `digest_shas`) for the same revision."""
    if not is_net_route_pack_enabled():
        raise DomainError("Floorplan net-route pack ingestion is disabled.", code="net_route_pack_disabled", status_code=503)
    resolved = resolve_project_block_loose(db, body)
    if resolved is None:
        return {"anchors": [], "max_depth": int(body.max_depth)}
    area_pid, area_bid, native_pid, native_bid, net_ver, revision, cur_eco = resolved
    nv_norm = (net_ver or "").strip()
    rev_norm = (revision or "").strip()
    cur_eco_norm = (cur_eco or "").strip().lower()
    schema = settings.db_schema
    seen_depths: set[int] = set()

    with db.connect() as conn:
        tr_tbl = sql.Identifier(schema, "di_area_power_tracking_record")
        rows = conn.execute(
            sql.SQL(
                "SELECT id, updated_at, created_at, payload FROM {} "
                "WHERE record_type='fp_version' AND state='active' "
                "AND project_id=%s AND block_id=%s "
                "ORDER BY COALESCE(updated_at, created_at) DESC LIMIT 200"
            ).format(tr_tbl),
            (area_pid, area_bid),
        ).fetchall()

        raw_cands: list[tuple[int, int, dict[str, Any]]] = []
        all_check_shas: list[str] = []
        for rank_rev, row in enumerate(rows):
            p = row.get("payload") or {}
            if not isinstance(p, dict):
                continue
            if nv_norm and str(p.get("net_ver") or "").strip() != nv_norm:
                continue
            if rev_norm and str(p.get("revision") or "").strip() != rev_norm:
                continue
            row_eco = str(p.get("eco_num") or p.get("design_stage") or "").strip().lower()
            if cur_eco_norm and row_eco == cur_eco_norm:
                continue
            nrp = p.get("net_route_pack")
            if not isinstance(nrp, dict):
                continue
            dshas = [str(s).lower() for s in (nrp.get("digest_shas") or []) if isinstance(s, str) and len(s) == 64]
            idx_sha = str(nrp.get("index_sha256") or "").lower()
            base_sha = str(nrp.get("base_index_sha256") or idx_sha).lower()
            if not dshas or len(idx_sha) != 64 or len(base_sha) != 64:
                continue
            if bool(nrp.get("includes_clock_nets", False)) != bool(body.includes_clock_nets):
                continue
            adepth = int(nrp.get("overlay_depth") or 0)
            if adepth < 0 or adepth >= int(body.max_depth) or adepth in seen_depths:
                continue
            anc_counts = list(nrp.get("ancestor_layer_net_counts") or [])
            if len(anc_counts) != adepth:
                continue
            own_cnt = int(nrp.get("own_net_count") if nrp.get("own_net_count") is not None else nrp.get("net_count", 0))
            cand = {
                "fp_ver": str(p.get("fp_ver") or ""),
                "eco_num": p.get("eco_num"),
                "pack_id": str(nrp.get("pack_id") or ""),
                "index_sha256": idx_sha,
                "base_index_sha256": base_sha,
                "depth": adepth,
                "ancestor_layer_net_counts": [int(x) for x in anc_counts],
                "own_net_count": own_cnt,
                "effective_net_count": int(nrp.get("net_count") or own_cnt),
                "includes_clock_nets": bool(nrp.get("includes_clock_nets", False)),
                "die_bbox_um": nrp.get("die_bbox_um"),
                "dbu_per_micron": nrp.get("dbu_per_micron"),
                "digest_shas": dshas,
                "order_rank": 10_000 - rank_rev,
            }
            seen_depths.add(adepth)
            raw_cands.append((adepth, rank_rev, cand))
            all_check_shas.append(idx_sha)
            all_check_shas.extend(dshas)

        valid_anchors = verify_overlay_anchor_candidates(
            conn,
            schema,
            native_project_id=native_pid,
            native_block_id=native_bid,
            pack_family="net_route",
            raw_cands=raw_cands,
            all_check_shas=all_check_shas,
        )

    return {
        "project": body.project,
        "block": body.block,
        "net_ver": net_ver,
        "revision": revision,
        "max_depth": int(body.max_depth),
        "anchors": valid_anchors,
    }


def fetch_floorplan_cas_digest_batch(
    db: Any,
    settings: Any,
    body: FloorplanCasFetchInput,
) -> bytes:
    """Serve either legacy `NETD` digest shards (`purpose='digest'`) OR raw L0 targets for VWP Reverse Delta (`purpose='reverse_delta'`)."""
    _require_cas_pack_family_enabled(body.pack_family)
    return fetch_cas_chunks_or_digests_common(
        db,
        settings,
        body=body,
        scope_not_found_msg="Project/block scope not found for CAS fetch.",
        allowed_digest_family="net_route",
        digest_only_msg="Digest fetch is only supported for net_route.",
        digest_not_found_prefix="Requested digest shard",
        forbidden_digest_msg="CAS fetch endpoint serves NETD digest artifacts only.",
        is_valid_digest_frame=lambda raw: unpack_net_route_frame(raw)[1] == NET_ROUTE_ARTIFACT_TYPE_DIGEST,
        index_artifact_kind=None,
    )


def ingest_floorplan_reverse_deltas_batch(
    db: Any,
    settings: Any,
    raw_bytes: bytes,
    filename: str,
    body: FloorplanCasReverseDeltaInput,
    actor: str,
) -> dict[str, Any]:
    """Commit VWP-computed `DAFPDLT1` reverse deltas onto active L0 targets with ZERO bridge CPU."""
    _require_cas_pack_family_enabled(body.pack_family)
    reject_raw_def_or_lef(raw_bytes, filename)
    return ingest_cas_reverse_deltas_batch_common(
        db,
        settings,
        raw_bytes=raw_bytes,
        body=body,
        actor=actor,
    )
