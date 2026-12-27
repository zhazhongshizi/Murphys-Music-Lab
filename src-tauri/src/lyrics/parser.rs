use super::*;

pub(super) fn parse_lyrics(
    original: &str,
    word_timed: Option<&str>,
    translation: &str,
    romanization: &str,
) -> Result<Vec<LyricLine>, LyricError> {
    let (original_lines, is_word_timed) = parse_primary_lyrics(original, word_timed)?;
    if original_lines.is_empty() {
        return Err(LyricError::Unavailable);
    }
    let translations = parse_variant_lyrics(translation, true)?;
    let romanizations = parse_variant_lyrics(romanization, false)?;
    let line_times: Vec<u64> = original_lines.keys().copied().collect();
    let mut same_ts_extras: Vec<Option<String>> = Vec::with_capacity(original_lines.len());
    let mut lines: Vec<LyricLine> = original_lines
        .into_iter()
        .enumerate()
        .map(|(idx, (at_ms, parsed))| {
            same_ts_extras.push(parsed.same_ts_extra);
            LyricLine {
                at_ms,
                end_ms: None,
                original: parsed.original,
                words: parsed.words,
                translation: lookup_variant(&translations, &line_times, idx, at_ms, is_word_timed),
                romanization: lookup_variant(
                    &romanizations,
                    &line_times,
                    idx,
                    at_ms,
                    is_word_timed,
                ),
            }
        })
        .collect();
    if !is_word_timed {
        lines = merge_embedded_bilingual_lines(lines, same_ts_extras, &translations);
    }
    Ok(lines)
}

pub(super) fn parse_bilibili_subtitles(
    bvid: &str,
    cid: &str,
    value: Value,
) -> Result<ResolvedLyrics, LyricError> {
    let Some(obj) = value.as_object() else {
        return Err(LyricError::UpstreamSchemaChanged);
    };
    if !matches!(obj.len(), 3 | 4) || (obj.len() == 4 && !obj.contains_key("timelineEndMs")) {
        return Err(LyricError::UpstreamSchemaChanged);
    }
    let Some(track) = obj.get("track").and_then(Value::as_object) else {
        return Err(LyricError::UpstreamSchemaChanged);
    };
    if track.len() != 3
        || track.get("kind").and_then(Value::as_str) != Some("videoPart")
        || track.get("bvid").and_then(Value::as_str) != Some(bvid)
        || track.get("cid").and_then(Value::as_str) != Some(cid)
    {
        return Err(LyricError::UpstreamSchemaChanged);
    }
    let Some(raw_source) = obj.get("source").and_then(Value::as_str) else {
        return Err(LyricError::UpstreamSchemaChanged);
    };
    let Some(raw_lines) = obj.get("lines").and_then(Value::as_array) else {
        return Err(LyricError::UpstreamSchemaChanged);
    };
    if raw_lines.len() > MAX_TIMED_LINES {
        return Err(LyricError::UpstreamSchemaChanged);
    }
    let source = match raw_source {
        "none" => {
            if !raw_lines.is_empty() {
                return Err(LyricError::UpstreamSchemaChanged);
            }
            None
        }
        "manual" | "unknown" => {
            if raw_lines.is_empty() {
                return Err(LyricError::UpstreamSchemaChanged);
            }
            Some(LyricSource::BilibiliSubtitle)
        }
        "ai" => {
            if raw_lines.is_empty() {
                return Err(LyricError::UpstreamSchemaChanged);
            }
            Some(LyricSource::BilibiliAiSubtitle)
        }
        _ => return Err(LyricError::UpstreamSchemaChanged),
    };

    let mut lines = Vec::with_capacity(raw_lines.len());
    let mut prev_at_ms: Option<u64> = None;
    let mut prev_end_ms: Option<u64> = None;
    for item in raw_lines {
        let Some(item_obj) = item.as_object() else {
            return Err(LyricError::UpstreamSchemaChanged);
        };
        if item_obj.len() != 3 {
            return Err(LyricError::UpstreamSchemaChanged);
        }
        let Some(at_ms) = item_obj.get("atMs").and_then(Value::as_u64) else {
            return Err(LyricError::UpstreamSchemaChanged);
        };
        let Some(end_ms) = item_obj.get("endMs").and_then(Value::as_u64) else {
            return Err(LyricError::UpstreamSchemaChanged);
        };
        if end_ms <= at_ms || end_ms > MAX_BILIBILI_SUBTITLE_MS {
            return Err(LyricError::UpstreamSchemaChanged);
        }
        if let (Some(prev_at), Some(prev_end)) = (prev_at_ms, prev_end_ms) {
            if at_ms <= prev_at || prev_end > at_ms {
                return Err(LyricError::UpstreamSchemaChanged);
            }
        }
        let Some(text) = item_obj.get("text").and_then(Value::as_str) else {
            return Err(LyricError::UpstreamSchemaChanged);
        };
        if text.is_empty()
            || text.trim().is_empty()
            || text.len() > MAX_LINE_BYTES
            || text.contains(['\r', '\n', '\0'])
        {
            return Err(LyricError::UpstreamSchemaChanged);
        }
        prev_at_ms = Some(at_ms);
        prev_end_ms = Some(end_ms);
        lines.push(LyricLine {
            at_ms,
            end_ms: Some(end_ms),
            original: text.to_owned(),
            words: None,
            translation: None,
            romanization: None,
        });
    }

    let timeline_end_ms = match obj.get("timelineEndMs") {
        None => None,
        Some(raw_timeline_end_ms) => {
            if raw_lines.is_empty() {
                return Err(LyricError::UpstreamSchemaChanged);
            }
            let Some(last_end_ms) = prev_end_ms else {
                return Err(LyricError::UpstreamSchemaChanged);
            };
            let Some(end_ms) = raw_timeline_end_ms.as_u64() else {
                return Err(LyricError::UpstreamSchemaChanged);
            };
            if end_ms > MAX_BILIBILI_SUBTITLE_MS || end_ms < last_end_ms {
                return Err(LyricError::UpstreamSchemaChanged);
            }
            Some(end_ms)
        }
    };

    Ok(ResolvedLyrics {
        source,
        timeline_end_ms,
        lines: Arc::new(lines),
    })
}

#[derive(Debug, Clone)]
pub(super) struct ParsedLine {
    pub(super) original: String,
    pub(super) words: Option<Vec<LyricWord>>,
    pub(super) same_ts_extra: Option<String>,
}

pub(super) fn parse_primary_lyrics(
    original: &str,
    word_timed: Option<&str>,
) -> Result<(BTreeMap<u64, ParsedLine>, bool), LyricError> {
    if let Some(yrc) = word_timed.map(str::trim).filter(|s| !s.is_empty()) {
        if let Ok(lines) = parse_yrc(yrc) {
            if !lines.is_empty() {
                return Ok((lines, true));
            }
        }
    }
    if let Some(xml_body) = extract_qrc_xml_content(original)? {
        if has_qrc_line_timestamps(&xml_body) {
            return Ok((parse_qrc_lines(&xml_body)?, true));
        }
        return parse_lrc_primary(&xml_body).map(|map| (map, false));
    }
    if has_qrc_line_timestamps(original) {
        return Ok((parse_qrc_lines(original)?, true));
    }
    parse_lrc_primary(original).map(|map| (map, false))
}

pub(super) fn parse_variant_lyrics(
    raw: &str,
    filter_placeholder_slashes: bool,
) -> Result<BTreeMap<u64, String>, LyricError> {
    if raw.trim().is_empty() {
        return Ok(BTreeMap::new());
    }
    let map = if let Some(xml_body) = extract_qrc_xml_content(raw)? {
        if has_qrc_line_timestamps(&xml_body) {
            parse_qrc_lines(&xml_body)?
                .into_iter()
                .map(|(k, v)| (k, v.original))
                .collect()
        } else {
            parse_lrc(&xml_body)?
        }
    } else if has_qrc_line_timestamps(raw) {
        parse_qrc_lines(raw)?
            .into_iter()
            .map(|(k, v)| (k, v.original))
            .collect()
    } else {
        parse_lrc(raw)?
    };
    if !filter_placeholder_slashes {
        return Ok(map);
    }
    Ok(map
        .into_iter()
        .filter(|(_, text)| text.trim() != "//")
        .collect())
}

pub(super) fn lookup_variant(
    variants: &BTreeMap<u64, String>,
    line_times: &[u64],
    idx: usize,
    at_ms: u64,
    fuzzy: bool,
) -> Option<String> {
    if let Some(exact) = variants.get(&at_ms) {
        return Some(exact.clone());
    }
    if !fuzzy {
        return None;
    }
    let start = at_ms.saturating_sub(QRC_VARIANT_TOLERANCE_MS);
    let end = at_ms.saturating_add(QRC_VARIANT_TOLERANCE_MS);
    let best = variants
        .range(start..=end)
        .min_by_key(|(cand_ms, _)| cand_ms.abs_diff(at_ms))?;
    let cand_ms = *best.0;
    let dist = cand_ms.abs_diff(at_ms);
    if idx > 0 && cand_ms.abs_diff(line_times[idx - 1]) <= dist {
        return None;
    }
    if idx + 1 < line_times.len() && cand_ms.abs_diff(line_times[idx + 1]) < dist {
        return None;
    }
    Some(best.1.clone())
}

struct TransCorpus {
    exact: HashSet<String>,
    adjacent_joined: HashSet<String>,
}

impl TransCorpus {
    fn new(translations: &BTreeMap<u64, String>) -> Self {
        let mut exact = HashSet::new();
        let mut adjacent_joined = HashSet::new();
        let mut prev_norm: Option<String> = None;
        for text in translations.values() {
            let norm = normalize_for_match(text);
            if norm.chars().count() >= 2 {
                exact.insert(norm.clone());
            }
            if let Some(prev) = prev_norm.take() {
                if !prev.is_empty() && !norm.is_empty() {
                    let mut combined = String::with_capacity(prev.len() + norm.len());
                    combined.push_str(&prev);
                    combined.push_str(&norm);
                    if combined.chars().count() >= 2 {
                        adjacent_joined.insert(combined);
                    }
                }
            }
            if !norm.is_empty() {
                prev_norm = Some(norm);
            }
        }
        Self {
            exact,
            adjacent_joined,
        }
    }

    fn matches(&self, text: &str) -> bool {
        if self.exact.is_empty() && self.adjacent_joined.is_empty() {
            return false;
        }
        let norm = normalize_for_match(text);
        if norm.chars().count() < 2 {
            return false;
        }
        self.exact.contains(&norm) || self.adjacent_joined.contains(&norm)
    }
}

fn normalize_for_match(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        if ch.is_alphanumeric() {
            for lower in ch.to_lowercase() {
                out.push(lower);
            }
        }
    }
    out
}

#[derive(Default)]
struct ScriptProfile {
    cjk: usize,
    kana: usize,
    hangul: usize,
    latin: usize,
}

fn script_profile(text: &str) -> ScriptProfile {
    let mut profile = ScriptProfile::default();
    for ch in text.chars() {
        match ch {
            '\u{3040}'..='\u{309F}'
            | '\u{30A0}'..='\u{30FF}'
            | '\u{31F0}'..='\u{31FF}'
            | '\u{FF65}'..='\u{FF9F}' => profile.kana += 1,
            '\u{AC00}'..='\u{D7AF}' | '\u{1100}'..='\u{11FF}' | '\u{3130}'..='\u{318F}' => {
                profile.hangul += 1
            }
            '\u{4E00}'..='\u{9FFF}' | '\u{3400}'..='\u{4DBF}' | '\u{F900}'..='\u{FAFF}' => {
                profile.cjk += 1
            }
            c if c.is_ascii_alphabetic() || matches!(c, '\u{00C0}'..='\u{024F}') => {
                profile.latin += 1;
            }
            _ => {}
        }
    }
    profile
}

fn is_credit_line(text: &str) -> bool {
    let trimmed = text.trim();
    if trimmed.contains("未经许可") || trimmed.contains("不得翻唱") {
        return true;
    }
    let sep = trimmed.find([':', '：']);
    let Some(pos) = sep else {
        return false;
    };
    let prefix = trimmed[..pos].trim();
    if prefix.is_empty() || prefix.chars().count() > 16 {
        return false;
    }
    let compact: String = prefix
        .chars()
        .filter(|ch| !ch.is_whitespace())
        .flat_map(char::to_lowercase)
        .collect();
    matches!(
        compact.as_str(),
        "词" | "曲"
            | "作词"
            | "作曲"
            | "编曲"
            | "演唱"
            | "歌手"
            | "原唱"
            | "翻唱"
            | "制作"
            | "制作人"
            | "混音"
            | "母带"
            | "录音"
            | "和声"
            | "吉他"
            | "贝斯"
            | "鼓"
            | "弦乐"
            | "监制"
            | "出品"
            | "统筹"
            | "企划"
            | "文案"
            | "翻译"
            | "op"
            | "sp"
            | "lyricist"
            | "composer"
            | "arranger"
            | "producer"
            | "vocal"
            | "vocals"
            | "lyrics"
            | "music"
    )
}

fn looks_chinese_translation(text: &str) -> bool {
    let trimmed = text.trim();
    if trimmed.is_empty() || trimmed == "//" || is_credit_line(trimmed) {
        return false;
    }
    let p = script_profile(trimmed);
    p.cjk > 0 && p.kana == 0 && p.hangul == 0
}

fn looks_foreign_original(text: &str) -> bool {
    let trimmed = text.trim();
    if trimmed.is_empty() || is_credit_line(trimmed) {
        return false;
    }
    let p = script_profile(trimmed);
    p.kana > 0 || p.hangul > 0 || (p.cjk == 0 && p.latin > 0)
}

fn is_bilingual_script_pair(original: &str, candidate: &str) -> bool {
    original != candidate
        && looks_foreign_original(original)
        && looks_chinese_translation(candidate)
}

fn is_trans_backed_pair(original: &str, candidate: &str, corpus: &TransCorpus) -> bool {
    original != candidate
        && !is_credit_line(original)
        && !is_credit_line(candidate)
        && corpus.matches(candidate)
        && !corpus.matches(original)
}

fn has_distinct_translation(line: &LyricLine) -> bool {
    line.translation
        .as_deref()
        .is_some_and(|trans| trans != line.original)
}

pub(super) fn merge_embedded_bilingual_lines(
    mut lines: Vec<LyricLine>,
    same_ts_extras: Vec<Option<String>>,
    translations: &BTreeMap<u64, String>,
) -> Vec<LyricLine> {
    if lines.is_empty() {
        return lines;
    }
    let matched_external_trans = lines
        .iter()
        .filter(|line| has_distinct_translation(line))
        .count();
    if matched_external_trans * 10 >= lines.len() * 3 {
        return lines;
    }

    let corpus = TransCorpus::new(translations);

    let non_credit_same_ts_count = lines
        .iter()
        .zip(same_ts_extras.iter())
        .filter(|(line, extra)| {
            !has_distinct_translation(line)
                && extra
                    .as_deref()
                    .is_some_and(|text| !is_credit_line(&line.original) && !is_credit_line(text))
        })
        .count();

    let mut same_ts_strong_pairs = 0usize;
    for (line, extra) in lines.iter_mut().zip(same_ts_extras) {
        if has_distinct_translation(line) {
            continue;
        }
        let Some(candidate) = extra else {
            continue;
        };
        let strong = is_bilingual_script_pair(&line.original, &candidate)
            || is_trans_backed_pair(&line.original, &candidate, &corpus);
        let generic_dual = non_credit_same_ts_count >= 2
            && !is_credit_line(&line.original)
            && !is_credit_line(&candidate);
        if strong || generic_dual {
            line.translation = Some(candidate);
            if strong {
                same_ts_strong_pairs += 1;
            }
        }
    }

    let mut strong_pairs = same_ts_strong_pairs;
    let mut idx = 0usize;
    while idx + 1 < lines.len() {
        if !has_distinct_translation(&lines[idx]) && !has_distinct_translation(&lines[idx + 1]) {
            let delta = lines[idx + 1].at_ms.saturating_sub(lines[idx].at_ms);
            let strict_script = delta <= EMBEDDED_TRANSLATION_STRICT_GAP_MS
                && is_bilingual_script_pair(&lines[idx].original, &lines[idx + 1].original);
            let trans_backed = delta <= EMBEDDED_TRANSLATION_TRANS_GAP_MS
                && is_trans_backed_pair(&lines[idx].original, &lines[idx + 1].original, &corpus);
            if strict_script || trans_backed {
                strong_pairs += 1;
                idx += 2;
                continue;
            }
        }
        idx += 1;
    }

    let is_embedded_bilingual_song =
        strong_pairs >= MIN_EMBEDDED_PAIRS_FOR_SONG || (lines.len() <= 6 && strong_pairs >= 2);
    if !is_embedded_bilingual_song {
        return lines;
    }

    let mut merged = Vec::with_capacity(lines.len());
    let mut iter = lines.into_iter().peekable();
    while let Some(mut curr) = iter.next() {
        if !has_distinct_translation(&curr) {
            let should_fold = iter.peek().is_some_and(|next| {
                if has_distinct_translation(next) {
                    return false;
                }
                let delta = next.at_ms.saturating_sub(curr.at_ms);
                (delta <= EMBEDDED_TRANSLATION_RELAXED_GAP_MS
                    && is_bilingual_script_pair(&curr.original, &next.original))
                    || (delta <= EMBEDDED_TRANSLATION_TRANS_GAP_MS
                        && is_trans_backed_pair(&curr.original, &next.original, &corpus))
            });
            if should_fold {
                if let Some(next) = iter.next() {
                    curr.translation = Some(next.original);
                    if curr.romanization.is_none() {
                        curr.romanization = next.romanization;
                    }
                }
            }
        }
        merged.push(curr);
    }
    merged
}

pub(super) fn extract_qrc_xml_content(raw: &str) -> Result<Option<String>, LyricError> {
    let trimmed = raw.trim_start();
    if !(trimmed.starts_with("<?xml")
        || trimmed.starts_with("<QrcInfos")
        || trimmed.starts_with("<Lyric_"))
    {
        return Ok(None);
    }
    let attr_marker = "LyricContent=";
    let Some(marker_pos) = trimmed.find(attr_marker) else {
        return Err(LyricError::UpstreamSchemaChanged);
    };
    let after_eq = &trimmed[marker_pos + attr_marker.len()..];
    let Some(quote) = after_eq.chars().next().filter(|c| *c == '"' || *c == '\'') else {
        return Err(LyricError::UpstreamSchemaChanged);
    };
    let content_start = &after_eq[quote.len_utf8()..];
    // QQ sometimes leaves literal quotes in album tags and sung text. Only
    // the quote followed by the tag boundary or another attribute ends QRC.
    let Some(end_pos) = content_start.match_indices(quote).find_map(|(pos, _)| {
        let rest = &content_start[pos + quote.len_utf8()..];
        let next = rest.trim_start();
        if next.starts_with("/>") || next.starts_with('>') {
            return Some(pos);
        }
        if next.len() == rest.len() {
            return None;
        }
        let after_name = next.trim_start_matches(|ch: char| {
            ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-' | ':' | '.')
        });
        (after_name.len() < next.len()
            && after_name
                .trim_start()
                .strip_prefix('=')
                .is_some_and(|v| v.trim_start().starts_with(['"', '\''])))
        .then_some(pos)
    }) else {
        return Err(LyricError::UpstreamSchemaChanged);
    };
    let decoded = unescape_xml_attr(&content_start[..end_pos])?;
    if decoded.len() > MAX_RAW_LYRIC_BYTES || decoded.contains('\0') {
        return Err(LyricError::UpstreamSchemaChanged);
    }
    Ok(Some(decoded))
}

fn unescape_xml_attr(raw: &str) -> Result<String, LyricError> {
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        let after_amp = &rest[amp + 1..];
        let Some(semi) = after_amp.find(';') else {
            out.push('&');
            rest = after_amp;
            continue;
        };
        let entity = &after_amp[..semi];
        match entity {
            "quot" => out.push('"'),
            "apos" => out.push('\''),
            "lt" => out.push('<'),
            "gt" => out.push('>'),
            "amp" => out.push('&'),
            _ if entity.starts_with("#x") || entity.starts_with("#X") => {
                let code = u32::from_str_radix(&entity[2..], 16)
                    .map_err(|_| LyricError::UpstreamSchemaChanged)?;
                let ch = char::from_u32(code).ok_or(LyricError::UpstreamSchemaChanged)?;
                if ch == '\0' {
                    return Err(LyricError::UpstreamSchemaChanged);
                }
                out.push(ch);
            }
            _ if entity.starts_with('#') => {
                let code = entity[1..]
                    .parse::<u32>()
                    .map_err(|_| LyricError::UpstreamSchemaChanged)?;
                let ch = char::from_u32(code).ok_or(LyricError::UpstreamSchemaChanged)?;
                if ch == '\0' {
                    return Err(LyricError::UpstreamSchemaChanged);
                }
                out.push(ch);
            }
            _ => {
                out.push('&');
                out.push_str(entity);
                out.push(';');
            }
        }
        rest = &after_amp[semi + 1..];
    }
    out.push_str(rest);
    Ok(out)
}

fn has_qrc_line_timestamps(raw: &str) -> bool {
    raw.lines()
        .any(|line| parse_bracket_pair(line.trim_start()).is_some())
}

fn parse_bracket_pair(line: &str) -> Option<(u64, u64, &str)> {
    let after_open = line.strip_prefix('[')?;
    let close = after_open.find(']')?;
    let inside = &after_open[..close];
    let (a_str, b_str) = inside.split_once(',')?;
    if a_str.is_empty()
        || a_str.len() > 10
        || !a_str.bytes().all(|b| b.is_ascii_digit())
        || b_str.is_empty()
        || b_str.len() > 10
        || !b_str.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let start = a_str.parse::<u64>().ok()?;
    let dur = b_str.parse::<u64>().ok()?;
    if start > MAX_BILIBILI_SUBTITLE_MS || dur > MAX_BILIBILI_SUBTITLE_MS {
        return None;
    }
    Some((start, dur, &after_open[close + 1..]))
}

fn match_paren_numbers(input: &str, allow_three: bool) -> Option<(u64, u64, usize)> {
    let after_open = input.strip_prefix('(')?;
    let close = after_open.find(')')?;
    let inside = &after_open[..close];
    let mut parts = inside.split(',');
    let a_str = parts.next()?;
    let b_str = parts.next()?;
    if let Some(c_str) = parts.next() {
        if !allow_three
            || parts.next().is_some()
            || c_str.is_empty()
            || c_str.len() > 10
            || !c_str.bytes().all(|b| b.is_ascii_digit())
        {
            return None;
        }
    }
    if a_str.is_empty()
        || a_str.len() > 10
        || !a_str.bytes().all(|b| b.is_ascii_digit())
        || b_str.is_empty()
        || b_str.len() > 10
        || !b_str.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let start = a_str.parse::<u64>().ok()?;
    let dur = b_str.parse::<u64>().ok()?;
    if start > MAX_BILIBILI_SUBTITLE_MS || dur > MAX_BILIBILI_SUBTITLE_MS {
        return None;
    }
    Some((start, dur, 1 + close + 1))
}

fn finalize_words(mut words: Vec<LyricWord>) -> Option<Vec<LyricWord>> {
    while words.first().is_some_and(|w| w.text.trim().is_empty()) {
        words.remove(0);
    }
    while words.last().is_some_and(|w| w.text.trim().is_empty()) {
        words.pop();
    }
    if let Some(first) = words.first_mut() {
        let trimmed = first.text.trim_start().to_owned();
        first.text = trimmed;
    }
    if let Some(last) = words.last_mut() {
        let trimmed = last.text.trim_end().to_owned();
        last.text = trimmed;
    }
    words.retain(|w| !w.text.is_empty());
    if words.is_empty() || words.len() > MAX_WORDS_PER_LINE {
        None
    } else {
        Some(words)
    }
}

fn parse_qrc_lines(raw: &str) -> Result<BTreeMap<u64, ParsedLine>, LyricError> {
    let offset_ms = parse_offset(raw)?;
    let mut result = BTreeMap::new();
    for raw_line in raw.lines() {
        let line = raw_line.trim_end_matches('\r').trim_start();
        if line.is_empty() {
            continue;
        }
        let Some((line_start, _line_dur, body)) = parse_bracket_pair(line) else {
            continue;
        };
        let mut full_text = String::new();
        let mut words = Vec::new();
        let mut seg_start = 0usize;
        let mut idx = 0usize;
        while idx < body.len() {
            let ch = body[idx..].chars().next().unwrap();
            if ch == '(' {
                if let Some((w_start, w_dur, tag_len)) = match_paren_numbers(&body[idx..], false) {
                    let token = &body[seg_start..idx];
                    if token.contains(['\r', '\n', '\0']) || token.len() > MAX_WORD_BYTES {
                        return Err(LyricError::UpstreamSchemaChanged);
                    }
                    full_text.push_str(token);
                    if !token.is_empty() {
                        words.push(LyricWord {
                            text: token.to_owned(),
                            at_ms: apply_offset(w_start, offset_ms),
                            duration_ms: w_dur,
                        });
                    }
                    idx += tag_len;
                    seg_start = idx;
                    continue;
                }
            }
            idx += ch.len_utf8();
        }
        if seg_start < body.len() {
            let tail = &body[seg_start..];
            if tail.contains(['\r', '\n', '\0']) {
                return Err(LyricError::UpstreamSchemaChanged);
            }
            full_text.push_str(tail);
        }
        let clean = full_text.trim();
        if clean.is_empty() {
            continue;
        }
        if clean.len() > MAX_LINE_BYTES {
            return Err(LyricError::UpstreamSchemaChanged);
        }
        let adjusted_line = apply_offset(line_start, offset_ms);
        result.entry(adjusted_line).or_insert_with(|| ParsedLine {
            original: clean.to_owned(),
            words: finalize_words(words),
            same_ts_extra: None,
        });
        if result.len() > MAX_TIMED_LINES {
            return Err(LyricError::UpstreamSchemaChanged);
        }
    }
    Ok(result)
}

fn parse_yrc(raw: &str) -> Result<BTreeMap<u64, ParsedLine>, LyricError> {
    let offset_ms = parse_offset(raw)?;
    let mut result = BTreeMap::new();
    for raw_line in raw.lines() {
        let line = raw_line.trim_end_matches('\r').trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with('{') {
            if let Ok(val) = serde_json::from_str::<Value>(line) {
                if let (Some(t), Some(arr)) = (
                    val.get("t").and_then(Value::as_u64),
                    val.get("c").and_then(Value::as_array),
                ) {
                    if t <= MAX_BILIBILI_SUBTITLE_MS {
                        let joined: String = arr
                            .iter()
                            .filter_map(|item| item.get("tx").and_then(Value::as_str))
                            .collect();
                        let clean = joined.trim();
                        if !clean.is_empty()
                            && clean.len() <= MAX_LINE_BYTES
                            && !clean.contains(['\r', '\n', '\0'])
                        {
                            result.entry(apply_offset(t, offset_ms)).or_insert_with(|| {
                                ParsedLine {
                                    original: clean.to_owned(),
                                    words: None,
                                    same_ts_extra: None,
                                }
                            });
                        }
                    }
                }
            }
            continue;
        }
        let Some((line_start, _line_dur, body)) = parse_bracket_pair(line) else {
            continue;
        };
        let mut full_text = String::new();
        let mut words = Vec::new();
        let mut idx = 0usize;
        let mut current_timing: Option<(u64, u64)> = None;
        let mut seg_start = 0usize;
        while idx < body.len() {
            let ch = body[idx..].chars().next().unwrap();
            if ch == '(' {
                if let Some((w_start, w_dur, tag_len)) = match_paren_numbers(&body[idx..], true) {
                    let token = &body[seg_start..idx];
                    if token.contains(['\r', '\n', '\0']) || token.len() > MAX_WORD_BYTES {
                        return Err(LyricError::UpstreamSchemaChanged);
                    }
                    full_text.push_str(token);
                    if let Some((prev_start, prev_dur)) = current_timing {
                        if !token.is_empty() {
                            words.push(LyricWord {
                                text: token.to_owned(),
                                at_ms: apply_offset(prev_start, offset_ms),
                                duration_ms: prev_dur,
                            });
                        }
                    }
                    current_timing = Some((w_start, w_dur));
                    idx += tag_len;
                    seg_start = idx;
                    continue;
                }
            }
            idx += ch.len_utf8();
        }
        if seg_start < body.len() {
            let token = &body[seg_start..];
            if token.contains(['\r', '\n', '\0']) || token.len() > MAX_WORD_BYTES {
                return Err(LyricError::UpstreamSchemaChanged);
            }
            full_text.push_str(token);
            if let Some((prev_start, prev_dur)) = current_timing {
                if !token.is_empty() {
                    words.push(LyricWord {
                        text: token.to_owned(),
                        at_ms: apply_offset(prev_start, offset_ms),
                        duration_ms: prev_dur,
                    });
                }
            }
        }
        let clean = full_text.trim();
        if clean.is_empty() {
            continue;
        }
        if clean.len() > MAX_LINE_BYTES {
            return Err(LyricError::UpstreamSchemaChanged);
        }
        let adjusted_line = apply_offset(line_start, offset_ms);
        result.entry(adjusted_line).or_insert_with(|| ParsedLine {
            original: clean.to_owned(),
            words: finalize_words(words),
            same_ts_extra: None,
        });
        if result.len() > MAX_TIMED_LINES {
            return Err(LyricError::UpstreamSchemaChanged);
        }
    }
    Ok(result)
}

fn parse_lrc_primary(raw: &str) -> Result<BTreeMap<u64, ParsedLine>, LyricError> {
    if raw.is_empty() {
        return Ok(BTreeMap::new());
    }
    let offset_ms = parse_offset(raw)?;
    let mut result: BTreeMap<u64, ParsedLine> = BTreeMap::new();
    for raw_line in raw.lines() {
        let line = raw_line.trim_end_matches('\r');
        let (timestamps, text) = parse_line(line)?;
        if timestamps.is_empty() {
            continue;
        }
        let text = text.trim();
        if text.is_empty() || text.len() > MAX_LINE_BYTES || text.contains(['\r', '\n', '\0']) {
            if text.is_empty() {
                continue;
            }
            return Err(LyricError::UpstreamSchemaChanged);
        }
        for timestamp in timestamps {
            let adjusted = apply_offset(timestamp, offset_ms);
            match result.get_mut(&adjusted) {
                None => {
                    result.insert(
                        adjusted,
                        ParsedLine {
                            original: text.to_owned(),
                            words: None,
                            same_ts_extra: None,
                        },
                    );
                }
                Some(existing) => {
                    if existing.same_ts_extra.is_none() && text != existing.original && text != "//"
                    {
                        existing.same_ts_extra = Some(text.to_owned());
                    }
                }
            }
            if result.len() > MAX_TIMED_LINES {
                return Err(LyricError::UpstreamSchemaChanged);
            }
        }
    }
    Ok(result)
}

fn parse_lrc(raw: &str) -> Result<BTreeMap<u64, String>, LyricError> {
    if raw.is_empty() {
        return Ok(BTreeMap::new());
    }
    let offset_ms = parse_offset(raw)?;
    let mut result = BTreeMap::new();
    for raw_line in raw.lines() {
        let line = raw_line.trim_end_matches('\r');
        let (timestamps, text) = parse_line(line)?;
        if timestamps.is_empty() {
            continue;
        }
        let text = text.trim();
        if text.is_empty() || text.len() > MAX_LINE_BYTES || text.contains(['\r', '\n', '\0']) {
            if text.is_empty() {
                continue;
            }
            return Err(LyricError::UpstreamSchemaChanged);
        }
        for timestamp in timestamps {
            let adjusted = apply_offset(timestamp, offset_ms);
            result.entry(adjusted).or_insert_with(|| text.to_owned());
            if result.len() > MAX_TIMED_LINES {
                return Err(LyricError::UpstreamSchemaChanged);
            }
        }
    }
    Ok(result)
}

fn parse_offset(raw: &str) -> Result<i64, LyricError> {
    let mut offset = 0_i64;
    for line in raw.lines() {
        let trimmed = line.trim();
        let Some(value) = trimmed
            .strip_prefix("[offset:")
            .and_then(|value| value.strip_suffix(']'))
        else {
            continue;
        };
        offset = value
            .parse::<i64>()
            .map_err(|_| LyricError::UpstreamSchemaChanged)?;
        if !(-3_600_000..=3_600_000).contains(&offset) {
            return Err(LyricError::UpstreamSchemaChanged);
        }
    }
    Ok(offset)
}

fn parse_line(line: &str) -> Result<(Vec<u64>, &str), LyricError> {
    let mut remaining = line;
    let mut timestamps = Vec::new();
    while let Some(after_open) = remaining.strip_prefix('[') {
        let Some(close) = after_open.find(']') else {
            return Err(LyricError::UpstreamSchemaChanged);
        };
        let tag = &after_open[..close];
        let Some(timestamp) = parse_timestamp(tag)? else {
            break;
        };
        timestamps.push(timestamp);
        remaining = &after_open[close + 1..];
    }
    Ok((timestamps, remaining))
}

fn parse_timestamp(value: &str) -> Result<Option<u64>, LyricError> {
    let Some((minutes, seconds)) = value.split_once(':') else {
        return Ok(None);
    };
    if minutes.is_empty() || !minutes.bytes().all(|byte| byte.is_ascii_digit()) {
        return Ok(None);
    }
    let minutes = minutes
        .parse::<u64>()
        .map_err(|_| LyricError::UpstreamSchemaChanged)?;
    if minutes > 9_999 {
        return Err(LyricError::UpstreamSchemaChanged);
    }
    let (whole_seconds, fraction) = seconds.split_once('.').unwrap_or((seconds, ""));
    if whole_seconds.is_empty()
        || whole_seconds.len() > 2
        || !whole_seconds.bytes().all(|byte| byte.is_ascii_digit())
        || fraction.len() > 3
        || !fraction.bytes().all(|byte| byte.is_ascii_digit())
    {
        return Err(LyricError::UpstreamSchemaChanged);
    }
    let whole_seconds = whole_seconds
        .parse::<u64>()
        .map_err(|_| LyricError::UpstreamSchemaChanged)?;
    if whole_seconds >= 60 {
        return Err(LyricError::UpstreamSchemaChanged);
    }
    let fraction_ms = match fraction.len() {
        0 => 0,
        1 => fraction.parse::<u64>().unwrap_or_default() * 100,
        2 => fraction.parse::<u64>().unwrap_or_default() * 10,
        3 => fraction.parse::<u64>().unwrap_or_default(),
        _ => unreachable!(),
    };
    let timestamp = minutes
        .checked_mul(60_000)
        .and_then(|value| value.checked_add(whole_seconds * 1_000))
        .and_then(|value| value.checked_add(fraction_ms))
        .ok_or(LyricError::UpstreamSchemaChanged)?;
    Ok(Some(timestamp))
}

fn apply_offset(timestamp: u64, offset_ms: i64) -> u64 {
    if offset_ms >= 0 {
        timestamp.saturating_add(offset_ms as u64)
    } else {
        timestamp.saturating_sub(offset_ms.unsigned_abs())
    }
}
