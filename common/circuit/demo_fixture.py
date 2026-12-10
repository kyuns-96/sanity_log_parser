"""Purely synthetic Gate-Level Verilog + SDC fixture for tests and local preview.

Uses strictly synthetic cell names (`SYN_*`) and hierarchy paths; never contains real
company, foundry, or PDK identifiers.
"""
from __future__ import annotations

from .netlist_pack import NetlistGraph, build_netlist_pack, decode_netlist_graph
from .sdc_parser import SdcData, SdcIndex, parse_sdc_text
from .verilog_parser import parse_verilog_text

SYNTHETIC_DEMO_VERILOG = """\
// Synthetic GCA demo netlist (clock MUX + case_analysis blocking + BUF chain + ICG + divider + CDC)
module clk_ctrl_sub (
  input clk_func,
  input clk_scan,
  input test_mode,
  input scan_en,
  input cg_en,
  input rst_n,
  output core_clk_out,
  output div2_clk_out
);
  wire n_mux_z, n_b1, n_b2, n_b3, n_b4, n_inv1, n_div_d, n_div_q, n_icg_z;

  SYN_MUX2_X4 u_dft_mux ( .I0(clk_func), .I1(clk_scan), .S(test_mode), .Z(n_mux_z) );
  SYN_CKBUF_X4 u_cts_buf1 ( .A(n_mux_z), .Z(n_b1) );
  SYN_CKBUF_X4 u_cts_buf2 ( .A(n_b1), .Z(n_b2) );
  SYN_CKINV_X4 u_cts_inv1 ( .A(n_b2), .ZN(n_inv1) );
  SYN_CKINV_X4 u_cts_inv2 ( .A(n_inv1), .ZN(n_b3) );
  SYN_CKBUF_X8 u_cts_buf3 ( .A(n_b3), .Z(n_b4) );
  assign core_clk_out = n_b4;

  // Clock gate + divide-by-2 path
  SYN_ICG_X4 u_core_icg ( .CK(n_b4), .E(cg_en), .TE(scan_en), .Q(n_icg_z) );
  SYN_INV_X1 u_div_inv ( .A(n_div_q), .ZN(n_div_d) );
  SYN_DFFR_X2 u_div2_ff ( .CK(n_icg_z), .D(n_div_d), .RN(rst_n), .Q(n_div_q) );
  assign div2_clk_out = n_div_q;
endmodule

module syn_soc_top (
  input clk_func,
  input clk_scan,
  input clk_aux,
  input test_mode,
  input scan_en,
  input cg_en,
  input rst_n,
  input d_in,
  output q_out,
  output sync_out
);
  wire w_core_clk, w_div2_clk, w_q0, w_q1, w_q2, w_q3, w_div_q, w_sync1;
  wire w_and_z, w_tie0;

  SYN_TIEL_X1 u_tie0 ( .ZN(w_tie0) );

  clk_ctrl_sub u_clk_ctrl (
    .clk_func(clk_func),
    .clk_scan(clk_scan),
    .test_mode(test_mode),
    .scan_en(scan_en),
    .cg_en(cg_en),
    .rst_n(rst_n),
    .core_clk_out(w_core_clk),
    .div2_clk_out(w_div2_clk)
  );

  // Downstream pipe FFs all fed by u_clk_ctrl/u_dft_mux via BUF/INV chain
  SYN_DFFR_X2 u_pipe_reg0 ( .CK(w_core_clk), .D(d_in), .RN(rst_n), .Q(w_q0) );
  SYN_DFFR_X2 u_pipe_reg1 ( .CK(w_core_clk), .D(w_q0), .RN(rst_n), .Q(w_q1) );
  SYN_DFFR_X2 u_pipe_reg2 ( .CK(w_core_clk), .D(w_q1), .RN(rst_n), .Q(w_q2) );
  SYN_DFFR_X2 u_pipe_reg3 ( .CK(w_core_clk), .D(w_q2), .RN(rst_n), .Q(w_q3) );

  // Divided clock domain register
  SYN_AND2_X2 u_gate_and ( .A(w_q3), .B(w_tie0), .Z(w_and_z) );
  SYN_DFFR_X2 u_div_reg0 ( .CK(w_div2_clk), .D(w_and_z), .RN(rst_n), .Q(w_div_q) );
  assign q_out = w_div_q;

  // Async CDC synchronizer crossing from clk_func to clk_aux
  SYN_DFFR_X1 u_sync_ff1 ( .CK(clk_aux), .D(w_q3), .RN(rst_n), .Q(w_sync1) );
  SYN_DFFR_X1 u_sync_ff2 ( .CK(clk_aux), .D(w_sync1), .RN(rst_n), .Q(sync_out) );
endmodule
"""

SYNTHETIC_DEMO_SDC = """\
# Synthetic GCA demo constraints
set CORE_PERIOD 1.0
set AUX_PERIOD 2.5

create_clock -name core_clk -period $CORE_PERIOD [get_ports clk_func]
create_clock -name aux_clk -period $AUX_PERIOD [get_ports clk_aux]

create_generated_clock -name core_div2 \\
  -source [get_pins u_clk_ctrl/u_div2_ff/CK] \\
  -master_clock core_clk \\
  -divide_by 2 \\
  [get_pins u_clk_ctrl/u_div2_ff/Q]

set_clock_groups -asynchronous -group [get_clocks {core_clk core_div2}] -group [get_clocks aux_clk]

# Intentional bug for GCA CLK_0003 / CAS_0003 demo: test_mode stuck at 1 selects unconstrained clk_scan!
set_case_analysis 1 [get_ports test_mode]
set_case_analysis 0 [get_ports scan_en]

set_false_path -from [get_pins u_pipe_reg3/Q] -to [get_pins u_sync_ff1/D]
set_input_delay -clock core_clk 0.25 [get_ports d_in]
set_output_delay -clock core_div2 0.20 [get_ports q_out]
"""


def build_synthetic_demo_circuit() -> tuple[NetlistGraph, SdcIndex, SdcData]:
    elab = parse_verilog_text(SYNTHETIC_DEMO_VERILOG)
    idx_frame, part_frames, idx = build_netlist_pack(
        elab, pack_id="synthetic-demo-netlist", design_stage="chip_finish", source_label="synthetic_demo.v"
    )
    parts_by_sha = {ref.sha256: frame for ref, frame in zip(idx.parts, part_frames)}
    graph = decode_netlist_graph(idx_frame, lambda pref: parts_by_sha[pref.sha256])
    sdc_data = parse_sdc_text(SYNTHETIC_DEMO_SDC, source_file="synthetic_demo.sdc")
    return graph, SdcIndex(sdc_data), sdc_data
