# `floorplan_rs` — Rust Acceleration Kernel for Design Atlas (`_floorplan_rs`)

Builds `common/floorplan/_floorplan_rs.abi3.so` targeting **RHEL 8.10 (`manylinux_2_28` / `GLIBC <= 2.28`)** and **Python 3.9+ (`abi3-py39`)** with static C `zlib` (zero external `libz` ABI drift) and Rayon multi-threading.

## Scope & Rust-First Policy

Per `AGENTS.md` (*Rust 네이티브 커널 우선 작성 규칙*), compute-, memory-, or I/O-heavy kernels across **Floorplan, Circuit/Netlist, Timing, Area/Power, and Sanity** belong in this crate rather than pure Python loops:

- **Parsers & scanners:** DEF/LEF/Liberty/Verilog/SDC/SCANCHAINS, STA reports, EDA CTS/congestion dumps, large Area/Power CSVs, Sanity log scanning/normalization.
- **Binary codecs & compression:** `DAFP*`, `DATIM*`, `DAAP*`, `DASAN*`, `DAFPDLT1` encoders/decoders, CDC chunking, deterministic `static-libz`/LZMA, bulk hashing.
- **Graph, spatial & search kernels:** Schematic cone/flyline BFS, CTS clock-tree BFS/aggregation, Scan MST/OCC clustering, spatial hit-testing/rasterization, large-die search, and ECO overlay/diff.

Python remains the thin validation, orchestration, DB/auth, and corporate adapter layer; every Rust kernel must preserve contract parity with its Python wrapper/fallback and keep `GLIBC <= 2.28`.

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
