use crate::core::*;

/// Reads JSON right into the heap
pub fn parse(heap: &mut Heap, text: &str) -> Result<V, String> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut p = P { b: text.as_bytes(), t: text, at: 0, heap };
    let value = p.value()?;
    p.space();
    if p.at < p.b.len() {
        return Err(p.unexpected());
    }
    Ok(value)
}

struct P<'a> {
    b: &'a [u8],
    t: &'a str,
    at: usize,
    heap: &'a mut Heap,
}

impl P<'_> {
    fn unexpected(&self) -> String {
        format!("Unexpected token at position {}", self.at)
    }
    fn space(&mut self) {
        while matches!(self.b.get(self.at), Some(b' ' | b'\n' | b'\r' | b'\t')) {
            self.at += 1;
        }
    }
    fn word(&mut self, word: &str, value: V) -> Result<V, String> {
        if self.t[self.at..].starts_with(word) {
            self.at += word.len();
            return Ok(value);
        }
        Err(self.unexpected())
    }
    fn value(&mut self) -> Result<V, String> {
        self.space();
        match self.b.get(self.at) {
            Some(b'{') => {
                self.at += 1;
                let mut map = Map::default();
                self.space();
                if self.b.get(self.at) == Some(&b'}') {
                    self.at += 1;
                    return Ok(V::Ref(self.heap.obj(map)));
                }
                // (a number for it before those of what is in it, for nothing but order)
                loop {
                    self.space();
                    if self.b.get(self.at) != Some(&b'"') {
                        return Err(self.unexpected());
                    }
                    let key = self.string(k)?;
                    self.space();
                    if self.b.get(self.at) != Some(&b':') {
                        return Err(self.unexpected());
                    }
                    self.at += 1;
                    let value = self.value()?;
                    map.set(key, value);
                    self.space();
                    self.at += 1;
                    match self.b.get(self.at - 1) {
                        Some(b',') => {}
                        Some(b'}') => return Ok(V::Ref(self.heap.obj(map))),
                        _ => return Err(self.unexpected()),
                    }
                }
            }
            Some(b'[') => {
                self.at += 1;
                let mut list = vec![];
                self.space();
                if self.b.get(self.at) == Some(&b']') {
                    self.at += 1;
                    return Ok(self.heap.arr(list));
                }
                loop {
                    list.push(self.value()?);
                    self.space();
                    self.at += 1;
                    match self.b.get(self.at - 1) {
                        Some(b',') => {}
                        Some(b']') => return Ok(self.heap.arr(list)),
                        _ => return Err(self.unexpected()),
                    }
                }
            }
            Some(b'"') => self.string(|it| V::Str(st(it))),
            Some(b't') => self.word("true", V::Bool(true)),
            Some(b'f') => self.word("false", V::Bool(false)),
            Some(b'n') => self.word("null", V::Null),
            Some(b'-' | b'0'..=b'9') => {
                let start = self.at;
                while matches!(self.b.get(self.at), Some(b'-' | b'+' | b'.' | b'e' | b'E' | b'0'..=b'9')) {
                    self.at += 1;
                }
                self.t[start..self.at].parse().map(V::Num).map_err(|it| self.unexpected())
            }
            _ => Err(self.unexpected()),
        }
    }
    fn string<T>(&mut self, make: impl FnOnce(&str) -> T) -> Result<T, String> {
        self.at += 1;
        let start = self.at;
        while !matches!(self.b.get(self.at), None | Some(b'"' | b'\\' | 0..=31)) {
            self.at += 1;
        }
        if self.b.get(self.at) == Some(&b'"') {
            self.at += 1;
            return Ok(make(&self.t[start..self.at - 1]));
        }
        let mut text = self.t[start..self.at].to_string();
        loop {
            let from = self.at;
            while !matches!(self.b.get(self.at), None | Some(b'"' | b'\\' | 0..=31)) {
                self.at += 1;
            }
            text.push_str(&self.t[from..self.at]);
            match self.b.get(self.at) {
                Some(b'"') => {
                    self.at += 1;
                    return Ok(make(&text));
                }
                Some(b'\\') => {
                    self.at += 2;
                    text.push(match self.b.get(self.at - 1) {
                        Some(b'n') => '\n',
                        Some(b't') => '\t',
                        Some(b'r') => '\r',
                        Some(b'b') => '\u{8}',
                        Some(b'f') => '\u{c}',
                        Some(c @ (b'"' | b'\\' | b'/')) => *c as char,
                        Some(b'u') => {
                            let mut code = self.hex()?;
                            if (0xd800..0xdc00).contains(&code) && self.t[self.at..].starts_with("\\u") {
                                let before = self.at;
                                self.at += 2;
                                let low = self.hex()?;
                                if (0xdc00..0xe000).contains(&low) {
                                    code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
                                } else {
                                    self.at = before;
                                }
                            }
                            char::from_u32(code).unwrap_or('\u{fffd}') // (half a surrogate pair)
                        }
                        _ => return Err(self.unexpected()),
                    });
                }
                _ => return Err(self.unexpected()),
            }
        }
    }
    fn hex(&mut self) -> Result<u32, String> {
        let text = self.t.get(self.at..self.at + 4).ok_or_else(|| self.unexpected())?;
        self.at += 4;
        u32::from_str_radix(text, 16).map_err(|it| self.unexpected())
    }
}

pub fn number(n: f64) -> String {
    ryu_js::Buffer::new().format(n).to_string()
}

pub fn quote(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 2);
    out.push('"');
    for c in text.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\u{8}' => out.push_str("\\b"),
            '\u{c}' => out.push_str("\\f"),
            c if (c as u32) < 32 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// `JSON.stringify`
pub fn stringify(heap: &Heap, value: &V) -> String {
    match value {
        V::Undef | V::Null | V::Link(_) => "null".into(),
        V::Bool(b) => b.to_string(),
        V::Num(n) => number(*n),
        V::Str(text) => quote(text),
        V::Ref(id) => match &heap.n[*id as usize].kind {
            Kind::Arr(list) => format!("[{}]", list.iter().map(|it| stringify(heap, it)).collect::<Vec<_>>().join(",")),
            Kind::Obj(map) => format!(
                "{{{}}}",
                map.e.iter().map(|(key, it)| format!("{}:{}", quote(&s(*key)), stringify(heap, it))).collect::<Vec<_>>().join(",")
            ),
        },
    }
}
