"""Core unit & contract tests for Netlist/SDC compression packs, GCA Cone Slicer, and AI Schematic Analysis."""
from __future__ import annotations

from hashlib import sha256
import json
from pathlib import Path
import tempfile
import unittest

from common.circuit import (
    CellMetaLibrary,
    SdcIndex,
    build_ai_cone_context,
    build_netlist_pack,
    build_sdc_pack,
    decode_netlist_graph,
    decode_sdc_data,
    extract_cone,
    parse_sdc_text,
    parse_verilog_text,
)
from common.circuit.demo_fixture import SYNTHETIC_DEMO_SDC, SYNTHETIC_DEMO_VERILOG, build_synthetic_demo_circuit
from oa.circuit.ai_analyzer import analyze_cone_deterministic, analyze_cone_with_ai
from vwp.circuit.cli import main as circuit_cli_main


class CircuitNetlistSdcPackTests(unittest.TestCase):
    def test_netlist_pack_roundtrip_and_lef_liberty_override(self):
        with tempfile.TemporaryDirectory(prefix="circuit-meta-") as tmp:
            root = Path(tmp)
            lef_path = root / "syn.lef"
            lef_path.write_text(
                "MACRO CUSTOM_GATE\n  CLASS CORE ;\n  PIN IN_A\n    DIRECTION INPUT ;\n  END IN_A\n"
                "  PIN OUT_Y\n    DIRECTION OUTPUT ;\n  END OUT_Y\nEND CUSTOM_GATE\n",
                encoding="utf-8",
            )
            lib_path = root / "syn.lib"
            lib_path.write_text(
                'library(syn_lib) {\n  cell("CUSTOM_ICG") {\n    clock_gating_integrated_cell : latch_posedge;\n'
                '    pin("CLK_P") { direction : input; clock : true; }\n'
                '    pin("EN_P") { direction : input; }\n'
                '    pin("GCLK_P") { direction : output; }\n  }\n}\n',
                encoding="utf-8",
            )
            cell_lib = CellMetaLibrary()
            self.assertEqual(1, cell_lib.load_lef([lef_path]))
            self.assertEqual(1, cell_lib.load_liberty([lib_path]))

        verilog = """
        module top (input clk, input en, input a, output y);
          wire gclk;
          CUSTOM_ICG u_icg ( .CLK_P(clk), .EN_P(en), .GCLK_P(gclk) );
          CUSTOM_GATE \\u_blk/g0  ( .IN_A(a), .OUT_Y(y) );
        endmodule
        """
        elab = parse_verilog_text(verilog, cell_lib=cell_lib)
        idx_frame, part_frames, idx = build_netlist_pack(elab, pack_id="test-nl-1", design_stage="eco00")
        parts_map = {ref.sha256: frame for ref, frame in zip(idx.parts, part_frames)}
        graph = decode_netlist_graph(idx_frame, lambda pref: parts_map[pref.sha256])

        self.assertEqual("top", graph.top_module)
        self.assertEqual(2, graph.summary.instance_count)
        icg_id = graph.find_inst_id("u_icg")
        self.assertIsNotNone(icg_id)
        assert icg_id is not None
        self.assertEqual("ICG", graph.inst_logic_kind(icg_id))
        icg_pins = {p.pin_name: (p.direction, p.role) for p in graph.inst_pins(icg_id)}
        self.assertEqual(("INPUT", "CLOCK"), icg_pins["CLK_P"])
        self.assertEqual(("OUTPUT", "DATA_OUT"), icg_pins["GCLK_P"])

        # Escaped identifier normalized and resolvable
        resolved = graph.resolve_object("u_blk/g0/OUT_Y")
        self.assertIsNotNone(resolved)
        assert resolved is not None
        self.assertEqual("pin", resolved.kind)
        self.assertEqual("u_blk/g0/OUT_Y", resolved.canonical_name)

        # Checksum tampering rejected
        bad_parts = dict(parts_map)
        first_sha = idx.parts[0].sha256
        bad_parts[first_sha] = b"corrupted"
        with self.assertRaises(ValueError):
            decode_netlist_graph(idx_frame, lambda pref: bad_parts[pref.sha256])

    def test_sdc_parser_tcl_vars_foreach_and_pack_roundtrip(self):
        sdc_txt = """
        set P 1.25
        create_clock -name sys_clk -period $P [get_ports clk_in]
        foreach p {test_a test_b} {
          set_case_analysis 0 [get_ports $p]
        }
        set_disable_timing -from I0 -to Z [get_cells u_mux0]
        set_false_path -from [get_clocks sys_clk] -to [get_pins u_sync/D]
        """
        sdc = parse_sdc_text(sdc_txt, source_file="func.sdc")
        idx_frame, part_frames, idx = build_sdc_pack(sdc, pack_id="test-sdc-1", mode_name="func")
        part_map = {r.sha256: f for r, f in zip(idx.parts, part_frames)}
        dec_idx, dec_sdc = decode_sdc_data(idx_frame, lambda pref: part_map[pref.sha256])
        self.assertEqual(1, dec_idx.summary.clock_count)
        self.assertAlmostEqual(1.25, dec_sdc.clocks[0].period)
        self.assertEqual(2, dec_idx.summary.case_analysis_count)
        self.assertEqual(1, dec_idx.summary.disable_timing_count)
        self.assertEqual(1, dec_idx.summary.exception_count)

        sdc_index = SdcIndex(dec_sdc)
        val_a, ca_a = sdc_index.case_value_for("test_a")
        self.assertEqual(0, val_a)
        self.assertIsNotNone(ca_a)
        self.assertEqual(1, len(sdc_index.disable_timings_on("u_mux0")))


class GcaConeAndAiAnalyzerTests(unittest.TestCase):
    def test_gca_clock_cone_buffer_collapse_case_blocking_and_common_root_cause(self):
        graph, sdc_idx, _ = build_synthetic_demo_circuit()
        self.assertEqual(1, graph.summary.logic_kind_counts.get("AND"))
        self.assertNotIn("NAND", graph.summary.logic_kind_counts)

        # Collapsed cone
        cone = extract_cone(
            graph,
            sdc_idx,
            target="u_pipe_reg0/CK",
            targets=["u_pipe_reg0/CK", "u_pipe_reg1/CK", "u_pipe_reg2/CK", "u_pipe_reg3/CK"],
            gca_rule="CLK_0003",
            collapse_buffers=True,
        )
        self.assertTrue(cone["found"])
        self.assertEqual(5, cone["collapsed_buffer_count"])
        self.assertTrue(any(n["logic_kind"] == "BUF_CHAIN" for n in cone["nodes"]))
        self.assertIsNotNone(cone["common_root_cause"])
        self.assertEqual("u_clk_ctrl/u_dft_mux", cone["common_root_cause"]["name"])
        self.assertEqual(100.0, cone["common_root_cause"]["coverage_pct"])

        # Case analysis propagation blocks I0 (clk_func) at u_dft_mux with exact SDC citation
        blk = [b for b in cone["blocking_findings"] if b["node_name"] == "u_clk_ctrl/u_dft_mux" and b["pin"] == "I0"]
        self.assertEqual(1, len(blk))
        self.assertIn("synthetic_demo.sdc:17", blk[0]["const_source"])

        # Uncollapsed mode expands all 5 BUF/INV stages
        cone_full = extract_cone(
            graph,
            sdc_idx,
            target="u_pipe_reg0/CK",
            gca_rule="CLK_0003",
            collapse_buffers=False,
        )
        self.assertEqual(0, cone_full["collapsed_buffer_count"])
        self.assertFalse(any(n["logic_kind"] == "BUF_CHAIN" for n in cone_full["nodes"]))
        self.assertGreater(len(cone_full["nodes"]), len(cone["nodes"]))

        # Interactive fanout expansion from u_dft_mux adds downstream ICG/divider nodes
        mux_id = cone["common_root_cause"]["node_id"]
        expanded = extract_cone(
            graph,
            sdc_idx,
            target="u_pipe_reg0/CK",
            gca_rule="CLK_0003",
            collapse_buffers=True,
            expand_node_id=mux_id,
            expand_direction="fanout",
            existing_node_ids=[n["id"] for n in cone["nodes"] if not n["id"].startswith("C:")],
        )
        self.assertGreaterEqual(len(expanded["nodes"]), len(cone["nodes"]))

    def test_schematic_ai_deterministic_and_llm_sanitizer(self):
        graph, sdc_idx, _ = build_synthetic_demo_circuit()
        cone = extract_cone(
            graph,
            sdc_idx,
            target="u_pipe_reg0/CK",
            targets=["u_pipe_reg0/CK", "u_pipe_reg1/CK", "u_pipe_reg2/CK", "u_pipe_reg3/CK"],
            gca_rule="CLK_0003",
            collapse_buffers=True,
        )
        ai_ctx = build_ai_cone_context(cone)
        self.assertEqual("CLK_0003", ai_ctx["gca_rule"])

        det = analyze_cone_deterministic(cone)
        self.assertEqual("deterministic_rule", det["analysis_mode"])
        self.assertEqual("FAIL", det["verdict"])
        self.assertEqual("SDC_FIX", det["action_type"])
        self.assertEqual(cone["common_root_cause"]["node_id"], det["root_cause_node_id"])

        # Mock OAAdvisor returning valid node + hallucinated node -> sanitizer strips hallucinated IDs
        valid_mux_id = cone["common_root_cause"]["node_id"]
        valid_edge_id = cone["edges"][0]["id"]

        class _FakeSettings:
            model = "synthetic-oa-llm"

        class _FakeAdvisor:
            settings = _FakeSettings()

            def infer_json(self, packet, instruction, prompt_version, *, decoder=None, **_kwargs):
                raw = json.dumps(
                    {
                        "verdict": "FAIL",
                        "action_type": "SDC_FIX",
                        "confidence": "HIGH",
                        "summary": "MUX S=1 설정으로 core_clk 차단",
                        "explanation": "synthetic_demo.sdc:15의 case_analysis 확인 필요",
                        "root_cause_node_id": valid_mux_id,
                        "root_cause_pin": "u_clk_ctrl/u_dft_mux/S",
                        "highlight_nodes": [valid_mux_id, "I:999999"],
                        "highlight_edges": [valid_edge_id, "E:HALLUCINATED"],
                        "sdc_citations": ["synthetic_demo.sdc:15"],
                        "suggested_fix_or_waiver": "set_case_analysis 0 [get_ports test_mode]",
                    }
                )
                return decoder(raw) if decoder else json.loads(raw)

        llm_res = analyze_cone_with_ai(cone, advisor=_FakeAdvisor(), question="Func 모드 버그인가요?")
        self.assertEqual("oa_llm", llm_res["analysis_mode"])
        self.assertEqual("synthetic-oa-llm", llm_res["model"])
        self.assertEqual([valid_mux_id], llm_res["highlight_nodes"])
        self.assertEqual([valid_edge_id], llm_res["highlight_edges"])

    def test_vwp_circuit_cli_exports_valid_packs(self):
        with tempfile.TemporaryDirectory(prefix="circuit-cli-") as tmp:
            root = Path(tmp)
            v_file = root / "syn.v"
            sdc_file = root / "syn.sdc"
            out_dir = root / "packs"
            v_file.write_text(SYNTHETIC_DEMO_VERILOG, encoding="utf-8")
            sdc_file.write_text(SYNTHETIC_DEMO_SDC, encoding="utf-8")
            rc = circuit_cli_main(["--netlist", str(v_file), "--sdc", str(sdc_file), "--mode", "func", "--out-dir", str(out_dir)])
            self.assertEqual(0, rc)
            self.assertTrue((out_dir / "netlist_index.bin").is_file())
            self.assertTrue((out_dir / "sdc_index.bin").is_file())
            nl_summary = json.loads((out_dir / "netlist_summary.json").read_text(encoding="utf-8"))
            self.assertEqual("syn_soc_top", nl_summary["summary"]["top_module"])
            for pref in nl_summary["parts"]:
                part_file = out_dir / f"netlist_part_{pref['part_no']:04d}.bin"
                self.assertEqual(pref["sha256"], sha256(part_file.read_bytes()).hexdigest())


if __name__ == "__main__":
    unittest.main()
