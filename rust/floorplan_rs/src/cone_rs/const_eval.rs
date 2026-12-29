use crate::verilog_rs::{is_clock_pin_name, is_enable_pin_name, is_select_pin_name};

use super::{PROLE_CLOCK, PROLE_ENABLE, PROLE_SELECT};

pub(super) struct GateEvalOut {
    pub(super) output_const: Option<i8>,
    pub(super) blocked_inputs: Vec<(String, String)>,
}

fn mux_pin_sort_key(name: &str) -> (String, u64) {
    let mut non_digits = String::with_capacity(name.len());
    let mut first_num: Option<u64> = None;
    let bytes = name.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i].is_ascii_digit() {
            let start = i;
            while i < bytes.len() && bytes[i].is_ascii_digit() {
                i += 1;
            }
            if first_num.is_none() {
                first_num = name[start..i].parse::<u64>().ok();
            }
        } else {
            let ch = name[i..].chars().next().unwrap();
            non_digits.push(ch);
            i += ch.len_utf8();
        }
    }
    (non_digits, first_num.unwrap_or(0))
}

pub(super) fn evaluate_gate_constants_rs(
    logic_kind: &str,
    input_values: &[(String, Option<i8>, u8)], // (pin_name, const_val, role_code)
) -> GateEvalOut {
    if logic_kind == "TIE_HI" {
        return GateEvalOut {
            output_const: Some(1),
            blocked_inputs: Vec::new(),
        };
    }
    if logic_kind == "TIE_LO" {
        return GateEvalOut {
            output_const: Some(0),
            blocked_inputs: Vec::new(),
        };
    }
    if input_values.is_empty() {
        return GateEvalOut {
            output_const: None,
            blocked_inputs: Vec::new(),
        };
    }

    if logic_kind == "BUF" {
        return GateEvalOut {
            output_const: if input_values.len() == 1 {
                input_values[0].1
            } else {
                None
            },
            blocked_inputs: Vec::new(),
        };
    }
    if logic_kind == "INV" {
        let out = if input_values.len() == 1 {
            match input_values[0].1 {
                Some(0) => Some(1),
                Some(1) => Some(0),
                _ => None,
            }
        } else {
            None
        };
        return GateEvalOut {
            output_const: out,
            blocked_inputs: Vec::new(),
        };
    }

    if logic_kind == "AND" || logic_kind == "NAND" {
        let invert = logic_kind == "NAND";
        if let Some((ctrl, _, _)) = input_values.iter().find(|(_, v, _)| *v == Some(0)) {
            let blocked = input_values
                .iter()
                .filter(|(p, _, _)| p != ctrl)
                .map(|(p, _, _)| {
                    (
                        p.clone(),
                        format!("AND/NAND 제어 입력 {ctrl}=0에 의해 차단"),
                    )
                })
                .collect();
            return GateEvalOut {
                output_const: Some(if invert { 1 } else { 0 }),
                blocked_inputs: blocked,
            };
        }
        if input_values.iter().all(|(_, v, _)| *v == Some(1)) {
            return GateEvalOut {
                output_const: Some(if invert { 0 } else { 1 }),
                blocked_inputs: Vec::new(),
            };
        }
        return GateEvalOut {
            output_const: None,
            blocked_inputs: Vec::new(),
        };
    }

    if logic_kind == "OR" || logic_kind == "NOR" {
        let invert = logic_kind == "NOR";
        if let Some((ctrl, _, _)) = input_values.iter().find(|(_, v, _)| *v == Some(1)) {
            let blocked = input_values
                .iter()
                .filter(|(p, _, _)| p != ctrl)
                .map(|(p, _, _)| {
                    (
                        p.clone(),
                        format!("OR/NOR 제어 입력 {ctrl}=1에 의해 차단"),
                    )
                })
                .collect();
            return GateEvalOut {
                output_const: Some(if invert { 0 } else { 1 }),
                blocked_inputs: blocked,
            };
        }
        if input_values.iter().all(|(_, v, _)| *v == Some(0)) {
            return GateEvalOut {
                output_const: Some(if invert { 1 } else { 0 }),
                blocked_inputs: Vec::new(),
            };
        }
        return GateEvalOut {
            output_const: None,
            blocked_inputs: Vec::new(),
        };
    }

    if logic_kind == "XOR" || logic_kind == "XNOR" {
        if input_values
            .iter()
            .all(|(_, v, _)| matches!(v, Some(0) | Some(1)))
        {
            let mut parity = 0i8;
            for (_, v, _) in input_values {
                parity ^= v.unwrap_or(0);
            }
            return GateEvalOut {
                output_const: Some(if logic_kind == "XNOR" {
                    1 - parity
                } else {
                    parity
                }),
                blocked_inputs: Vec::new(),
            };
        }
        return GateEvalOut {
            output_const: None,
            blocked_inputs: Vec::new(),
        };
    }

    if logic_kind == "MUX" {
        let mut sel_pins: Vec<(&str, Option<i8>)> = Vec::new();
        for (p, v, role) in input_values {
            if *role == PROLE_SELECT || is_select_pin_name(&p.to_ascii_uppercase()) {
                sel_pins.push((p.as_str(), *v));
            }
        }
        let mut data_pins: Vec<(&str, Option<i8>)> = input_values
            .iter()
            .filter(|(p, _, _)| !sel_pins.iter().any(|(sp, _)| *sp == p.as_str()))
            .map(|(p, v, _)| (p.as_str(), *v))
            .collect();
        data_pins.sort_by(|a, b| mux_pin_sort_key(a.0).cmp(&mux_pin_sort_key(b.0)));

        if sel_pins.len() == 1 && matches!(sel_pins[0].1, Some(0) | Some(1)) && data_pins.len() >= 2
        {
            let (sel_pin, sel_opt) = sel_pins[0];
            let sel_val = sel_opt.unwrap();
            let (chosen, chosen_val) = data_pins[sel_val as usize];
            let blocked = data_pins
                .iter()
                .filter(|(p, _)| *p != chosen)
                .map(|(p, _)| {
                    (
                        (*p).to_string(),
                        format!(
                            "MUX 선택 핀 {sel_pin}={sel_val} (선택: {chosen})에 의해 차단"
                        ),
                    )
                })
                .collect();
            return GateEvalOut {
                output_const: chosen_val,
                blocked_inputs: blocked,
            };
        }
        return GateEvalOut {
            output_const: None,
            blocked_inputs: Vec::new(),
        };
    }

    if logic_kind == "ICG" {
        let mut en_pins: Vec<(&str, Option<i8>)> = Vec::new();
        let mut clk_pins: Vec<&str> = Vec::new();
        for (p, v, role) in input_values {
            let up = p.to_ascii_uppercase();
            if *role == PROLE_ENABLE || is_enable_pin_name(&up) {
                en_pins.push((p.as_str(), *v));
            }
            if *role == PROLE_CLOCK || is_clock_pin_name(&up) {
                clk_pins.push(p.as_str());
            }
        }
        if !en_pins.is_empty() && en_pins.iter().all(|(_, v)| *v == Some(0)) {
            let en_desc = en_pins
                .iter()
                .map(|(p, _)| format!("{p}=0"))
                .collect::<Vec<_>>()
                .join(", ");
            let blocked = clk_pins
                .into_iter()
                .map(|p| {
                    (
                        p.to_string(),
                        format!("ICG Enable 비활성({en_desc})으로 클럭 차단"),
                    )
                })
                .collect();
            return GateEvalOut {
                output_const: Some(0),
                blocked_inputs: blocked,
            };
        }
    }

    GateEvalOut {
        output_const: None,
        blocked_inputs: Vec::new(),
    }
}
