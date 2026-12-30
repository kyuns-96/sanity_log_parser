# `floorplan_rs` — Rust Acceleration Kernel for Design Atlas (`_floorplan_rs`)

Builds `common/floorplan/_floorplan_rs.abi3.so` targeting **RHEL 8.10 (`manylinux_2_28` / `GLIBC <= 2.28`)** and **Python 3.9+ (`abi3-py39`)** with static C `zlib` (zero external `libz` ABI drift) and Rayon multi-threading.

## Scope & Rust-First Policy

Per `AGENTS.md` (*Rust 네이티브 커널 우선 작성 규칙*), compute-, memory-, or I/O-heavy kernels across **Floorplan, Circuit/Netlist, Timing, Area/Power, and Sanity** belong in this crate rather than pure Python loops:

- **Parsers & scanners:** DEF/LEF/Liberty/Verilog/SDC/SCANCHAINS, STA reports (`report_timing`/QoR, streaming batch), EDA CTS/congestion dumps, large Area/Power CSVs, Sanity log scanning/normalization.
- **Binary codecs & compression:** `DAFP*` (`DAFPCELL`/`DAFPNAME`/`DAFPPIN1`/`DAFPPMK1`/`DAFPCTS1`/`DAFPRTG*`/`DAFPSCAN`/`DAFPNET1`/`DAFPNETL`/`DAFPSDC1`/`DAFPOPT1`), `DATIM1`/`DATIM2`, `DAAP1`, `DASAN1`, `DAFPDLT1` encoders/decoders, CDC chunking, deterministic `static-libz`/LZMA, bulk hashing.
- **Graph, spatial, placement & render kernels:** Schematic cone/flyline BFS, CTS clock-tree BFS/aggregation, Scan MST/OCC clustering, STD cell utilization spatial grid, Clean-Slate / B2B Bay / Dataflow macro auto-placement & TOP auto-partitioning, software PNG rendering (`fp_png_render_rs`), spatial hit-testing/rasterization, large-die search, and ECO overlay/diff.

Python remains the thin validation, orchestration, DB/auth, and corporate adapter layer; every Rust kernel must preserve contract parity with its Python wrapper/fallback and keep `GLIBC <= 2.28`. Internal AI does **not** have permission to edit `rust/`, `common/`, or `_floorplan_rs.abi3.so`, or run in-house Rust builds (see root `AGENTS.md`).

## Crate Module Map (`src/`)

| Domain | Modules |
|---|---|
| Entrypoint & shared utilities | `lib.rs`, `util/{codec,geom,hash_json,mod}.rs`, `pack_encoders.rs`, `cas_delta.rs` |
| DEF/LEF, Cells & Utilization | `def_components/{mod,section_index,comp_scanner,pack_builders}.rs`, `lef_parse.rs`, `cell_pack_rs.rs`, `std_util_rs.rs` |
| Routing, Nets & ECO Diff | `nets_parse.rs`, `net_encode.rs`, `net_overlay.rs`, `net_query/{mod,types,netc_decoder,spatial_ops,render_pack,eco_diff}.rs`, `routing_rs.rs` |
| CTS, Scan & MBIST | `cts/{mod,classify,def_scan,graph_bfs,pack_builder,pin_spatial,tsv_dump}.rs`, `scan_rs.rs`, `mbist_scan.rs` |
| Circuit Netlist, SDC & Cones | `verilog_rs.rs`, `sdc_rs.rs`, `netlist_extract.rs`, `netlist_overlay.rs`, `netlist_graph/{mod,cdc_decode,flylines,search,snapshot_mmap,storage}.rs`, `cone_rs/{mod,extract,const_eval,endpoints,resolve,root_cause}.rs` |
| Auto-Placement & Rendering | `auto_place_types.rs`, `auto_place_metrics.rs`, `macro_place_rs.rs`, `macro_dataflow.rs`, `placement_anchors.rs`, `b2b_bay_place_rs.rs`, `top_partition_rs.rs`, `fp_png_render_rs.rs` |
| Timing, Area/Power & Sanity | `timing_rs.rs`, `area_power_rs.rs`, `dasan_rs/{mod,canon_json,columnar,packets,secret_guard}.rs`, `sanity_rs.rs` |

## Build (on any x86_64 Linux host with `rustup`, `maturin`, `ziglang`)

```bash
cd rust/floorplan_rs
maturin build --release --zig --compatibility manylinux_2_28 --out dist
python3 -c '
import zipfile, pathlib, shutil
whl = sorted(pathlib.Path("dist").glob("*.whl"))[-1]
with zipfile.ZipFile(whl) as zf:
    so_name = next(n for n in zf.namelist() if n.endswith(".abi3.so"))
    dst = pathlib.Path("../../common/floorplan/_floorplan_rs.abi3.so")
    with zf.open(so_name) as src, dst.open("wb") as out:
        shutil.copyfileobj(src, out)
print("Installed:", dst)
'
```

## Verify GLIBC ceiling (`<= 2.28`)

```bash
objdump -T ../../common/floorplan/_floorplan_rs.abi3.so | grep -oE 'GLIBC_[0-9]+\.[0-9]+' | sort -uV
```
