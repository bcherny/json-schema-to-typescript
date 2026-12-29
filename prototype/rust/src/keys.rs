//! keyPatterns.ts
use crate::core::*;
use crate::layout::KeyTemplate;
use std::rc::Rc;

pub struct PatternKeys {
    pub keys: Vec<KeyTemplate>,
    pub is_exact: bool,
}
type Key = Vec<Option<S>>;
const MAX_KEYS: usize = 50;
const MAX_STEPS: usize = 1_000_000;

pub fn keys_of_pattern(pattern: &str) -> PatternKeys {
    let read = regress::Regex::new(pattern).ok().and_then(|it| {
        Reader { at: 0, is_exact: true, steps: 0, pattern: pattern.chars().collect() }.read()
    });
    read.unwrap_or_else(|| PatternKeys { keys: vec![Rc::new([None])], is_exact: false })
}
pub fn is_any_key(key: &[Option<S>]) -> bool {
    matches!(key, [None])
}
pub fn only_key(key: &[Option<S>]) -> Option<&str> {
    match key {
        [] => Some(""),
        [Some(text)] => Some(text),
        _ => None,
    }
}
fn start_of(key: &[Option<S>]) -> &str {
    key.first().and_then(|it| it.as_deref()).unwrap_or("")
}
fn end_of(key: &[Option<S>]) -> &str {
    key.last().and_then(|it| it.as_deref()).unwrap_or("")
}
pub fn matches_key(key: &[Option<S>], name: &str) -> bool {
    if let Some(only) = only_key(key) {
        return name == only;
    }
    let (start, end) = (start_of(key), end_of(key));
    if name.len() < start.len() + end.len() || !name.starts_with(start) || !name.ends_with(end) {
        return false;
    }
    let mut at = start.len();
    key.get(1..key.len() - 1).unwrap_or(&[]).iter().flatten().all(|text| match name.get(at..).and_then(|it| it.find(&**text)) {
        Some(found) => {
            at += found + text.len();
            at <= name.len() - end.len()
        }
        None => false,
    })
}
pub fn is_within(a: &[Option<S>], b: &[Option<S>]) -> bool {
    matches_key(b, &a.iter().map(|it| it.as_deref().unwrap_or("\u{ffff}")).collect::<String>())
}
pub fn may_overlap(a: &[Option<S>], b: &[Option<S>]) -> bool {
    if let Some(name) = only_key(a) {
        return matches_key(b, name);
    }
    if let Some(name) = only_key(b) {
        return matches_key(a, name);
    }
    let (x, y) = (start_of(a), start_of(b));
    let (p, q) = (end_of(a), end_of(b));
    (x.starts_with(y) || y.starts_with(x)) && (p.ends_with(q) || q.ends_with(p))
}

/// `None` from a method: the pattern can't be read as key types
struct Reader {
    at: usize,
    is_exact: bool,
    steps: usize,
    pattern: Vec<char>,
}
impl Reader {
    fn next(&self) -> Option<char> {
        self.pattern.get(self.at).copied()
    }
    fn take(&mut self, c: char) -> bool {
        let is_next = self.next() == Some(c);
        self.at += is_next as usize;
        is_next
    }
    fn read(mut self) -> Option<PatternKeys> {
        let mut keys: Vec<Key> = vec![];
        loop {
            let is_from_start = self.take('^');
            let sequences = self.sequence()?;
            let is_to_end = self.take('$');
            for mut one in sequences {
                if !is_from_start {
                    one.insert(0, None);
                }
                if !is_to_end {
                    one.push(None);
                }
                keys.push(one);
            }
            if !self.take('|') {
                break;
            }
        }
        if self.at < self.pattern.len() {
            return None;
        }
        let all = self.limit(keys)?;
        let keys = all
            .iter()
            .enumerate()
            .filter(|(i, a)| !all.iter().enumerate().any(|(j, b)| *i != j && b.contains(&None) && is_within(a, b)))
            .map(|it| Rc::from(&it.1[..]))
            .collect();
        Some(PatternKeys { keys, is_exact: self.is_exact })
    }
    fn sequence(&mut self) -> Option<Vec<Key>> {
        let mut sequences: Vec<Key> = vec![vec![]];
        while self.next().is_some_and(|it| !matches!(it, '|' | ')' | '$')) {
            let text = self.text();
            let next = if text.is_empty() { self.term()? } else { vec![vec![Some(st(text))]] };
            let joined = sequences.iter().flat_map(|start| next.iter().map(move |end| [&start[..], end].concat())).collect();
            sequences = self.limit(joined)?;
        }
        Some(sequences)
    }
    fn is_quantified(&self) -> bool {
        matches!(self.next(), Some('*' | '+' | '?' | '{'))
    }
    fn text(&mut self) -> String {
        let start = self.at;
        while self.next().is_some_and(|it| !"\\^$.*+?()[]{}|".contains(it)) {
            self.at += 1;
        }
        if self.at > start && self.is_quantified() {
            self.at -= 1;
        }
        self.pattern[start..self.at].iter().collect()
    }
    fn term(&mut self) -> Option<Vec<Key>> {
        let is_dot = self.next() == Some('.');
        let was_exact = self.is_exact;
        let mut atom = self.atom()?;
        let quantifier = match self.next() {
            Some(c @ ('*' | '+' | '?')) => {
                self.at += 1;
                c
            }
            Some('{') => {
                let rest: String = self.pattern[self.at + 1..].iter().take(19).collect();
                let Some(end) = rest.find('}') else { return Some(atom) };
                let mut parts = rest[..end].splitn(2, ',');
                let is_number = |it: &str| it.chars().all(|it| it.is_ascii_digit());
                let first = parts.next().unwrap();
                if first.is_empty() || !is_number(first) || !parts.next().is_none_or(is_number) {
                    return Some(atom);
                }
                self.at += end + 2;
                '{'
            }
            _ => return Some(atom),
        };
        self.take('?');
        if quantifier == '?' {
            atom.push(vec![]);
            return Some(atom);
        }
        self.is_exact = quantifier == '*' && is_dot && was_exact;
        Some(vec![vec![None]])
    }
    fn anything(&mut self) -> Option<Vec<Key>> {
        self.is_exact = false;
        Some(vec![vec![None]])
    }
    fn atom(&mut self) -> Option<Vec<Key>> {
        let c = self.next()?;
        self.at += 1;
        match c {
            '(' => self.group(),
            '[' => self.class(),
            '\\' => match self.escape()? {
                None => self.anything(),
                Some(c) => Some(vec![vec![Some(st(c.to_string()))]]),
            },
            '.' => self.anything(),
            '^' => None,
            c => Some(vec![vec![Some(st(c.to_string()))]]),
        }
    }
    fn group(&mut self) -> Option<Vec<Key>> {
        if self.take('?') && !self.take(':') {
            return None;
        }
        let mut alternatives = vec![];
        loop {
            alternatives.extend(self.sequence()?);
            if alternatives.len() > MAX_KEYS {
                return None;
            }
            if !self.take('|') {
                break;
            }
        }
        self.take(')').then_some(alternatives)
    }
    fn class(&mut self) -> Option<Vec<Key>> {
        let is_negated = self.take('^');
        let mut characters = vec![];
        while !self.take(']') {
            let c = self.next()?;
            self.at += 1;
            characters.push(if c == '\\' { self.escape()? } else { Some(c) });
        }
        match characters[..] {
            [Some(only)] if !is_negated => Some(vec![vec![Some(st(only.to_string()))]]),
            _ => self.anything(),
        }
    }
    fn escape(&mut self) -> Option<Option<char>> {
        let c = self.next()?;
        self.at += 1;
        if !c.is_ascii_alphanumeric() {
            return Some(Some(c));
        }
        let length = match c {
            'd' | 's' | 'w' | 'D' | 'S' | 'W' => return Some(None),
            'x' => 2,
            'u' => 4,
            _ => return None,
        };
        let code: String = self.pattern.get(self.at..self.at + length)?.iter().collect();
        let code = u32::from_str_radix(&code, 16).ok()?;
        self.at += length;
        char::from_u32(code).map(Some)
    }
    fn limit(&mut self, keys: Vec<Key>) -> Option<Vec<Key>> {
        let mut joined: Vec<Key> = vec![];
        for key in keys.into_iter().map(join) {
            if !joined.contains(&key) {
                self.steps += key.iter().map(|it| it.as_ref().map_or(1, |it| it.len() + 1)).sum::<usize>() + key.len().saturating_sub(1);
                joined.push(key);
            }
        }
        (joined.len() <= MAX_KEYS && self.steps <= MAX_STEPS).then_some(joined)
    }
}
fn join(key: Key) -> Key {
    let mut joined: Key = vec![];
    for part in key {
        match (joined.last_mut(), part) {
            (Some(Some(last)), Some(text)) => *last = st(format!("{last}{text}")),
            (Some(None), None) => {}
            (_, part) => joined.push(part),
        }
    }
    joined
}
