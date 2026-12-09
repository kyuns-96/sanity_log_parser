# `floorplan_rs` — Rust Acceleration Kernel for Floorplan Packs

Builds `common/floorplan/_floorplan_rs.abi3.so` targeting **RHEL 8.10 (`manylinux_2_28` / `GLIBC <= 2.28`)** and **Python 3.9+ (`abi3-py39`)** with static C `zlib` (zero external `libz` ABI drift) and Rayon multi-threading.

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
