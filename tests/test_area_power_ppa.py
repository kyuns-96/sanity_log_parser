"""Focused regression tests for Area/Power PPA tracking, triage, and Floorplan PPA command parity."""
from __future__ import annotations

from decimal import Decimal
import json
from pathlib import Path
from types import SimpleNamespace
import unittest

from common.area_power.analysis.groups import Group
from common.area_power.analysis.metrics import evaluate_metric
from common.area_power.csv_input import _half_unit
from common.area_power.models import DetectionPolicy
from common.area_power.tracking.evaluation import (
    match_approved_expectations,
    resolve_versioned_spec,
)
from common.area_power.tracking.mail_render import render_block_mail, render_top_mail
from common.area_power.tracking.models import CornerSpec
from common.area_power.tracking.snapshots import aggregate_block_tracking_row
from common.area_power.triage.selection import Thresholds, select_items, side_context
from oa.floorplan.planner.sanitize_guards import _sanitize_query
from oa.floorplan.planner.sanitize_review import _sanitize_action

D = Decimal
ROOT = Path(__file__).resolve().parent.parent


class AreaPowerPpaTests(unittest.TestCase):
    def test_resolve_versioned_spec_multi_entries_natural_order(self):
        specs = [
            {"effective_net_ver": "NET_01", "target_mw": "100"},
            {"effective_net_ver": "NET_05", "target_mw": "95"},
            {"effective_net_ver": "NET_10", "target_mw": "90"},
        ]
        # Explicit order
        hit_explicit = resolve_versioned_spec(specs, "NET_06", net_ver_order=["NET_01", "NET_05", "NET_06", "NET_10"])
        self.assertEqual(hit_explicit["target_mw"], "95")
        # Natural-order fallback when net_ver_order is omitted (previously returned None)
        hit_natural = resolve_versioned_spec(specs, "NET_06")
        self.assertIsNotNone(hit_natural)
        self.assertEqual(hit_natural["target_mw"], "95")
        hit_ten = resolve_versioned_spec(specs, "NET_12")
        self.assertEqual(hit_ten["target_mw"], "90")

    def test_match_approved_expectations_violations_and_merged_paths(self):
        card = {
            "current_path": "top/u_a + top/u_b",
            "reasons": ["area_increase"],
            "area": {"delta_pct": D("25")},
            "power_mw": {"excluded": "area_only"},
        }
        # Expectation covering only top/u_a must NOT fully explain merged top/u_a + top/u_b
        partial = match_approved_expectations(
            card,
            [{"id": "e1", "target_paths": ["top/u_a"], "scope": "subtree", "metric": "logic_area", "direction": "increase", "min_pct": "10", "max_pct": "30", "quote": "u_a"}],
        )
        self.assertFalse(partial["fully_explained"])

        # Conflicting within_range + over_expected on same metric must NOT short-circuit to fully_explained
        single_card = {
            "current_path": "top/u_a",
            "reasons": ["area_increase"],
            "area": {"delta_pct": D("25")},
            "power_mw": {"excluded": "area_only"},
        }
        conflict = match_approved_expectations(
            single_card,
            [
                {"id": "e1", "target_paths": ["top/u_a"], "scope": "subtree", "metric": "logic_area", "direction": "increase", "min_pct": "10", "max_pct": "30", "quote": "wide"},
                {"id": "e2", "target_paths": ["top/u_a"], "scope": "subtree", "metric": "logic_area", "direction": "increase", "min_pct": "5", "max_pct": "15", "quote": "tight"},
            ],
        )
        self.assertFalse(conflict["fully_explained"])

    def test_selection_rollup_and_decrease_and_sram_detection(self):
        # Parent P grows +100 (1000->1100), Child A grows +60 (1500->1560, not cand at 10%),
        # Child B grows +20 (100->120, cand). Parent must NOT be absorbed solely into Child B!
        # Also test severe drop (Child C: 500->250, -50%) and SRAM increase (Child D: sram_area 100->400).
        base_rows = {
            "top": {"total_area": D(5000), "logic_area": D(4000), "sram_area": D(500), "io_area": D(0), "pwr_all_total_mw": D(100)},
            "top/P": {"total_area": D(1600), "logic_area": D(1000), "sram_area": D(0), "io_area": D(0), "pwr_all_total_mw": D(20)},
            "top/P/A": {"total_area": D(1500), "logic_area": D(1500), "sram_area": D(0), "io_area": D(0), "pwr_all_total_mw": D(15)},
            "top/P/B": {"total_area": D(100), "logic_area": D(100), "sram_area": D(0), "io_area": D(0), "pwr_all_total_mw": D(5)},
            "top/C": {"total_area": D(500), "logic_area": D(500), "sram_area": D(0), "io_area": D(0), "pwr_all_total_mw": D(20)},
            "top/D": {"total_area": D(200), "logic_area": D(100), "sram_area": D(100), "io_area": D(0), "pwr_all_total_mw": D(5)},
        }
        cur_rows = {
            "top": {"total_area": D(5150), "logic_area": D(3850), "sram_area": D(800), "io_area": D(0), "pwr_all_total_mw": D(95)},
            "top/P": {"total_area": D(1700), "logic_area": D(1100), "sram_area": D(0), "io_area": D(0), "pwr_all_total_mw": D(22)},
            "top/P/A": {"total_area": D(1560), "logic_area": D(1560), "sram_area": D(0), "io_area": D(0), "pwr_all_total_mw": D(16)},
            "top/P/B": {"total_area": D(120), "logic_area": D(120), "sram_area": D(0), "io_area": D(0), "pwr_all_total_mw": D(6)},
            "top/C": {"total_area": D(250), "logic_area": D(250), "sram_area": D(0), "io_area": D(0), "pwr_all_total_mw": D(8)},
            "top/D": {"total_area": D(500), "logic_area": D(100), "sram_area": D(400), "io_area": D(0), "pwr_all_total_mw": D(5)},
        }
        groups = [
            Group(["top"], ["top"]),
            Group(["top/P"], ["top/P"]),
            Group(["top/P/A"], ["top/P/A"]),
            Group(["top/P/B"], ["top/P/B"]),
            Group(["top/C"], ["top/C"]),
            Group(["top/D"], ["top/D"]),
        ]
        g_top, g_P, g_A, g_B, g_C, g_D = groups
        meta = SimpleNamespace(
            area_unit="um2", design_stage="route", constraint_context={"mode": "func"}, classification={"scheme": "std"},
            library="libA", area_basis="std", hierarchy_separator="/",
        )
        view = SimpleNamespace(
            cu={"project_id": "p1", "process_label": "TT", "voltage_v": "0.8", "temp_c": "25", "pex": "typ"},
            bu={"project_id": "p1", "process_label": "SS", "voltage_v": "0.72", "temp_c": "125", "pex": "rcworst"},
            cm=meta,
            bm=meta,
            current=SimpleNamespace(rows=cur_rows, has_power=True, conditions_complete=True, condition_key=b"k1"),
            baseline=SimpleNamespace(rows=base_rows, has_power=True, conditions_complete=True, condition_key=b"k1"),
            groups=groups,
            order=list(range(len(groups))),
            index={g.id: i for i, g in enumerate(groups)},
            parents={g_top.id: None, g_P.id: g_top.id, g_A.id: g_P.id, g_B.id: g_P.id, g_C.id: g_top.id, g_D.id: g_top.id},
            children={None: [0], g_top.id: [1, 4, 5], g_P.id: [2, 3]},
        )
        # Same project cross-corner must still be library='same'
        ctx_cross = side_context(view, "N5", "N5")
        self.assertEqual(ctx_cross["library"], "same")

        # Match corners so both Area and Power are analyzed
        view.bu["process_label"] = "TT"
        view.bu["voltage_v"] = "0.8"
        view.bu["temp_c"] = "25"
        view.bu["pex"] = "typ"
        ctx = side_context(view, "N5", "N5")
        sel = select_items(view, Thresholds(area_increase_pct=D(8), power_increase_pct=D(8), min_area=D(50), noise_share_pct=D("0.1"), decrease_pct=D(25)), [], ctx)
        by_id = {it.group_id: it.reasons for it in sel.items}
        self.assertIn(g_P.id, by_id)
        self.assertIn("area_decrease", by_id.get(g_C.id, []))
        self.assertIn("power_decrease", by_id.get(g_C.id, []))
        self.assertIn("sram_area_increase", by_id.get(g_D.id, []))

    def test_drive_distribution_81_vs_85_and_half_unit_zero(self):
        self.assertEqual(_half_unit(D("0")), D(0))
        self.assertEqual(_half_unit(D("0.000")), D("0.0005"))

        # 81-col baseline (no drv_D0P5_pct / drv_D0P7_pct) vs 85-col current
        legacy_row = {"logic_area": D(100)}
        new_row = {"logic_area": D(100), "drv_D0P5_pct": D(5), "drv_D0P7_pct": D(5)}
        for name in ("drv_D1", "drv_D2", "drv_D3", "drv_D4", "drv_D5", "drv_D6", "drv_D7", "drv_D8", "drv_D10", "drv_D12", "drv_D14", "drv_D16", "drv_other"):
            legacy_row[f"{name}_pct"] = D(100) if name == "drv_D1" else D(0)
            new_row[f"{name}_pct"] = D(90) if name == "drv_D1" else D(0)
        meta = SimpleNamespace(
            area_unit="um2", design_stage="route", constraint_context={"mode": "func"}, classification={"scheme": "std"},
            library="libA", area_basis="std", hierarchy_separator="/",
        )
        cur = SimpleNamespace(rows={"top": new_row}, conditions={}, conditions_complete=True, condition_key=b"k", has_power=True)
        base = SimpleNamespace(rows={"top": legacy_row}, conditions={}, conditions_complete=True, condition_key=b"k", has_power=True)
        res = evaluate_metric(
            "drive_distribution_change", Group(["top"], ["top"]), cur, base, meta, meta,
            {"id": "u2"}, {"id": "u1"}, DetectionPolicy(),
        )
        self.assertEqual(res["comparability"], "comparable")
        self.assertEqual(res["current"], D("0.1"))

    def test_snapshot_typical_selection_and_full_chip_status_summary(self):
        proj_cfg = {
            "default_required_corners": [
                {"label": "Area Only", "process_label": "AREA_ONLY"},
                {"label": "TT Typical", "process_label": "TT", "voltage_v": "0.8", "temp_c": "25", "pex": "typ"},
            ],
            "typical_specs": [
                {"effective_net_ver": "NET_01", "corner": {"label": "TT Typical", "process_label": "TT", "voltage_v": "0.8", "temp_c": "25", "pex": "typ"}},
                {"effective_net_ver": "NET_05", "corner": {"label": "TT Typical", "process_label": "TT", "voltage_v": "0.8", "temp_c": "25", "pex": "typ"}},
            ],
        }
        area_cid = CornerSpec(label="Area Only", process_label="AREA_ONLY").corner_id()
        typ_cid = CornerSpec(label="TT Typical", process_label="TT", voltage_v="0.8", temp_c="25", pex="typ").corner_id()
        slots = {
            area_cid: {
                "id": "s1",
                "payload": {
                    "latest_upload_id": "u1",
                    "status": "completed",
                    "summary": {"counts": {"unexpected": 0, "needs_review": 0, "expected": 1, "minor": 0, "code_explained": 0}},
                },
            },
            typ_cid: {
                "id": "s2",
                "payload": {
                    "latest_upload_id": "u2",
                    "status": "completed",
                    "summary": {
                        "counts": {"unexpected": 2, "needs_review": 1, "expected": 0, "minor": 0, "code_explained": 0},
                        "power_current_mw": D("120"),
                        "power_evaluation": {"typical": {"current_mw": D("120"), "target": {"status": "met", "target_mw": D("130")}}},
                    },
                },
            },
        }
        row = aggregate_block_tracking_row(
            project_id="p1", project_name="SOC_A", block_id="b1", block_name="SOC_A",
            net_ver="NET_06", proj_cfg=proj_cfg, block_cfg={}, slots_by_corner=slots,
        )
        self.assertTrue(row["is_full_chip"])
        self.assertIsNotNone(row["power_evaluation"])
        # Full-chip status_summary must include BOTH Typical power/target AND anomaly counts
        self.assertIn("대표 전력 120 mW", row["status_summary"])
        self.assertIn("이상 2건 · 확인 필요 1건", row["status_summary"])

    def test_mail_render_includes_dashboard_url(self):
        snap = {
            "project_name": "SOC_A", "block_name": "BLK1", "net_ver": "NET_01",
            "corners": [], "blocks": [], "carried_over_blocks": [],
            "full_chip_counts": {"arrived": 0, "completed": 0, "total": 0},
            "sub_block_counts": {"arrived": 0, "completed": 0, "total": 0},
        }
        _, b_text, b_html = render_block_mail(snap, mail_id="m123", dashboard_url="https://atlas.internal")
        _, t_text, t_html = render_top_mail(snap, mail_id="m456", dashboard_url="https://atlas.internal/")
        self.assertIn("https://atlas.internal/?page=area-power&tracking_mail=m123", b_text)
        self.assertIn("https://atlas.internal/?page=area-power&amp;tracking_mail=m123", b_html)
        self.assertIn("https://atlas.internal/?page=area-power&tracking_mail=m456", t_text)
        self.assertIn("https://atlas.internal/?page=area-power&amp;tracking_mail=m456", t_html)

    def test_floorplan_ai_command_catalog_parity_and_ppa_commands(self):
        ts_catalog = json.loads((ROOT / "oa/dashboard/src/features/floorplan/command/aiCommandCatalog.json").read_text("utf-8"))
        py_catalog = json.loads((ROOT / "oa/floorplan/planner/ai_command_catalog.json").read_text("utf-8"))
        self.assertEqual(ts_catalog, py_catalog)
        for act in ("ppa.highlight_findings", "ppa.open_compare_split"):
            self.assertIn(act, ts_catalog["reviewActions"])
        for qry in ("query.ppa_deltas", "query.ppa_triage", "query.ppa_tracking"):
            self.assertIn(qry, ts_catalog["reviewQueries"])
        # Verify Python planner sanitizes new PPA heatmaps, actions, and queries
        for mode in ("power_density", "ppa_area_delta", "ppa_power_delta"):
            san = _sanitize_action({"type": "heatmap.set", "mode": mode})
            self.assertIsNotNone(san)
            self.assertEqual(san["mode"], mode)
        self.assertEqual(_sanitize_action({"type": "ppa.highlight_findings", "verdicts": ["unexpected"]}), {"type": "ppa.highlight_findings", "verdicts": ["unexpected"]})
        self.assertEqual(_sanitize_action({"type": "ppa.open_compare_split"}), {"type": "ppa.open_compare_split"})
        self.assertEqual(_sanitize_query({"type": "query.ppa_deltas", "metric": "power", "pattern": "u_cpu*"}), {"type": "query.ppa_deltas", "metric": "power", "pattern": "u_cpu*"})
        self.assertEqual(_sanitize_query({"type": "query.ppa_triage", "verdict": "unexpected"}), {"type": "query.ppa_triage", "verdict": "unexpected"})
        self.assertEqual(_sanitize_query({"type": "query.ppa_tracking"}), {"type": "query.ppa_tracking"})


if __name__ == "__main__":
    unittest.main()
