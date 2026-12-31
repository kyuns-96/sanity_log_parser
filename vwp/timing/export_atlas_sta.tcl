################################################################################
# Design Atlas — PrimeTime STA Extractor (ATLAS_STA_V1)
#
# Designed for MCMM signoff / ECO flows (~10 corners x ~5 modes = ~50 sessions,
# ~100-200 MB per PrimeTime session, up to a few thousand violations/scenario).
#
# Extracts 100% lossless QoR/DRV + full Launch Clock / Data / Capture Clock
# paths directly via PrimeTime's C++ `report_timing` engine (seconds/session),
# compressed on-the-fly with `redirect -compress`, ready for `bin/timing --sta-dir`.
#
# Usage 1 (Post-STA hook right before `save_session`, zero restore cost):
#   source vwp/timing/export_atlas_sta.tcl
#   atlas_export_sta \
#       -out_dir   ./atlas_sta_out \
#       -mode      func \
#       -corner    ss_0p67v_m40c_rcworst \
#       -pvt       ss_0p67v_m40c \
#       -rc        rcworst \
#       -setup_margin 0.03 \
#       -hold_margin  0.01 \
#       -max_paths    5000
#
# Usage 2 (Standalone restore_session on VWP / LSF / Slurm array):
#   ATLAS_SESSION=/path/to/pt_session \
#   ATLAS_OUT_DIR=./atlas_sta_out \
#   ATLAS_MODE=func \
#   ATLAS_CORNER=ss_0p67v_m40c_rcworst \
#   pt_shell -f vwp/timing/export_atlas_sta.tcl
#
# Usage 3 (Batch manifest TSV: `mode<TAB>corner<TAB>session_dir[<TAB>pvt<TAB>rc]`):
#   ATLAS_SESSION_LIST=./sessions.tsv \
#   ATLAS_OUT_DIR=./atlas_sta_out \
#   pt_shell -f vwp/timing/export_atlas_sta.tcl
#   # Supports LSF (LSB_JOBINDEX) or Slurm (SLURM_ARRAY_TASK_ID) 1-based slicing!
################################################################################

proc _atlas_json_escape {str} {
    set s $str
    regsub -all {\\} $s {\\\\} s
    regsub -all {"} $s {\\"} s
    regsub -all {\r} $s {\\r} s
    regsub -all {\n} $s {\\n} s
    regsub -all {\t} $s {\\t} s
    return $s
}

proc _atlas_detect_units {} {
    # Detect PrimeTime time & capacitance units safely across PT versions
    # Handles formats such as:
    #   Time_unit       : 1.000000e-12 Second(ps)
    #   Time_unit       : 1.000000e-12 Second(1ps)
    #   Time_unit       : 1ps
    #   Time_unit       : 1.000000e-09 Second(ns)
    #   Capacitance_unit: 1.000000e-15 Farad(fF)
    #   Capacitance_unit: 1.000000e-12 Farad(pF)
    set time_unit "ns"
    set cap_unit "pF"
    set raw ""
    catch { redirect -variable raw { report_units } }
    if {[regexp -nocase {Time[\s_]+unit\s*:\s*([^\r\n]+)} $raw -> tline]} {
        if {[regexp -nocase {(?:^|[^a-zA-Z])(?:1\s*)?ps(?:[^a-zA-Z]|$)|e-12(?:[^0-9]|$)} $tline]} {
            set time_unit "ps"
        } elseif {[regexp -nocase {(?:^|[^a-zA-Z])(?:1\s*)?ns(?:[^a-zA-Z]|$)|e-0?9(?:[^0-9]|$)} $tline]} {
            set time_unit "ns"
        }
    } elseif {[regexp -nocase {1\s*ps} $raw]} {
        set time_unit "ps"
    }
    if {[regexp -nocase {Capacitance[\s_]+unit\s*:\s*([^\r\n]+)} $raw -> cline]} {
        if {[regexp -nocase {(?:^|[^a-zA-Z])(?:1\s*)?ff(?:[^a-zA-Z]|$)|e-15(?:[^0-9]|$)} $cline]} {
            set cap_unit "fF"
        } elseif {[regexp -nocase {(?:^|[^a-zA-Z])(?:1\s*)?pf(?:[^a-zA-Z]|$)|e-12(?:[^0-9]|$)} $cline]} {
            set cap_unit "pF"
        }
    } elseif {$time_unit eq "ps"} {
        set cap_unit "fF"
    }
    return [list $time_unit $cap_unit]
}

proc _atlas_detect_tool_version {} {
    set ver "unknown"
    catch {
        if {[info exists ::sh_product_version]} {
            set ver $::sh_product_version
        }
    }
    return $ver
}

proc _atlas_write_qor_tsv {out_path scenario mode corner pvt rc time_unit cap_unit tool_ver} {
    set qor_txt ""
    catch { redirect -variable qor_txt { report_qor } }

    # Collect DRV summary counts via report_constraint -all_violators -nosplit
    set drv_tran_cnt 0
    set drv_tran_worst ""
    set drv_cap_cnt 0
    set drv_cap_worst ""
    set drv_fo_cnt 0
    set drv_fo_worst ""
    set mpw_cnt 0
    set mpw_worst ""

    # Parse report_qor DRV counts first (fast & always present)
    foreach line [split $qor_txt "\n"] {
        if {[regexp -nocase {Max Trans Violations\s*:\s*([0-9]+)} $line -> n]} { set drv_tran_cnt $n }
        if {[regexp -nocase {Max Cap Violations\s*:\s*([0-9]+)} $line -> n]} { set drv_cap_cnt $n }
        if {[regexp -nocase {Max Fanout Violations\s*:\s*([0-9]+)} $line -> n]} { set drv_fo_cnt $n }
    }

    # Optional worst DRV slack lookup (fast when counts > 0)
    if {$drv_tran_cnt > 0} {
        set txt ""
        catch { redirect -variable txt { report_constraint -max_transition -all_violators -nosplit } }
        foreach line [split $txt "\n"] {
            if {[regexp {\(VIOLATED\)\s*$} $line] && [regexp {([+-]?[0-9]+\.[0-9]+)\s+\(VIOLATED\)} $line -> v]} {
                if {$drv_tran_worst eq "" || $v < $drv_tran_worst} { set drv_tran_worst $v }
            }
        }
    }
    if {$drv_cap_cnt > 0} {
        set txt ""
        catch { redirect -variable txt { report_constraint -max_capacitance -all_violators -nosplit } }
        foreach line [split $txt "\n"] {
            if {[regexp {\(VIOLATED\)\s*$} $line] && [regexp {([+-]?[0-9]+\.[0-9]+)\s+\(VIOLATED\)} $line -> v]} {
                if {$drv_cap_worst eq "" || $v < $drv_cap_worst} { set drv_cap_worst $v }
            }
        }
    }
    catch {
        set mpw_txt ""
        redirect -variable mpw_txt { report_min_pulse_width -all_violators -nosplit }
        foreach line [split $mpw_txt "\n"] {
            if {[regexp {([+-]?[0-9]+\.[0-9]+)\s+\(VIOLATED\)} $line -> v]} {
                incr mpw_cnt
                if {$mpw_worst eq "" || $v < $mpw_worst} { set mpw_worst $v }
            }
        }
    }

    # Build clock period lookup map for effective-frequency KPI calculation
    array set clk_period {}
    catch {
        foreach_in_collection c [get_clocks *] {
            set cn [get_attribute -quiet $c full_name]
            set cp [get_attribute -quiet $c period]
            if {$cn ne "" && $cp ne "" && [string is double -strict $cp] && $cp > 0} {
                set clk_period($cn) $cp
            }
        }
    }

    # Parse per-group setup/hold QoR from report_qor output
    set fp [open $out_path "w"]
    puts $fp "# ATLAS_STA_QOR_V1"
    puts $fp "# scenario=$scenario mode=$mode corner=$corner pvt=$pvt rc=$rc tool=primetime tool_version=$tool_ver time_unit=$time_unit cap_unit=$cap_unit"
    puts $fp "scenario\tmode\tcorner\tcheck_type\tpath_group\tclock\ttarget_period\twns\ttns\tnvp\ttotal_endpoints\tunit"

    set cur_group ""
    set s_wns "" ; set s_tns "" ; set s_nvp ""
    set h_wns "" ; set h_tns "" ; set h_nvp ""
    set emitted 0

    proc _flush_grp {fp scenario mode corner time_unit cur_group s_wns s_tns s_nvp h_wns h_tns h_nvp clk_arr_name emitted_name} {
        upvar 1 $clk_arr_name clk_period
        upvar 1 $emitted_name emitted
        if {$cur_group eq ""} { return }
        set per ""
        set clk ""
        if {[info exists clk_period($cur_group)]} {
            set clk $cur_group
            set per $clk_period($cur_group)
        }
        if {$s_wns ne "" || $s_tns ne "" || $s_nvp ne ""} {
            if {$s_wns eq ""} { set s_wns 0.0 }
            if {$s_tns eq ""} { set s_tns 0.0 }
            if {$s_nvp eq ""} { set s_nvp 0 }
            puts $fp "$scenario\t$mode\t$corner\tsetup\t$cur_group\t$clk\t$per\t$s_wns\t$s_tns\t$s_nvp\t\t$time_unit"
            incr emitted
        }
        if {$h_wns ne "" || $h_tns ne "" || $h_nvp ne ""} {
            if {$h_wns eq ""} { set h_wns 0.0 }
            if {$h_tns eq ""} { set h_tns 0.0 }
            if {$h_nvp eq ""} { set h_nvp 0 }
            puts $fp "$scenario\t$mode\t$corner\thold\t$cur_group\t$clk\t$per\t$h_wns\t$h_tns\t$h_nvp\t\t$time_unit"
            incr emitted
        }
    }

    foreach line [split $qor_txt "\n"] {
        if {[regexp {Timing Path Group\s+'([^']+)'} $line -> gname]} {
            _flush_grp $fp $scenario $mode $corner $time_unit $cur_group $s_wns $s_tns $s_nvp $h_wns $h_tns $h_nvp clk_period emitted
            set cur_group $gname
            set s_wns "" ; set s_tns "" ; set s_nvp ""
            set h_wns "" ; set h_tns "" ; set h_nvp ""
            continue
        }
        if {$cur_group ne ""} {
            if {[regexp {Critical Path Slack\s*:\s*([+-]?[0-9.]+)} $line -> v]} { set s_wns $v }
            if {[regexp {Total Negative Slack\s*:\s*([+-]?[0-9.]+)} $line -> v]} { set s_tns $v }
            if {[regexp {No\. of Violating Paths\s*:\s*([0-9]+)} $line -> v]} { set s_nvp $v }
            if {[regexp {Worst Hold Violation\s*:\s*([+-]?[0-9.]+)} $line -> v]} { set h_wns $v }
            if {[regexp {Total Hold Violation\s*:\s*([+-]?[0-9.]+)} $line -> v]} { set h_tns $v }
            if {[regexp {No\. of Hold Violations\s*:\s*([0-9]+)} $line -> v]} { set h_nvp $v }
        }
    }
    _flush_grp $fp $scenario $mode $corner $time_unit $cur_group $s_wns $s_tns $s_nvp $h_wns $h_tns $h_nvp clk_period emitted

    # Emit DRV summary rows in canonical TSV format
    puts $fp "$scenario\t$mode\t$corner\tdrv_tran\tDRV\t\t\t$drv_tran_worst\t\t$drv_tran_cnt\t\t$time_unit"
    puts $fp "$scenario\t$mode\t$corner\tdrv_cap\tDRV\t\t\t$drv_cap_worst\t\t$drv_cap_cnt\t\t$cap_unit"
    puts $fp "$scenario\t$mode\t$corner\tdrv_fanout\tDRV\t\t\t$drv_fo_worst\t\t$drv_fo_cnt\t\tcount"
    puts $fp "$scenario\t$mode\t$corner\tmpw\tDRV\t\t\t$mpw_worst\t\t$mpw_cnt\t\t$time_unit"
    close $fp

    return $emitted
}

proc atlas_export_sta {args} {
    # Parse named options
    array set opt {
        -out_dir        "./atlas_sta_out"
        -scenario       ""
        -mode           "func"
        -corner         "default"
        -pvt            ""
        -rc             ""
        -setup_margin   0.03
        -hold_margin    0.01
        -max_paths      5000
        -nworst         1
        -pba_mode       "none"
        -include_rec    0
        -include_derate 0
        -include_xtalk  0
        -compress       1
    }
    foreach {k v} $args {
        if {[info exists opt($k)]} {
            set opt($k) $v
        } else {
            error "atlas_export_sta: unknown option $k"
        }
    }

    set mode [string trim $opt(-mode)]
    set corner [string trim $opt(-corner)]
    set scenario [string trim $opt(-scenario)]
    if {$scenario eq ""} {
        set scenario "${mode}__${corner}"
    }
    set pvt [string trim $opt(-pvt)]
    set rc [string trim $opt(-rc)]

    set sc_dir [file join $opt(-out_dir) $mode $corner]
    file mkdir $sc_dir

    lassign [_atlas_detect_units] time_unit cap_unit
    set tool_ver [_atlas_detect_tool_version]

    # Auto-scale margin when session uses ps instead of ns
    set setup_margin $opt(-setup_margin)
    set hold_margin  $opt(-hold_margin)
    if {$time_unit eq "ps" && $setup_margin < 1.0 && $setup_margin > 0.0} {
        set setup_margin [expr {$setup_margin * 1000.0}]
    }
    if {$time_unit eq "ps" && $hold_margin < 1.0 && $hold_margin > 0.0} {
        set hold_margin [expr {$hold_margin * 1000.0}]
    }

    puts "\[ATLAS_STA\] Exporting scenario=$scenario (mode=$mode corner=$corner unit=$time_unit/$cap_unit) -> $sc_dir"

    # 1. QoR + DRV TSV (100% lossless across all path groups)
    set qor_file "qor.tsv"
    _atlas_write_qor_tsv [file join $sc_dir $qor_file] $scenario $mode $corner $pvt $rc $time_unit $cap_unit $tool_ver

    # Also save raw report_qor for reference/fallback
    set qor_rpt "qor.rpt"
    catch { redirect [file join $sc_dir $qor_rpt] { report_qor } }

    # 2. Full-clock-expanded Setup & Hold paths via PrimeTime native C++ engine
    set base_flags [list \
        -path_type full_clock_expanded \
        -transition_time \
        -capacitance \
        -nets \
        -input_pins \
        -nosplit \
        -significant_digits 4 \
        -max_paths $opt(-max_paths) \
        -nworst $opt(-nworst) \
    ]
    if {$opt(-pba_mode) ne "none" && $opt(-pba_mode) ne ""} {
        lappend base_flags -pba_mode $opt(-pba_mode)
    }
    if {$opt(-include_derate)} { lappend base_flags -derate }
    if {$opt(-include_xtalk)}  { lappend base_flags -crosstalk_delta }

    set ext [expr {$opt(-compress) ? ".rpt.gz" : ".rpt"}]
    set setup_file "setup${ext}"
    set hold_file  "hold${ext}"

    set setup_cmd [concat [list report_timing -delay_type max -slack_lesser_than $setup_margin] $base_flags]
    set hold_cmd  [concat [list report_timing -delay_type min -slack_lesser_than $hold_margin]  $base_flags]

    if {$opt(-compress)} {
        redirect -compress [file join $sc_dir $setup_file] { eval $setup_cmd }
        redirect -compress [file join $sc_dir $hold_file]  { eval $hold_cmd }
    } else {
        redirect [file join $sc_dir $setup_file] { eval $setup_cmd }
        redirect [file join $sc_dir $hold_file]  { eval $hold_cmd }
    }

    set rec_file ""
    set rem_file ""
    if {$opt(-include_rec)} {
        set rec_file "recovery${ext}"
        set rem_file "removal${ext}"
        set rec_cmd [concat [list report_timing -delay_type max -exceptions all -slack_lesser_than $setup_margin] $base_flags]
        set rem_cmd [concat [list report_timing -delay_type min -exceptions all -slack_lesser_than $hold_margin]  $base_flags]
        catch {
            if {$opt(-compress)} {
                redirect -compress [file join $sc_dir $rec_file] { eval $rec_cmd }
                redirect -compress [file join $sc_dir $rem_file] { eval $rem_cmd }
            } else {
                redirect [file join $sc_dir $rec_file] { eval $rec_cmd }
                redirect [file join $sc_dir $rem_file] { eval $rem_cmd }
            }
        }
    }

    # 3. Write machine-readable scenario metadata JSON
    set meta_path [file join $sc_dir "meta.json"]
    set mfp [open $meta_path "w"]
    puts $mfp "{"
    puts $mfp "  \"schema\": \"atlas_sta.v1\","
    puts $mfp "  \"scenario\": \"[_atlas_json_escape $scenario]\","
    puts $mfp "  \"mode\": \"[_atlas_json_escape $mode]\","
    puts $mfp "  \"corner\": \"[_atlas_json_escape $corner]\","
    puts $mfp "  \"pvt\": \"[_atlas_json_escape $pvt]\","
    puts $mfp "  \"rc\": \"[_atlas_json_escape $rc]\","
    puts $mfp "  \"tool\": \"primetime\","
    puts $mfp "  \"tool_version\": \"[_atlas_json_escape $tool_ver]\","
    puts $mfp "  \"time_unit\": \"$time_unit\","
    puts $mfp "  \"cap_unit\": \"$cap_unit\","
    puts $mfp "  \"setup_margin\": $setup_margin,"
    puts $mfp "  \"hold_margin\": $hold_margin,"
    puts $mfp "  \"max_paths\": $opt(-max_paths),"
    puts $mfp "  \"qor_file\": \"$qor_file\","
    puts $mfp "  \"qor_report\": \"$qor_rpt\","
    puts $mfp "  \"setup_file\": \"$setup_file\","
    puts $mfp "  \"hold_file\": \"$hold_file\","
    puts $mfp "  \"recovery_file\": \"$rec_file\","
    puts $mfp "  \"removal_file\": \"$rem_file\""
    puts $mfp "}"
    close $mfp

    puts "\[ATLAS_STA\] Done: $sc_dir"
    return $sc_dir
}

proc atlas_export_sta_from_session {session_dir args} {
    puts "\[ATLAS_STA\] Restoring session: $session_dir"
    restore_session $session_dir
    return [eval [concat [list atlas_export_sta] $args]]
}

################################################################################
# Standalone CLI / Batch Runner Entrypoint
# Triggered only when ATLAS_SESSION or ATLAS_SESSION_LIST env vars are set.
################################################################################
if {[info exists ::env(ATLAS_SESSION)] && $::env(ATLAS_SESSION) ne ""} {
    set _out    [expr {[info exists ::env(ATLAS_OUT_DIR)] ? $::env(ATLAS_OUT_DIR) : "./atlas_sta_out"}]
    set _mode   [expr {[info exists ::env(ATLAS_MODE)] ? $::env(ATLAS_MODE) : "func"}]
    set _corner [expr {[info exists ::env(ATLAS_CORNER)] ? $::env(ATLAS_CORNER) : [file tail $::env(ATLAS_SESSION)]}]
    set _sc     [expr {[info exists ::env(ATLAS_SCENARIO)] ? $::env(ATLAS_SCENARIO) : "${_mode}__${_corner}"}]
    set _pvt    [expr {[info exists ::env(ATLAS_PVT)] ? $::env(ATLAS_PVT) : ""}]
    set _rc     [expr {[info exists ::env(ATLAS_RC)] ? $::env(ATLAS_RC) : ""}]
    set _sm     [expr {[info exists ::env(ATLAS_SETUP_MARGIN)] ? $::env(ATLAS_SETUP_MARGIN) : 0.03}]
    set _hm     [expr {[info exists ::env(ATLAS_HOLD_MARGIN)] ? $::env(ATLAS_HOLD_MARGIN) : 0.01}]
    set _mp     [expr {[info exists ::env(ATLAS_MAX_PATHS)] ? $::env(ATLAS_MAX_PATHS) : 5000}]
    set _pba    [expr {[info exists ::env(ATLAS_PBA_MODE)] ? $::env(ATLAS_PBA_MODE) : "none"}]

    atlas_export_sta_from_session $::env(ATLAS_SESSION) \
        -out_dir $_out -scenario $_sc -mode $_mode -corner $_corner \
        -pvt $_pvt -rc $_rc -setup_margin $_sm -hold_margin $_hm \
        -max_paths $_mp -pba_mode $_pba
    quit
} elseif {[info exists ::env(ATLAS_SESSION_LIST)] && $::env(ATLAS_SESSION_LIST) ne ""} {
    set _out  [expr {[info exists ::env(ATLAS_OUT_DIR)] ? $::env(ATLAS_OUT_DIR) : "./atlas_sta_out"}]
    set _sm   [expr {[info exists ::env(ATLAS_SETUP_MARGIN)] ? $::env(ATLAS_SETUP_MARGIN) : 0.03}]
    set _hm   [expr {[info exists ::env(ATLAS_HOLD_MARGIN)] ? $::env(ATLAS_HOLD_MARGIN) : 0.01}]
    set _mp   [expr {[info exists ::env(ATLAS_MAX_PATHS)] ? $::env(ATLAS_MAX_PATHS) : 5000}]
    set _pba  [expr {[info exists ::env(ATLAS_PBA_MODE)] ? $::env(ATLAS_PBA_MODE) : "none"}]

    set rows {}
    set lfp [open $::env(ATLAS_SESSION_LIST) "r"]
    while {[gets $lfp line] >= 0} {
        set line [string trim $line]
        if {$line eq "" || [string index $line 0] eq "#"} { continue }
        lappend rows [split $line "\t"]
    }
    close $lfp

    # Optional LSF / Slurm 1-based job-array slicing for parallel 50-session extraction
    set array_idx 0
    if {[info exists ::env(LSB_JOBINDEX)] && [string is integer -strict $::env(LSB_JOBINDEX)] && $::env(LSB_JOBINDEX) > 0} {
        set array_idx $::env(LSB_JOBINDEX)
    } elseif {[info exists ::env(SLURM_ARRAY_TASK_ID)] && [string is integer -strict $::env(SLURM_ARRAY_TASK_ID)] && $::env(SLURM_ARRAY_TASK_ID) > 0} {
        set array_idx $::env(SLURM_ARRAY_TASK_ID)
    }

    if {$array_idx > 0} {
        if {$array_idx > [llength $rows]} {
            puts "\[ATLAS_STA\] Array index $array_idx exceeds session list size [llength $rows]; exiting."
            quit
        }
        set target_rows [list [lindex $rows [expr {$array_idx - 1}]]]
    } else {
        set target_rows $rows
    }

    foreach cols $target_rows {
        set _mode   [string trim [lindex $cols 0]]
        set _corner [string trim [lindex $cols 1]]
        set _sess   [string trim [lindex $cols 2]]
        set _pvt    [expr {[llength $cols] > 3 ? [string trim [lindex $cols 3]] : ""}]
        set _rc     [expr {[llength $cols] > 4 ? [string trim [lindex $cols 4]] : ""}]
        if {$_sess eq ""} { continue }
        catch { remove_design -all }
        atlas_export_sta_from_session $_sess \
            -out_dir $_out -mode $_mode -corner $_corner \
            -pvt $_pvt -rc $_rc -setup_margin $_sm -hold_margin $_hm \
            -max_paths $_mp -pba_mode $_pba
    }
    quit
}
