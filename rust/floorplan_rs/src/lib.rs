mod cell_pack_rs;
mod cts_scan;
mod net_encode;
mod nets_parse;
mod util;

use pyo3::prelude::*;

#[pymodule]
fn _floorplan_rs(m: &Bound<'_, PyModule>) -> PyResult<()> {
    m.add_class::<nets_parse::RsNetRouteStore>()?;
    m.add_function(wrap_pyfunction!(cell_pack_rs::encode_cell_pack_rs, m)?)?;
    m.add_function(wrap_pyfunction!(cell_pack_rs::encode_cell_name_blocks_rs, m)?)?;
    m.add_function(wrap_pyfunction!(cts_scan::scan_def_components_for_cts_rs, m)?)?;
    m.add_function(wrap_pyfunction!(cts_scan::scan_def_clock_nets_rs, m)?)?;
    Ok(())
}
