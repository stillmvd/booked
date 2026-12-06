use std::cmp::Ordering;
use std::collections::HashMap;

use rusqlite::{params, Connection, OptionalExtension};
use scraper::{Html, Selector};
use serde::{Deserialize, Serialize};

const PLATFORM_SUFFIXES: &[&str] = &[
    "pc",
    "win",
    "win32",
    "win64",
    "windows",
    "mac",
    "macos",
    "osx",
    "linux",
    "android",
    "compressed",
    "uncensored",
];

const EXE_SKIP_PARTS: &[&str] = &[
    "unins",
    "setup",
    "install",
    "vcredist",
    "directx",
    "dxwebsetup",
    "oalinst",
    "crashhandler",
    "crash_handler",
    "crash-handler",
    "crashreport",
    "python",
    "pythonw",
    "notification_helper",
    "zsync",
];

const EXE_SKIP_ANYWHERE: &[&str] = &["crashhandler", "crashreport"];

const MONTHS: &[(&str, u32)] = &[
    ("jan", 1),
    ("feb", 2),
    ("mar", 3),
    ("apr", 4),
    ("may", 5),
    ("jun", 6),
    ("jul", 7),
    ("aug", 8),
    ("sep", 9),
    ("oct", 10),
    ("nov", 11),
    ("dec", 12),
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    F95,
    Itch,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedFolder {
    pub title: String,
    pub base_name: String,
    pub version: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExeCandidate {
    pub path: String,
    pub size: u64,
    pub depth: u8,
}

pub fn parse_folder_name(name: &str) -> ParsedFolder {
    let mut tokens: Vec<&str> = name
        .split(|c: char| c == '-' || c == '_' || c.is_whitespace())
        .filter(|t| !t.is_empty())
        .flat_map(|t| match split_glued_version(t) {
            Some((head, tail)) => vec![head, tail],
            None => vec![t],
        })
        .collect();

    while let Some(last) = tokens.last().copied() {
        if let Some(head) = copy_mark_head(last) {
            if !head.is_empty() {
                let at = tokens.len() - 1;
                tokens[at] = head;
                continue;
            }
            if tokens.len() > 1 {
                tokens.pop();
                continue;
            }
        }
        let lower = last.to_lowercase();
        if tokens.len() > 1 && (PLATFORM_SUFFIXES.contains(&lower.as_str()) || is_hotfix_mark(&lower)) {
            tokens.pop();
            continue;
        }
        let at = tokens.len().wrapping_sub(2);
        if tokens.len() > 2 && is_count(&lower) && HOTFIX_WORDS.contains(&tokens[at].to_lowercase().as_str()) {
            tokens.truncate(at);
            continue;
        }
        break;
    }

    let version_at = tokens.iter().rposition(|t| is_version_token(t));
    let version = version_at.map(|i| strip_version_prefix(tokens[i]).to_string());
    let word_at = version_at
        .filter(|i| *i > 0)
        .filter(|i| is_version_word(tokens[i - 1]))
        .map(|i| i - 1);

    let without_version: Vec<&str> = tokens
        .iter()
        .enumerate()
        .filter(|(i, _)| Some(*i) != version_at && Some(*i) != word_at)
        .filter(|(_, t)| !version.as_deref().is_some_and(|v| v.contains('.') && v == strip_version_prefix(t)))
        .map(|(_, t)| *t)
        .collect();
    let name_tokens = if without_version.is_empty() { tokens.clone() } else { without_version };

    let title = name_tokens
        .iter()
        .map(|t| split_camel(t))
        .collect::<Vec<_>>()
        .join(" ")
        .trim()
        .to_string();

    let base = normalize_base(&name_tokens.join(""));

    ParsedFolder {
        base_name: if base.is_empty() { name.trim().to_lowercase() } else { base },
        title: if title.is_empty() { name.trim().to_string() } else { title },
        version,
    }
}

fn split_glued_version(token: &str) -> Option<(&str, &str)> {
    let (at, _) = token.char_indices().rev().find(|(_, c)| *c == 'v' || *c == 'V')?;
    let (head, tail) = token.split_at(at);
    let digits = &tail[1..];
    let glued = head.chars().count() >= 2
        && head.chars().last().is_some_and(char::is_alphabetic)
        && digits.starts_with(|c: char| c.is_ascii_digit())
        && digits.contains('.')
        && digits.chars().all(|c| c.is_ascii_alphanumeric() || c == '.');
    glued.then_some((head, tail))
}

const HOTFIX_WORDS: &[&str] = &["hotfix", "fix", "patch", "hf"];

fn is_count(token: &str) -> bool {
    let digits = token.trim_start_matches('#');
    !digits.is_empty() && digits.chars().all(|c| c.is_ascii_digit())
}

fn is_hotfix_mark(token: &str) -> bool {
    token
        .strip_prefix("hotfix")
        .is_some_and(|rest| rest.is_empty() || is_count(rest))
}

fn copy_mark_head(token: &str) -> Option<&str> {
    let inner = token.strip_suffix(')')?;
    let open = inner.rfind('(')?;
    let digits = &inner[open + 1..];
    (!digits.is_empty() && digits.chars().all(|c| c.is_ascii_digit())).then(|| &inner[..open])
}

pub fn normalize_base(raw: &str) -> String {
    raw.chars()
        .flat_map(|c| c.to_lowercase())
        .filter(|c| c.is_alphanumeric())
        .collect()
}

pub fn looks_like_version(raw: &str) -> bool {
    let trimmed = raw.trim();
    !trimmed.is_empty()
        && trimmed.starts_with(|c: char| c.is_ascii_digit())
        && trimmed.chars().all(|c| c.is_ascii_alphanumeric() || c == '.')
}

pub fn split_camel(token: &str) -> String {
    let chars: Vec<char> = token.chars().collect();
    let mut out = String::with_capacity(token.len() + 4);
    for (i, c) in chars.iter().enumerate() {
        let prev = if i == 0 { None } else { Some(chars[i - 1]) };
        let next = chars.get(i + 1).copied();
        let boundary = match (prev, next) {
            (Some(p), _) if c.is_uppercase() && p.is_lowercase() => true,
            (Some(p), Some(n)) if c.is_uppercase() && p.is_uppercase() && n.is_lowercase() => true,
            (Some(p), _) if c.is_numeric() && p.is_alphabetic() => true,
            _ => false,
        };
        if boundary {
            out.push(' ');
        }
        out.push(*c);
    }
    out
}

const BRACKETS: &[char] = &['[', ']', '(', ')', '{', '}'];

fn unwrap_brackets(token: &str) -> &str {
    token.trim().trim_matches(|c: char| BRACKETS.contains(&c))
}

fn strip_version_prefix(token: &str) -> &str {
    let trimmed = unwrap_brackets(token);
    let lower = trimmed.to_ascii_lowercase();
    for word in ["version", "ver", "v"] {
        if let Some(rest) = lower.strip_prefix(word) {
            let rest = rest.strip_prefix('.').unwrap_or(rest);
            if rest.starts_with(|c: char| c.is_ascii_digit()) {
                return &trimmed[trimmed.len() - rest.len()..];
            }
        }
    }
    trimmed
}

fn is_version_word(token: &str) -> bool {
    let word = unwrap_brackets(token).trim_end_matches('.').to_ascii_lowercase();
    matches!(word.as_str(), "v" | "ver" | "version" | "версия")
}

pub fn is_version_token(token: &str) -> bool {
    let candidate = strip_version_prefix(token);
    if !candidate.starts_with(|c: char| c.is_ascii_digit()) {
        return false;
    }
    if !candidate
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '.')
    {
        return false;
    }
    candidate.contains('.') || candidate.len() != unwrap_brackets(token).len()
}

pub fn compare_versions(a: &str, b: &str) -> Ordering {
    let mut left = a.split('.');
    let mut right = b.split('.');
    loop {
        match (left.next(), right.next()) {
            (None, None) => return Ordering::Equal,
            (Some(l), None) => {
                if segment_is_zero(l) {
                    continue;
                }
                return Ordering::Greater;
            }
            (None, Some(r)) => {
                if segment_is_zero(r) {
                    continue;
                }
                return Ordering::Less;
            }
            (Some(l), Some(r)) => match compare_segment(l, r) {
                Ordering::Equal => continue,
                other => return other,
            },
        }
    }
}

fn segment_is_zero(segment: &str) -> bool {
    let (num, rest) = split_segment(segment);
    num == 0 && rest.is_empty()
}

fn compare_segment(l: &str, r: &str) -> Ordering {
    let (ln, lrest) = split_segment(l);
    let (rn, rrest) = split_segment(r);
    match ln.cmp(&rn) {
        Ordering::Equal => lrest.cmp(rrest),
        other => other,
    }
}

fn split_segment(segment: &str) -> (u64, &str) {
    let digits: String = segment.chars().take_while(|c| c.is_ascii_digit()).collect();
    let rest = &segment[digits.len()..];
    let number = if digits.is_empty() { 0 } else { digits.parse().unwrap_or(u64::MAX) };
    (number, rest)
}

pub fn pick_exe(candidates: &[ExeCandidate], base_name: &str) -> Option<String> {
    let usable: Vec<&ExeCandidate> = candidates
        .iter()
        .filter(|c| !is_helper_exe(&c.path))
        .collect();
    if usable.is_empty() {
        return None;
    }

    let mut depths: Vec<u8> = usable.iter().map(|c| c.depth).collect();
    depths.sort_unstable();
    depths.dedup();

    for depth in depths {
        let level: Vec<&&ExeCandidate> = usable.iter().filter(|c| c.depth == depth).collect();
        if level.is_empty() {
            continue;
        }
        if let Some(hit) = level
            .iter()
            .find(|c| normalize_base(file_stem(&c.path)) == base_name)
        {
            return Some(hit.path.clone());
        }
        if level.len() == 1 {
            return Some(level[0].path.clone());
        }
        if let Some(hit) = level
            .iter()
            .find(|c| base_name.starts_with(&normalize_base(file_stem(&c.path))) && !file_stem(&c.path).is_empty())
        {
            return Some(hit.path.clone());
        }
        let biggest = level.iter().max_by_key(|c| c.size)?;
        return Some(biggest.path.clone());
    }
    None
}

fn file_stem(path: &str) -> &str {
    let name = path.rsplit(['/', '\\']).next().unwrap_or(path);
    match name.rfind('.') {
        Some(dot) => &name[..dot],
        None => name,
    }
}

fn is_helper_exe(path: &str) -> bool {
    let stem = file_stem(path).to_lowercase();
    if EXE_SKIP_ANYWHERE.iter().any(|part| stem.contains(part)) {
        return true;
    }
    EXE_SKIP_PARTS.iter().any(|part| {
        if stem == *part {
            return true;
        }
        let Some(tail) = stem.strip_prefix(part) else {
            return false;
        };
        !tail.starts_with(|c: char| c.is_alphabetic())
    })
}

pub fn version_in_brackets(title: &str) -> Option<String> {
    let mut rest = title;
    while let Some(open) = rest.find('[') {
        let after = &rest[open + 1..];
        let close = after.find(']')?;
        let inner = after[..close].trim();
        if is_version_token(inner) {
            return Some(strip_version_prefix(inner).to_string());
        }
        let head = inner.split_whitespace().next().unwrap_or_default();
        if is_version_token(head) {
            return Some(strip_version_prefix(head).to_string());
        }
        if let Some(date) = date_version(head) {
            return Some(date);
        }
        rest = &after[close + 1..];
    }
    None
}

fn date_version(token: &str) -> Option<String> {
    let bare = unwrap_brackets(token);
    let bare = bare.strip_prefix(['v', 'V']).unwrap_or(bare);
    let parts: Vec<&str> = bare.split('-').collect();
    let fits = parts.len() == 3
        && parts.iter().all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()))
        && parts[0].len() == 4
        && parts[1].len() <= 2
        && parts[2].len() <= 2;
    fits.then(|| parts.join("."))
}

fn first_bracket_text(title: &str) -> Option<String> {
    let mut rest = title;
    while let Some(open) = rest.find('[') {
        let after = &rest[open + 1..];
        let close = after.find(']')?;
        let inner = after[..close].split_whitespace().collect::<Vec<_>>().join(" ");
        if !inner.is_empty() {
            return Some(inner);
        }
        rest = &after[close + 1..];
    }
    None
}

const ENGINE_LABELS: &[(&str, &str)] = &[
    ("renpy", "Ren'Py"),
    ("rpgm", "RPGM"),
    ("rpgmaker", "RPGM"),
    ("unity", "Unity"),
    ("unreal", "Unreal"),
    ("unrealengine", "Unreal"),
    ("html", "HTML"),
    ("webgl", "WebGL"),
    ("java", "Java"),
    ("flash", "Flash"),
    ("wolfrpg", "WolfRPG"),
    ("qsp", "QSP"),
    ("rags", "RAGS"),
    ("tads", "TADS"),
    ("other", "Other"),
    ("others", "Other"),
];

pub const ENGINE_UNKNOWN: &str = "Other";

fn engine_key(raw: &str) -> String {
    raw.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

pub fn engine_label(raw: &str) -> Option<&'static str> {
    let key = engine_key(raw);
    if key.is_empty() {
        return None;
    }
    ENGINE_LABELS
        .iter()
        .find(|(name, _)| *name == key)
        .map(|(_, label)| *label)
}

pub fn engine_from_f95_html(html: &str) -> Option<&'static str> {
    let document = Html::parse_document(html);
    let title = Selector::parse("h1.p-title-value").ok()?;
    let label = Selector::parse("a.labelLink span, span.label").ok()?;
    let head = document.select(&title).next()?;
    head.select(&label)
        .filter_map(|node| engine_label(&node.text().collect::<String>()))
        .next()
}

pub fn engine_from_folder(entries: &[String]) -> Option<&'static str> {
    let names: Vec<String> = entries.iter().map(|name| engine_key(name)).collect();
    let raw: Vec<String> = entries.iter().map(|name| name.to_lowercase()).collect();
    let any = |needle: &str| names.iter().any(|name| name == needle);
    let ends = |suffix: &str| raw.iter().any(|name| name.ends_with(suffix));

    if any("renpy") || ends(".rpy") || ends(".rpa") {
        return Some("Ren'Py");
    }
    if any("www") || ends(".rpgproject") || ends(".rgss3a") || ends(".rgss2a") || ends(".rgssad") {
        return Some("RPGM");
    }
    if raw.iter().any(|name| name == "data.wolf") || ends(".wolf") {
        return Some("WolfRPG");
    }
    if raw.iter().any(|name| name == "unityplayer.dll")
        || any("monobleedingedge")
        || raw.iter().any(|name| name.ends_with("_data"))
    {
        return Some("Unity");
    }
    if any("engine") || ends(".uproject") {
        return Some("Unreal");
    }
    if ends(".jar") {
        return Some("Java");
    }
    if ends(".swf") {
        return Some("Flash");
    }
    if raw.iter().any(|name| name == "index.html") {
        return Some("HTML");
    }
    None
}

pub fn f95_version_from_html(html: &str) -> Option<String> {
    let document = Html::parse_document(html);
    let heads: Vec<String> = ["title", "h1.p-title-value"]
        .iter()
        .filter_map(|selector| Selector::parse(selector).ok())
        .filter_map(|sel| document.select(&sel).next().map(|el| el.text().collect::<String>()))
        .collect();
    heads
        .iter()
        .find_map(|head| version_in_brackets(head))
        .or_else(|| heads.iter().find_map(|head| first_bracket_text(head)))
}

pub fn f95_title_from_html(html: &str) -> Option<String> {
    let document = Html::parse_document(html);
    let selector = Selector::parse("h1.p-title-value").ok()?;
    let head = document.select(&selector).next()?;
    let text: String = head
        .children()
        .filter_map(|node| node.value().as_text().map(|t| t.to_string()))
        .collect();
    let name = text.split('[').next()?.split_whitespace().collect::<Vec<_>>().join(" ");
    (!name.is_empty()).then_some(name)
}

pub fn f95_cover_from_html(html: &str) -> Option<String> {
    let document = Html::parse_document(html);
    let post = Selector::parse("article img.bbImage, .message-body img.bbImage, img.bbImage").ok()?;
    for img in document.select(&post) {
        let value = img
            .value()
            .attr("data-src")
            .or_else(|| img.value().attr("data-url"))
            .or_else(|| img.value().attr("src"))
            .map(str::trim)
            .filter(|v| !v.is_empty())?;
        if value.starts_with("data:") {
            continue;
        }
        return Some(full_size_attachment(value));
    }
    None
}

pub fn full_size_attachment(url: &str) -> String {
    match url.rfind("/thumb/") {
        Some(at) => format!("{}/{}", &url[..at], &url[at + "/thumb/".len()..]),
        None => url.to_string(),
    }
}

pub fn itch_updated_from_html(html: &str) -> Option<String> {
    let document = Html::parse_document(html);
    let row = Selector::parse("tr").ok()?;
    let cell = Selector::parse("td").ok()?;
    let abbr = Selector::parse("abbr").ok()?;
    for tr in document.select(&row) {
        let mut cells = tr.select(&cell);
        let Some(first) = cells.next() else {
            continue;
        };
        if first.text().collect::<String>().trim() != "Updated" {
            continue;
        }
        if let Some(stamp) = tr.select(&abbr).next().and_then(|a| a.value().attr("title")) {
            return parse_itch_stamp(stamp);
        }
    }
    None
}

pub fn itch_updated_from_devlog(rss: &str) -> Option<String> {
    let items = rss.find("<item>").or_else(|| rss.find("<item "))?;
    let tail = &rss[items..];
    let open = tail.find("<pubDate>")? + "<pubDate>".len();
    let close = tail[open..].find("</pubDate>")? + open;
    parse_rfc822_stamp(tail[open..close].trim())
}

pub fn parse_itch_stamp(stamp: &str) -> Option<String> {
    let cleaned = stamp.replace('@', " ");
    let parts: Vec<&str> = cleaned.split_whitespace().collect();
    if parts.len() < 3 {
        return None;
    }
    let day: u32 = parts[0].parse().ok()?;
    let month = month_number(parts[1])?;
    let year: i32 = parts[2].parse().ok()?;
    format_stamp(year, month, day, clock_of(&parts[3..]))
}

pub fn parse_rfc822_stamp(stamp: &str) -> Option<String> {
    let parts: Vec<&str> = stamp.split_whitespace().collect();
    let offset = usize::from(!parts.first()?.starts_with(|c: char| c.is_ascii_digit()));
    let day: u32 = parts.get(offset)?.parse().ok()?;
    let month = month_number(parts.get(offset + 1)?)?;
    let year: i32 = parts.get(offset + 2)?.parse().ok()?;
    format_stamp(year, month, day, clock_of(&parts[(offset + 3).min(parts.len())..]))
}

fn clock_of<'a>(rest: &[&'a str]) -> Option<&'a str> {
    rest.iter().copied().find(|part| part.contains(':'))
}

fn format_stamp(year: i32, month: u32, day: u32, time: Option<&str>) -> Option<String> {
    if !(1..=12).contains(&month) || !(1..=days_in_month(year, month)).contains(&day) {
        return None;
    }
    let mut clock = time.unwrap_or("00:00").split(':');
    let hour: u32 = clock.next().and_then(|v| v.parse().ok()).unwrap_or(0);
    let minute: u32 = clock.next().and_then(|v| v.parse().ok()).unwrap_or(0);
    if hour > 23 || minute > 59 {
        return None;
    }
    Some(format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}Z"))
}

fn days_in_month(year: i32, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) => 29,
        2 => 28,
        _ => 0,
    }
}

fn month_number(raw: &str) -> Option<u32> {
    let lower = raw.to_lowercase();
    if lower.len() < 3 {
        return None;
    }
    MONTHS
        .iter()
        .find(|(name, _)| lower.starts_with(name))
        .map(|(_, number)| *number)
}

pub fn source_from_url(raw: &str) -> Option<Source> {
    let parsed = url::Url::parse(raw.trim()).ok()?;
    let host = parsed.host_str()?.to_lowercase();
    if host == "f95zone.to" || host.ends_with(".f95zone.to") {
        return Some(Source::F95);
    }
    if host == "itch.io" || host.ends_with(".itch.io") {
        return Some(Source::Itch);
    }
    None
}

pub fn f95_thread_id(raw: &str) -> Option<String> {
    let parsed = url::Url::parse(raw.trim()).ok()?;
    let mut segments = parsed.path_segments()?;
    segments.find(|s| *s == "threads")?;
    let slug = segments.next()?;
    let tail = slug.rsplit('.').next()?;
    if !tail.is_empty() && tail.chars().all(|c| c.is_ascii_digit()) {
        Some(tail.to_string())
    } else {
        None
    }
}

pub fn has_update(
    source: Source,
    installed: Option<&str>,
    site: Option<&str>,
    seen: Option<&str>,
    skipped: Option<&str>,
) -> bool {
    let Some(site) = site.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    if skipped
        .map(|s| s.trim().to_lowercase())
        .is_some_and(|s| s == site.to_lowercase())
    {
        return false;
    }
    match source {
        Source::F95 => {
            if !looks_like_version(site) {
                return seen
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .is_some_and(|seen| seen.to_lowercase() != site.to_lowercase());
            }
            let Some(installed) = installed.map(str::trim).filter(|s| !s.is_empty()) else {
                return true;
            };
            if !looks_like_version(installed) {
                return site != installed;
            }
            compare_versions(site, installed) == Ordering::Greater
        }
        Source::Itch => {
            let Some(seen) = seen.map(str::trim).filter(|s| !s.is_empty()) else {
                return false;
            };
            site > seen
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Game {
    pub id: i64,
    pub base_name: String,
    pub title: String,
    pub folder_path: Option<String>,
    pub folder_name: Option<String>,
    pub version_installed: Option<String>,
    pub version_source: String,
    pub source: Option<String>,
    pub engine: Option<String>,
    pub page_url: Option<String>,
    pub image: Option<String>,
    pub image_x: f64,
    pub image_y: f64,
    pub image_zoom: f64,
    pub status: String,
    pub rating: i64,
    pub note: String,
    #[serde(default)]
    pub stopped_at: Option<String>,
    #[serde(default)]
    pub play_secs: i64,
    #[serde(default)]
    pub favorite: bool,
    #[serde(default)]
    pub finished_at: Option<i64>,
    pub exe_path: Option<String>,
    pub exe_source: String,
    pub size_bytes: Option<i64>,
    pub last_launched_at: Option<i64>,
    pub site_version: Option<String>,
    pub seen_version: Option<String>,
    pub skipped_version: Option<String>,
    pub last_checked_at: Option<i64>,
    pub dev_status: Option<String>,
    #[serde(default)]
    pub download_links: Vec<DownloadLink>,
    #[serde(default)]
    pub passed_version: Option<String>,
    #[serde(default)]
    pub new_since_passed: bool,
    #[serde(default)]
    pub wished_at: Option<i64>,
    #[serde(default)]
    pub added_at: i64,
    pub tags: Vec<String>,
    #[serde(default)]
    pub forum_tags: Vec<String>,
    pub has_update: bool,
    pub not_launched_since_update: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DownloadLink {
    pub host: String,
    pub url: String,
}

pub const MAX_DOWNLOAD_LINKS: usize = 12;

pub fn download_links_of(value: &serde_json::Value) -> Option<Vec<DownloadLink>> {
    let items = value.as_array().filter(|items| items.len() <= MAX_DOWNLOAD_LINKS)?;
    items
        .iter()
        .map(|item| {
            let item = item.as_object().filter(|item| item.len() == 2)?;
            let host = item.get("host")?.as_str().map(str::trim).filter(|h| !h.is_empty() && h.chars().count() <= 30)?;
            let url = item.get("url")?.as_str().filter(|u| u.len() <= 300 && u.starts_with("https://"))?;
            Some(DownloadLink { host: host.to_string(), url: url.to_string() })
        })
        .collect()
}

pub fn download_open_url(url: &str) -> String {
    let post = url
        .strip_prefix("https://f95zone.to/dl/")
        .map(|rest| rest.split(['/', '?']).next().unwrap_or_default())
        .filter(|post| !post.is_empty() && post.bytes().all(|b| b.is_ascii_digit()));
    match post {
        Some(post) => format!("https://f95zone.to/posts/{post}/"),
        None => url.to_string(),
    }
}

fn stored_links(raw: Option<String>) -> Vec<DownloadLink> {
    raw.and_then(|raw| serde_json::from_str(&raw).ok()).unwrap_or_default()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GameUpdate {
    pub id: i64,
    pub from_version: String,
    pub to_version: String,
    pub at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScannedFolder {
    pub name: String,
    pub path: String,
    pub size_bytes: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncReport {
    pub added: usize,
    pub relinked: usize,
    pub detached: usize,
}

pub const STATUSES: &[&str] = &["wish", "new", "playing", "finished", "disliked"];

pub fn source_str(source: Source) -> &'static str {
    match source {
        Source::F95 => "f95",
        Source::Itch => "itch",
    }
}

pub fn source_from_str(raw: &str) -> Option<Source> {
    match raw {
        "f95" => Some(Source::F95),
        "itch" => Some(Source::Itch),
        _ => None,
    }
}

pub fn status_or_default(raw: &str) -> &str {
    match raw {
        "waiting" => "finished",
        _ if STATUSES.contains(&raw) => raw,
        _ => "new",
    }
}

fn row_to_game(row: &rusqlite::Row) -> rusqlite::Result<Game> {
    let source: Option<String> = row.get("source")?;
    let site_version: Option<String> = row.get("site_version")?;
    let seen_version: Option<String> = row.get("seen_version")?;
    let skipped_version: Option<String> = row.get("skipped_version")?;
    let version_installed: Option<String> = row.get("version_installed")?;
    let last_launched_at: Option<i64> = row.get("last_launched_at")?;
    let last_update_at: Option<i64> = row.get("last_update_at")?;
    let status: String = row.get("status")?;
    let passed_version: Option<String> = row.get("passed_version")?;
    let version_installed_now = version_installed.clone();
    let status_now = status.clone();
    let update_waiting = status != "wish"
        && status != "disliked"
        && source.as_deref().and_then(source_from_str).is_some_and(|src| {
            has_update(
                src,
                version_installed.as_deref(),
                site_version.as_deref(),
                seen_version.as_deref(),
                skipped_version.as_deref(),
            )
        });
    Ok(Game {
        id: row.get("id")?,
        base_name: row.get("base_name")?,
        title: row.get("title")?,
        folder_path: row.get("folder_path")?,
        folder_name: row.get("folder_name")?,
        version_installed,
        version_source: row.get("version_source")?,
        source,
        engine: row.get("engine")?,
        page_url: row.get("page_url")?,
        image: row.get("image")?,
        image_x: row.get("image_x")?,
        image_y: row.get("image_y")?,
        image_zoom: row.get("image_zoom")?,
        status,
        rating: row.get("rating")?,
        note: row.get("note")?,
        stopped_at: row.get("stopped_at")?,
        play_secs: row.get("play_secs")?,
        favorite: row.get("favorite")?,
        finished_at: row.get("finished_at")?,
        exe_path: row.get("exe_path")?,
        exe_source: row.get("exe_source")?,
        size_bytes: row.get("size_bytes")?,
        last_launched_at,
        site_version,
        seen_version,
        skipped_version,
        last_checked_at: row.get("last_checked_at")?,
        dev_status: row.get("dev_status")?,
        download_links: stored_links(row.get("download_links")?),
        new_since_passed: passed_version
            .as_deref()
            .zip(version_installed_now.as_deref())
            .is_some_and(|(passed, now)| status_now == "finished" && passed != now),
        passed_version,
        wished_at: row.get("wished_at")?,
        added_at: row.get("created_at")?,
        tags: Vec::new(),
        forum_tags: Vec::new(),
        has_update: update_waiting,
        not_launched_since_update: last_update_at.is_some_and(|at| at > last_launched_at.unwrap_or(0)),
    })
}

pub fn tags_of(conn: &Connection, id: i64) -> rusqlite::Result<Vec<String>> {
    Ok(tag_links_of(conn, id)?.into_iter().map(|(name, _)| name).collect())
}

pub fn tag_links_of(conn: &Connection, id: i64) -> rusqlite::Result<Vec<(String, bool)>> {
    let mut stmt = conn.prepare(
        "SELECT t.name, gt.forum FROM tags t JOIN game_tags gt ON gt.tag_id = t.id \
         WHERE gt.game_id = ?1 ORDER BY gt.forum, t.name_normalized",
    )?;
    let links = stmt.query_map(params![id], |row| Ok((row.get(0)?, row.get::<_, i64>(1)? != 0)))?.collect();
    links
}

fn fill_tags(conn: &Connection, game: &mut Game) -> rusqlite::Result<()> {
    let links = tag_links_of(conn, game.id)?;
    game.forum_tags = links.iter().filter(|(_, forum)| *forum).map(|(name, _)| name.clone()).collect();
    game.tags = links.into_iter().map(|(name, _)| name).collect();
    Ok(())
}

fn fill_all_tags(conn: &Connection, games: &mut [Game]) -> rusqlite::Result<()> {
    if games.is_empty() {
        return Ok(());
    }
    let mut stmt = conn.prepare(
        "SELECT gt.game_id, t.name, gt.forum FROM tags t JOIN game_tags gt ON gt.tag_id = t.id \
         ORDER BY gt.game_id, gt.forum, t.name_normalized",
    )?;
    let mut rows = stmt.query([])?;
    let mut by_id: HashMap<i64, Vec<(String, bool)>> = HashMap::new();
    while let Some(row) = rows.next()? {
        let id: i64 = row.get(0)?;
        let name: String = row.get(1)?;
        let forum: bool = row.get::<_, i64>(2)? != 0;
        by_id.entry(id).or_default().push((name, forum));
    }
    for game in games {
        if let Some(links) = by_id.remove(&game.id) {
            game.forum_tags = links.iter().filter(|(_, forum)| *forum).map(|(name, _)| name.clone()).collect();
            game.tags = links.into_iter().map(|(name, _)| name).collect();
        }
    }
    Ok(())
}

const GAME_SELECT: &str = "SELECT *, (SELECT MAX(at) FROM game_updates u WHERE u.game_id = games.id) AS last_update_at, \
     CAST(COALESCE(CASE WHEN json_valid(field_at) THEN json_extract(field_at, '$.decision') / 1000 END, created_at) AS INTEGER) \
     AS wished_at FROM games";

pub fn record_update(
    conn: &Connection,
    id: i64,
    from: Option<&str>,
    to: Option<&str>,
    at: Option<i64>,
) -> rusqlite::Result<()> {
    let (Some(from), Some(to)) = (
        from.map(str::trim).filter(|v| !v.is_empty()),
        to.map(str::trim).filter(|v| !v.is_empty()),
    ) else {
        return Ok(());
    };
    if from.to_lowercase() == to.to_lowercase() {
        return Ok(());
    }
    conn.execute(
        "INSERT INTO game_updates (game_id, from_version, to_version, at) \
         VALUES (?1, ?2, ?3, COALESCE(?4, unixepoch()))",
        params![id, from, to, at],
    )?;
    Ok(())
}

pub fn updates_of(conn: &Connection, id: i64) -> rusqlite::Result<Vec<GameUpdate>> {
    let mut stmt = conn.prepare(
        "SELECT id, from_version, to_version, at FROM game_updates WHERE game_id = ?1 ORDER BY at DESC, id DESC",
    )?;
    let rows = stmt
        .query_map(params![id], |row| {
            Ok(GameUpdate { id: row.get(0)?, from_version: row.get(1)?, to_version: row.get(2)?, at: row.get(3)? })
        })?
        .collect();
    rows
}

pub fn installed_version(conn: &Connection, id: i64) -> rusqlite::Result<Option<String>> {
    conn.query_row("SELECT version_installed FROM games WHERE id = ?1", params![id], |row| row.get(0))
        .optional()
        .map(Option::flatten)
}

pub fn list(conn: &Connection) -> rusqlite::Result<Vec<Game>> {
    let mut stmt = conn.prepare(&format!("{GAME_SELECT} ORDER BY title COLLATE NOCASE"))?;
    let mut games: Vec<Game> = stmt
        .query_map([], row_to_game)?
        .collect::<rusqlite::Result<_>>()?;
    fill_all_tags(conn, &mut games)?;
    Ok(games)
}

pub fn get(conn: &Connection, id: i64) -> rusqlite::Result<Option<Game>> {
    let mut stmt = conn.prepare(&format!("{GAME_SELECT} WHERE id = ?1"))?;
    let mut rows = stmt.query_map(params![id], row_to_game)?;
    let Some(game) = rows.next().transpose()? else {
        return Ok(None);
    };
    let mut game = game;
    fill_tags(conn, &mut game)?;
    Ok(Some(game))
}

pub fn set_tags(conn: &mut Connection, id: i64, names: &[String]) -> rusqlite::Result<()> {
    let tx = conn.transaction()?;
    tx.execute("DELETE FROM game_tags WHERE game_id = ?1 AND forum = 0", params![id])?;
    for name in names {
        let Some(tag_id) = crate::tags::upsert(&tx, name)? else {
            continue;
        };
        tx.execute(
            "INSERT OR IGNORE INTO game_tags (game_id, tag_id) VALUES (?1, ?2)",
            params![id, tag_id],
        )?;
    }
    tx.commit()
}

pub fn set_forum_tags(conn: &Connection, id: i64, names: &[String]) -> rusqlite::Result<()> {
    let mut wanted: Vec<i64> = Vec::new();
    for name in names {
        if let Some(tag_id) = crate::tags::upsert(conn, name)? {
            if !wanted.contains(&tag_id) {
                wanted.push(tag_id);
            }
        }
    }
    conn.execute("DELETE FROM game_tags WHERE game_id = ?1 AND forum = 1", params![id])?;
    for tag_id in wanted {
        conn.execute(
            "INSERT OR IGNORE INTO game_tags (game_id, tag_id, forum) VALUES (?1, ?2, 1)",
            params![id, tag_id],
        )?;
    }
    Ok(())
}

fn base_taken(conn: &Connection, base: &str) -> rusqlite::Result<bool> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM games WHERE base_name = ?1)",
        params![base],
        |row| row.get(0),
    )
}

pub fn unique_base(conn: &Connection, base: &str) -> rusqlite::Result<String> {
    if !base_taken(conn, base)? {
        return Ok(base.to_string());
    }
    let mut suffix = 2u32;
    loop {
        let candidate = format!("{base}#{suffix}");
        if !base_taken(conn, &candidate)? {
            return Ok(candidate);
        }
        suffix += 1;
    }
}

const WISH_TAILS: [&str; 8] = ["windows", "win64", "public", "fixed", "free", "eng", "win", "pc"];
const SIMILAR_PREFIX: usize = 6;

fn strip_update(key: &str) -> Option<&str> {
    let digits = key.trim_end_matches(|c: char| c.is_ascii_digit());
    digits.strip_suffix("update").filter(|rest| !rest.is_empty())
}

pub fn wish_key(base: &str) -> String {
    let mut key = base;
    loop {
        if let Some(rest) = strip_update(key) {
            key = rest;
            continue;
        }
        match WISH_TAILS.iter().find_map(|tail| key.strip_suffix(tail).filter(|rest| !rest.is_empty())) {
            Some(rest) => key = rest,
            None => return key.to_string(),
        }
    }
}

fn open_wishes(conn: &Connection) -> rusqlite::Result<Vec<(i64, String)>> {
    let mut stmt =
        conn.prepare("SELECT id, title FROM games WHERE status = 'wish' AND folder_path IS NULL ORDER BY id")?;
    let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?.collect();
    rows
}

fn wish_by_name(conn: &Connection, base: &str) -> rusqlite::Result<Option<i64>> {
    let key = wish_key(base);
    Ok(open_wishes(conn)?
        .into_iter()
        .find(|(_, title)| wish_key(&normalize_base(title)) == key)
        .map(|(id, _)| id))
}

fn common_prefix(a: &str, b: &str) -> usize {
    a.chars().zip(b.chars()).take_while(|(x, y)| x == y).count()
}

pub fn similar_wish(conn: &Connection, base: &str) -> rusqlite::Result<Option<(i64, String)>> {
    let key = wish_key(base);
    let scored: Vec<(usize, i64, String)> = open_wishes(conn)?
        .into_iter()
        .map(|(id, title)| (common_prefix(&key, &wish_key(&normalize_base(&title))), id, title))
        .filter(|(score, _, _)| *score >= SIMILAR_PREFIX)
        .collect();
    let Some(best) = scored.iter().map(|(score, _, _)| *score).max() else {
        return Ok(None);
    };
    let mut top = scored.into_iter().filter(|(score, _, _)| *score == best);
    match (top.next(), top.next()) {
        (Some((_, id, title)), None) => Ok(Some((id, title))),
        _ => Ok(None),
    }
}

pub fn sync(conn: &mut Connection, folders: &[ScannedFolder]) -> rusqlite::Result<SyncReport> {
    let tx = conn.transaction()?;
    let mut report = SyncReport { added: 0, relinked: 0, detached: 0 };

    let attached: Vec<(i64, String)> = {
        let mut stmt = tx.prepare("SELECT id, folder_path FROM games WHERE folder_path IS NOT NULL")?;
        let rows = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<rusqlite::Result<_>>()?;
        rows
    };
    for (id, path) in attached {
        if !folders.iter().any(|f| f.path == path) {
            tx.execute(
                "UPDATE games SET folder_path = NULL, updated_at = unixepoch() WHERE id = ?1",
                params![id],
            )?;
            report.detached += 1;
        }
    }

    for folder in folders {
        let parsed = parse_folder_name(&folder.name);

        let by_path: Option<i64> = tx
            .query_row(
                "SELECT id FROM games WHERE folder_path = ?1",
                params![folder.path],
                |row| row.get(0),
            )
            .optional()?;

        let target = match by_path {
            Some(id) => Some(id),
            None => tx
                .query_row(
                    "SELECT id FROM games WHERE base_name = ?1 AND folder_path IS NULL",
                    params![parsed.base_name],
                    |row| row.get(0),
                )
                .optional()?,
        };

        match target {
            Some(id) => {
                let (source, before): (String, Option<String>) = tx.query_row(
                    "SELECT version_source, version_installed FROM games WHERE id = ?1",
                    params![id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )?;
                if source == "folder" {
                    record_update(&tx, id, before.as_deref(), parsed.version.as_deref(), None)?;
                }
                tx.execute(
                    "UPDATE games SET folder_path = ?1, folder_name = ?2, \
                     size_bytes = COALESCE(?3, size_bytes), \
                     passed_version = CASE WHEN status = 'finished' AND passed_version IS NULL \
                         AND version_installed IS NULL AND version_source = 'folder' \
                         THEN ?4 ELSE passed_version END, \
                     version_installed = CASE WHEN version_source = 'folder' AND ?4 IS NOT NULL \
                         THEN ?4 ELSE version_installed END, \
                     title = CASE WHEN title_source = 'folder' THEN ?5 ELSE title END, \
                     updated_at = unixepoch() WHERE id = ?6 AND (
                         folder_path IS NOT ?1
                         OR folder_name IS NOT ?2
                         OR (size_bytes IS NULL AND ?3 IS NOT NULL)
                         OR (title_source = 'folder' AND title IS NOT ?5)
                         OR (version_source = 'folder' AND ?4 IS NOT NULL AND version_installed IS NOT ?4)
                         OR (status = 'finished' AND passed_version IS NULL AND version_installed IS NULL \
                             AND version_source = 'folder' AND ?4 IS NOT NULL)
                     )",
                    params![
                        folder.path,
                        folder.name,
                        folder.size_bytes,
                        parsed.version,
                        parsed.title,
                        id
                    ],
                )?;
                if by_path.is_none() {
                    report.relinked += 1;
                }
            }
            None => {
                let base = unique_base(&tx, &parsed.base_name)?;
                if let Some(wish) = wish_by_name(&tx, &parsed.base_name)? {
                    tx.execute(
                        "UPDATE games SET base_name = ?1, folder_path = ?2, folder_name = ?3, \
                         version_installed = ?4, size_bytes = COALESCE(?5, size_bytes), \
                         status = COALESCE(pending_status, 'new'), rating = COALESCE(pending_rating, rating), \
                         passed_version = CASE WHEN pending_status = 'finished' THEN ?4 ELSE NULL END, \
                         finished_at = CASE WHEN pending_status = 'finished' AND finished_at IS NULL \
                             THEN unixepoch() * 1000 ELSE finished_at END, \
                         pending_status = NULL, pending_rating = NULL, \
                         updated_at = unixepoch() WHERE id = ?6",
                        params![base, folder.path, folder.name, parsed.version, folder.size_bytes, wish],
                    )?;
                    report.relinked += 1;
                    continue;
                }
                tx.execute(
                    "INSERT INTO games (base_name, title, folder_path, folder_name, \
                     version_installed, size_bytes) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                    params![
                        base,
                        parsed.title,
                        folder.path,
                        folder.name,
                        parsed.version,
                        folder.size_bytes
                    ],
                )?;
                report.added += 1;
            }
        }
    }

    tx.commit()?;
    Ok(report)
}

pub fn set_title(conn: &Connection, id: i64, title: &str) -> rusqlite::Result<()> {
    let trimmed = title.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    conn.execute(
        "UPDATE games SET title = ?1, title_source = 'manual', updated_at = unixepoch() WHERE id = ?2",
        params![trimmed, id],
    )?;
    Ok(())
}

pub fn set_site_title(conn: &Connection, id: i64, title: &str) -> rusqlite::Result<()> {
    let trimmed = title.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    conn.execute(
        "UPDATE games SET title = ?1, title_source = 'site', updated_at = unixepoch() \
         WHERE id = ?2 AND title_source != 'manual' AND (title != ?1 OR title_source != 'site')",
        params![trimmed, id],
    )?;
    Ok(())
}

pub fn fill_folder_version(conn: &Connection, id: i64, version: &str) -> rusqlite::Result<()> {
    conn.execute(
        "UPDATE games SET version_installed = ?1, \
         passed_version = CASE WHEN status = 'finished' AND passed_version IS NULL THEN ?1 ELSE passed_version END, \
         updated_at = unixepoch() WHERE id = ?2 AND version_installed IS NULL AND version_source = 'folder'",
        params![version.trim(), id],
    )?;
    Ok(())
}

pub fn fill_version_from_site(conn: &Connection, id: i64) -> rusqlite::Result<()> {
    let site: Option<String> = conn
        .query_row("SELECT site_version FROM games WHERE id = ?1", params![id], |row| row.get(0))
        .optional()?
        .flatten();
    match site.as_deref().map(str::trim).filter(|version| !version.is_empty()) {
        Some(version) => fill_folder_version(conn, id, version),
        None => Ok(()),
    }
}

pub fn set_version(conn: &Connection, id: i64, version: Option<&str>) -> rusqlite::Result<()> {
    let cleaned = version.map(str::trim).filter(|v| !v.is_empty());
    let before = installed_version(conn, id)?;
    record_update(conn, id, before.as_deref(), cleaned, None)?;
    conn.execute(
        "UPDATE games SET version_installed = ?1, version_source = 'manual', \
         passed_version = CASE WHEN status = 'finished' AND passed_version IS NULL AND version_installed IS NULL \
             THEN ?1 ELSE passed_version END, \
         seen_version = CASE WHEN source = 'f95' THEN site_version ELSE seen_version END, \
         updated_at = unixepoch() WHERE id = ?2",
        params![cleaned, id],
    )?;
    Ok(())
}

pub fn set_status(conn: &Connection, id: i64, status: &str) -> rusqlite::Result<()> {
    conn.execute(
        "UPDATE games SET status = ?1, \
         passed_version = CASE WHEN ?1 = 'finished' THEN version_installed END, \
         finished_at = CASE WHEN ?1 = 'finished' AND finished_at IS NULL THEN unixepoch() * 1000 ELSE finished_at END, \
         updated_at = unixepoch() \
         WHERE id = ?2 AND (?1 != 'wish' OR folder_path IS NULL)",
        params![status_or_default(status), id],
    )?;
    Ok(())
}

pub const PLAYING_AFTER: std::time::Duration = std::time::Duration::from_secs(5 * 60);

pub fn start_playing(conn: &Connection, id: i64, status_at_launch: &str) -> rusqlite::Result<bool> {
    let changed = conn.execute(
        "UPDATE games SET status = 'playing', passed_version = NULL, updated_at = unixepoch() \
         WHERE id = ?1 AND status = ?2 AND (status = 'new' OR (status = 'finished' AND passed_version IS NOT NULL \
         AND version_installed IS NOT NULL AND version_installed != passed_version))",
        params![id, status_at_launch],
    )?;
    Ok(changed > 0)
}

pub fn needs_rating(conn: &Connection, id: i64) -> rusqlite::Result<bool> {
    conn.query_row(
        "SELECT rating = 0 AND rate_asked = 0 FROM games WHERE id = ?1",
        params![id],
        |row| row.get(0),
    )
    .optional()
    .map(|found| found.unwrap_or(false))
}

pub fn mark_rate_asked(conn: &Connection, id: i64) -> rusqlite::Result<()> {
    conn.execute("UPDATE games SET rate_asked = 1 WHERE id = ?1", params![id])?;
    Ok(())
}

pub fn set_note(conn: &Connection, id: i64, note: &str) -> rusqlite::Result<()> {
    let note: String = note.trim().chars().take(500).collect();
    conn.execute(
        "UPDATE games SET note = ?1, updated_at = unixepoch() WHERE id = ?2",
        params![note.trim_end(), id],
    )?;
    Ok(())
}

pub const PASSED_ON_STATUS: &str = "passed_version = CASE WHEN ?1 != 'finished' THEN NULL \
     WHEN status = 'finished' THEN passed_version ELSE version_installed END, \
     finished_at = CASE WHEN ?1 = 'finished' AND finished_at IS NULL THEN unixepoch() * 1000 ELSE finished_at END";

pub const MAX_SESSION_SECS: i64 = 24 * 3600;
pub const MIN_SESSION_SECS: i64 = 10;

pub fn add_play_secs(conn: &Connection, id: i64, secs: i64) -> rusqlite::Result<()> {
    if secs < MIN_SESSION_SECS {
        return Ok(());
    }
    conn.execute(
        "UPDATE games SET play_secs = play_secs + ?1 WHERE id = ?2",
        params![secs.min(MAX_SESSION_SECS), id],
    )?;
    Ok(())
}

pub fn set_favorite(conn: &Connection, id: i64, favorite: bool) -> rusqlite::Result<()> {
    conn.execute("UPDATE games SET favorite = ?1 WHERE id = ?2", params![favorite, id])?;
    Ok(())
}

pub fn set_stopped_at(conn: &Connection, id: i64, text: &str) -> rusqlite::Result<()> {
    let cut: String = text.trim().chars().take(200).collect();
    let cut = cut.trim_end();
    conn.execute(
        "UPDATE games SET stopped_at = ?1 WHERE id = ?2",
        params![(!cut.is_empty()).then_some(cut), id],
    )?;
    Ok(())
}

pub fn set_rating(conn: &Connection, id: i64, rating: i64) -> rusqlite::Result<()> {
    conn.execute(
        "UPDATE games SET rating = ?1, updated_at = unixepoch() WHERE id = ?2",
        params![rating.clamp(0, 5), id],
    )?;
    Ok(())
}

pub fn set_size(conn: &Connection, id: i64, size: i64) -> rusqlite::Result<()> {
    conn.execute("UPDATE games SET size_bytes = ?1 WHERE id = ?2", params![size, id])?;
    Ok(())
}

pub fn set_page(conn: &Connection, id: i64, url: Option<&str>) -> rusqlite::Result<()> {
    let cleaned = url.map(str::trim).filter(|u| !u.is_empty());
    let source = cleaned.and_then(source_from_url).map(source_str);

    let current: Option<String> = conn
        .query_row("SELECT page_url FROM games WHERE id = ?1", params![id], |row| row.get(0))
        .optional()?
        .flatten();
    if current.as_deref() == cleaned {
        return Ok(());
    }

    conn.execute(
        "UPDATE games SET page_url = ?1, source = ?2, site_version = NULL, \
         seen_version = NULL, skipped_version = NULL, last_checked_at = NULL, \
         updated_at = unixepoch() WHERE id = ?3",
        params![cleaned, source, id],
    )?;
    crate::cloud::relink_thread(conn, id)
}

pub fn set_engine(conn: &Connection, id: i64, engine: &str) -> rusqlite::Result<()> {
    conn.execute(
        "UPDATE games SET engine = ?1, updated_at = unixepoch() WHERE id = ?2",
        params![engine, id],
    )?;
    Ok(())
}

pub fn set_engine_guess(conn: &Connection, id: i64, engine: &str) -> rusqlite::Result<()> {
    conn.execute(
        "UPDATE games SET engine = ?1, updated_at = unixepoch() \
         WHERE id = ?2 AND (engine IS NULL OR engine = ?3) AND engine IS NOT ?1",
        params![engine, id, ENGINE_UNKNOWN],
    )?;
    Ok(())
}

pub fn games_without_engine(conn: &Connection) -> rusqlite::Result<Vec<(i64, String)>> {
    let mut stmt = conn.prepare(
        "SELECT id, folder_path FROM games \
         WHERE folder_path IS NOT NULL AND (engine IS NULL OR engine = ?1)",
    )?;
    let rows = stmt
        .query_map(params![ENGINE_UNKNOWN], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect();
    rows
}

pub fn set_image(conn: &Connection, id: i64, file: Option<&str>) -> rusqlite::Result<()> {
    conn.execute(
        "UPDATE games SET image = ?1, updated_at = unixepoch() WHERE id = ?2",
        params![file, id],
    )?;
    Ok(())
}

pub fn missing_covers(conn: &Connection) -> rusqlite::Result<Vec<(i64, String)>> {
    let mut stmt = conn.prepare(
        "SELECT id, cover_url FROM games WHERE folder_path IS NULL AND image IS NULL AND cover_url IS NOT NULL ORDER BY id",
    )?;
    let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?.collect();
    rows
}

const PREVIEW_HOST: &str = "https://preview.f95zone.to/";

pub fn full_cover_url(url: &str) -> Option<String> {
    url.strip_prefix(PREVIEW_HOST).filter(|rest| !rest.is_empty()).map(|rest| format!("https://attachments.f95zone.to/{rest}"))
}

pub fn preview_covers(conn: &Connection) -> rusqlite::Result<Vec<(i64, String, String)>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT id, cover_url, image FROM games WHERE image IS NOT NULL AND cover_url LIKE '{PREVIEW_HOST}%' ORDER BY id"
    ))?;
    let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?.collect();
    rows
}

pub fn set_cover(conn: &Connection, id: i64, old_image: Option<&str>, image: &str, url: &str) -> rusqlite::Result<bool> {
    let applied = conn.execute(
        "UPDATE games SET image = ?1, cover_url = ?2, updated_at = unixepoch() WHERE id = ?3 AND image IS ?4",
        params![image, url, id, old_image],
    )?;
    Ok(applied > 0)
}

pub fn cover_url(conn: &Connection, id: i64) -> rusqlite::Result<Option<String>> {
    Ok(conn.query_row("SELECT cover_url FROM games WHERE id = ?1", [id], |row| row.get(0)).optional()?.flatten())
}

pub fn set_cover_url(conn: &Connection, id: i64, url: &str) -> rusqlite::Result<()> {
    conn.execute("UPDATE games SET cover_url = ?1 WHERE id = ?2", params![url, id])?;
    Ok(())
}

pub fn set_missing_image(conn: &Connection, id: i64, file: &str) -> rusqlite::Result<bool> {
    let applied = conn.execute(
        "UPDATE games SET image = ?1, updated_at = unixepoch() WHERE id = ?2 AND image IS NULL",
        params![file, id],
    )?;
    Ok(applied > 0)
}

pub fn clamp_percent(value: f64) -> f64 {
    if value.is_nan() {
        return 50.0;
    }
    value.clamp(0.0, 100.0)
}

pub fn clamp_zoom(value: f64) -> f64 {
    if value.is_nan() {
        return 1.0;
    }
    value.clamp(1.0, 4.0)
}

pub fn set_cover_pos(conn: &Connection, id: i64, x: f64, y: f64, zoom: f64) -> rusqlite::Result<()> {
    conn.execute(
        "UPDATE games SET image_x = ?1, image_y = ?2, image_zoom = ?3, updated_at = unixepoch() WHERE id = ?4",
        params![clamp_percent(x), clamp_percent(y), clamp_zoom(zoom), id],
    )?;
    Ok(())
}

pub fn record_check(
    conn: &Connection,
    id: i64,
    site_version: Option<&str>,
    first_time: bool,
) -> rusqlite::Result<()> {
    conn.execute(
        "UPDATE games SET site_version = ?1, last_checked_at = unixepoch(), \
         seen_version = CASE WHEN ?2 OR seen_version IS NULL THEN ?1 ELSE seen_version END, \
         updated_at = unixepoch() WHERE id = ?3",
        params![site_version, first_time, id],
    )?;
    Ok(())
}

pub fn skip_current_version(conn: &Connection, id: i64) -> rusqlite::Result<()> {
    conn.execute(
        "UPDATE games SET skipped_version = site_version, \
         seen_version = CASE WHEN source = 'f95' THEN site_version ELSE seen_version END, \
         updated_at = unixepoch() \
         WHERE id = ?1 AND site_version IS NOT NULL",
        params![id],
    )?;
    Ok(())
}

pub fn checkable(conn: &Connection) -> rusqlite::Result<Vec<(i64, String, String)>> {
    let mut stmt = conn.prepare(
        "SELECT id, source, page_url FROM games \
         WHERE page_url IS NOT NULL AND source IS NOT NULL AND status != 'wish' ORDER BY id",
    )?;
    let rows = stmt
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
        .collect();
    rows
}

pub fn set_exe(conn: &Connection, id: i64, path: &str, manual: bool) -> rusqlite::Result<()> {
    let source = if manual { "manual" } else { "auto" };
    conn.execute(
        "UPDATE games SET exe_path = ?1, exe_source = ?2, updated_at = unixepoch() WHERE id = ?3",
        params![path, source, id],
    )?;
    Ok(())
}

pub type ExeTarget = (i64, String, String, Option<String>);

pub fn games_without_manual_exe(conn: &Connection) -> rusqlite::Result<Vec<ExeTarget>> {
    let mut stmt = conn.prepare(
        "SELECT id, base_name, folder_path, exe_path FROM games \
         WHERE folder_path IS NOT NULL AND exe_source != 'manual'",
    )?;
    let rows = stmt
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)))?
        .collect();
    rows
}

pub fn set_exe_auto(conn: &Connection, id: i64, path: &str) -> rusqlite::Result<()> {
    conn.execute(
        "UPDATE games SET exe_path = ?1, exe_source = 'auto', updated_at = unixepoch() \
         WHERE id = ?2 AND exe_source != 'manual' AND exe_path IS NOT ?1",
        params![path, id],
    )?;
    Ok(())
}

pub fn mark_launched(conn: &Connection, id: i64) -> rusqlite::Result<()> {
    conn.execute(
        "UPDATE games SET last_launched_at = unixepoch() WHERE id = ?1",
        params![id],
    )?;
    Ok(())
}

pub fn detach_folder(conn: &Connection, id: i64) -> rusqlite::Result<()> {
    conn.execute(
        "UPDATE games SET folder_path = NULL, size_bytes = NULL, exe_path = NULL, \
         exe_source = 'auto', updated_at = unixepoch() WHERE id = ?1",
        params![id],
    )?;
    Ok(())
}

pub fn forget(conn: &Connection, id: i64) -> rusqlite::Result<()> {
    conn.execute("DELETE FROM games WHERE id = ?1", params![id])?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expiring_f95_link_opens_its_post_and_others_stay() {
        assert_eq!(
            download_open_url("https://f95zone.to/dl/16395708/?u=2516778&k=45a82b953451&r=1792662785&t=Xiuw5kt4Xsg4TEdn"),
            "https://f95zone.to/posts/16395708/"
        );
        assert_eq!(download_open_url("https://f95zone.to/dl/16395708?u=1"), "https://f95zone.to/posts/16395708/");
        for kept in [
            "https://f95zone.to/masked/mega.nz/2/1/abc",
            "https://datanodes.to/98m0fbfn9w6r/Game.7z",
            "https://f95zone.to/dl/x1/?u=1",
            "https://f95zone.to/dl/",
        ] {
            assert_eq!(download_open_url(kept), kept);
        }
    }

    fn db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::migrate(&conn).unwrap();
        conn
    }

    fn folder(name: &str) -> ScannedFolder {
        ScannedFolder {
            name: name.to_string(),
            path: format!("E:\\Games\\{name}"),
            size_bytes: Some(1024),
        }
    }

    #[test]
    fn parses_folder_with_version_and_platform_suffix() {
        let glued = parse_folder_name("TheRuinedBloomv0.6.2-0.6.2-pc");
        assert_eq!(glued.title, "The Ruined Bloom");
        assert_eq!(glued.base_name, "theruinedbloom");
        assert_eq!(glued.version.as_deref(), Some("0.6.2"));
        assert_eq!(parse_folder_name("TheRuinedBloomv0.6.3").base_name, "theruinedbloom");
        assert_eq!(parse_folder_name("Kievan Rus").title, "Kievan Rus");
        assert_eq!(parse_folder_name("Room 2 v2").title, "Room 2");

        let parsed = parse_folder_name("PathOfDesire-0.5.2-pc");
        assert_eq!(parsed.title, "Path Of Desire");
        assert_eq!(parsed.base_name, "pathofdesire");
        assert_eq!(parsed.version.as_deref(), Some("0.5.2"));
    }

    #[test]
    fn parses_version_with_letter_revision() {
        let parsed = parse_folder_name("AHouseInTheRift-0.8.12r1-pc");
        assert_eq!(parsed.title, "A House In The Rift");
        assert_eq!(parsed.base_name, "ahouseintherift");
        assert_eq!(parsed.version.as_deref(), Some("0.8.12r1"));
    }

    #[test]
    fn parses_folder_without_version() {
        let parsed = parse_folder_name("Summer_Memories");
        assert_eq!(parsed.title, "Summer Memories");
        assert_eq!(parsed.base_name, "summermemories");
        assert_eq!(parsed.version, None);
    }

    #[test]
    fn parses_cyrillic_folder() {
        let parsed = parse_folder_name("Тайна Особняка-1.2-pc");
        assert_eq!(parsed.title, "Тайна Особняка");
        assert_eq!(parsed.base_name, "тайнаособняка");
        assert_eq!(parsed.version.as_deref(), Some("1.2"));
    }

    #[test]
    fn folder_title_refreshes_unless_user_renamed() {
        let mut conn = Connection::open_in_memory().unwrap();
        crate::db::migrate(&conn).unwrap();

        let folders = vec![ScannedFolder {
            path: "C:/games/Neighbor [ver 0.2.4]".into(),
            name: "Neighbor [ver 0.2.4]".into(),
            size_bytes: None,
        }];
        sync(&mut conn, &folders).unwrap();
        let first = list(&conn).unwrap().remove(0);
        assert_eq!(first.title, "Neighbor");
        assert_eq!(first.version_installed.as_deref(), Some("0.2.4"));

        set_title(&conn, first.id, "Мой сосед").unwrap();
        sync(&mut conn, &folders).unwrap();
        assert_eq!(list(&conn).unwrap().remove(0).title, "Мой сосед");
    }

    #[test]
    fn site_title_replaces_folder_title_but_not_manual_one() {
        let mut conn = Connection::open_in_memory().unwrap();
        crate::db::migrate(&conn).unwrap();
        let folders = vec![ScannedFolder {
            path: "C:/games/Neighbor [ver 0.2.4]".into(),
            name: "Neighbor [ver 0.2.4]".into(),
            size_bytes: None,
        }];
        sync(&mut conn, &folders).unwrap();
        let id = list(&conn).unwrap().remove(0).id;

        set_site_title(&conn, id, "  My neighbor is way too perverted!  ").unwrap();
        sync(&mut conn, &folders).unwrap();
        assert_eq!(list(&conn).unwrap().remove(0).title, "My neighbor is way too perverted!");

        set_title(&conn, id, "Сосед").unwrap();
        set_site_title(&conn, id, "My neighbor is way too perverted!").unwrap();
        assert_eq!(list(&conn).unwrap().remove(0).title, "Сосед");
    }

    #[test]
    fn reads_game_name_from_f95_heading() {
        let html = "<html><body><h1 class=\"p-title-value\"><a href=\"/forums/games.2/?prefix_id=3\" class=\"labelLink\">\
            <span class=\"pre-unity\" dir=\"auto\">Unity</span></a><span class=\"label-append\">&nbsp;</span>\
            Lust&#039;s Cupid [v1.2.8] [Dinotonte]</h1></body></html>";
        assert_eq!(f95_title_from_html(html).as_deref(), Some("Lust's Cupid"));
        assert_eq!(f95_title_from_html("<html><body><h1 class=\"p-title-value\">[v1.0]</h1></body></html>"), None);
        assert_eq!(f95_title_from_html("<html><body><h1>Other</h1></body></html>"), None);
    }

    #[test]
    fn version_in_square_brackets_after_word() {
        let parsed = parse_folder_name("My neighbor is way too perverted! Remake [ver 0.2.4]");
        assert_eq!(parsed.version.as_deref(), Some("0.2.4"));
        assert_eq!(parsed.title, "My neighbor is way too perverted! Remake");

        let short = parse_folder_name("Harem Fantasy [v1.2]");
        assert_eq!(short.version.as_deref(), Some("1.2"));
        assert_eq!(short.title, "Harem Fantasy");

        let round = parse_folder_name("Lyndaria (version 0.9)");
        assert_eq!(round.version.as_deref(), Some("0.9"));
        assert_eq!(round.title, "Lyndaria");

        let plain = parse_folder_name("Vector Strike");
        assert_eq!(plain.version, None);
        assert_eq!(plain.title, "Vector Strike");
    }

    #[test]
    fn version_from_dotted_v() {
        let dotted = parse_folder_name("Unmasking Julia v.15.0");
        assert_eq!(dotted.title, "Unmasking Julia");
        assert_eq!(dotted.version.as_deref(), Some("15.0"));

        let rule34 = parse_folder_name("Rule34 v.1.2.4");
        assert_eq!(rule34.version.as_deref(), Some("1.2.4"));

        assert_eq!(
            parse_folder_name("PathOfDesire-0.5.2-pc").version.as_deref(),
            Some("0.5.2")
        );
        assert_eq!(parse_folder_name("Summer_Memories").version, None);

        assert_eq!(parse_folder_name("Vector Strike").version, None);
    }

    #[test]
    fn keeps_name_when_version_leads() {
        let parsed = parse_folder_name("7Days-pc");
        assert_eq!(parsed.base_name, "7days");
        assert_eq!(parsed.version, None);
    }

    #[test]
    fn hotfix_suffix_is_not_part_of_the_name() {
        let parsed = parse_folder_name("Train45_1.0_Hotfix_3");
        assert_eq!(parsed.base_name, "train45");
        assert_eq!(parsed.version.as_deref(), Some("1.0"));
        assert_eq!(parse_folder_name("Train 45").base_name, "train45");
        assert_eq!(parse_folder_name("Train45-1.0.6.4").version.as_deref(), Some("1.0.6.4"));
        assert_eq!(parse_folder_name("Game-0.5-hotfix2-pc").base_name, "game");
        assert_eq!(parse_folder_name("Game v0.5 Patch #2").base_name, "game");
        assert_eq!(parse_folder_name("Game 1.2 Hotfix").base_name, "game");
        assert_eq!(parse_folder_name("Hotfix").base_name, "hotfix");
        assert_eq!(parse_folder_name("Fix 2").base_name, "fix2");
    }

    #[test]
    fn renamed_folder_keeps_same_base_name() {
        let before = parse_folder_name("PathOfDesire-0.5.2-pc");
        let after = parse_folder_name("PathOfDesire-0.6.0-pc");
        assert_eq!(before.base_name, after.base_name);
        assert_ne!(before.version, after.version);
    }

    #[test]
    fn copy_mark_from_second_download_is_ignored() {
        let copy = parse_folder_name("DreamCorruption-v0.2.4-pc(1)");
        assert_eq!(copy.base_name, "dreamcorruption");
        assert_eq!(copy.version.as_deref(), Some("0.2.4"));
        assert_eq!(copy.title, "Dream Corruption");
        assert_eq!(parse_folder_name("Some Game (2)").base_name, "somegame");
        assert_eq!(parse_folder_name("Game(12)").base_name, "game");
        assert_eq!(parse_folder_name("(3)").base_name, "3");
        assert_eq!(parse_folder_name("Game (Remake)").base_name, "gameremake");
        assert_eq!(parse_folder_name("Game 2").base_name, "game2");
    }

    #[test]
    fn platform_word_alone_stays_in_name() {
        let parsed = parse_folder_name("Windows");
        assert_eq!(parsed.base_name, "windows");
    }

    #[test]
    fn version_in_the_middle_keeps_the_tail_of_the_name() {
        let parsed = parse_folder_name("Game-0.5-Extra-pc");
        assert_eq!(parsed.base_name, "gameextra");
        assert_eq!(parsed.version.as_deref(), Some("0.5"));
        assert_ne!(parse_folder_name("Game-0.6-Something-pc").base_name, parsed.base_name);
    }

    #[test]
    fn version_at_the_front_does_not_drift_base_name() {
        let old = parse_folder_name("v0.5-SomeGame-pc");
        let new = parse_folder_name("v0.6-SomeGame-pc");
        assert_eq!(old.base_name, "somegame");
        assert_eq!(old.base_name, new.base_name);
        assert_eq!(new.version.as_deref(), Some("0.6"));
    }

    #[test]
    fn symbol_only_names_stay_distinct() {
        assert_eq!(parse_folder_name("---").base_name, "---");
        assert_eq!(parse_folder_name("🎮🎮").base_name, "🎮🎮");
        assert_ne!(parse_folder_name("---").base_name, parse_folder_name("🎮🎮").base_name);
    }

    #[test]
    fn compares_versions_numerically() {
        assert_eq!(compare_versions("0.10.0", "0.9.0"), Ordering::Greater);
        assert_eq!(compare_versions("0.5.2", "0.5.2"), Ordering::Equal);
        assert_eq!(compare_versions("1.0", "1.0.0"), Ordering::Equal);
        assert_eq!(compare_versions("0.8.12r1", "0.8.12"), Ordering::Greater);
        assert_eq!(compare_versions("0.5.2", "0.6.0"), Ordering::Less);
    }

    #[test]
    fn huge_version_number_does_not_wrap_to_zero() {
        assert_eq!(
            compare_versions("99999999999999999999.0", "1.0"),
            Ordering::Greater
        );
    }

    #[test]
    fn picks_game_exe_over_helpers() {
        let candidates = vec![
            ExeCandidate { path: "unins000.exe".into(), size: 3_000_000, depth: 0 },
            ExeCandidate { path: "vcredist_x64.exe".into(), size: 9_000_000, depth: 0 },
            ExeCandidate { path: "PathOfDesire.exe".into(), size: 1_000_000, depth: 0 },
        ];
        assert_eq!(pick_exe(&candidates, "pathofdesire").as_deref(), Some("PathOfDesire.exe"));
    }

    #[test]
    fn skips_engine_crash_handlers() {
        let candidates = vec![
            ExeCandidate { path: "UnityCrashHandler64.exe".into(), size: 2_000_000, depth: 0 },
            ExeCandidate { path: "CrashReportClient.exe".into(), size: 1_500_000, depth: 0 },
            ExeCandidate { path: "Maji.exe".into(), size: 900_000, depth: 0 },
        ];
        assert_eq!(pick_exe(&candidates, "majiiki").as_deref(), Some("Maji.exe"));

        let only_helpers = vec![ExeCandidate {
            path: "UnityCrashHandler64.exe".into(),
            size: 2_000_000,
            depth: 0,
        }];
        assert_eq!(pick_exe(&only_helpers, "whatever"), None);

        let real_game = vec![ExeCandidate { path: "Crash Bandicoot.exe".into(), size: 10_000, depth: 0 }];
        assert_eq!(pick_exe(&real_game, "crashbandicoot").as_deref(), Some("Crash Bandicoot.exe"));
    }

    #[test]
    fn picks_biggest_when_names_do_not_match() {
        let candidates = vec![
            ExeCandidate { path: "start.exe".into(), size: 1_000, depth: 0 },
            ExeCandidate { path: "game.exe".into(), size: 50_000, depth: 0 },
        ];
        assert_eq!(pick_exe(&candidates, "someother").as_deref(), Some("game.exe"));
    }

    #[test]
    fn falls_back_to_nested_exe() {
        let candidates = vec![
            ExeCandidate { path: "unins000.exe".into(), size: 3_000_000, depth: 0 },
            ExeCandidate { path: "game/Game.exe".into(), size: 10_000, depth: 1 },
        ];
        assert_eq!(pick_exe(&candidates, "game").as_deref(), Some("game/Game.exe"));
    }

    #[test]
    fn keeps_games_whose_name_starts_like_a_helper() {
        let candidates = vec![ExeCandidate {
            path: "PythonicDreams.exe".into(),
            size: 5_000,
            depth: 0,
        }];
        assert_eq!(
            pick_exe(&candidates, "pythonicdreams").as_deref(),
            Some("PythonicDreams.exe")
        );
        let installment = vec![ExeCandidate { path: "Installment.exe".into(), size: 5_000, depth: 0 }];
        assert_eq!(pick_exe(&installment, "installment").as_deref(), Some("Installment.exe"));
        let helper = vec![ExeCandidate { path: "python3.exe".into(), size: 5_000, depth: 0 }];
        assert_eq!(pick_exe(&helper, "whatever"), None);
    }

    #[test]
    fn reaches_exe_deeper_than_one_level() {
        let candidates = vec![ExeCandidate {
            path: "data/bin/Game.exe".into(),
            size: 5_000,
            depth: 2,
        }];
        assert_eq!(pick_exe(&candidates, "game").as_deref(), Some("data/bin/Game.exe"));
    }

    #[test]
    fn returns_none_when_only_helpers() {
        let candidates = vec![ExeCandidate {
            path: "unins000.exe".into(),
            size: 10,
            depth: 0,
        }];
        assert_eq!(pick_exe(&candidates, "game"), None);
    }

    #[test]
    fn reads_engine_label_from_f95_heading() {
        let renpy = "<html><body><h1 class=\"p-title-value\">\
            <a href=\"/forums/games.2/?prefix_id=7\" class=\"labelLink\"><span class=\"pre-renpy\">Ren'Py</span></a> \
            Path Of Desire [v0.6.0]</h1></body></html>";
        assert_eq!(engine_from_f95_html(renpy), Some("Ren'Py"));

        let rpgm = "<html><body><h1 class=\"p-title-value\">\
            <a href=\"/forums/games.2/?prefix_id=2\" class=\"labelLink\"><span class=\"label label--blue\">RPGM</span></a> \
            Dicky Lucky [v0.02b]</h1></body></html>";
        assert_eq!(engine_from_f95_html(rpgm), Some("RPGM"));
    }

    #[test]
    fn engine_skips_state_labels_and_unknown_words() {
        let html = "<html><body><h1 class=\"p-title-value\">\
            <a class=\"labelLink\"><span class=\"label label--red\">Abandoned</span></a> \
            <a class=\"labelLink\"><span class=\"pre-unity\">Unity</span></a> \
            Some Game [v1.0]</h1></body></html>";
        assert_eq!(engine_from_f95_html(html), Some("Unity"));

        let bare = "<html><body><h1 class=\"p-title-value\">Some Game [v1.0]</h1></body></html>";
        assert_eq!(engine_from_f95_html(bare), None);
    }

    #[test]
    fn engine_label_normalizes_writing() {
        assert_eq!(engine_label("Ren'Py"), Some("Ren'Py"));
        assert_eq!(engine_label("ren py"), Some("Ren'Py"));
        assert_eq!(engine_label("RPGM"), Some("RPGM"));
        assert_eq!(engine_label("Unreal Engine"), Some("Unreal"));
        assert_eq!(engine_label("Others"), Some("Other"));
        assert_eq!(engine_label("Completed"), None);
        assert_eq!(engine_label(""), None);
    }

    #[test]
    fn engine_from_folder_knows_families() {
        let names = |list: &[&str]| list.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(
            engine_from_folder(&names(&["renpy", "game", "lib", "Game.exe"])),
            Some("Ren'Py")
        );
        assert_eq!(engine_from_folder(&names(&["www", "Game.exe", "package.json"])), Some("RPGM"));
        assert_eq!(engine_from_folder(&names(&["Game.rgss3a", "Game.exe"])), Some("RPGM"));
        assert_eq!(engine_from_folder(&names(&["Data.wolf", "Game.exe"])), Some("WolfRPG"));
        assert_eq!(
            engine_from_folder(&names(&["UnityPlayer.dll", "Game_Data", "Game.exe"])),
            Some("Unity")
        );
        assert_eq!(engine_from_folder(&names(&["Engine", "MyGame", "MyGame.exe"])), Some("Unreal"));
        assert_eq!(engine_from_folder(&names(&["game.jar", "run.bat"])), Some("Java"));
        assert_eq!(engine_from_folder(&names(&["game.swf"])), Some("Flash"));
        assert_eq!(engine_from_folder(&names(&["index.html", "images"])), Some("HTML"));
        assert_eq!(engine_from_folder(&names(&["readme.txt", "saves"])), None);
    }

    #[test]
    fn renpy_wins_over_unity_leftovers() {
        let names = ["renpy", "lib", "Game_Data", "Game.exe"].map(String::from).to_vec();
        assert_eq!(engine_from_folder(&names), Some("Ren'Py"));
    }

    #[test]
    fn reads_version_from_f95_title() {
        let html = "<html><head><title>RPGM - Dicky Lucky [v0.02b] [wowidol999] | F95zone</title></head><body></body></html>";
        assert_eq!(f95_version_from_html(html).as_deref(), Some("0.02b"));
    }

    #[test]
    fn reads_version_from_f95_heading_when_title_missing() {
        let html = "<html><body><h1 class=\"p-title-value\">Ren'Py Path Of Desire [v0.6.0] [dev]</h1></body></html>";
        assert_eq!(f95_version_from_html(html).as_deref(), Some("0.6.0"));
    }

    #[test]
    fn ignores_non_version_brackets() {
        assert_eq!(version_in_brackets("Game [RPGM] [wowidol999]"), None);
        assert_eq!(version_in_brackets("Game [Completed] [1.0]").as_deref(), Some("1.0"));
        assert_eq!(
            version_in_brackets("Lyndaria: Lust Adventure [v1.3a DLCs] [Lustration Team]").as_deref(),
            Some("1.3a")
        );
        assert_eq!(version_in_brackets("Game [2024 Edition] [Ch. 2 Final]"), None);
        assert_eq!(compare_versions("0.5", "1.3a"), Ordering::Less);
    }

    #[test]
    fn dashed_date_in_brackets_reads_as_number() {
        assert_eq!(
            version_in_brackets("Wild Life [v2026-06-15 Full] [Adeptus Steve]").as_deref(),
            Some("2026.06.15")
        );
        assert_eq!(version_in_brackets("Game [2026-7-2]").as_deref(), Some("2026.7.2"));
        assert_eq!(version_in_brackets("Game [1-2-3] [Dev]"), None);
        assert_eq!(compare_versions("2026.07.02", "2026.06.15"), Ordering::Greater);
    }

    #[test]
    fn unparsed_f95_version_keeps_first_brackets_text() {
        let html = "<html><head><title>Ren'Py - Game [ Ch. 2   Final ] [Dev] | F95zone</title></head></html>";
        assert_eq!(f95_version_from_html(html).as_deref(), Some("Ch. 2 Final"));
        let html = "<html><head><title>Game [] [Сезон 2]</title></head></html>";
        assert_eq!(f95_version_from_html(html).as_deref(), Some("Сезон 2"));
        let html = "<html><head><title>Game | F95zone</title></head></html>";
        assert_eq!(f95_version_from_html(html), None);
        let html = "<html><head><title>Game [Completed] [v1.0] [Dev]</title></head></html>";
        assert_eq!(f95_version_from_html(html).as_deref(), Some("1.0"));
    }

    #[test]
    fn unparsed_site_text_raises_badge_only_when_changed() {
        assert!(!has_update(Source::F95, Some("1.0"), Some("Ch. 2 Final"), None, None));
        assert!(!has_update(Source::F95, Some("1.0"), Some("Ch. 2 Final"), Some(" ch. 2 final "), None));
        assert!(has_update(Source::F95, Some("1.0"), Some("Ch. 3"), Some("Ch. 2 Final"), None));
        assert!(!has_update(Source::F95, Some("1.0"), Some("Ch. 3"), Some("Ch. 2 Final"), Some("Ch. 3")));
    }

    #[test]
    fn renamed_folder_with_new_version_records_update() {
        let mut conn = db();
        sync(&mut conn, &[folder("HouseOfShinobi-0.25d-pc")]).unwrap();
        let id = list(&conn).unwrap()[0].id;
        assert!(!get(&conn, id).unwrap().unwrap().not_launched_since_update);

        sync(&mut conn, &[folder("HouseOfShinobi-0.26d-pc")]).unwrap();
        assert_eq!(list(&conn).unwrap().len(), 1);
        let history = updates_of(&conn, id).unwrap();
        assert_eq!(history.len(), 1);
        assert_eq!((history[0].from_version.as_str(), history[0].to_version.as_str()), ("0.25d", "0.26d"));
        assert!(get(&conn, id).unwrap().unwrap().not_launched_since_update);

        sync(&mut conn, &[folder("HouseOfShinobi-0.26d-pc")]).unwrap();
        assert_eq!(updates_of(&conn, id).unwrap().len(), 1);
    }

    #[test]
    fn manual_version_change_records_update_only_between_known_versions() {
        let mut conn = db();
        sync(&mut conn, &[folder("Кузница")]).unwrap();
        let id = list(&conn).unwrap()[0].id;
        set_version(&conn, id, Some("1.0")).unwrap();
        assert!(updates_of(&conn, id).unwrap().is_empty());
        set_version(&conn, id, Some(" 1.0 ")).unwrap();
        assert!(updates_of(&conn, id).unwrap().is_empty());
        set_version(&conn, id, Some("1.1")).unwrap();
        let history = updates_of(&conn, id).unwrap();
        assert_eq!((history[0].from_version.as_str(), history[0].to_version.as_str()), ("1.0", "1.1"));
    }

    #[test]
    fn launch_after_update_clears_the_plate() {
        let mut conn = db();
        sync(&mut conn, &[folder("Кузница")]).unwrap();
        let id = list(&conn).unwrap()[0].id;
        set_version(&conn, id, Some("1.0")).unwrap();
        conn.execute("UPDATE games SET last_launched_at = unixepoch() - 600 WHERE id = ?1", params![id]).unwrap();
        set_version(&conn, id, Some("1.1")).unwrap();
        assert!(get(&conn, id).unwrap().unwrap().not_launched_since_update);
        conn.execute("UPDATE game_updates SET at = at - 60", []).unwrap();
        mark_launched(&conn, id).unwrap();
        assert!(!get(&conn, id).unwrap().unwrap().not_launched_since_update);
        assert!(!list(&conn).unwrap()[0].not_launched_since_update);
    }

    #[test]
    fn seen_text_follows_skip_and_manual_version() {
        let mut conn = db();
        sync(&mut conn, &[folder("WildLife")]).unwrap();
        let id = list(&conn).unwrap()[0].id;
        set_page(&conn, id, Some("https://f95zone.to/threads/wild-life.1/")).unwrap();

        record_check(&conn, id, Some("Ch. 2 Final"), false).unwrap();
        assert_eq!(get(&conn, id).unwrap().unwrap().seen_version.as_deref(), Some("Ch. 2 Final"));
        assert!(!get(&conn, id).unwrap().unwrap().has_update);

        record_check(&conn, id, Some("Ch. 3"), false).unwrap();
        assert!(get(&conn, id).unwrap().unwrap().has_update);
        skip_current_version(&conn, id).unwrap();
        assert_eq!(get(&conn, id).unwrap().unwrap().seen_version.as_deref(), Some("Ch. 3"));
        assert!(!get(&conn, id).unwrap().unwrap().has_update);

        record_check(&conn, id, Some("Ch. 4"), false).unwrap();
        assert!(get(&conn, id).unwrap().unwrap().has_update);
        set_version(&conn, id, Some("4")).unwrap();
        assert!(!get(&conn, id).unwrap().unwrap().has_update);
    }

    #[test]
    fn takes_post_image_from_f95_page() {
        let html = r#"<html><head><meta property="og:image" content="https://f95zone.to/logo.png"></head>
            <body><article class="message-body">
            <img src="https://attachments.f95zone.to/2026/01/5673880_1768990117552.png"
                 data-src="https://attachments.f95zone.to/2026/01/5673880_1768990117552.png"
                 data-url="" class="bbImage lazyloaded" alt="1768990117552.png">
            </article></body></html>"#;
        assert_eq!(
            f95_cover_from_html(html).as_deref(),
            Some("https://attachments.f95zone.to/2026/01/5673880_1768990117552.png")
        );
    }

    #[test]
    fn takes_full_size_image_not_thumbnail() {
        let html = r#"<html><body><article class="message-body">
            <img src="https://attachments.f95zone.to/2026/01/thumb/5673880_1768990117552.png" class="bbImage ">
            </article></body></html>"#;
        assert_eq!(
            f95_cover_from_html(html).as_deref(),
            Some("https://attachments.f95zone.to/2026/01/5673880_1768990117552.png")
        );
        assert_eq!(
            full_size_attachment("https://example.com/a/thumb/b.png"),
            "https://example.com/a/b.png"
        );
        assert_eq!(
            full_size_attachment("https://example.com/a/b.png"),
            "https://example.com/a/b.png"
        );
    }

    #[test]
    fn f95_page_without_post_image_gives_nothing() {
        let html = "<html><body><p>нет картинок</p></body></html>";
        assert_eq!(f95_cover_from_html(html), None);
    }

    #[test]
    fn reads_updated_stamp_from_itch_page() {
        let html = "<html><body><table><tr><td>Updated</td><td><abbr title=\"04 September 2026 @ 14:11 UTC\">4 days ago</abbr></td></tr></table></body></html>";
        assert_eq!(itch_updated_from_html(html).as_deref(), Some("2026-09-04T14:11Z"));
    }

    #[test]
    fn reads_updated_stamp_from_devlog() {
        let rss = "<rss><channel><item><pubDate>Thu, 04 Sep 2026 14:11:00 GMT</pubDate></item></channel></rss>";
        assert_eq!(itch_updated_from_devlog(rss).as_deref(), Some("2026-09-04T14:11Z"));
    }

    #[test]
    fn skips_table_rows_without_cells_before_updated() {
        let html = "<html><body><table><tr><th colspan=\"2\">More information</th></tr><tr><td>Published</td><td>x</td></tr><tr><td>Updated</td><td><abbr title=\"04 September 2026 @ 14:11 UTC\">4 days ago</abbr></td></tr></table></body></html>";
        assert_eq!(itch_updated_from_html(html).as_deref(), Some("2026-09-04T14:11Z"));
    }

    #[test]
    fn devlog_ignores_channel_level_pub_date() {
        let rss = "<rss><channel><pubDate>Mon, 01 Jan 2020 00:00:00 GMT</pubDate><item><pubDate>Thu, 04 Sep 2026 14:11:00 GMT</pubDate></item></channel></rss>";
        assert_eq!(itch_updated_from_devlog(rss).as_deref(), Some("2026-09-04T14:11Z"));
    }

    #[test]
    fn stamps_without_time_or_comma_still_parse() {
        assert_eq!(parse_itch_stamp("04 September 2026").as_deref(), Some("2026-09-04T00:00Z"));
        assert_eq!(parse_itch_stamp("04 September 2026 UTC").as_deref(), Some("2026-09-04T00:00Z"));
        assert_eq!(
            parse_rfc822_stamp("04 Sep 2026 14:11:00 GMT").as_deref(),
            Some("2026-09-04T14:11Z")
        );
    }

    #[test]
    fn impossible_dates_are_rejected() {
        assert_eq!(parse_itch_stamp("31 February 2026 @ 10:00 UTC"), None);
        assert_eq!(parse_itch_stamp("04 September 2026 @ 26:00 UTC"), None);
        assert_eq!(parse_itch_stamp("29 February 2024 @ 10:00 UTC").as_deref(), Some("2024-02-29T10:00Z"));
        assert_eq!(parse_itch_stamp("не дата"), None);
    }

    #[test]
    fn detects_source_from_url() {
        assert_eq!(source_from_url("https://f95zone.to/threads/313900/"), Some(Source::F95));
        assert_eq!(source_from_url("https://zanithone.itch.io/a-house-in-the-rift"), Some(Source::Itch));
        assert_eq!(source_from_url("https://example.com/game"), None);
        assert_eq!(source_from_url("не ссылка"), None);
    }

    #[test]
    fn reads_thread_id_from_slug_and_plain_url() {
        assert_eq!(
            f95_thread_id("https://f95zone.to/threads/dicky-lucky-v0-02b-wowidol999.313900/").as_deref(),
            Some("313900")
        );
        assert_eq!(
            f95_thread_id("https://f95zone.to/threads/313900/").as_deref(),
            Some("313900")
        );
        assert_eq!(f95_thread_id("https://f95zone.to/latest"), None);
    }

    #[test]
    fn update_shows_when_site_version_is_newer() {
        assert!(has_update(Source::F95, Some("0.5.2"), Some("0.6.0"), None, None));
        assert!(!has_update(Source::F95, Some("0.6.0"), Some("0.6.0"), None, None));
        assert!(!has_update(Source::F95, Some("0.6.0"), Some("0.5.2"), None, None));
    }

    #[test]
    fn skipped_version_hides_update_until_newer_one() {
        assert!(!has_update(Source::F95, Some("0.5.2"), Some("0.6.0"), None, Some("0.6.0")));
        assert!(has_update(Source::F95, Some("0.5.2"), Some("0.7.0"), None, Some("0.6.0")));
    }

    #[test]
    fn unknown_installed_version_counts_as_update() {
        assert!(has_update(Source::F95, None, Some("0.6.0"), None, None));
        assert!(!has_update(Source::F95, None, None, None, None));
    }

    #[test]
    fn garbage_site_version_does_not_raise_a_badge() {
        assert!(!has_update(Source::F95, Some("0.5.2"), Some("Unknown"), None, None));
        assert!(!has_update(Source::F95, None, Some("Unknown"), None, None));
    }

    #[test]
    fn skipped_version_matches_regardless_of_case() {
        assert!(!has_update(
            Source::F95,
            Some("0.8.12"),
            Some("0.8.12r1"),
            None,
            Some("0.8.12R1")
        ));
    }

    #[test]
    fn sync_adds_new_folders_with_name_and_version() {
        let mut conn = db();
        let report = sync(&mut conn, &[folder("PathOfDesire-0.5.2-pc")]).unwrap();
        assert_eq!(report.added, 1);

        let games = list(&conn).unwrap();
        assert_eq!(games.len(), 1);
        assert_eq!(games[0].title, "Path Of Desire");
        assert_eq!(games[0].version_installed.as_deref(), Some("0.5.2"));
        assert_eq!(games[0].status, "new");
        assert_eq!(games[0].rating, 0);
        assert!(games[0].folder_path.is_some());
    }

    #[test]
    fn sync_is_idempotent() {
        let mut conn = db();
        sync(&mut conn, &[folder("PathOfDesire-0.5.2-pc")]).unwrap();
        let second = sync(&mut conn, &[folder("PathOfDesire-0.5.2-pc")]).unwrap();
        assert_eq!(second.added, 0);
        assert_eq!(second.detached, 0);
        assert_eq!(list(&conn).unwrap().len(), 1);
    }

    #[test]
    fn sync_keeps_row_untouched_when_nothing_changed() {
        let mut conn = db();
        sync(&mut conn, &[folder("PathOfDesire-0.5.2-pc")]).unwrap();
        conn.execute("UPDATE games SET updated_at = 777", []).unwrap();

        let report = sync(&mut conn, &[folder("PathOfDesire-0.5.2-pc")]).unwrap();
        assert_eq!(report, SyncReport { added: 0, relinked: 0, detached: 0 });
        let at: i64 = conn.query_row("SELECT updated_at FROM games", [], |row| row.get(0)).unwrap();
        assert_eq!(at, 777);
    }

    #[test]
    fn sync_rewrites_row_when_folder_name_changes_at_the_same_path() {
        let mut conn = db();
        sync(&mut conn, &[folder("PathOfDesire-0.5.2-pc")]).unwrap();
        conn.execute("UPDATE games SET updated_at = 777", []).unwrap();

        let renamed = ScannedFolder {
            name: "PathOfDesire-0.6.0-pc".to_string(),
            path: "E:\\Games\\PathOfDesire-0.5.2-pc".to_string(),
            size_bytes: Some(1024),
        };
        sync(&mut conn, &[renamed]).unwrap();

        let (name, version, at): (Option<String>, Option<String>, i64) = conn
            .query_row(
                "SELECT folder_name, version_installed, updated_at FROM games",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(name.as_deref(), Some("PathOfDesire-0.6.0-pc"));
        assert_eq!(version.as_deref(), Some("0.6.0"));
        assert_ne!(at, 777);
    }

    #[test]
    fn engine_guess_does_not_rewrite_unknown_value() {
        let mut conn = db();
        sync(&mut conn, &[folder("PathOfDesire-0.5.2-pc")]).unwrap();
        let id = list(&conn).unwrap()[0].id;

        set_engine_guess(&conn, id, ENGINE_UNKNOWN).unwrap();
        conn.execute("UPDATE games SET updated_at = 777", []).unwrap();
        set_engine_guess(&conn, id, ENGINE_UNKNOWN).unwrap();

        let at: i64 = conn.query_row("SELECT updated_at FROM games", [], |row| row.get(0)).unwrap();
        assert_eq!(at, 777);

        set_engine_guess(&conn, id, "Ren'Py").unwrap();
        let engine: Option<String> =
            conn.query_row("SELECT engine FROM games", [], |row| row.get(0)).unwrap();
        assert_eq!(engine.as_deref(), Some("Ren'Py"));
    }

    #[test]
    fn list_collects_tags_for_every_game() {
        let mut conn = db();
        sync(
            &mut conn,
            &[folder("PathOfDesire-0.5.2-pc"), folder("AHouseInTheRift-0.8.12-pc")],
        )
        .unwrap();
        let games = list(&conn).unwrap();
        let path_of_desire = games.iter().find(|g| g.title == "Path Of Desire").unwrap().id;
        let house = games.iter().find(|g| g.title == "A House In The Rift").unwrap().id;

        set_tags(&mut conn, path_of_desire, &["фэнтези".to_string(), "романтика".to_string()]).unwrap();
        set_tags(&mut conn, house, &["хоррор".to_string()]).unwrap();
        set_forum_tags(&conn, house, &["RPGM".to_string()]).unwrap();

        let games = list(&conn).unwrap();
        let by_id = |id: i64| games.iter().find(|g| g.id == id).unwrap();
        assert_eq!(by_id(path_of_desire).tags, vec!["романтика".to_string(), "фэнтези".to_string()]);
        assert!(by_id(path_of_desire).forum_tags.is_empty());
        assert_eq!(by_id(house).tags, vec!["хоррор".to_string(), "RPGM".to_string()]);
        assert_eq!(by_id(house).forum_tags, vec!["RPGM".to_string()]);
    }

    #[test]
    fn renamed_folder_keeps_the_card_with_rating_and_tags() {
        let mut conn = db();
        sync(&mut conn, &[folder("PathOfDesire-0.5.2-pc")]).unwrap();
        let id = list(&conn).unwrap()[0].id;
        set_rating(&conn, id, 4).unwrap();
        set_status(&conn, id, "playing").unwrap();
        set_tags(&mut conn, id, &["фэнтези".to_string()]).unwrap();

        let report = sync(&mut conn, &[folder("PathOfDesire-0.6.0-pc")]).unwrap();
        assert_eq!(report.added, 0);
        assert_eq!(report.detached, 1);
        assert_eq!(report.relinked, 1);

        let games = list(&conn).unwrap();
        assert_eq!(games.len(), 1);
        assert_eq!(games[0].id, id);
        assert_eq!(games[0].version_installed.as_deref(), Some("0.6.0"));
        assert_eq!(games[0].rating, 4);
        assert_eq!(games[0].status, "playing");
        assert_eq!(games[0].tags, vec!["фэнтези".to_string()]);
    }

    #[test]
    fn missing_folder_detaches_card_but_keeps_data() {
        let mut conn = db();
        sync(&mut conn, &[folder("PathOfDesire-0.5.2-pc")]).unwrap();
        let id = list(&conn).unwrap()[0].id;
        set_rating(&conn, id, 5).unwrap();

        let report = sync(&mut conn, &[]).unwrap();
        assert_eq!(report.detached, 1);

        let games = list(&conn).unwrap();
        assert_eq!(games.len(), 1);
        assert_eq!(games[0].folder_path, None);
        assert_eq!(games[0].folder_name.as_deref(), Some("PathOfDesire-0.5.2-pc"));
        assert_eq!(games[0].rating, 5);

        let back = sync(&mut conn, &[folder("PathOfDesire-0.5.2-pc")]).unwrap();
        assert_eq!(back.added, 0);
        assert_eq!(back.relinked, 1);
        assert!(list(&conn).unwrap()[0].folder_path.is_some());
    }

    #[test]
    fn two_folders_sharing_a_key_do_not_collide() {
        let mut conn = db();
        let report = sync(
            &mut conn,
            &[folder("Game-1.0-pc"), folder("Game-1.0-win")],
        )
        .unwrap();
        assert_eq!(report.added, 2);
        let games = list(&conn).unwrap();
        assert_eq!(games.len(), 2);
        assert_ne!(games[0].base_name, games[1].base_name);
    }

    #[test]
    fn manual_version_survives_folder_rename() {
        let mut conn = db();
        sync(&mut conn, &[folder("SummerMemories")]).unwrap();
        let id = list(&conn).unwrap()[0].id;
        set_version(&conn, id, Some("1.4")).unwrap();

        sync(&mut conn, &[folder("SummerMemories-2.0-pc")]).unwrap();
        let games = list(&conn).unwrap();
        assert_eq!(games[0].version_installed.as_deref(), Some("1.4"));
        assert_eq!(games[0].version_source, "manual");
    }

    #[test]
    fn rating_stays_inside_zero_to_five() {
        let mut conn = db();
        sync(&mut conn, &[folder("SummerMemories")]).unwrap();
        let id = list(&conn).unwrap()[0].id;
        set_rating(&conn, id, 9).unwrap();
        assert_eq!(get(&conn, id).unwrap().unwrap().rating, 5);
        set_rating(&conn, id, -3).unwrap();
        assert_eq!(get(&conn, id).unwrap().unwrap().rating, 0);
    }

    #[test]
    fn archive_version_fills_only_missing_folder_version() {
        let mut conn = db();
        sync(&mut conn, &[folder("Apocalypse with Femboy"), folder("PathOfDesire-0.5.2-pc")]).unwrap();
        let games = list(&conn).unwrap();
        let bare = games.iter().find(|g| g.folder_name.as_deref() == Some("Apocalypse with Femboy")).unwrap().id;
        let known = games.iter().find(|g| g.folder_name.as_deref() == Some("PathOfDesire-0.5.2-pc")).unwrap().id;
        fill_folder_version(&conn, bare, "1.0").unwrap();
        fill_folder_version(&conn, known, "9.9").unwrap();
        assert_eq!(get(&conn, bare).unwrap().unwrap().version_installed.as_deref(), Some("1.0"));
        assert_eq!(get(&conn, known).unwrap().unwrap().version_installed.as_deref(), Some("0.5.2"));
        sync(&mut conn, &[folder("Apocalypse with Femboy"), folder("PathOfDesire-0.5.2-pc")]).unwrap();
        assert_eq!(get(&conn, bare).unwrap().unwrap().version_installed.as_deref(), Some("1.0"));
    }

    #[test]
    fn unknown_status_falls_back_to_new() {
        let mut conn = db();
        sync(&mut conn, &[folder("SummerMemories")]).unwrap();
        let id = list(&conn).unwrap()[0].id;
        set_status(&conn, id, "чепуха").unwrap();
        assert_eq!(get(&conn, id).unwrap().unwrap().status, "new");
    }

    fn add_wish(conn: &Connection, title: &str, thread: i64) -> i64 {
        conn.execute(
            "INSERT INTO games (base_name, title, title_source, source, page_url, status, f95_thread_id, image) \
             VALUES (?1, ?2, 'site', 'f95', ?3, 'wish', ?4, 'cover.webp')",
            params![format!("f95-{thread}"), title, format!("https://f95zone.to/threads/{thread}/"), thread],
        )
        .unwrap();
        conn.last_insert_rowid()
    }

    #[test]
    fn folder_of_the_same_game_joins_its_wish_card() {
        let mut conn = db();
        let wish = add_wish(&conn, "Path of Desire", 318470);
        let report = sync(&mut conn, &[folder("PathOfDesire-0.6.2-pc")]).unwrap();
        assert_eq!(report.added, 0);
        let all = list(&conn).unwrap();
        assert_eq!(all.len(), 1);
        let game = &all[0];
        assert_eq!(game.id, wish);
        assert_eq!(game.status, "new");
        assert_eq!(game.title, "Path of Desire");
        assert_eq!(game.base_name, "pathofdesire");
        assert_eq!(game.folder_name.as_deref(), Some("PathOfDesire-0.6.2-pc"));
        assert_eq!(game.version_installed.as_deref(), Some("0.6.2"));
        assert_eq!(game.image.as_deref(), Some("cover.webp"));
        assert_eq!(game.page_url.as_deref(), Some("https://f95zone.to/threads/318470/"));
    }

    #[test]
    fn similar_but_different_name_does_not_join_a_wish_card() {
        let mut conn = db();
        add_wish(&conn, "Path of Desire 2", 1);
        sync(&mut conn, &[folder("PathOfDesire-0.6.2-pc")]).unwrap();
        let all = list(&conn).unwrap();
        assert_eq!(all.len(), 2);
        assert_eq!(all.iter().filter(|g| g.status == "wish" && g.folder_path.is_none()).count(), 1);
    }

    #[test]
    fn real_archive_names_join_their_wish_without_tails() {
        let pairs = [
            ("My Neighbor Is a Demon!", "MyNeighborIsADemon-1.0.0-pc", true),
            ("Children Of The Curse", "Children_Of_The_Curse_v0.02.5_Win", true),
            ("The 21 Desires", "The21Desires-v0.1.3-Public", true),
            ("After Dark", "AfterDark-0.26.1-pc", true),
            ("Something's Up With Mom Recently", "SomethingsUpWithMomRecently-0.1.2-pc", true),
            ("The Last Hardpoint", "TheLastHardpoint_0.3.1_Win64", true),
            ("Before the Ceremony", "BeforetheCeremony-0.4-pc", true),
            ("Fantasy Date", "Fantasy_Date_v0.60_pc", true),
            ("Prison", "Prison_1.0.0", true),
            ("Kunoichi Tactics", "KunoichiTactics-0.3.0-pc", true),
            ("Take the Crown", "TakeTheCrown-v0.6-pc", true),
            ("Aquilon: Lust Guild", "Aquilon_Lust_Guild", true),
            ("Lewd Piece", "LewdPiece-0.520-fixed-Free-win", true),
            ("Brothel Slop", "BrothelSlop-Update17-pc", true),
            ("Behind the Mask", "Behind_The_Mask_v0.2.1", true),
            ("Neon Sins: Temptations of the Night", "NeonSins-TotN-v0.1.4-pc", false),
            ("Dark and Light Thread of the Worlds", "DarkAndLightEng-pc0.15a", false),
        ];
        for (title, folder_name, joins) in pairs {
            let mut conn = db();
            add_wish(&conn, title, 1);
            sync(&mut conn, &[folder(folder_name)]).unwrap();
            assert_eq!(list(&conn).unwrap().len() == 1, joins, "{title} ← {folder_name}");
        }
    }

    #[test]
    fn wish_key_keeps_the_title_and_cuts_only_known_tails() {
        assert_eq!(wish_key("lewdpiecefixedfree"), "lewdpiece");
        assert_eq!(wish_key("brothelslopupdate17"), "brothelslop");
        assert_eq!(wish_key("the21desirespublic"), "the21desires");
        assert_eq!(wish_key("update3"), "update3");
        assert_eq!(wish_key("free"), "free");
        assert_eq!(wish_key("freecities"), "freecities");
    }

    #[test]
    fn shortened_names_find_one_similar_wish() {
        let conn = db();
        let dark = add_wish(&conn, "Dark and Light Thread of the Worlds", 1);
        let neon = add_wish(&conn, "Neon Sins: Temptations of the Night", 2);
        add_wish(&conn, "After Dark", 3);
        let dark_base = parse_folder_name("DarkAndLightEng-pc0.15a").base_name;
        let neon_base = parse_folder_name("NeonSins-TotN-v0.1.4-pc").base_name;
        assert_eq!(similar_wish(&conn, &dark_base).unwrap().map(|(id, _)| id), Some(dark));
        assert_eq!(similar_wish(&conn, &neon_base).unwrap().map(|(id, _)| id), Some(neon));
        assert_eq!(similar_wish(&conn, "somethingelse").unwrap(), None);
        add_wish(&conn, "Dark and Light Thread of the Worlds 2", 4);
        assert_eq!(similar_wish(&conn, &dark_base).unwrap(), None);
    }

    #[test]
    fn preview_cover_is_swapped_only_while_the_card_keeps_it() {
        assert_eq!(
            full_cover_url("https://preview.f95zone.to/2024/10/4134601_fazone.png").as_deref(),
            Some("https://attachments.f95zone.to/2024/10/4134601_fazone.png")
        );
        assert_eq!(full_cover_url("https://attachments.f95zone.to/2024/10/a.png"), None);
        assert_eq!(full_cover_url("https://preview.f95zone.to/"), None);

        let conn = db();
        conn.execute(
            "INSERT INTO games (base_name, title, status, cover_url, image) VALUES \
             ('a', 'Превью', 'wish', 'https://preview.f95zone.to/1/a.png', 'small.webp'), \
             ('b', 'Полная', 'wish', 'https://attachments.f95zone.to/1/b.png', 'big.avif'), \
             ('c', 'Без картинки', 'wish', 'https://preview.f95zone.to/1/c.png', NULL)",
            [],
        )
        .unwrap();
        let found = preview_covers(&conn).unwrap();
        assert_eq!(found.len(), 1);
        let (id, url, image) = found[0].clone();
        assert_eq!((url.as_str(), image.as_str()), ("https://preview.f95zone.to/1/a.png", "small.webp"));

        assert!(!set_cover(&conn, id, Some("chosen-by-hand.webp"), "big.avif", "https://attachments.f95zone.to/1/a.png").unwrap());
        assert!(set_cover(&conn, id, Some("small.webp"), "big.avif", "https://attachments.f95zone.to/1/a.png").unwrap());
        assert_eq!(get(&conn, id).unwrap().unwrap().image.as_deref(), Some("big.avif"));
        assert!(preview_covers(&conn).unwrap().is_empty());
    }

    #[test]
    fn long_play_moves_only_a_new_game_to_playing() {
        let mut conn = db();
        sync(&mut conn, &[folder("Fresh-0.1"), folder("Done-1.0")]).unwrap();
        let id = |title: &str| list(&conn).unwrap().into_iter().find(|g| g.title == title).unwrap().id;
        let (fresh, done) = (id("Fresh"), id("Done"));
        set_status(&conn, done, "finished").unwrap();

        assert!(start_playing(&conn, fresh, "new").unwrap());
        assert!(!start_playing(&conn, fresh, "new").unwrap());
        assert!(!start_playing(&conn, done, "finished").unwrap());
        assert_eq!(get(&conn, fresh).unwrap().unwrap().status, "playing");
        assert_eq!(get(&conn, done).unwrap().unwrap().status, "finished");
        assert_eq!(get(&conn, done).unwrap().unwrap().passed_version.as_deref(), Some("1.0"));
    }

    #[test]
    fn rating_is_asked_only_while_stars_are_missing() {
        let mut conn = db();
        sync(&mut conn, &[folder("Fresh-0.1")]).unwrap();
        let id = list(&conn).unwrap()[0].id;
        assert!(needs_rating(&conn, id).unwrap());

        set_tags(&mut conn, id, &["песочница".to_string()]).unwrap();
        assert!(needs_rating(&conn, id).unwrap());

        set_rating(&conn, id, 3).unwrap();
        assert!(!needs_rating(&conn, id).unwrap());

        set_tags(&mut conn, id, &[]).unwrap();
        assert!(!needs_rating(&conn, id).unwrap());
        assert!(!needs_rating(&conn, id + 100).unwrap());
    }

    #[test]
    fn rating_is_asked_once_per_game() {
        let mut conn = db();
        sync(&mut conn, &[folder("Fresh-0.1")]).unwrap();
        let id = list(&conn).unwrap()[0].id;
        assert!(needs_rating(&conn, id).unwrap());
        mark_rate_asked(&conn, id).unwrap();
        assert!(!needs_rating(&conn, id).unwrap());
        set_rating(&conn, id, 0).unwrap();
        assert!(!needs_rating(&conn, id).unwrap());
    }

    #[test]
    fn note_is_trimmed_and_cut_to_500_characters() {
        let mut conn = db();
        sync(&mut conn, &[folder("Fresh-0.1")]).unwrap();
        let id = list(&conn).unwrap()[0].id;
        assert_eq!(get(&conn, id).unwrap().unwrap().note, "");
        set_note(&conn, id, "  Сюжет сильный, бой скучный  ").unwrap();
        assert_eq!(get(&conn, id).unwrap().unwrap().note, "Сюжет сильный, бой скучный");
        set_note(&conn, id, &"ё".repeat(700)).unwrap();
        assert_eq!(get(&conn, id).unwrap().unwrap().note.chars().count(), 500);
        set_note(&conn, id, "   ").unwrap();
        assert_eq!(get(&conn, id).unwrap().unwrap().note, "");
    }

    #[test]
    fn long_play_of_something_new_on_a_finished_game_moves_it_to_playing() {
        let mut conn = db();
        sync(&mut conn, &[folder("Done-0.3")]).unwrap();
        let id = list(&conn).unwrap()[0].id;
        set_status(&conn, id, "finished").unwrap();
        sync(&mut conn, &[folder("Done-0.4")]).unwrap();

        assert!(start_playing(&conn, id, "finished").unwrap());
        let game = get(&conn, id).unwrap().unwrap();
        assert_eq!(game.status, "playing");
        assert_eq!(game.passed_version, None);
    }

    #[test]
    fn long_play_does_not_overwrite_a_status_changed_by_hand_during_the_session() {
        let mut conn = db();
        sync(&mut conn, &[folder("Тёмный Лес-0.1")]).unwrap();
        let id = list(&conn).unwrap()[0].id;
        set_status(&conn, id, "disliked").unwrap();

        assert!(!start_playing(&conn, id, "new").unwrap());
        assert_eq!(get(&conn, id).unwrap().unwrap().status, "disliked");
    }

    #[test]
    fn disliked_game_shows_no_update() {
        let mut conn = db();
        sync(&mut conn, &[folder("PathOfDesire-0.5.2-pc")]).unwrap();
        let id = list(&conn).unwrap()[0].id;
        set_page(&conn, id, Some("https://f95zone.to/threads/313900/")).unwrap();
        conn.execute("UPDATE games SET site_version = '0.6.0' WHERE id = ?1", params![id]).unwrap();
        set_status(&conn, id, "disliked").unwrap();
        assert!(!get(&conn, id).unwrap().unwrap().has_update);
        set_status(&conn, id, "playing").unwrap();
        assert!(get(&conn, id).unwrap().unwrap().has_update);
    }

    #[test]
    fn wish_date_is_the_like_time_from_the_cloud_or_when_the_card_appeared() {
        let conn = db();
        conn.execute(
            "INSERT INTO games (base_name, title, status, created_at, field_at) VALUES \
             ('f95-1', 'Лайк из облака', 'wish', 500, '{\"decision\":1700000000123,\"title\":5}'), \
             ('f95-2', 'Без лайка', 'wish', 600, NULL), \
             ('f95-3', 'Битое поле', 'wish', 700, 'не json')",
            [],
        )
        .unwrap();
        let dates: Vec<(String, Option<i64>)> = list(&conn).unwrap().into_iter().map(|g| (g.title, g.wished_at)).collect();
        assert!(dates.contains(&("Лайк из облака".to_string(), Some(1_700_000_000))));
        assert!(dates.contains(&("Без лайка".to_string(), Some(600))));
        assert!(dates.contains(&("Битое поле".to_string(), Some(700))));
        let added: Vec<(String, i64)> = list(&conn).unwrap().into_iter().map(|g| (g.title, g.added_at)).collect();
        assert!(added.contains(&("Лайк из облака".to_string(), 500)));
    }

    #[test]
    fn finished_at_is_set_once_and_survives_leaving_finished() {
        let mut conn = db();
        sync(&mut conn, &[folder("Alpha-0.1")]).unwrap();
        let id = list(&conn).unwrap()[0].id;
        assert_eq!(get(&conn, id).unwrap().unwrap().finished_at, None);
        set_status(&conn, id, "finished").unwrap();
        let first = get(&conn, id).unwrap().unwrap().finished_at.unwrap();
        assert!(first > 0);
        conn.execute("UPDATE games SET finished_at = 1234 WHERE id = ?1", params![id]).unwrap();
        set_status(&conn, id, "playing").unwrap();
        set_status(&conn, id, "finished").unwrap();
        assert_eq!(get(&conn, id).unwrap().unwrap().finished_at, Some(1234));
    }

    #[test]
    fn play_time_ignores_short_sessions_and_caps_long_ones() {
        let mut conn = db();
        sync(&mut conn, &[folder("Alpha-0.1")]).unwrap();
        let id = list(&conn).unwrap()[0].id;
        add_play_secs(&conn, id, 9).unwrap();
        assert_eq!(get(&conn, id).unwrap().unwrap().play_secs, 0);
        add_play_secs(&conn, id, 600).unwrap();
        add_play_secs(&conn, id, 10 * 24 * 3600).unwrap();
        assert_eq!(get(&conn, id).unwrap().unwrap().play_secs, 600 + 24 * 3600);
    }

    #[test]
    fn favorite_and_stopped_at_are_stored_trimmed_and_limited() {
        let mut conn = db();
        sync(&mut conn, &[folder("Alpha-0.1")]).unwrap();
        let id = list(&conn).unwrap()[0].id;
        set_favorite(&conn, id, true).unwrap();
        assert!(get(&conn, id).unwrap().unwrap().favorite);
        set_stopped_at(&conn, id, "  Глава 3  ").unwrap();
        assert_eq!(get(&conn, id).unwrap().unwrap().stopped_at.as_deref(), Some("Глава 3"));
        set_stopped_at(&conn, id, &"я".repeat(300)).unwrap();
        assert_eq!(get(&conn, id).unwrap().unwrap().stopped_at.unwrap().chars().count(), 200);
        set_stopped_at(&conn, id, "   ").unwrap();
        assert_eq!(get(&conn, id).unwrap().unwrap().stopped_at, None);
    }

    #[test]
    fn finished_remembers_the_passed_version_until_status_changes() {
        let mut conn = db();
        sync(&mut conn, &[folder("SummerMemories-0.3")]).unwrap();
        let id = list(&conn).unwrap()[0].id;
        set_status(&conn, id, "finished").unwrap();
        let game = get(&conn, id).unwrap().unwrap();
        assert_eq!(game.passed_version.as_deref(), Some("0.3"));
        assert!(!game.new_since_passed);

        sync(&mut conn, &[folder("SummerMemories-0.4")]).unwrap();
        let game = get(&conn, id).unwrap().unwrap();
        assert_eq!(game.version_installed.as_deref(), Some("0.4"));
        assert_eq!(game.passed_version.as_deref(), Some("0.3"));
        assert!(game.new_since_passed);
        assert_eq!(game.status, "finished");

        set_status(&conn, id, "finished").unwrap();
        let game = get(&conn, id).unwrap().unwrap();
        assert_eq!(game.passed_version.as_deref(), Some("0.4"));
        assert!(!game.new_since_passed);

        set_status(&conn, id, "playing").unwrap();
        let game = get(&conn, id).unwrap().unwrap();
        assert_eq!(game.passed_version, None);
        assert!(!game.new_since_passed);
    }

    #[test]
    fn finished_without_version_takes_the_version_learned_later() {
        let mut conn = db();
        sync(&mut conn, &[folder("ЛетниеВоспоминания")]).unwrap();
        let id = list(&conn).unwrap()[0].id;
        set_status(&conn, id, "finished").unwrap();
        assert_eq!(get(&conn, id).unwrap().unwrap().passed_version, None);

        set_version(&conn, id, Some("0.3")).unwrap();
        let game = get(&conn, id).unwrap().unwrap();
        assert_eq!(game.passed_version.as_deref(), Some("0.3"));
        assert!(!game.new_since_passed);

        set_version(&conn, id, Some("0.4")).unwrap();
        let game = get(&conn, id).unwrap().unwrap();
        assert_eq!(game.passed_version.as_deref(), Some("0.3"));
        assert!(game.new_since_passed);
        assert!(start_playing(&conn, id, "finished").unwrap());
    }

    #[test]
    fn unknown_folder_version_takes_the_site_version_but_a_known_one_stays() {
        let mut conn = db();
        sync(&mut conn, &[folder("ЛетниеВоспоминания"), folder("ЗимняяСказка-0.2")]).unwrap();
        let games = list(&conn).unwrap();
        let blank = games.iter().find(|game| game.version_installed.is_none()).unwrap().id;
        let known = games.iter().find(|game| game.version_installed.is_some()).unwrap().id;
        conn.execute("UPDATE games SET site_version = ' 0.5 '", []).unwrap();

        fill_version_from_site(&conn, blank).unwrap();
        fill_version_from_site(&conn, known).unwrap();
        assert_eq!(get(&conn, blank).unwrap().unwrap().version_installed.as_deref(), Some("0.5"));
        assert_eq!(get(&conn, known).unwrap().unwrap().version_installed.as_deref(), Some("0.2"));

        conn.execute("UPDATE games SET site_version = NULL, version_installed = NULL WHERE id = ?1", params![blank])
            .unwrap();
        fill_version_from_site(&conn, blank).unwrap();
        assert_eq!(get(&conn, blank).unwrap().unwrap().version_installed, None);
    }

    #[test]
    fn five_statuses_and_wish_only_without_folder() {
        let mut conn = db();
        sync(&mut conn, &[folder("SummerMemories")]).unwrap();
        let id = list(&conn).unwrap()[0].id;
        for status in ["disliked", "finished", "playing"] {
            set_status(&conn, id, status).unwrap();
            assert_eq!(get(&conn, id).unwrap().unwrap().status, status);
        }
        set_status(&conn, id, "waiting").unwrap();
        assert_eq!(get(&conn, id).unwrap().unwrap().status, "finished");
        set_status(&conn, id, "dropped").unwrap();
        assert_eq!(get(&conn, id).unwrap().unwrap().status, "new");
        set_status(&conn, id, "playing").unwrap();
        set_status(&conn, id, "wish").unwrap();
        assert_eq!(get(&conn, id).unwrap().unwrap().status, "playing");
    }

    #[test]
    fn binding_a_page_sets_the_source_and_clears_old_check() {
        let mut conn = db();
        sync(&mut conn, &[folder("PathOfDesire-0.5.2-pc")]).unwrap();
        let id = list(&conn).unwrap()[0].id;

        set_page(&conn, id, Some("https://f95zone.to/threads/313900/")).unwrap();
        let game = get(&conn, id).unwrap().unwrap();
        assert_eq!(game.source.as_deref(), Some("f95"));
        assert_eq!(game.site_version, None);
        assert!(!game.has_update);

        set_page(&conn, id, Some("https://example.com/game")).unwrap();
        assert_eq!(get(&conn, id).unwrap().unwrap().source, None);

        set_page(&conn, id, None).unwrap();
        assert_eq!(get(&conn, id).unwrap().unwrap().page_url, None);
    }

    #[test]
    fn first_check_after_binding_does_not_raise_a_badge() {
        let mut conn = db();
        sync(&mut conn, &[folder("PathOfDesire-0.5.2-pc")]).unwrap();
        let id = list(&conn).unwrap()[0].id;
        set_page(&conn, id, Some("https://f95zone.to/threads/313900/")).unwrap();

        record_check(&conn, id, Some("0.5.2"), true).unwrap();
        assert!(!get(&conn, id).unwrap().unwrap().has_update);

        record_check(&conn, id, Some("0.6.0"), false).unwrap();
        let game = get(&conn, id).unwrap().unwrap();
        assert!(game.has_update);
        assert_eq!(game.site_version.as_deref(), Some("0.6.0"));
    }

    #[test]
    fn rebinding_the_same_link_keeps_the_skipped_version() {
        let mut conn = db();
        sync(&mut conn, &[folder("PathOfDesire-0.5.2-pc")]).unwrap();
        let id = list(&conn).unwrap()[0].id;
        let link = "https://f95zone.to/threads/313900/";

        set_page(&conn, id, Some(link)).unwrap();
        record_check(&conn, id, Some("0.6.0"), false).unwrap();
        skip_current_version(&conn, id).unwrap();

        set_page(&conn, id, Some(link)).unwrap();
        let game = get(&conn, id).unwrap().unwrap();
        assert_eq!(game.skipped_version.as_deref(), Some("0.6.0"));
        assert!(!game.has_update);

        set_page(&conn, id, Some("https://f95zone.to/threads/999999/")).unwrap();
        assert_eq!(get(&conn, id).unwrap().unwrap().skipped_version, None);
    }

    #[test]
    fn only_the_first_check_records_what_was_seen() {
        let mut conn = db();
        sync(&mut conn, &[folder("SummerMemories")]).unwrap();
        let id = list(&conn).unwrap()[0].id;
        set_page(&conn, id, Some("https://zanithone.itch.io/a-house-in-the-rift")).unwrap();

        record_check(&conn, id, Some("2026-08-01T10:00Z"), true).unwrap();
        assert_eq!(
            get(&conn, id).unwrap().unwrap().seen_version.as_deref(),
            Some("2026-08-01T10:00Z")
        );

        record_check(&conn, id, Some("2026-09-04T14:11Z"), false).unwrap();
        let game = get(&conn, id).unwrap().unwrap();
        assert_eq!(game.seen_version.as_deref(), Some("2026-08-01T10:00Z"));
        assert_eq!(game.site_version.as_deref(), Some("2026-09-04T14:11Z"));
        assert!(game.has_update);
    }

    #[test]
    fn skipping_hides_the_badge_until_something_newer() {
        let mut conn = db();
        sync(&mut conn, &[folder("PathOfDesire-0.5.2-pc")]).unwrap();
        let id = list(&conn).unwrap()[0].id;
        set_page(&conn, id, Some("https://f95zone.to/threads/313900/")).unwrap();
        record_check(&conn, id, Some("0.6.0"), false).unwrap();

        skip_current_version(&conn, id).unwrap();
        assert!(!get(&conn, id).unwrap().unwrap().has_update);

        record_check(&conn, id, Some("0.7.0"), false).unwrap();
        assert!(get(&conn, id).unwrap().unwrap().has_update);
    }

    #[test]
    fn only_games_with_a_known_site_are_checked() {
        let mut conn = db();
        sync(&mut conn, &[folder("PathOfDesire-0.5.2-pc"), folder("SummerMemories")]).unwrap();
        let games = list(&conn).unwrap();
        set_page(&conn, games[0].id, Some("https://f95zone.to/threads/313900/")).unwrap();
        set_page(&conn, games[1].id, Some("https://example.com/game")).unwrap();

        let queue = checkable(&conn).unwrap();
        assert_eq!(queue.len(), 1);
        assert_eq!(queue[0].1, "f95");
    }

    #[test]
    fn forgetting_a_game_drops_its_tags() {
        let mut conn = db();
        sync(&mut conn, &[folder("SummerMemories")]).unwrap();
        let id = list(&conn).unwrap()[0].id;
        set_tags(&mut conn, id, &["визуальная новелла".to_string()]).unwrap();
        forget(&conn, id).unwrap();
        assert!(list(&conn).unwrap().is_empty());
        let left: i64 = conn
            .query_row("SELECT COUNT(*) FROM game_tags", [], |row| row.get(0))
            .unwrap();
        assert_eq!(left, 0);
    }

    #[test]
    fn itch_update_compares_stamps() {
        assert!(has_update(
            Source::Itch,
            None,
            Some("2026-09-04T14:11Z"),
            Some("2026-08-01T10:00Z"),
            None
        ));
        assert!(!has_update(
            Source::Itch,
            None,
            Some("2026-09-04T14:11Z"),
            Some("2026-09-04T14:11Z"),
            None
        ));
        assert!(!has_update(
            Source::Itch,
            None,
            Some("2026-09-04T14:11Z"),
            Some("2026-08-01T10:00Z"),
            Some("2026-09-04T14:11Z")
        ));
    }

    #[test]
    fn exe_guess() {
        let mut conn = db();
        sync(&mut conn, &[folder("Game-1.0-pc"), folder("NoExe-1.0-pc")]).unwrap();
        let games = list(&conn).unwrap();
        let game_id = games.iter().find(|g| g.base_name == "game").unwrap().id;
        let noexe_id = games.iter().find(|g| g.base_name == "noexe").unwrap().id;

        let with_exe = vec![ExeCandidate { path: "Game.exe".into(), size: 1000, depth: 0 }];
        let without_exe: Vec<ExeCandidate> = Vec::new();

        for (id, base_name, _folder_path, _exe) in games_without_manual_exe(&conn).unwrap() {
            let candidates = if id == game_id { &with_exe } else { &without_exe };
            if let Some(path) = pick_exe(candidates, &base_name) {
                set_exe_auto(&conn, id, &path).unwrap();
            }
        }

        let games = list(&conn).unwrap();
        let game = games.iter().find(|g| g.id == game_id).unwrap();
        assert_eq!(game.exe_path.as_deref(), Some("Game.exe"));
        assert_eq!(game.exe_source, "auto");
        let saved = games_without_manual_exe(&conn).unwrap();
        let (_, _, _, exe) = saved.iter().find(|(id, _, _, _)| *id == game_id).unwrap();
        assert_eq!(exe.as_deref(), Some("Game.exe"));
        let noexe = games.iter().find(|g| g.id == noexe_id).unwrap();
        assert_eq!(noexe.exe_path, None);

        set_exe(&conn, game_id, "Manual.exe", true).unwrap();

        let targets = games_without_manual_exe(&conn).unwrap();
        assert!(targets.iter().all(|(id, _, _, _)| *id != game_id));
        for (id, base_name, _folder_path, _exe) in targets {
            if let Some(path) = pick_exe(&with_exe, &base_name) {
                set_exe_auto(&conn, id, &path).unwrap();
            }
        }

        let game = list(&conn).unwrap().into_iter().find(|g| g.id == game_id).unwrap();
        assert_eq!(game.exe_path.as_deref(), Some("Manual.exe"));
        assert_eq!(game.exe_source, "manual");
    }

    #[test]
    fn clamp_percent_keeps_values_in_range() {
        assert_eq!(clamp_percent(0.0), 0.0);
        assert_eq!(clamp_percent(100.0), 100.0);
        assert_eq!(clamp_percent(-20.0), 0.0);
        assert_eq!(clamp_percent(380.0), 100.0);
        assert_eq!(clamp_percent(37.5), 37.5);
        assert_eq!(clamp_percent(f64::NAN), 50.0);
    }

    #[test]
    fn cover_pos_defaults_to_center_and_survives_update() {
        let mut conn = db();
        sync(&mut conn, &[folder("SummerMemories")]).unwrap();
        let id = list(&conn).unwrap()[0].id;
        let game = get(&conn, id).unwrap().unwrap();
        assert_eq!(game.image_x, 50.0);
        assert_eq!(game.image_y, 50.0);
        assert_eq!(game.image_zoom, 1.0);

        set_cover_pos(&conn, id, -20.0, 380.0, 2.5).unwrap();
        let game = get(&conn, id).unwrap().unwrap();
        assert_eq!(game.image_x, 0.0);
        assert_eq!(game.image_y, 100.0);
        assert_eq!(game.image_zoom, 2.5);
    }

    #[test]
    fn clamp_zoom_keeps_frame_between_cover_and_four_times() {
        assert_eq!(clamp_zoom(0.5), 1.0);
        assert_eq!(clamp_zoom(9.0), 4.0);
        assert_eq!(clamp_zoom(f64::NAN), 1.0);
        assert_eq!(clamp_zoom(1.75), 1.75);
    }
}
