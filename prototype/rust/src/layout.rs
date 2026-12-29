//! layout.ts and syntax.ts, with the default style: where lines may break, and which of them do
use crate::core::*;
use crate::json::{number, quote as json_quote, stringify};
use crate::text::{is_identifier, is_space};
use std::rc::Rc;
use unicode_properties::{EmojiStatus, UnicodeEmoji};

const WIDTH: i64 = 120;
const TAB: usize = 2;

#[derive(Clone, Debug)]
pub enum Doc {
    T(S),
    /// Text that is always the same
    C(&'static str),
    L(Rc<[Doc]>),
    Group(Rc<Doc>, bool),
    /// (flat, hard)
    Line(&'static str, bool),
    Indent(Rc<Doc>),
    IfBreak(Rc<(Doc, Doc)>),
    Fluid(Rc<Doc>),
}
use Doc::*;

pub const LINE: Doc = Line(" ", false);
pub const SOFT: Doc = Line("", false);
pub const HARD: Doc = Line("\n", true);

pub fn text(value: impl AsRef<str>) -> Doc {
    T(st(value))
}
pub fn list(docs: Vec<Doc>) -> Doc {
    L(docs.into())
}
pub fn group(contents: Doc, breaks: bool) -> Doc {
    let breaks = breaks || has_break(&contents);
    Group(Rc::new(contents), breaks)
}
pub fn indent(contents: Doc) -> Doc {
    Indent(Rc::new(contents))
}
fn if_break(broken: Doc, flat: Doc) -> Doc {
    IfBreak(Rc::new((broken, flat)))
}
pub fn join(separator: Doc, docs: Vec<Doc>) -> Doc {
    let mut out = Vec::with_capacity(docs.len() * 2);
    for (i, doc) in docs.into_iter().enumerate() {
        if i > 0 {
            out.push(separator.clone());
        }
        out.push(doc);
    }
    list(out)
}
fn has_break(doc: &Doc) -> bool {
    match doc {
        T(text) => text.contains('\n'),
        C(_) | IfBreak(_) => false,
        L(docs) => docs.iter().any(has_break),
        Group(_, breaks) => *breaks,
        Line(_, hard) => *hard,
        Indent(doc) | Fluid(doc) => has_break(doc),
    }
}
/// `doc` with no line breaks but those it can't do without: to compare it with others
pub fn flatten(doc: &Doc) -> String {
    fn add(doc: &Doc, out: &mut String) {
        match doc {
            T(text) => out.push_str(text),
            C(text) | Line(text, _) => out.push_str(text),
            L(docs) => docs.iter().for_each(|it| add(it, out)),
            IfBreak(docs) => add(&docs.1, out),
            Group(doc, _) | Indent(doc) | Fluid(doc) => add(doc, out),
        }
    }
    let mut out = String::new();
    add(doc, &mut out);
    out
}

type Command<'a> = (&'a Doc, usize, bool);

pub fn print(doc: &Doc) -> String {
    let mut out = String::new();
    let mut line_start = 0;
    let mut column = 0usize;
    let mut commands: Vec<Command> = vec![(doc, 0, false)];
    fn write(text: &str, out: &mut String, line_start: &mut usize, column: &mut usize) {
        if let Some(at) = text.rfind('\n') {
            *line_start = out.len() + at + 1;
            *column = width_of(&text[at + 1..]);
        } else {
            *column += width_of(text);
        }
        out.push_str(text);
    }
    fn break_line(width: usize, out: &mut String, line_start: &mut usize, column: &mut usize) {
        let end = *line_start + out[*line_start..].trim_end_matches(is_space).len();
        if end == *line_start || out[end..].chars().count() == 1 {
            out.truncate(end);
        }
        out.push('\n');
        *line_start = out.len();
        out.extend(std::iter::repeat_n(' ', width));
        *column = width;
    }
    while let Some((doc, indentation, is_flat)) = commands.pop() {
        match doc {
            T(text) => write(text, &mut out, &mut line_start, &mut column),
            C(text) => write(text, &mut out, &mut line_start, &mut column),
            L(docs) => commands.extend(docs.iter().rev().map(|it| (it, indentation, is_flat))),
            Line(flat, hard) => {
                if is_flat && !hard {
                    write(flat, &mut out, &mut line_start, &mut column)
                } else {
                    break_line(indentation, &mut out, &mut line_start, &mut column)
                }
            }
            Group(contents, breaks) => {
                let flat = !breaks && (is_flat || fits((contents, indentation, true), &commands, column));
                commands.push((contents, indentation, flat));
            }
            Indent(contents) => commands.push((contents, indentation + TAB, is_flat)),
            IfBreak(docs) => commands.push((if is_flat { &docs.1 } else { &docs.0 }, indentation, is_flat)),
            Fluid(contents) => {
                commands.push((contents, indentation, is_flat));
                if is_flat || fits((&C(" "), indentation, true), &commands, column) {
                    write(" ", &mut out, &mut line_start, &mut column);
                } else {
                    commands.last_mut().unwrap().1 = indentation + TAB;
                    break_line(indentation + TAB, &mut out, &mut line_start, &mut column);
                }
            }
        }
    }
    out
}

fn fits(next: Command, rest: &[Command], column: usize) -> bool {
    let mut remaining = WIDTH - column as i64;
    let mut pending = 0i64;
    let mut rest = rest.iter().rev();
    let mut commands: Vec<(&Doc, bool)> = vec![(next.0, next.2)];
    while remaining >= 0 {
        let Some((doc, is_flat)) = commands.pop().or_else(|| rest.next().map(|it| (it.0, it.2))) else { return true };
        let text: &str = match doc {
            T(text) => text,
            C(text) => text,
            L(docs) => {
                commands.extend(docs.iter().rev().map(|it| (it, is_flat)));
                continue;
            }
            Line(flat, hard) => {
                if !is_flat || *hard {
                    return true;
                }
                pending = flat.len() as i64;
                continue;
            }
            Group(contents, breaks) => {
                commands.push((contents, is_flat && !breaks));
                continue;
            }
            IfBreak(docs) => {
                commands.push((if is_flat { &docs.1 } else { &docs.0 }, is_flat));
                continue;
            }
            Fluid(contents) => {
                if !is_flat {
                    return true;
                }
                pending = 1;
                commands.push((contents, is_flat));
                continue;
            }
            Indent(contents) => {
                commands.push((contents, is_flat));
                continue;
            }
        };
        if !text.is_empty() {
            let end = text.find('\n');
            remaining -= pending + width_of(&text[..end.unwrap_or(text.len())]) as i64;
            pending = 0;
            if end.is_some() {
                return remaining >= 0;
            }
        }
    }
    false
}

fn width_of(text: &str) -> usize {
    if text.is_ascii() {
        return text.bytes().filter(|it| (32..127).contains(it)).count();
    }
    text.chars()
        .filter(|c| !c.is_control() && !matches!(c, '\u{300}'..='\u{36f}' | '\u{fe00}'..='\u{fe0f}'))
        .map(|c| 1 + is_wide(c) as usize)
        .sum()
}
fn is_wide(c: char) -> bool {
    matches!(c, '\u{1100}'..='\u{115f}' | '\u{2e80}'..='\u{303e}' | '\u{3041}'..='\u{a4cf}' | '\u{a960}'..='\u{a97f}'
        | '\u{ac00}'..='\u{d7a3}' | '\u{f900}'..='\u{faff}' | '\u{fe30}'..='\u{fe6f}' | '\u{ff01}'..='\u{ff60}'
        | '\u{ffe0}'..='\u{ffe6}' | '\u{20000}'..='\u{3fffd}')
        || matches!(
            c.emoji_status(),
            EmojiStatus::EmojiPresentation
                | EmojiStatus::EmojiPresentationAndModifierBase
                | EmojiStatus::EmojiPresentationAndModifierAndEmojiComponent
                | EmojiStatus::EmojiPresentationAndEmojiComponent
        )
}

////////////////////////////////////////////     syntax

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Is {
    Intersection,
    Null,
    Object,
    Other,
    Reference,
    Unary,
    Union,
    Unknown,
}

#[derive(Clone, Debug)]
pub struct Text {
    pub doc: Doc,
    pub is: Is,
    pub comment: Option<Doc>,
    pub members: Rc<[Text]>,
    pub hugged: bool,
}

fn made(doc: Doc, is: Is) -> Text {
    Text { doc, is, comment: None, members: Rc::new([]), hugged: false }
}
pub fn keyword(name: &str) -> Text {
    made(text(name), if name == "null" { Is::Null } else { Is::Other })
}
pub fn reference(name: &str) -> Text {
    made(text(name), Is::Reference)
}
fn commented(comment: &Option<Doc>, doc: &Doc) -> Doc {
    match comment {
        None => doc.clone(),
        Some(comment) => list(vec![comment.clone(), HARD, doc.clone()]),
    }
}
fn with_comment(t: &Text) -> Doc {
    commented(&t.comment, &t.doc)
}
fn is_laid_out(t: &Text) -> bool {
    t.is == Is::Union && !t.hugged
}
fn inline(t: &Text) -> Doc {
    let doc = with_comment(t);
    if is_laid_out(t) { group(indent(list(vec![SOFT, doc])), false) } else { doc }
}
fn parenthesize(t: &Text) -> Text {
    let doc = if t.comment.is_some() || is_laid_out(t) {
        group(list(vec![indent(list(vec![SOFT, with_comment(t)])), SOFT]), false)
    } else {
        t.doc.clone()
    };
    made(list(vec![C("("), doc, if ends_in_line_comment(&t.doc) { HARD } else { C("") }, C(")")]), Is::Other)
}
fn operand(t: &Text, is_member: bool) -> Text {
    if matches!(t.is, Is::Union | Is::Intersection | Is::Unknown) || (t.is == Is::Unary && !is_member) {
        comment_outside(t)
    } else {
        Text { comment: t.comment.clone(), ..made(t.doc.clone(), t.is) }
    }
}
fn comment_outside(t: &Text) -> Text {
    Text { comment: t.comment.clone(), ..parenthesize(&Text { comment: None, ..t.clone() }) }
}
pub fn array_of(t: &Text, readonly: bool) -> Text {
    let t = operand(t, false);
    if readonly {
        made(list(vec![C("readonly "), with_comment(&t), C("[]")]), Is::Unary)
    } else {
        Text { comment: t.comment, ..made(list(vec![t.doc, C("[]")]), Is::Other) }
    }
}
pub fn rest(t: &Text) -> Text {
    let t = array_of(t, false);
    Text { comment: t.comment, ..made(list(vec![C("..."), t.doc]), Is::Other) }
}
pub fn optional(t: &Text) -> Text {
    let t = operand(t, false);
    Text { comment: t.comment, ..made(list(vec![t.doc, C("?")]), Is::Other) }
}
pub fn tuple(items: Vec<Text>, readonly: bool) -> Text {
    let several = items.len() > 1;
    let docs: Vec<Doc> = items
        .iter()
        .map(|item| {
            if several && is_laid_out(item) {
                let item = comment_before_union(item);
                let doc = group(
                    list(vec![
                        indent(list(vec![if_break(list(vec![C("("), SOFT]), C("")), item.doc])),
                        SOFT,
                        if_break(C(")"), C("")),
                    ]),
                    false,
                );
                commented(&item.comment, &doc)
            } else if ends_in_line_comment(&item.doc) {
                with_comment(&comment_outside(item))
            } else {
                with_comment(item)
            }
        })
        .collect();
    let doc = if docs.is_empty() {
        C("[]")
    } else {
        let items = join(list(vec![C(","), LINE]), docs);
        group(list(vec![C("["), indent(list(vec![SOFT, items])), SOFT, C("]")]), false)
    };
    if readonly { made(list(vec![C("readonly "), doc]), Is::Unary) } else { made(doc, Is::Other) }
}
pub fn union(types: Vec<Text>) -> Text {
    let members: Vec<Text> = types.iter().map(|it| operand(&comment_before_union(it), true)).collect();
    let comment = members[0].comment.clone();
    let has_comments = members.iter().skip(1).any(|it| it.comment.is_some());
    let main = members.iter().position(|it| matches!(it.is, Is::Object | Is::Reference));
    let hugged = !has_comments
        && main.is_some_and(|main| members.iter().enumerate().all(|(i, it)| i == main || it.is == Is::Null));
    let doc = if hugged {
        join(C(" | "), members.iter().map(|it| it.doc.clone()).collect())
    } else {
        let docs = members.iter().enumerate().map(|(i, it)| {
            let start = match &it.comment {
                _ if i == 0 => if_break(C("| "), C("")),
                None => list(vec![LINE, C("| ")]),
                Some(comment) => list(vec![LINE, comment.clone(), HARD, C("| ")]),
            };
            list(vec![start, indent(it.doc.clone())]) // (`align` is two spaces, and so is a level)
        });
        group(list(docs.collect()), false)
    };
    if hugged {
        Text { doc, is: Is::Union, comment, members: members.into(), hugged }
    } else {
        Text { doc: commented(&comment, &doc), is: Is::Union, comment: None, members: members.into(), hugged }
    }
}
fn comment_before_union(t: &Text) -> Text {
    match t.members.first() {
        Some(first) if first.comment.is_some() && t.comment.is_none() => {
            let mut members = t.members.to_vec();
            members[0].comment = None;
            Text { comment: first.comment.clone(), ..union(members) }
        }
        _ => t.clone(),
    }
}
pub fn intersection(types: Vec<Text>) -> Text {
    let members: Vec<Text> = types.iter().map(|it| operand(&comment_before_union(it), true)).collect();
    let mut is_indented = false;
    let mut docs = vec![];
    for (i, member) in members.iter().enumerate() {
        if i == 0 {
            docs.push(member.doc.clone());
            continue;
        }
        let is_object = member.is == Is::Object;
        let is_after = members[i - 1].is == Is::Object;
        docs.push(if (!is_object && !is_after) || (member.comment.is_some() && !(is_object && is_after)) {
            indent(list(vec![C(" &"), LINE, with_comment(member)]))
        } else if is_object && is_after {
            let doc = with_comment(member);
            list(vec![C(" & "), if is_indented { indent(doc) } else { doc }])
        } else {
            is_indented |= i > 1;
            list(vec![C(" & "), if i > 1 { indent(member.doc.clone()) } else { member.doc.clone() }])
        });
    }
    Text { comment: members[0].comment.clone(), ..made(group(list(docs), false), Is::Intersection) }
}

/// Parts of a key's type: text, or `${string}` (`None`)
pub type KeyTemplate = Rc<[Option<S>]>;

pub struct Member {
    pub comment: Option<Doc>,
    pub head: Doc,
    pub t: Text,
}

pub fn index_signature(types: &[KeyTemplate]) -> Doc {
    let keys: Vec<Text> = types.iter().map(|it| keyword(&template_literal(it))).collect();
    let t = match keys.len() {
        0 => C("string"),
        1 => keys[0].doc.clone(),
        _ => inline(&union(keys)),
    };
    list(vec![C("["), group(list(vec![indent(list(vec![SOFT, C("k: "), t])), SOFT]), false), C("]")])
}
fn template_literal(key: &KeyTemplate) -> String {
    let parts: String = key.iter().map(|it| it.as_ref().map_or("${string}".into(), |it| escape_template(it))).collect();
    format!("`{parts}`")
}
fn escape_template(value: &str) -> String {
    let json = json_quote(value);
    let json = json[1..json.len() - 1].replace("\\\"", "\"");
    let mut out = String::new();
    let mut chars = json.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '`' || (c == '$' && chars.peek().is_none_or(|it| *it == '{')) {
            out.push('\\');
        }
        out.push(c);
    }
    out
}
pub fn object(members: Vec<Member>, may_fit: bool) -> Text {
    if members.is_empty() {
        return made(C("{}"), Is::Object);
    }
    let count = members.len();
    let must_break = !may_fit || members.iter().any(|it| ends_in_line_comment(&it.t.doc));
    let docs = members.into_iter().enumerate().map(|(i, m)| {
        let mut parts = Vec::with_capacity(6);
        if let Some(comment) = m.comment {
            parts.extend([comment, HARD]);
        }
        parts.extend([m.head, C(": "), inline(&m.t)]);
        if may_terminate(&m.t.doc) {
            parts.push(if i < count - 1 { C(";") } else { if_break(C(";"), C("")) });
        }
        list(parts)
    });
    let contents = join(LINE, docs.collect());
    made(group(list(vec![C("{"), indent(list(vec![SOFT, contents])), SOFT, C("}")]), must_break), Is::Object)
}
pub fn literal(heap: &Heap, value: &V) -> Text {
    match value {
        V::Ref(id) => match &heap.n[*id as usize].kind {
            Kind::Arr(items) => tuple(items.iter().map(|it| literal(heap, it)).collect(), false),
            Kind::Obj(map) => {
                let mut members: Vec<Member> = map
                    .e
                    .iter()
                    .map(|(key, it)| Member { comment: None, head: text(property_name(&s(*key))), t: literal(heap, it) })
                    .collect();
                if members.is_empty() {
                    members.push(Member { comment: None, head: index_signature(&[]), t: keyword("never") });
                }
                object(members, true)
            }
        },
        V::Str(value) => keyword(&quote(value)),
        V::Num(n) => keyword(&number(*n).replace("e+", "e")),
        value => keyword(&stringify(heap, value)),
    }
}
/// A string literal, in the quotes that take the fewest escapes
pub fn quote(value: &str) -> String {
    let json = json_quote(value);
    if value.matches('\'').count() >= value.matches('"').count() {
        return json;
    }
    let mut out = String::from("'");
    let mut chars = json[1..json.len() - 1].chars();
    while let Some(c) = chars.next() {
        match c {
            '\\' => match chars.next().unwrap() {
                '"' => out.push('"'),
                other => out.extend(['\\', other]),
            },
            '\'' => out.push_str("\\'"),
            c => out.push(c),
        }
    }
    out.push('\'');
    out
}
pub fn property_name(name: &str) -> String {
    if is_identifier(name) { name.into() } else { quote(name) }
}
pub fn block_comment(lines: Vec<String>) -> Doc {
    let mut docs = vec![C("/**")];
    docs.extend(lines.iter().map(|line| {
        let trimmed = line.trim_end_matches(is_space);
        if trimmed.is_empty() {
            C(" *")
        } else {
            text(format!(" * {trimmed}{}", if line.ends_with("  ") { "  " } else { "" }))
        }
    }));
    docs.push(C(" */"));
    join(HARD, docs)
}
pub fn type_alias(name: &str, t: &Text) -> Doc {
    let end = if may_terminate(&t.doc) { C(";") } else { C("") };
    let head = text(format!("export type {name} ="));
    let body = if t.comment.is_some() || is_laid_out(t) {
        indent(list(vec![LINE, with_comment(t)]))
    } else if t.is == Is::Unknown {
        list(vec![C(" "), t.doc.clone()])
    } else {
        Fluid(Rc::new(t.doc.clone()))
    };
    list(vec![group(list(vec![head, body]), false), end])
}
pub fn interface(name: &str, bases: &[S], body: &Text) -> Doc {
    let head = text(format!("export interface {name}"));
    if bases.len() < 2 {
        let extends = bases.first().map_or(C(" "), |it| text(format!(" extends {it} ")));
        return list(vec![head, extends, body.doc.clone()]);
    }
    let bases = join(list(vec![C(","), LINE]), bases.iter().map(|it| T(it.clone())).collect());
    let bases = group(indent(list(vec![LINE, bases])), false);
    list(vec![group(list(vec![head, indent(list(vec![LINE, C("extends"), bases]))]), false), C(" "), body.doc.clone()])
}
pub fn enumeration(name: &str, is_const: bool, members: Vec<(String, Doc)>) -> Doc {
    let head = text(format!("export {}enum {name} ", if is_const { "const " } else { "" }));
    if members.is_empty() {
        return list(vec![head, C("{}")]);
    }
    let docs = members.into_iter().map(|(name, value)| list(vec![text(name), C(" = "), value])).collect();
    let docs = join(list(vec![C(","), LINE]), docs);
    list(vec![head, group(list(vec![C("{"), indent(list(vec![LINE, docs])), LINE, C("}")]), true)])
}

////////////////////////////////////////////     tsType

thread_local! {
    static RE: [regress::Regex; 8] = [
        r"^[\w$.\s|]+$",
        r"^[\w$.]+$",
        r#""(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'"#,
        r"^`[^`]*`$",
        r"<[^<>()[\]{}]*>|\([^<>()[\]{}]*\)|\[[^<>()[\]{}]*\]|\{[^<>()[\]{}]*\}",
        r"^[\w$.#]+$",
        r"^[\w$.]+#$",
        r"^(?:keyof|readonly|typeof|unique) [\w$.# ]+$",
    ].map(|it| regress::Regex::new(it).unwrap());
}
fn is_match(which: usize, value: &str) -> bool {
    RE.with(|it| it[which].find(value).is_some())
}
fn replace(which: usize, value: &str, with: &str) -> String {
    RE.with(|it| it[which].replace_all(value, with).to_string())
}

pub fn verbatim(value: &str) -> Text {
    let value = value.replace("\r\n", "\n").replace('\r', "\n");
    let value = value.trim_matches(is_space);
    let members = union_of_names(value);
    if members.len() > 1 { union(members.iter().map(|it| verbatim(it)).collect()) } else { made(text(value), kind_of(value)) }
}
pub fn union_of_names(value: &str) -> Vec<String> {
    if !is_match(0, value) {
        return vec![value.into()];
    }
    value.split('|').map(|it| it.split(is_space).filter(|it| !it.is_empty()).collect::<Vec<_>>().join(" ")).filter(|it| !it.is_empty()).collect()
}
fn kind_of(value: &str) -> Is {
    if is_match(1, value) {
        return match value {
            "null" | "void" => Is::Null,
            "any" | "bigint" | "boolean" | "never" | "number" | "object" | "string" | "symbol" | "this" | "undefined" | "unknown" => Is::Other,
            _ => Is::Reference,
        };
    }
    let mut bare = replace(2, value, "_").replace("=>", "=");
    if bare.contains(['`', '/']) {
        return if is_match(3, value) { Is::Other } else { Is::Unknown };
    }
    loop {
        let next = replace(4, &bare, "#");
        if next == bare {
            break;
        }
        bare = next;
    }
    if is_match(5, &bare) {
        return if value.starts_with('{') && bare == "#" {
            Is::Object
        } else if is_match(6, &bare) && value.ends_with('>') {
            Is::Reference
        } else {
            Is::Other
        };
    }
    if is_match(7, &bare) { Is::Unary } else { Is::Unknown }
}
fn end_of(mut doc: &Doc) -> &str {
    loop {
        match doc {
            L(docs) => match docs.last() {
                Some(last) => doc = last,
                None => return "",
            },
            T(text) => return text,
            C(text) => return text,
            _ => return "",
        }
    }
}
fn ends_in_line_comment(doc: &Doc) -> bool {
    let value = end_of(doc);
    value.contains("//") && {
        let bare = replace(2, value, "");
        bare.rfind('\n').map_or(&bare[..], |it| &bare[it..]).contains("//")
    }
}
fn may_terminate(doc: &Doc) -> bool {
    !end_of(doc).ends_with(';') && !ends_in_line_comment(doc)
}
