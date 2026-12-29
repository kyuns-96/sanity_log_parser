use serde::de::{Deserialize, DeserializeSeed, Deserializer, MapAccess, SeqAccess, Visitor};
use serde_json::{Map, Number, Value};
use std::fmt;

use crate::util::push_py_json_str;

struct StrictValue(Value);

struct StrictValueVisitor;

impl<'de> Visitor<'de> for StrictValueVisitor {
    type Value = StrictValue;

    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("any valid strict JSON value without duplicate keys")
    }

    fn visit_bool<E>(self, v: bool) -> Result<Self::Value, E> {
        Ok(StrictValue(Value::Bool(v)))
    }
    fn visit_i64<E>(self, v: i64) -> Result<Self::Value, E> {
        Ok(StrictValue(Value::Number(v.into())))
    }
    fn visit_u64<E>(self, v: u64) -> Result<Self::Value, E> {
        Ok(StrictValue(Value::Number(v.into())))
    }
    fn visit_f64<E: serde::de::Error>(self, v: f64) -> Result<Self::Value, E> {
        if !v.is_finite() {
            return Err(E::custom("Non-finite JSON number"));
        }
        Number::from_f64(v)
            .map(|n| StrictValue(Value::Number(n)))
            .ok_or_else(|| E::custom("Non-finite JSON number"))
    }
    fn visit_str<E>(self, v: &str) -> Result<Self::Value, E> {
        Ok(StrictValue(Value::String(v.to_owned())))
    }
    fn visit_string<E>(self, v: String) -> Result<Self::Value, E> {
        Ok(StrictValue(Value::String(v)))
    }
    fn visit_none<E>(self) -> Result<Self::Value, E> {
        Ok(StrictValue(Value::Null))
    }
    fn visit_unit<E>(self) -> Result<Self::Value, E> {
        Ok(StrictValue(Value::Null))
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
        let mut vec = Vec::new();
        while let Some(el) = seq.next_element_seed(StrictSeed)? {
            vec.push(el.0);
        }
        Ok(StrictValue(Value::Array(vec)))
    }
    fn visit_map<A: MapAccess<'de>>(self, mut access: A) -> Result<Self::Value, A::Error> {
        let mut map = Map::new();
        while let Some(k) = access.next_key::<String>()? {
            if map.contains_key(&k) {
                return Err(serde::de::Error::custom("Duplicate JSON key"));
            }
            let v = access.next_value_seed(StrictSeed)?;
            map.insert(k, v.0);
        }
        Ok(StrictValue(Value::Object(map)))
    }
}

struct StrictSeed;

impl<'de> DeserializeSeed<'de> for StrictSeed {
    type Value = StrictValue;
    fn deserialize<D: Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        deserializer.deserialize_any(StrictValueVisitor)
    }
}

impl<'de> Deserialize<'de> for StrictValue {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserializer.deserialize_any(StrictValueVisitor)
    }
}

pub(super) fn parse_strict_json(raw: &[u8]) -> Result<Value, String> {
    let s = std::str::from_utf8(raw).map_err(|_| "INVALID_JSON: Invalid UTF-8".to_string())?;
    let sv: StrictValue = serde_json::from_str(s).map_err(|e| {
        let msg = e.to_string();
        if msg.contains("Duplicate JSON key") || msg.contains("Non-finite JSON number") {
            format!("INVALID_JSON: {msg}")
        } else {
            format!("BUNDLE_READ_ERROR: Corrupt JSON ({msg})")
        }
    })?;
    Ok(sv.0)
}

#[inline]
fn push_py_json_f64(out: &mut Vec<u8>, v: f64) -> Result<(), String> {
    if !v.is_finite() {
        return Err("INVALID_JSON: Non-finite JSON number".to_string());
    }
    let abs = v.abs();
    if abs != 0.0 && !(1e-4..1e16).contains(&abs) {
        let s = format!("{v:e}");
        if let Some(ep) = s.find('e') {
            let mant = &s[..ep];
            let exp_n: i32 = s[ep + 1..].parse().unwrap_or(0);
            use std::fmt::Write;
            let mut tmp = String::with_capacity(32);
            let _ = write!(&mut tmp, "{mant}e{exp_n:+03}");
            out.extend_from_slice(tmp.as_bytes());
            return Ok(());
        }
        out.extend_from_slice(s.as_bytes());
        return Ok(());
    }
    let s = format!("{v}");
    out.extend_from_slice(s.as_bytes());
    if !s.contains('.') && !s.contains('e') && !s.contains('E') {
        out.extend_from_slice(b".0");
    }
    Ok(())
}

pub(super) fn write_canonical_json(out: &mut Vec<u8>, val: &Value) -> Result<(), String> {
    match val {
        Value::Null => out.extend_from_slice(b"null"),
        Value::Bool(true) => out.extend_from_slice(b"true"),
        Value::Bool(false) => out.extend_from_slice(b"false"),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                let mut buf = itoa::Buffer::new();
                out.extend_from_slice(buf.format(i).as_bytes());
            } else if let Some(u) = n.as_u64() {
                let mut buf = itoa::Buffer::new();
                out.extend_from_slice(buf.format(u).as_bytes());
            } else if let Some(f) = n.as_f64() {
                push_py_json_f64(out, f)?;
            } else {
                return Err("INVALID_JSON: Unsupported JSON number".to_string());
            }
        }
        Value::String(s) => push_py_json_str(out, s),
        Value::Array(arr) => {
            out.push(b'[');
            for (idx, item) in arr.iter().enumerate() {
                if idx > 0 {
                    out.push(b',');
                }
                write_canonical_json(out, item)?;
            }
            out.push(b']');
        }
        Value::Object(map) => {
            // serde_json::Map uses BTreeMap by default (UTF-8 lexicographical == Unicode codepoint order)
            out.push(b'{');
            for (idx, (k, v)) in map.iter().enumerate() {
                if idx > 0 {
                    out.push(b',');
                }
                push_py_json_str(out, k);
                out.push(b':');
                write_canonical_json(out, v)?;
            }
            out.push(b'}');
        }
    }
    Ok(())
}

pub(super) fn canonical_json_vec(val: &Value) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(256);
    write_canonical_json(&mut out, val)?;
    Ok(out)
}
