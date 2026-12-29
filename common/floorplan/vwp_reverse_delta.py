"""Pure-stdlib + Rust VWP client helper for 16-worker parallel Reverse Delta (`DAFPDLT1`) & local CAS cache.

Strictly free of database driver (`psycopg`) imports so VWP local CLI environments can import it directly.
Shared across all 11 pack families (`net_route`, `netlist_pack`, `cell_pack`, `cell_name_pack`, `pin_pack`,
`pmk_pack`, `cts_pack`, `routing_pack`, `scan_pack`, `timing_pack`, `sdc_pack`) plus pack indices.
"""
from __future__ import annotations

from hashlib import sha256
import os
from pathlib import Path
from typing import Any, Mapping, Sequence

from common.area_power.jsonutil import dumps
from ._rust_accel import get_rust_accel
from .cas_delta_codec import (
    CAS_DELTA_MAX_RATIO,
    CAS_REVERSE_DELTA_DEFAULT_STRIDE,
    compute_cas_part_sketches_batch,
    encode_cas_delta_batch,
)
from .net_route_pack import (
    MAX_NET_ROUTE_BATCH_BYTES,
    pack_cas_chunk_batch,
    unpack_cas_chunk_batch,
)

DEFAULT_REVERSE_DELTA_STRIDE = CAS_REVERSE_DELTA_DEFAULT_STRIDE
DEFAULT_REVERSE_DELTA_MAX_RATIO = CAS_DELTA_MAX_RATIO
DEFAULT_VWP_CAS_CACHE_MIB = 512
_FETCH_BATCH_MAX_ITEMS = 64
_FETCH_BATCH_MAX_BYTES = 8 * 1024 * 1024


def default_vwp_cas_cache_dir() -> Path | None:
    """Resolve bounded user-local VWP CAS cache dir (returns None when explicitly disabled)."""
    env_off = os.environ.get("DESIGN_ATLAS_VWP_CAS_CACHE", "1").strip().lower()
    if env_off in ("0", "false", "no", "off"):
        return None
    custom = os.environ.get("DESIGN_ATLAS_VWP_CAS_CACHE_DIR", "").strip()
    if custom:
        return Path(custom)
    xdg = os.environ.get("XDG_CACHE_HOME", "").strip()
    base = Path(xdg) if xdg else (Path.home() / ".cache")
    return base / "design_atlas" / "vwp_cas"


class VwpCasLocalCache:
    """Bounded user-private (`0o700`) disk LRU cache for L0 CAS chunks & pack indices on VWP workstations."""

    def __init__(self, root: Path | None, *, max_bytes: int = DEFAULT_VWP_CAS_CACHE_MIB * 1024 * 1024) -> None:
        self.root = root
        self.max_bytes = max(16 * 1024 * 1024, int(max_bytes))
        self._enabled = root is not None
        if self.root is not None:
            try:
                self.root.mkdir(parents=True, exist_ok=True, mode=0o700)
                try:
                    os.chmod(self.root, 0o700)
                except OSError:
                    pass
            except OSError:
                self._enabled = False

    def _entry_path(self, pack_family: str, sha_hex: str) -> Path | None:
        if not self._enabled or self.root is None:
            return None
        sh = sha_hex.strip().lower()
        if len(sh) != 64 or not all(c in "0123456789abcdef" for c in sh):
            return None
        safe_pf = "".join(c for c in pack_family if c.isalnum() or c in ("_", "-")) or "cas"
        return self.root / safe_pf / sh[:2] / f"{sh}.bin"

    def get(self, pack_family: str, sha_hex: str) -> bytes | None:
        path = self._entry_path(pack_family, sha_hex)
        if path is None or not path.is_file():
            return None
        try:
            data = path.read_bytes()
            if sha256(data).hexdigest() != sha_hex.strip().lower():
                try:
                    path.unlink(missing_ok=True)
                except OSError:
                    pass
                return None
            try:
                os.utime(path, None)
            except OSError:
                pass
            return data
        except OSError:
            return None

    def put_many(self, pack_family: str, items: Sequence[tuple[str, bytes]]) -> None:
        if not self._enabled or self.root is None or not items:
            return
        pid = os.getpid()
        written_any = False
        for sha_hex, raw in items:
            if not raw or len(raw) > self.max_bytes // 4:
                continue
            path = self._entry_path(pack_family, sha_hex)
            if path is None or path.is_file():
                continue
            try:
                path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
                tmp = path.with_suffix(f".tmp.{pid}")
                tmp.write_bytes(raw)
                os.replace(tmp, path)
                written_any = True
            except OSError:
                continue
        if written_any:
            self._evict_if_needed()

    def _evict_if_needed(self) -> None:
        if not self._enabled or self.root is None:
            return
        try:
            entries: list[tuple[float, int, Path]] = []
            total = 0
            for p in self.root.rglob("*.bin"):
                try:
                    st = p.stat()
                    total += st.st_size
                    entries.append((st.st_mtime, st.st_size, p))
                except OSError:
                    continue
            if total <= self.max_bytes:
                return
            entries.sort(key=lambda t: t[0])
            target_bytes = int(self.max_bytes * 0.85)
            for _, sz, p in entries:
                if total <= target_bytes:
                    break
                try:
                    p.unlink(missing_ok=True)
                    total -= sz
                except OSError:
                    continue
        except OSError:
            pass


def compute_sketches_parallel(parts: Sequence[bytes], *, workers: int = 0) -> list[list[str]]:
    """Compute 16-u64 MinHash sketches for CAS parts in parallel via `cas_delta_codec`."""
    return compute_cas_part_sketches_batch(parts, workers=workers)


def encode_deltas_parallel(
    pairs: Sequence[tuple[bytes, bytes]],
    *,
    max_ratio: float = DEFAULT_REVERSE_DELTA_MAX_RATIO,
    workers: int = 0,
) -> list[bytes | None]:
    """Encode `(base_bytes, child_bytes)` pairs into `DAFPDLT1` frames in parallel via `cas_delta_codec`."""
    return encode_cas_delta_batch(pairs, max_ratio=max_ratio, workers=workers)


def _fetch_l0_targets_from_bridge(
    client: Any,
    fetch_url: str,
    scope_identity: Mapping[str, Any],
    *,
    pack_family: str,
    include_pack_family: bool,
    shas: Sequence[str],
    size_hints: Mapping[str, int] | None = None,
) -> dict[str, bytes]:
    """Fetch L0 target bytes from `vwp_bridge` in bounded batches (ZERO bridge CPU)."""
    out: dict[str, bytes] = {}
    if not shas:
        return out
    hints = size_hints or {}
    cur_batch: list[str] = []
    cur_est = 0

    def _flush() -> None:
        nonlocal cur_batch, cur_est
        if not cur_batch:
            return
        payload: dict[str, Any] = {
            **scope_identity,
            "purpose": "reverse_delta",
            "sha256s": cur_batch,
        }
        if include_pack_family:
            payload["pack_family"] = pack_family
        resp = client.post(fetch_url, json=payload)
        if resp.status_code == 200 and resp.content:
            for sh, blob in unpack_cas_chunk_batch(resp.content):
                out[sh.lower()] = blob
        cur_batch = []
        cur_est = 0

    for sh in dict.fromkeys(s.strip().lower() for s in shas if len(s.strip()) == 64):
        est = max(65536, int(hints.get(sh) or 0))
        if cur_batch and (len(cur_batch) >= _FETCH_BATCH_MAX_ITEMS or cur_est + est > _FETCH_BATCH_MAX_BYTES):
            _flush()
        cur_batch.append(sh)
        cur_est += est
    _flush()
    return out


def upload_cas_with_reverse_delta(
    client: Any,
    api_prefix: str,
    scope_identity: Mapping[str, Any],
    *,
    pack_family: str,
    items: Sequence[tuple[str, bytes]],
    file_stem: str = "pack",
    include_pack_family: bool = True,
    enable_reverse_delta: bool = True,
    checkpoint_stride: int = DEFAULT_REVERSE_DELTA_STRIDE,
    workers: int = 0,
    local_cache: VwpCasLocalCache | None = None,
    want_index_plan: bool = False,
    index_sha256: str | None = None,
    max_ratio: float = DEFAULT_REVERSE_DELTA_MAX_RATIO,
    extra_missing_fields: Mapping[str, Any] | None = None,
    extra_batch_fields: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Unified 3-step VWP-offloaded CAS upload with 16-worker parallel Reverse Delta + local cache."""
    dedup_order: list[str] = []
    blob_by_sha: dict[str, bytes] = {}
    for raw_sha, raw_bytes in items:
        sh = raw_sha.strip().lower()
        if sh not in blob_by_sha:
            dedup_order.append(sh)
            blob_by_sha[sh] = raw_bytes

    total_parts = len(items)
    total_bytes = sum(len(b) for _, b in items)
    unique_total = len(dedup_order)
    missing_url = f"{api_prefix}/chunks/missing"
    batch_url = f"{api_prefix}/chunks/batch"
    fetch_url = f"{api_prefix}/chunks/fetch"
    rev_url = f"{api_prefix}/chunks/reverse-deltas"

    rs = get_rust_accel()
    can_rev = bool(enable_reverse_delta and rs is not None and hasattr(rs, "encode_cas_delta_rs"))

    sketches_by_sha: dict[str, list[str]] = {}
    sizes_by_sha: dict[str, int] = {sh: len(blob_by_sha[sh]) for sh in dedup_order}
    if can_rev and dedup_order:
        sk_list = compute_sketches_parallel([blob_by_sha[sh] for sh in dedup_order], workers=workers)
        for sh, sk in zip(dedup_order, sk_list):
            if sk:
                sketches_by_sha[sh] = sk

    missing_req: dict[str, Any] = {
        **scope_identity,
        "sha256s": dedup_order,
    }
    if include_pack_family:
        missing_req["pack_family"] = pack_family
    if extra_missing_fields:
        missing_req.update(extra_missing_fields)
    if can_rev:
        missing_req["want_reverse_plan"] = True
        missing_req["checkpoint_stride"] = max(2, min(32, int(checkpoint_stride)))
        if sketches_by_sha:
            missing_req["part_sketches"] = sketches_by_sha
        missing_req["part_sizes"] = sizes_by_sha
        if want_index_plan:
            missing_req["want_index_plan"] = True
            if index_sha256:
                missing_req["index_sha256"] = index_sha256.strip().lower()

    mresp = client.post(missing_url, json=missing_req)
    if mresp.status_code == 422 and can_rev:
        can_rev = False
        plain_req: dict[str, Any] = {**scope_identity, "sha256s": dedup_order}
        if include_pack_family:
            plain_req["pack_family"] = pack_family
        mresp = client.post(missing_url, json=plain_req)

    if mresp.status_code not in (200, 201):
        return {
            "ok": False,
            "status_code": mresp.status_code,
            "error_text": mresp.text,
            "total_parts": total_parts,
            "total_bytes": total_bytes,
        }

    mdata = mresp.json()
    missing_set = {str(s).lower() for s in (mdata.get("missing_sha256s") or [])}
    missing_list = [sh for sh in dedup_order if sh in missing_set]
    rev_plan = mdata.get("reverse_plan") if (can_rev and isinstance(mdata.get("reverse_plan"), dict)) else None
    index_plan = mdata.get("index_plan") if (can_rev and isinstance(mdata.get("index_plan"), dict)) else None
    new_chain_lens: dict[str, int] = dict((rev_plan or {}).get("new_chain_lens") or {})

    batch_limit = min(10 * 1024 * 1024, MAX_NET_ROUTE_BATCH_BYTES)
    cur_batch: list[tuple[str, bytes]] = []
    cur_bytes = 16
    uploaded_cnt = 0
    uploaded_bytes = 0

    def _flush_upload_batch() -> tuple[bool, int, str]:
        nonlocal cur_batch, cur_bytes, uploaded_cnt, uploaded_bytes
        if not cur_batch:
            return True, 200, ""
        bmeta: dict[str, Any] = {**scope_identity}
        if include_pack_family:
            bmeta["pack_family"] = pack_family
        if extra_batch_fields:
            bmeta.update(extra_batch_fields)
        if can_rev and rev_plan is not None:
            bmeta["skip_server_delta"] = True
            b_sk = {sh: sketches_by_sha[sh] for sh, _ in cur_batch if sh in sketches_by_sha}
            if b_sk:
                bmeta["part_sketches"] = b_sk
            b_cl = {sh: int(new_chain_lens[sh]) for sh, _ in cur_batch if sh in new_chain_lens}
            if b_cl:
                bmeta["part_chain_lens"] = b_cl
        bresp = client.post(
            batch_url,
            data={"metadata": dumps(bmeta)},
            files={"file": (f"{file_stem}_parts.fpbat", pack_cas_chunk_batch(cur_batch), "application/octet-stream")},
        )
        if bresp.status_code not in (200, 201):
            return False, bresp.status_code, bresp.text
        uploaded_cnt += len(cur_batch)
        uploaded_bytes += sum(len(b) for _, b in cur_batch)
        cur_batch = []
        cur_bytes = 16
        return True, bresp.status_code, ""

    for sh in missing_list:
        blob = blob_by_sha[sh]
        elen = 36 + len(blob)
        if cur_batch and cur_bytes + elen > batch_limit:
            ok, sc, err = _flush_upload_batch()
            if not ok:
                return {"ok": False, "status_code": sc, "error_text": err, "total_parts": total_parts, "total_bytes": total_bytes}
        cur_batch.append((sh, blob))
        cur_bytes += elen
    ok, sc, err = _flush_upload_batch()
    if not ok:
        return {"ok": False, "status_code": sc, "error_text": err, "total_parts": total_parts, "total_bytes": total_bytes}

    rev_flipped = 0
    rev_saved = 0
    rev_frozen = 0
    cache_hits = 0
    fetched_targets = 0
    if can_rev and rev_plan is not None:
        flip_pairs = list(rev_plan.get("flip_pairs") or [])
        freeze_shas = [str(s).lower() for s in (rev_plan.get("freeze_shas") or []) if isinstance(s, str)]
        needed_targets: list[str] = []
        target_size_hints: dict[str, int] = {}
        for fp in flip_pairs:
            tsha = str(fp.get("target_sha") or "").lower()
            nsha = str(fp.get("new_sha") or "").lower()
            if len(tsha) == 64 and nsha in blob_by_sha:
                needed_targets.append(tsha)
                if fp.get("target_byte_length"):
                    target_size_hints[tsha] = int(fp["target_byte_length"])

        target_bytes_map: dict[str, bytes] = {}
        fetch_shas: list[str] = []
        for tsha in dict.fromkeys(needed_targets):
            cached = local_cache.get(pack_family, tsha) if local_cache is not None else None
            if cached is not None:
                target_bytes_map[tsha] = cached
                cache_hits += 1
            else:
                fetch_shas.append(tsha)

        if fetch_shas:
            try:
                fetched_map = _fetch_l0_targets_from_bridge(
                    client,
                    fetch_url,
                    scope_identity,
                    pack_family=pack_family,
                    include_pack_family=include_pack_family,
                    shas=fetch_shas,
                    size_hints=target_size_hints,
                )
                target_bytes_map.update(fetched_map)
                fetched_targets = len(fetched_map)
            except Exception:
                pass

        encode_inputs: list[tuple[bytes, bytes]] = []
        encode_tshas: list[str] = []
        for fp in flip_pairs:
            nsha = str(fp.get("new_sha") or "").lower()
            tsha = str(fp.get("target_sha") or "").lower()
            nblob = blob_by_sha.get(nsha)
            tblob = target_bytes_map.get(tsha)
            if nblob is not None and tblob is not None and nsha != tsha:
                encode_inputs.append((nblob, tblob))
                encode_tshas.append(tsha)

        delta_entries: list[tuple[str, bytes]] = []
        if encode_inputs:
            encoded_list = encode_deltas_parallel(encode_inputs, max_ratio=max_ratio, workers=workers)
            seen_t: set[str] = set()
            for tsha, dbytes in zip(encode_tshas, encoded_list):
                if dbytes is not None and tsha not in seen_t:
                    seen_t.add(tsha)
                    delta_entries.append((tsha, dbytes))

        if delta_entries or freeze_shas:
            rbatch: list[tuple[str, bytes]] = []
            rbytes = 16
            sent_freezes = False

            def _flush_rev_batch(include_freezes: bool) -> None:
                nonlocal rbatch, rbytes, rev_flipped, rev_saved, rev_frozen, sent_freezes
                if not rbatch and not (include_freezes and freeze_shas):
                    return
                rmeta: dict[str, Any] = {**scope_identity}
                if include_pack_family:
                    rmeta["pack_family"] = pack_family
                if include_freezes and freeze_shas:
                    rmeta["freeze_shas"] = freeze_shas
                    sent_freezes = True
                try:
                    rresp = client.post(
                        rev_url,
                        data={"metadata": dumps(rmeta)},
                        files={"file": (f"{file_stem}_revdelta.fpbat", pack_cas_chunk_batch(rbatch), "application/octet-stream")},
                    )
                    if rresp.status_code in (200, 201):
                        rdata = rresp.json()
                        rev_flipped += int(rdata.get("flipped_parts") or 0)
                        rev_saved += int(rdata.get("saved_bytes") or 0)
                        rev_frozen += int(rdata.get("frozen_parts") or 0)
                except Exception:
                    pass
                rbatch = []
                rbytes = 16

            for _tsha, dbytes in delta_entries:
                d_phys_sha = sha256(dbytes).hexdigest()
                elen = 36 + len(dbytes)
                if rbatch and rbytes + elen > batch_limit:
                    _flush_rev_batch(False)
                rbatch.append((d_phys_sha, dbytes))
                rbytes += elen
            _flush_rev_batch(not sent_freezes)

    if local_cache is not None and missing_list:
        local_cache.put_many(pack_family, [(sh, blob_by_sha[sh]) for sh in missing_list])

    return {
        "ok": True,
        "pack_family": pack_family,
        "total_parts": total_parts,
        "unique_parts": unique_total,
        "uploaded_parts": uploaded_cnt,
        "reused_parts": max(0, unique_total - uploaded_cnt),
        "total_bytes": total_bytes,
        "uploaded_bytes": uploaded_bytes,
        "saved_bytes": max(0, total_bytes - uploaded_bytes),
        "reverse_delta": {
            "enabled": bool(can_rev and rev_plan is not None),
            "stride": int((rev_plan or {}).get("stride") or checkpoint_stride),
            "flipped_parts": rev_flipped,
            "frozen_parts": rev_frozen,
            "saved_bytes": rev_saved,
            "cache_hits": cache_hits,
            "fetched_targets": fetched_targets,
        },
        "index_plan": index_plan,
        "raw_missing_response": mdata,
    }


def commit_index_reverse_delta(
    client: Any,
    api_prefix: str,
    scope_identity: Mapping[str, Any],
    *,
    pack_family: str,
    new_index_artifact_id: str | None,
    new_index_bytes: bytes,
    new_index_sha256: str,
    index_plan: Mapping[str, Any] | None,
    include_pack_family: bool = True,
    workers: int = 0,
    local_cache: VwpCasLocalCache | None = None,
    max_ratio: float = DEFAULT_REVERSE_DELTA_MAX_RATIO,
) -> dict[str, Any]:
    """Compute & commit Reverse Delta (`DAFPDLT1`) for previous L0 pack index artifact(s) on VWP."""
    out = {"flipped_indices": 0, "frozen_indices": 0, "saved_bytes": 0}
    idx_cache_family = f"{pack_family}_index"
    if local_cache is not None and new_index_bytes:
        local_cache.put_many(idx_cache_family, [(new_index_sha256.lower(), new_index_bytes)])

    if not index_plan or not new_index_artifact_id:
        return out
    rs = get_rust_accel()
    if rs is None or not hasattr(rs, "encode_cas_delta_rs"):
        return out

    flip_targets = list(index_plan.get("flip_targets") or [])
    freeze_ids = [str(x) for x in (index_plan.get("freeze_index_ids") or []) if x]
    if not flip_targets and not freeze_ids:
        return out

    fetch_url = f"{api_prefix}/chunks/fetch"
    rev_url = f"{api_prefix}/chunks/reverse-deltas"

    target_bytes_by_id: dict[str, bytes] = {}
    need_fetch_ids: list[str] = []
    sha_by_id: dict[str, str] = {}
    for t in flip_targets:
        tid = str(t.get("artifact_id") or "")
        tsha = str(t.get("sha256") or "").lower()
        if not tid or len(tsha) != 64 or tid == str(new_index_artifact_id):
            continue
        sha_by_id[tid] = tsha
        cached = local_cache.get(idx_cache_family, tsha) if local_cache is not None else None
        if cached is not None:
            target_bytes_by_id[tid] = cached
        else:
            need_fetch_ids.append(tid)

    if need_fetch_ids:
        try:
            freq: dict[str, Any] = {
                **scope_identity,
                "purpose": "reverse_delta",
                "artifact_ids": need_fetch_ids,
            }
            if include_pack_family:
                freq["pack_family"] = pack_family
            fresp = client.post(fetch_url, json=freq)
            if fresp.status_code == 200 and fresp.content:
                fetched_by_sha = {sh.lower(): b for sh, b in unpack_cas_chunk_batch(fresp.content)}
                for tid in need_fetch_ids:
                    tsha = sha_by_id.get(tid, "")
                    if tsha in fetched_by_sha:
                        target_bytes_by_id[tid] = fetched_by_sha[tsha]
        except Exception:
            pass

    pairs: list[tuple[bytes, bytes]] = []
    pair_tids: list[str] = []
    for tid, tbytes in target_bytes_by_id.items():
        if tbytes and tbytes != new_index_bytes:
            pairs.append((new_index_bytes, tbytes))
            pair_tids.append(tid)

    encoded = encode_deltas_parallel(pairs, max_ratio=max_ratio, workers=workers) if pairs else []
    batch_entries: list[tuple[str, bytes]] = []
    index_links: list[dict[str, str]] = []
    for tid, dbytes in zip(pair_tids, encoded):
        if dbytes is not None:
            tsha = sha_by_id[tid]
            d_phys_sha = sha256(dbytes).hexdigest()
            batch_entries.append((d_phys_sha, dbytes))
            index_links.append(
                {
                    "target_artifact_id": tid,
                    "base_artifact_id": str(new_index_artifact_id),
                    "target_sha256": tsha,
                    "delta_sha256": d_phys_sha,
                }
            )

    if not index_links and not freeze_ids:
        return out

    rmeta: dict[str, Any] = {
        **scope_identity,
        "index_links": index_links,
        "freeze_index_ids": freeze_ids,
    }
    if include_pack_family:
        rmeta["pack_family"] = pack_family
    try:
        rresp = client.post(
            rev_url,
            data={"metadata": dumps(rmeta)},
            files={"file": (f"{pack_family}_idx_revdelta.fpbat", pack_cas_chunk_batch(batch_entries), "application/octet-stream")},
        )
        if rresp.status_code in (200, 201):
            rdata = rresp.json()
            out["flipped_indices"] = int(rdata.get("flipped_indices") or 0)
            out["frozen_indices"] = int(rdata.get("frozen_indices") or 0)
            out["saved_bytes"] = int(rdata.get("saved_bytes") or 0)
    except Exception:
        pass
    return out


def upload_cas_pack_and_index(
    client: Any,
    api_prefix: str,
    scope_identity: Mapping[str, Any],
    *,
    pack_family: str,
    items: Sequence[tuple[str, bytes]],
    index_endpoint: str,
    index_bytes: bytes,
    index_sha256: str,
    index_filename: str,
    index_metadata: Mapping[str, Any],
    file_stem: str = "pack",
    include_pack_family: bool = True,
    enable_reverse_delta: bool = True,
    checkpoint_stride: int = DEFAULT_REVERSE_DELTA_STRIDE,
    workers: int = 0,
    local_cache: VwpCasLocalCache | None = None,
    extra_missing_fields: Mapping[str, Any] | None = None,
    extra_batch_fields: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Shared 3-step CAS chunk upload + pack index upload + index reverse-delta commit helper."""
    cas_res = upload_cas_with_reverse_delta(
        client,
        api_prefix,
        scope_identity,
        pack_family=pack_family,
        items=items,
        file_stem=file_stem,
        include_pack_family=include_pack_family,
        enable_reverse_delta=enable_reverse_delta,
        checkpoint_stride=checkpoint_stride,
        workers=workers,
        local_cache=local_cache,
        want_index_plan=enable_reverse_delta,
        index_sha256=index_sha256,
        extra_missing_fields=extra_missing_fields,
        extra_batch_fields=extra_batch_fields,
    )
    if not cas_res.get("ok"):
        return {
            "ok": False,
            "stage": "cas",
            "status_code": cas_res.get("status_code"),
            "error_text": cas_res.get("error_text"),
            "cas_result": cas_res,
        }

    idx_plan = cas_res.get("index_plan")
    idx_meta: dict[str, Any] = {
        **scope_identity,
        **index_metadata,
        "sha256": index_sha256,
    }
    if idx_plan is not None:
        idx_meta["rev_chain_len"] = int(idx_plan.get("next_chain_len") or 0)

    idx_resp = client.post(
        f"{api_prefix}/{index_endpoint.lstrip('/')}",
        data={"metadata": dumps(idx_meta)},
        files={"file": (index_filename, index_bytes, "application/octet-stream")},
    )
    if idx_resp.status_code not in (200, 201):
        return {
            "ok": False,
            "stage": "index",
            "status_code": idx_resp.status_code,
            "error_text": idx_resp.text,
            "response": idx_resp,
            "cas_result": cas_res,
        }

    payload: dict[str, Any] | None = None
    index_rev: dict[str, Any] | None = None
    try:
        parsed = idx_resp.json()
        if isinstance(parsed, dict):
            payload = parsed
            if enable_reverse_delta and idx_plan is not None and payload.get("artifact_id"):
                index_rev = commit_index_reverse_delta(
                    client,
                    api_prefix,
                    scope_identity,
                    pack_family=pack_family,
                    new_index_artifact_id=str(payload["artifact_id"]),
                    new_index_bytes=index_bytes,
                    new_index_sha256=index_sha256,
                    index_plan=idx_plan,
                    include_pack_family=include_pack_family,
                    workers=workers,
                    local_cache=local_cache,
                )
    except Exception:
        payload = None

    return {
        "ok": True,
        "cas_result": cas_res,
        "response": idx_resp,
        "payload": payload,
        "index_reverse_delta": index_rev,
    }
