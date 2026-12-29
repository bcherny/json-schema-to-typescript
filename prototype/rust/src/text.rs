//! What utils.ts, pointer.ts and names.ts do with text
use crate::core::*;
use rustc_hash::FxHashMap;
use std::cell::RefCell;
use unicode_normalization::char::decompose_canonical;
use unicode_normalization::UnicodeNormalization;
use unicode_properties::{GeneralCategory as G, GeneralCategoryGroup, UnicodeGeneralCategory};

fn is_letter(c: char) -> bool {
    c.general_category_group() == GeneralCategoryGroup::Letter
}
fn is_mark(c: char) -> bool {
    c.general_category_group() == GeneralCategoryGroup::Mark
}
fn is_number(c: char) -> bool {
    c.general_category_group() == GeneralCategoryGroup::Number
}
fn is_lower(c: char) -> bool {
    if c.is_ascii() { c.is_ascii_lowercase() } else { c.general_category() == G::LowercaseLetter }
}
/// (with `Other_ID_Start`, less what is in `Pattern_Syntax`)
fn is_id_start(c: char) -> bool {
    if c.is_ascii() {
        return c.is_ascii_alphabetic();
    }
    is_letter(c) && c != '\u{2e2f}'
        || c.general_category() == G::LetterNumber
        || matches!(c, '\u{1885}' | '\u{1886}' | '\u{2118}' | '\u{212e}' | '\u{309b}' | '\u{309c}')
}
pub fn is_id_continue(c: char) -> bool {
    if c.is_ascii() {
        return c.is_ascii_alphanumeric() || c == '_';
    }
    is_id_start(c)
        || matches!(c.general_category(), G::NonspacingMark | G::SpacingMark | G::DecimalNumber | G::ConnectorPunctuation)
        || matches!(c, '\u{b7}' | '\u{387}' | '\u{1369}'..='\u{1371}' | '\u{19da}' | '\u{200c}' | '\u{200d}' | '\u{30fb}' | '\u{ff65}')
}
fn is_variation_selector(c: char) -> bool {
    matches!(c, '\u{180b}'..='\u{180d}' | '\u{180f}' | '\u{fe00}'..='\u{fe0f}' | '\u{e0100}'..='\u{e01ef}')
}
/// `\s` in JavaScript
pub fn is_space(c: char) -> bool {
    matches!(c, '\t'..='\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

fn deburr(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        let plain = match c {
            'Æ' => "Ae", 'Ð' => "D", 'Ø' => "O", 'Þ' => "Th", 'ß' => "ss", 'æ' => "ae", 'ð' => "d", 'ø' => "o",
            'þ' => "th", 'Đ' => "D", 'đ' => "d", 'Ħ' => "H", 'ħ' => "h", 'ı' => "i", 'Ĳ' => "IJ", 'ĳ' => "ij",
            'ĸ' => "k", 'Ŀ' => "L", 'ŀ' => "l", 'Ł' => "L", 'ł' => "l", 'ŉ' => "'n", 'Ŋ' => "N", 'ŋ' => "n",
            'Œ' => "Oe", 'œ' => "oe", 'Ŧ' => "T", 'ŧ' => "t", 'ſ' => "s",
            _ => "",
        };
        if !plain.is_empty() {
            out.push_str(plain);
        } else if ('\u{c0}'..='\u{17f}').contains(&c) {
            decompose_canonical(c, |c| if !is_accent(c) { out.push(c) });
        } else if !is_accent(c) {
            out.push(c);
        }
    }
    out
}
fn is_accent(c: char) -> bool {
    matches!(c, '\u{300}'..='\u{36f}' | '\u{20d0}'..='\u{20ff}' | '\u{fe20}'..='\u{fe2f}')
}

fn upper(text: &str) -> String {
    if text.is_ascii() {
        return text.to_ascii_uppercase();
    }
    let raised: String = text
        .chars()
        .flat_map(|c| if ('\u{10d0}'..='\u{10ff}').contains(&c) { vec![c] } else { c.to_uppercase().collect() })
        .collect();
    deburr(&raised.nfc().collect::<String>())
}

thread_local! {
    static SAFE: RefCell<FxHashMap<S, S>> = RefCell::default();
}

/// `text` as the name of a type. Empty if nothing in it can be one
pub fn to_safe(text: &str) -> S {
    if let Some(known) = SAFE.with_borrow(|it| it.get(text).cloned()) {
        return known;
    }
    let name = st(make_safe(text));
    SAFE.with_borrow_mut(|it| it.insert(st(text), name.clone()));
    name
}

fn make_safe(text: &str) -> String {
    let text = if text.is_ascii() { text.to_string() } else { deburr(&text.nfc().collect::<String>()) };
    // `^\s*[^\p{ID_Start}_$]` is one match, with the spaces before it: those are spaces anyway
    let mut chars: Vec<char> = vec![];
    let mut is_start = true;
    for c in text.chars() {
        let bad = (is_start && !is_space(c) && !(is_id_start(c) || c == '_' || c == '$'))
            || !(is_id_continue(c) || c == '$')
            || !(is_letter(c) || is_mark(c) || is_number(c) || c == '_' || c == '$')
            || c as u32 > 0xffff;
        is_start &= is_space(c);
        chars.push(if bad { ' ' } else { c });
    }
    if !text.is_ascii() {
        chars.retain(|c| !is_variation_selector(*c));
        let mut kept: Vec<char> = vec![];
        for c in chars {
            let follows = kept.last().is_none_or(|it| is_space(*it) || *it == '_' || *it == '$');
            if !(is_mark(c) && follows) {
                kept.push(c);
            }
        }
        chars = kept;
    }
    // each step as in the TypeScript, one after the other
    let mut out = String::new();
    let mut i = 0;
    if chars.len() > 1 && chars[0] == '_' && is_lower(chars[1]) {
        out.push('_');
        out.push_str(&upper(&chars[1].to_string()));
        i = 2;
    }
    let step = |text: Vec<char>, from: usize, mut out: String, is_match: &dyn Fn(char, char) -> bool, keeps: bool| {
        let mut i = from;
        while i < text.len() {
            if i + 1 < text.len() && is_match(text[i], text[i + 1]) {
                if keeps {
                    out.push(text[i]);
                }
                out.push_str(&upper(&text[i + 1].to_string()));
                i += 2;
            } else {
                out.push(text[i]);
                i += 1;
            }
        }
        out.chars().collect::<Vec<char>>()
    };
    let start: String = std::mem::take(&mut out);
    let chars: Vec<char> = start.chars().chain(chars[i..].iter().copied()).collect();
    let chars = step(chars, 0, String::new(), &|a, b| a == '_' && is_lower(b), false);
    let chars = step(chars, 0, String::new(), &|a, b| (a.is_ascii_digit() || a == '$') && is_letter(b), true);
    let chars = step(chars, 0, String::new(), &|a, b| is_space(a) && is_letter(b), false);
    let mut name: Vec<char> = chars.into_iter().filter(|it| !is_space(*it)).collect();
    let leading = name.iter().take_while(|it| !(is_id_start(**it) || **it == '_' || **it == '$')).count();
    name.drain(..leading);
    let mut name = name.into_iter();
    name.next().map_or(String::new(), |first| upper(&first.to_string()) + &name.collect::<String>())
}

pub fn starts_lower(text: &str) -> bool {
    text.chars().next().is_some_and(is_lower)
}

pub fn letters_of(text: &str) -> String {
    text.to_lowercase().chars().filter(|c| is_letter(*c) || is_number(*c)).collect()
}

/// Whether it can be the name of a property without quotes
pub fn is_identifier(name: &str) -> bool {
    if name.is_ascii() {
        let bytes = name.as_bytes();
        return !bytes.is_empty()
            && !bytes[0].is_ascii_digit()
            && bytes.iter().all(|c| c.is_ascii_alphanumeric() || *c == b'_' || *c == b'$');
    }
    let is_start = |c: char| is_letter(c) || c.general_category() == G::LetterNumber || c == '$' || c == '_';
    name.chars().all(|c| c as u32 <= 0xffff)
        && name.chars().next().is_some_and(is_start)
        && name.chars().all(|c| {
            is_start(c)
                || matches!(c.general_category(), G::NonspacingMark | G::SpacingMark | G::DecimalNumber | G::ConnectorPunctuation)
        })
}

pub fn has_tag(comment: &str) -> bool {
    let mut before = None;
    let mut chars = comment.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '@' && before.is_none_or(is_space) && chars.peek().is_some_and(|it| is_word(*it)) {
            return true;
        }
        before = Some(c);
    }
    false
}
pub fn is_word(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

/// JavaScript compares UTF-16 code units, which differs from characters above U+FFFF
pub fn compare(a: &str, b: &str) -> std::cmp::Ordering {
    if a.is_ascii() || b.is_ascii() { a.cmp(b) } else { a.encode_utf16().cmp(b.encode_utf16()) }
}

////////////////////////////////////////////     pointers and paths

pub fn decode_percent(text: &str) -> String {
    if !text.contains('%') {
        return text.into();
    }
    let bytes = text.as_bytes();
    let mut out = vec![];
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let code = text.get(i + 1..i + 3).and_then(|it| u8::from_str_radix(it, 16).ok());
            let Some(code) = code else { return text.into() };
            out.push(code);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).unwrap_or_else(|it| text.into())
}
pub fn decode_segment(text: &str) -> String {
    decode_percent(text).replace("~1", "/").replace("~0", "~")
}
pub fn encode_segment(key: &str) -> String {
    let mut out = String::new();
    for byte in key.replace('~', "~0").replace('/', "~1").bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}
pub fn split_ref(text: &str) -> (&str, &str) {
    text.split_once('#').unwrap_or((text, ""))
}
pub fn basename(path: &str) -> &str {
    path.trim_end_matches('/').rsplit('/').next().unwrap_or("")
}
pub fn strip_extension(path: &str) -> &str {
    let base = basename(path);
    match base.rfind('.') {
        Some(at) if at > 0 && base != ".." => &path[..path.len() - (base.len() - at)],
        _ => path,
    }
}
pub fn just_name(path: &str) -> String {
    match path.find('#') {
        Some(hash) => decode_segment(basename(&path[hash + 1..])),
        None => strip_extension(&decode_percent(basename(path.split('?').next().unwrap()))).into(),
    }
}
pub fn strip_schema_extension(name: &str) -> &str {
    const ENDINGS: [&str; 12] =
        [".json", ".json5", ".jsonc", ".jsonschema", ".yaml", ".yml", ".js", ".ts", ".mjs", ".cjs", ".mts", ".cts"];
    let lower = name.to_ascii_lowercase();
    let end = ENDINGS.iter().chain(&[".jsx", ".tsx", ".mjsx", ".cjsx", ".mtsx", ".ctsx"]).find(|it| lower.ends_with(**it));
    end.map_or(name, |it| &name[..name.len() - it.len()])
}
/// Whether what a `$ref` leads to is there to be referred to
pub fn leads_to_definition(path: &str) -> bool {
    let pointer = path.split('#').nth(1).unwrap_or("");
    if pointer.is_empty() || pointer == "/" {
        return true;
    }
    let parts: Vec<&str> = pointer.split('/').collect();
    if parts.len() < 2 {
        return false;
    }
    let [group, key] = [parts.len() - 2, parts.len() - 1].map(|i| decode_segment(parts[i]));
    group == "definitions" || group == "$defs" || (!is_keyword(k(&group)) && !is_keyword(k(&key)))
}

/// Whether it starts like `http:`. (`c:/a.json` is a path)
pub fn is_url(text: &str) -> bool {
    scheme(text).is_some_and(|it| it.len() > 1)
}
fn scheme(text: &str) -> Option<&str> {
    let (scheme, _) = text.split_once(':')?;
    (scheme.starts_with(|c: char| c.is_ascii_alphabetic())
        && scheme.chars().all(|c| c.is_ascii_alphanumeric() || "+-.".contains(c)))
    .then_some(scheme)
}

/// `new URL(text, base).href`, for what schemas have
pub fn resolve_uri(text: &str, base: &str) -> Option<String> {
    let normal = |url: &str| -> Option<String> {
        let (scheme, rest) = url.split_once(':')?;
        let scheme = scheme.to_ascii_lowercase();
        let Some(rest) = rest.strip_prefix("//") else {
            return Some(format!("{scheme}:{rest}")); // (a URN)
        };
        let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
        let (host, rest) = rest.split_at(end);
        if host.is_empty() && scheme.starts_with("http") {
            return None;
        }
        let end = rest.find(['?', '#']).unwrap_or(rest.len());
        let (path, query) = rest.split_at(end);
        let mut parts: Vec<&str> = vec![];
        let segments: Vec<&str> = path.split('/').skip(1).collect();
        for (i, part) in segments.iter().enumerate() {
            let is_last = i + 1 == segments.len();
            match *part {
                "." | ".." => {
                    if *part == ".." {
                        parts.pop();
                    }
                    if is_last {
                        parts.push("");
                    }
                }
                part => parts.push(part),
            }
        }
        let path: String = parts.join("/").chars().map(|c| if c == ' ' { "%20".into() } else { c.to_string() }).collect();
        let slash = if path.is_empty() && !scheme.starts_with("http") && rest.is_empty() { "" } else { "/" };
        Some(format!("{scheme}://{}{slash}{path}{query}", host.to_ascii_lowercase()))
    };
    if scheme(text).is_some() {
        return normal(text);
    }
    let (scheme, rest) = base.split_once("://")?;
    let host_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let host = &rest[..host_end];
    let path = rest[host_end..].split(['?', '#']).next().unwrap();
    normal(&if text.starts_with("//") {
        format!("{scheme}:{text}")
    } else if text.starts_with('/') {
        format!("{scheme}://{host}{text}")
    } else if text.is_empty() {
        base.split('#').next().unwrap().to_string()
    } else if text.starts_with('?') {
        format!("{scheme}://{host}{path}{text}")
    } else {
        format!("{scheme}://{host}{}/{text}", path.rsplit_once('/').map_or("", |it| it.0))
    })
}

/// For tests of a key against a pattern of `patternProperties`. `None`: not a pattern
pub fn test_pattern(pattern: &str, key: &str) -> bool {
    ["u", ""].iter().find_map(|flags| regress::Regex::with_flags(pattern, *flags).ok()).is_some_and(|it| it.find(key).is_some())
}
