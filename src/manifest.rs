use std::cell::{OnceCell, RefCell};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::rc::Rc;

use regex::Regex;
use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::model::{AgentKind, BaseState};
use crate::tmux::Tmux;

#[derive(Debug, Error)]
pub enum ManifestError {
    #[error("invalid manifest TOML: {0}")]
    Parse(#[from] toml::de::Error),
    #[error("invalid rule {rule}: {message}")]
    Rule { rule: String, message: String },
    #[error("manifest version must be 1")]
    Version,
    #[error("invalid or unsupported min_engine_version {0}")]
    EngineVersion(String),
    #[error("cannot read manifest {path}: {source}")]
    Read {
        path: String,
        source: std::io::Error,
    },
    #[error(
        "unknown manifest filename {0}; expected codex.toml, claude.toml, trae.toml, opencode.toml, pi.toml, antigravity.toml, or dsh.toml"
    )]
    UnknownAgent(String),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Manifest {
    pub version: u32,
    pub min_engine_version: Option<String>,
    #[serde(default)]
    pub aliases: Vec<String>,
    #[serde(default)]
    pub rules: Vec<Rule>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Rule {
    pub id: String,
    #[serde(default)]
    pub priority: i32,
    pub state: Option<BaseState>,
    pub reason_category: Option<String>,
    #[serde(default)]
    pub region: Region,
    #[serde(default)]
    pub visible: Visibility,
    #[serde(default)]
    pub skip_state_update: bool,
    pub matcher: Matcher,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Region {
    #[default]
    WholeRecent,
    TopLines,
    BottomLines,
    BottomNonEmptyLines,
    PromptBox,
    AfterLastPrompt,
    AfterLastRule,
    PaneTitle,
    CodexStatus,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Visibility {
    #[default]
    Always,
    Idle,
    Blocker,
    Working,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub enum Matcher {
    Contains {
        value: String,
    },
    Regex {
        value: String,
    },
    LineRegex {
        value: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        exclude: Option<String>,
    },
    All {
        items: Vec<Matcher>,
    },
    Any {
        items: Vec<Matcher>,
    },
    Not {
        item: Box<Matcher>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Classification {
    pub background_tasks: u64,
    pub state: BaseState,
    pub reason_category: Option<String>,
    pub rule_id: Option<String>,
    pub evidence: Option<Vec<u8>>,
    pub skip_state_update: bool,
    pub strong_visible_signal: bool,
}

#[derive(Debug, Clone)]
pub struct ManifestSet {
    manifests: HashMap<AgentKind, Manifest>,
}

impl Manifest {
    pub fn parse(input: &str) -> Result<Self, ManifestError> {
        let mut manifest: Self = toml::from_str(input)?;
        manifest
            .rules
            .sort_by_key(|rule| std::cmp::Reverse(rule.priority));
        manifest.validate()?;
        Ok(manifest)
    }

    pub fn validate(&self) -> Result<(), ManifestError> {
        if self.version != 1 {
            return Err(ManifestError::Version);
        }
        if let Some(minimum) = &self.min_engine_version {
            let minimum = semver::Version::parse(minimum)
                .map_err(|_| ManifestError::EngineVersion(minimum.clone()))?;
            let engine = semver::Version::parse(crate::ENGINE_VERSION)
                .map_err(|_| ManifestError::EngineVersion(crate::ENGINE_VERSION.into()))?;
            if minimum > engine {
                return Err(ManifestError::EngineVersion(minimum.to_string()));
            }
        }
        for alias in &self.aliases {
            if alias.is_empty()
                || alias.len() > 128
                || !alias
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
            {
                return Err(ManifestError::Rule {
                    rule: "aliases".into(),
                    message: format!("invalid alias {alias:?}"),
                });
            }
        }
        let mut rule_ids = HashSet::new();
        for rule in &self.rules {
            if !valid_identifier(&rule.id, 128) {
                return Err(ManifestError::Rule {
                    rule: rule.id.clone(),
                    message: "id must be a 1..=128 character identifier".into(),
                });
            }
            if !rule_ids.insert(&rule.id) {
                return Err(ManifestError::Rule {
                    rule: rule.id.clone(),
                    message: "duplicate rule id".into(),
                });
            }
            if rule
                .reason_category
                .as_ref()
                .is_some_and(|reason| !valid_identifier(reason, 64))
            {
                return Err(ManifestError::Rule {
                    rule: rule.id.clone(),
                    message: "reason_category must be a 1..=64 character identifier".into(),
                });
            }
            validate_matcher(&rule.id, &rule.matcher)?;
        }
        Ok(())
    }

    pub fn classify(&self, content: &str, title: &str) -> Classification {
        let status = OnceCell::new();
        for rule in &self.rules {
            let region = extract_region(content, title, &rule.region, &status);
            if matcher_matches(&rule.matcher, region)
                && (rule.id != "agy-idle-background" || valid_agy_background(region))
            {
                return Classification {
                    background_tasks: background_tasks(&rule.id, region),
                    state: rule.state.unwrap_or(match rule.visible {
                        Visibility::Idle => BaseState::Idle,
                        Visibility::Blocker => BaseState::Blocked,
                        Visibility::Working => BaseState::Working,
                        Visibility::Always => BaseState::Unknown,
                    }),
                    reason_category: rule.reason_category.clone(),
                    rule_id: Some(rule.id.clone()),
                    evidence: Some(region.as_bytes().to_vec()),
                    skip_state_update: rule.skip_state_update,
                    strong_visible_signal: matches!(
                        (&rule.visible, state_for_rule(rule)),
                        (Visibility::Idle, BaseState::Idle)
                            | (Visibility::Blocker, BaseState::Blocked)
                            | (Visibility::Working, BaseState::Working)
                    ),
                };
            }
        }
        Classification {
            background_tasks: 0,
            state: BaseState::Unknown,
            reason_category: None,
            rule_id: None,
            evidence: None,
            skip_state_update: false,
            strong_visible_signal: false,
        }
    }
}

fn state_for_rule(rule: &Rule) -> BaseState {
    rule.state.unwrap_or(match rule.visible {
        Visibility::Idle => BaseState::Idle,
        Visibility::Blocker => BaseState::Blocked,
        Visibility::Working => BaseState::Working,
        Visibility::Always => BaseState::Unknown,
    })
}

impl ManifestSet {
    pub fn load(overrides_dir: &Path) -> Result<Self, ManifestError> {
        let mut manifests = HashMap::from([
            (
                AgentKind::Codex,
                Manifest::parse(include_str!("../manifests/codex.toml"))?,
            ),
            (
                AgentKind::Claude,
                Manifest::parse(include_str!("../manifests/claude.toml"))?,
            ),
            (
                AgentKind::Trae,
                Manifest::parse(include_str!("../manifests/trae.toml"))?,
            ),
            (
                AgentKind::Opencode,
                Manifest::parse(include_str!("../manifests/opencode.toml"))?,
            ),
            (
                AgentKind::Pi,
                Manifest::parse(include_str!("../manifests/pi.toml"))?,
            ),
            (
                AgentKind::Antigravity,
                Manifest::parse(include_str!("../manifests/antigravity.toml"))?,
            ),
            (
                AgentKind::Dsh,
                Manifest::parse(include_str!("../manifests/dsh.toml"))?,
            ),
        ]);
        let entries = match fs::read_dir(overrides_dir) {
            Ok(entries) => Some(entries),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(source) => {
                return Err(ManifestError::Read {
                    path: overrides_dir.display().to_string(),
                    source,
                });
            }
        };
        for entry in entries.into_iter().flatten() {
            let entry = entry.map_err(|source| ManifestError::Read {
                path: overrides_dir.display().to_string(),
                source,
            })?;
            let path = entry.path();
            if path.extension().and_then(|value| value.to_str()) != Some("toml") {
                continue;
            }
            let stem = path
                .file_stem()
                .and_then(|value| value.to_str())
                .unwrap_or("");
            if stem == "gemini" {
                continue;
            }
            let kind = kind_for_stem(stem)
                .ok_or_else(|| ManifestError::UnknownAgent(path.display().to_string()))?;
            let input = fs::read_to_string(&path).map_err(|source| ManifestError::Read {
                path: path.display().to_string(),
                source,
            })?;
            manifests.insert(kind, Manifest::parse(&input)?);
        }
        let acp = Manifest::parse(include_str!("../manifests/acp.toml"))?;
        for kind in [AgentKind::Antigravity, AgentKind::Dsh] {
            let manifest = manifests.get_mut(&kind).expect("ACP provider manifest");
            manifest.rules.extend(acp.rules.iter().cloned());
            manifest
                .rules
                .sort_by_key(|rule| std::cmp::Reverse(rule.priority));
            manifest.validate()?;
        }
        let mut aliases = HashMap::new();
        for (kind, manifest) in &manifests {
            for alias in &manifest.aliases {
                if aliases
                    .insert(alias.to_ascii_lowercase(), *kind)
                    .is_some_and(|previous| previous != *kind)
                {
                    return Err(ManifestError::Rule {
                        rule: "aliases".into(),
                        message: format!("alias {alias:?} belongs to more than one Agent"),
                    });
                }
            }
        }
        Ok(Self { manifests })
    }

    pub fn get(&self, kind: AgentKind) -> &Manifest {
        self.manifests
            .get(&kind)
            .expect("all supported manifests are built in")
    }

    pub(crate) fn classify_pane(
        &self,
        tmux: &Tmux,
        kind: AgentKind,
        pane: &str,
        content: &str,
        title: &str,
    ) -> Classification {
        self.classify_sample(kind, content, title, || {
            tmux.capture_visible(pane, 16_384).ok()
        })
    }

    pub(crate) fn classify_sample(
        &self,
        kind: AgentKind,
        content: &str,
        title: &str,
        viewport: impl FnOnce() -> Option<String>,
    ) -> Classification {
        let manifest = self.get(kind);
        let sampled = manifest.classify(content, title);
        // The startup hook pickers and Antigravity's composer can sit above
        // the bottom sample in tall panes. Read the visible viewport only.
        let sampled_sign_in = kind == AgentKind::Trae && sampled.is_trae_sign_in();
        let check_viewport = match kind {
            AgentKind::Codex => content.trim().is_empty(),
            AgentKind::Trae => {
                sampled_sign_in
                    || content.trim().is_empty()
                    || matches!(
                        sampled.rule_id.as_deref(),
                        None | Some("trae-title-idle" | "trae-empty-screen-idle")
                    )
            }
            AgentKind::Antigravity => sampled.rule_id.is_none(),
            _ => false,
        };
        if check_viewport && let Some(visible) = viewport() {
            let screen = manifest.classify(&visible, title);
            // A previous picker can remain in the scrollback after the live
            // screen clears. Only a visible picker can block sign-in.
            if sampled_sign_in
                || screen.is_hook_review()
                || (kind == AgentKind::Trae && screen.is_trae_sign_in())
                || (kind == AgentKind::Antigravity && screen.state != BaseState::Unknown)
            {
                return screen;
            }
        }
        if sampled_sign_in {
            return manifest.classify("", title);
        }
        sampled
    }

    pub fn aliases(&self) -> HashMap<String, AgentKind> {
        self.manifests
            .iter()
            .flat_map(|(kind, manifest)| {
                manifest
                    .aliases
                    .iter()
                    .map(move |alias| (alias.to_ascii_lowercase(), *kind))
            })
            .collect()
    }
}

impl Classification {
    fn is_trae_sign_in(&self) -> bool {
        self.rule_id.as_deref() == Some("trae-authentication")
    }

    pub(crate) fn is_hook_review(&self) -> bool {
        self.state == BaseState::Blocked
            && self.strong_visible_signal
            && !self.skip_state_update
            && self.reason_category.as_deref() == Some("hook_review")
    }
}

fn valid_identifier(value: &str, max: usize) -> bool {
    !value.is_empty()
        && value.len() <= max
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
}

fn validate_matcher(rule: &str, matcher: &Matcher) -> Result<(), ManifestError> {
    match matcher {
        Matcher::Contains { value } if value.is_empty() => Err(ManifestError::Rule {
            rule: rule.into(),
            message: "contains value cannot be empty".into(),
        }),
        Matcher::Regex { value } => validate_regex(rule, value),
        Matcher::LineRegex { value, exclude } => {
            validate_regex(rule, value)?;
            exclude
                .as_deref()
                .map_or(Ok(()), |value| validate_regex(rule, value))
        }
        Matcher::All { items } | Matcher::Any { items } if items.is_empty() => {
            Err(ManifestError::Rule {
                rule: rule.into(),
                message: "matcher list cannot be empty".into(),
            })
        }
        Matcher::All { items } | Matcher::Any { items } => items
            .iter()
            .try_for_each(|item| validate_matcher(rule, item)),
        Matcher::Not { item } => validate_matcher(rule, item),
        Matcher::Contains { .. } => Ok(()),
    }
}

fn validate_regex(rule: &str, value: &str) -> Result<(), ManifestError> {
    Regex::new(value)
        .map(|_| ())
        .map_err(|error| ManifestError::Rule {
            rule: rule.into(),
            message: error.to_string(),
        })
}

// Accept counts only after the adapter matched a native idle status region.
fn background_tasks(rule: &str, content: &str) -> u64 {
    let suffixes: &[&str] = match rule {
        "agy-idle-background" => &[" task(s) · /tasks"],
        "codex-idle-with-background-terminal" => &[
            " background terminal running",
            " background terminals running",
        ],
        _ => return 0,
    };
    content
        .lines()
        .rev()
        .find_map(|line| {
            suffixes.iter().find_map(|suffix| {
                let prefix = line.trim().split(" · /ps").next()?.strip_suffix(suffix)?;
                prefix.split_whitespace().next_back()?.parse().ok()
            })
        })
        .unwrap_or_default()
}

fn valid_agy_background(content: &str) -> bool {
    let lines: Vec<_> = content.lines().collect();
    let Some((index, count)) = lines.iter().enumerate().rev().find_map(|(index, line)| {
        let count = line
            .trim_end()
            .strip_suffix(" task(s) · /tasks")?
            .rsplit_once(" · ")?
            .1
            .parse::<usize>()
            .ok()?;
        line.starts_with("? for shortcuts")
            .then_some((index, count))
    }) else {
        return false;
    };
    if index < 2 || !lines[index - 1].trim().chars().all(|c| c == '─') {
        return false;
    }
    let visible = lines[..index - 1]
        .iter()
        .rev()
        .take_while(|line| line.starts_with("  ● [") && line.trim_end().ends_with(" running"))
        .count();
    visible > 0 && count >= visible
}

// The daemon classifies many panes on one long-lived scanner thread. Key by
// the actual pattern so manifest reloads cannot reuse a rule's old matcher.
// Bound retained patterns across reloads and avoid a lock across IPC threads.
fn compiled_regex(value: &str) -> Option<Rc<Regex>> {
    thread_local! {
        static PATTERNS: RefCell<HashMap<String, Rc<Regex>>> = RefCell::new(HashMap::new());
    }
    PATTERNS.with_borrow_mut(|patterns| {
        if let Some(regex) = patterns.get(value) {
            return Some(Rc::clone(regex));
        }
        let regex = Rc::new(Regex::new(value).ok()?);
        if patterns.len() >= 256 {
            patterns.clear();
        }
        patterns.insert(value.to_owned(), Rc::clone(&regex));
        Some(regex)
    })
}

fn matcher_matches(matcher: &Matcher, input: &str) -> bool {
    match matcher {
        Matcher::Contains { value } => input.contains(value),
        Matcher::Regex { value } => {
            compiled_regex(value).is_some_and(|regex| regex.is_match(input))
        }
        Matcher::LineRegex { value, exclude } => {
            let exclude = exclude.as_deref().and_then(compiled_regex);
            compiled_regex(value).is_some_and(|regex| {
                input.lines().any(|line| {
                    regex.is_match(line)
                        && exclude
                            .as_ref()
                            .is_none_or(|pattern| !pattern.is_match(line))
                })
            })
        }
        Matcher::All { items } => items.iter().all(|item| matcher_matches(item, input)),
        Matcher::Any { items } => items.iter().any(|item| matcher_matches(item, input)),
        Matcher::Not { item } => !matcher_matches(item, input),
    }
}

fn extract_region<'a>(
    content: &'a str,
    title: &'a str,
    region: &Region,
    status: &'a OnceCell<String>,
) -> &'a str {
    match region {
        Region::CodexStatus => status.get_or_init(|| codex_status_content(content)),
        Region::PaneTitle => title,
        Region::WholeRecent => content,
        Region::TopLines => lines_range(content, 0, 30),
        Region::BottomLines => tail_lines(content, 30, false),
        Region::BottomNonEmptyLines => tail_lines(content, 30, true),
        Region::PromptBox => prompt_box(content),
        Region::AfterLastPrompt => after_last_prompt(content),
        Region::AfterLastRule => after_last_horizontal_rule(content),
    }
}

// Keep only the current footer/status area. The composer is a boundary, not
// evidence: draft text and its animated Braille background must never match
// approval, progress, or resource-limit rules.
fn codex_status_content(content: &str) -> String {
    let mut offset = 0;
    let mut composer = None;
    for line in content.split_inclusive('\n') {
        if line.trim_start().starts_with(['›', '❯']) {
            composer = Some(offset);
        }
        offset += line.len();
    }
    let mut status = content;
    let mut has_composer = false;
    if let Some(start) = composer {
        let suffix = &content[start..];
        let after_prompt = suffix.split_once('\n').map_or("", |(_, tail)| tail);
        let has_footer = after_prompt.lines().any(|line| {
            let line = line.trim_start();
            line.to_ascii_lowercase().starts_with("gpt-") || line.contains("context left")
        });
        let only_animation = after_prompt
            .chars()
            .all(|c| c.is_whitespace() || ('\u{2800}'..='\u{28ff}').contains(&c));
        // An earlier submitted prompt followed by assistant output is history,
        // not the live composer (e.g. when a permission overlay replaces it).
        let has_transcript_divider =
            after_last_horizontal_rule(after_prompt).len() != after_prompt.len();
        if !has_transcript_divider && (has_footer || only_animation) {
            status = &content[..start];
            has_composer = true;
        }
    }
    // Ignore completed transcript above the latest divider or live status.
    status = after_last_horizontal_rule(status);
    let mut start = 0;
    let mut offset = 0;
    for line in status.split_inclusive('\n') {
        let trimmed = line.trim_start();
        if trimmed.starts_with(['•', '●']) && trimmed.contains("esc to interrupt") {
            start = offset;
        } else if trimmed.starts_with("Worked for ")
            || (trimmed.starts_with('─') && trimmed.contains("Worked for "))
        {
            start = offset + line.len();
        }
        offset += line.len();
    }
    let mut result = tail_lines(&status[start..], 30, false).to_owned();
    if has_composer {
        result.push_str("\n›\n");
    }
    result
}

fn lines_range(value: &str, start: usize, count: usize) -> &str {
    let mut offset = 0;
    let mut begin = value.len();
    let mut end = value.len();
    for (index, line) in value.split_inclusive('\n').enumerate() {
        if index == start {
            begin = offset;
        }
        offset += line.len();
        if index + 1 == start + count {
            end = offset;
            break;
        }
    }
    if begin == value.len() && start == 0 {
        begin = 0;
    }
    &value[begin..end]
}

fn tail_lines(value: &str, count: usize, non_empty: bool) -> &str {
    let mut starts = Vec::new();
    let mut offset = 0;
    for line in value.split_inclusive('\n') {
        if !non_empty || !line.trim().is_empty() {
            starts.push(offset);
        }
        offset += line.len();
    }
    let start = starts
        .get(starts.len().saturating_sub(count))
        .copied()
        .unwrap_or(0);
    &value[start..]
}

fn prompt_box(value: &str) -> &str {
    let lines: Vec<_> = value.lines().collect();
    let start = lines
        .iter()
        .rposition(|line| {
            let line = line.trim_start();
            line.starts_with('╭') || line.starts_with('┌')
        })
        .unwrap_or_else(|| lines.len().saturating_sub(12));
    nth_line_offset(value, start)
}

fn after_last_prompt(value: &str) -> &str {
    let lines: Vec<_> = value.lines().collect();
    let start = lines
        .iter()
        .rposition(|line| {
            let line = line.trim_start();
            line.starts_with('❯') || line.starts_with('›') || line.starts_with("> ")
        })
        .unwrap_or(0);
    nth_line_offset(value, start)
}

fn after_last_horizontal_rule(value: &str) -> &str {
    let mut offset = 0;
    let mut start = 0;
    for line in value.split_inclusive('\n') {
        offset += line.len();
        let trimmed = line.trim();
        let total = trimmed.chars().count();
        let rule_glyphs = trimmed
            .chars()
            .filter(|character| {
                matches!(
                    character,
                    '-' | '_' | '─' | '━' | '═' | '—' | '┄' | '┅' | '┈' | '┉'
                )
            })
            .count();
        if total >= 3 && rule_glyphs * 5 >= total * 4 {
            start = offset;
        }
    }
    &value[start..]
}

fn nth_line_offset(value: &str, line_index: usize) -> &str {
    let offset = value
        .split_inclusive('\n')
        .take(line_index)
        .map(str::len)
        .sum();
    &value[offset..]
}

fn kind_for_stem(stem: &str) -> Option<AgentKind> {
    match stem {
        "codex" => Some(AgentKind::Codex),
        "claude" => Some(AgentKind::Claude),
        "trae" => Some(AgentKind::Trae),
        "opencode" => Some(AgentKind::Opencode),
        "pi" => Some(AgentKind::Pi),
        "antigravity" => Some(AgentKind::Antigravity),
        "dsh" => Some(AgentKind::Dsh),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_lookaround_from_rust_regex_subset() {
        let input = r#"version = 1
[[rules]]
id = "unsafe"
state = "blocked"
matcher = { regex = { value = "(?=approval)" } }"#;
        assert!(Manifest::parse(input).is_err());
    }

    #[test]
    fn higher_priority_rule_wins() {
        let input = r#"version = 1
[[rules]]
id = "idle"
priority = 10
state = "idle"
matcher = { contains = { value = "ready" } }
[[rules]]
id = "blocked"
priority = 100
state = "blocked"
reason_category = "approval"
matcher = { contains = { value = "approval ready" } }"#;
        let result = Manifest::parse(input)
            .unwrap()
            .classify("approval ready", "");
        assert_eq!(result.state, BaseState::Blocked);
        assert_eq!(result.rule_id.as_deref(), Some("blocked"));
    }

    #[test]
    fn builtin_manifests_parse() {
        let set = ManifestSet::load(Path::new("/does/not/exist")).unwrap();
        assert_eq!(set.get(AgentKind::Codex).version, 1);
        assert_eq!(set.aliases().get("codex-cli"), Some(&AgentKind::Codex));
        assert_eq!(set.aliases().get("traex"), Some(&AgentKind::Trae));
    }

    #[test]
    fn antigravity_and_harness_report_live_status_and_actionable_account_errors() {
        let manifests = ManifestSet::load(Path::new("/does/not/exist")).unwrap();
        let agy = manifests.get(AgentKind::Antigravity);
        let ready = "────────────────\n>\n────────────────\n? for shortcuts    Gemini 4 · high\n";
        assert_eq!(agy.classify(ready, "").state, BaseState::Idle);
        let rejected =
            format!("  ⎿ Eligibility check failed: Your current account is not eligible\n{ready}");
        let state = agy.classify(&rejected, "");
        assert_eq!(state.state, BaseState::Blocked);
        assert_eq!(state.reason_category.as_deref(), Some("account_ineligible"));
        let dsh = manifests.get(AgentKind::Dsh);
        assert_eq!(dsh.classify("DeepSeek > \n\n", "").state, BaseState::Idle);
        let state = dsh.classify(
            "DeepSeek Harness: no API key for provider\n\nDeepSeek > \n",
            "",
        );
        assert_eq!(state.state, BaseState::Blocked);
        assert_eq!(state.reason_category.as_deref(), Some("authentication"));
        for (kind, name) in [
            (AgentKind::Antigravity, "antigravity"),
            (AgentKind::Dsh, "dsh"),
        ] {
            let manifest = manifests.get(kind);
            let title = |state| format!("Workbench {name} {state}");
            assert_eq!(
                manifest.classify("", &title("Working")).state,
                BaseState::Working
            );
            assert_eq!(manifest.classify("", &title("Idle")).state, BaseState::Idle);
            assert_eq!(
                manifest.classify("", &title("Blocked approval")).state,
                BaseState::Blocked
            );
            let unavailable = manifest.classify("", &title("Blocked acp_unavailable"));
            assert_eq!(unavailable.state, BaseState::Blocked);
            assert_eq!(
                unavailable.reason_category.as_deref(),
                Some("acp_unavailable")
            );
        }
    }

    #[test]
    fn antigravity_reads_the_cancel_hint_under_the_live_composer() {
        let manifests = ManifestSet::load(Path::new("/does/not/exist")).unwrap();
        let agy = manifests.get(AgentKind::Antigravity);
        let composer = "────────────────\n> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)\n────────────────";
        let generating = format!(
            "⣷  Generating...\n{composer}\nesc to cancel     auto · Gemini 4 Neon · high\n\n"
        );
        let state = agy.classify(&generating, "");
        assert_eq!(state.state, BaseState::Working);
        assert_eq!(state.rule_id.as_deref(), Some("agy-working-footer"));
        assert_eq!(
            agy.classify("⣷  Generating...  Esc to interrupt\n", "")
                .rule_id
                .as_deref(),
            Some("agy-working")
        );
        let finished = format!(
            "{generating}\n  esc to cancel is an AGY shortcut.\n{composer}\n? for shortcuts     auto · Gemini 4 Neon · high\n"
        );
        assert_eq!(agy.classify(&finished, "").state, BaseState::Idle);
        assert_eq!(
            agy.classify("esc to cancel\n", "").state,
            BaseState::Unknown
        );
        let rejected = format!("Eligibility check failed: not eligible\n{generating}");
        assert_eq!(agy.classify(&rejected, "").state, BaseState::Blocked);
    }

    #[test]
    fn pi_status_comes_from_the_visible_editor_and_footer() {
        let manifest = ManifestSet::load(Path::new("/does/not/exist")).unwrap();
        let pi = manifest.get(AgentKind::Pi);
        let editor = "────────────────────\n\n────────────────────\n/data00/projects/workbench\n↑7.5k 0.0%/200k (auto)      DeepSeek-V4.1-Flash\n";
        let previous_output = "── ⠋ Working ───\nEarlier answer about the spinner.\n\n";
        for screen in [
            format!("{previous_output}{editor}"),
            editor.replace("/data00/projects/workbench", "~/project"),
            editor.replace("↑7.5k 0.0%/200k", "?/200k") + "Extension status\n\n",
            editor.replacen("\n\n", "\nunfinished draft\n", 1),
        ] {
            assert_eq!(pi.classify(&screen, "").state, BaseState::Idle, "{screen}");
        }
        for screen in [
            editor.replacen("────────────────────", "── ⠋ Working ───────", 1),
            format!(" ⠋ Retrying (1/3) in 2s... (esc to cancel)\n\n{editor}"),
        ] {
            assert_eq!(
                pi.classify(&screen, "").state,
                BaseState::Working,
                "{screen}"
            );
        }
        for screen in [
            editor
                .replace("\n\n", "\nSelect a model\n▸ Current model\n")
                .replace("────────────────────", "╭────────────────────╮"),
            editor.replace("0.0%/200k (auto)", "no status available"),
            format!("{editor}Select a model\n▸ Current model\n"),
        ] {
            assert_eq!(
                pi.classify(&screen, "").state,
                BaseState::Unknown,
                "{screen}"
            );
        }
    }

    #[test]
    fn codex_startup_hook_review_is_a_visible_blocker() {
        let set = ManifestSet::load(Path::new("/does/not/exist")).unwrap();
        let codex = set.get(AgentKind::Codex);
        let picker = "  Hooks need review\n  1 hook is new or changed.\n  Hooks can run outside the sandbox after you trust them.\n\n  1. Review hooks\n  2. Trust all and continue\n› 3. Continue without trusting (hooks won't run)\n  enter confirm · esc skip\n";
        let blocked = codex.classify(picker, "codex");
        assert_eq!(blocked.state, BaseState::Blocked);
        assert_eq!(blocked.reason_category.as_deref(), Some("hook_review"));
        assert_eq!(blocked.rule_id.as_deref(), Some("codex-hook-review"));
        assert!(blocked.strong_visible_signal);
        assert_eq!(
            codex
                .classify(
                    "warning: Hooks need review\n› Ask Codex to do anything\n gpt-5.5",
                    "codex"
                )
                .state,
            BaseState::Idle
        );
        assert_eq!(
            codex
                .classify(
                    &format!("{picker}\n› Ask Codex to do anything\n gpt-5.5"),
                    "codex"
                )
                .state,
            BaseState::Idle
        );
    }

    #[test]
    fn traex_sign_in_requires_the_active_native_picker() {
        let set = ManifestSet::load(Path::new("/does/not/exist")).unwrap();
        let trae = set.get(AgentKind::Trae);
        let picker = include_str!("../web/test/fixtures/trae-sign-in.txt");
        let wrapped = picker
            .replace("TRAE CLI", "TRAE\n  CLI")
            .replace("ByteDance Employee", "ByteDance\n     Employee")
            .replace(
                "Codebase Git or ByteDance",
                "Codebase Git\n     or ByteDance",
            )
            .replace("a custom domain,", "a custom\n     domain,")
            .replace("Enter to continue", "Enter to\n  continue");
        let resuming = format!("Earlier terminal output\n\n{picker}");
        for display in [picker, &wrapped, &resuming] {
            let observed = trae.classify(display, "⠴ prior working title");
            assert_eq!(observed.state, BaseState::Blocked);
            assert_eq!(observed.reason_category.as_deref(), Some("authentication"));
            assert!(observed.is_trae_sign_in());
            assert!(observed.strong_visible_signal);
        }
        let editor = "────────────────────\n❯ Draft about TRAE login\nDeepSeek-V4-Pro low · /work";
        for display in [
            format!("{picker}\n{editor}"),
            format!("{picker}\nWorking on the next turn"),
            "An earlier message mentioned Sign in to use TRAE CLI.\n".to_owned(),
            picker.replace("Press Enter to continue", ""),
        ] {
            assert!(!trae.classify(&display, "fixture").is_trae_sign_in());
        }
    }

    #[test]
    fn traex_startup_hook_review_is_a_visible_blocker() {
        let set = ManifestSet::load(Path::new("/does/not/exist")).unwrap();
        let trae = set.get(AgentKind::Trae);
        let picker = "  Hooks need review\n  1 hook is new or changed.\n  Hooks can run outside the sandbox after you trust them.\n\n❯ 1. Review hooks\n  2. Trust all and continue\n  3. Continue without trusting (hooks won't run)\n\n  enter confirm  |  esc go back\n\n";
        let details = "  PreToolUse hooks\n  1 hook needs review before it can run.\n❯ [!] Hook 1 · new\n  Event     PreToolUse\n  t trust  |  esc go back\n\n";
        for dialog in [picker, details] {
            let classification = trae.classify(dialog, "project");
            assert!(classification.is_hook_review());
            assert_eq!(classification.rule_id.as_deref(), Some("trae-hook-review"));
            assert_eq!(
                trae.classify(
                    &format!("{dialog}──────────────────\n❯ Summarize recent commits\n  DeepSeek-V4-Pro low · /work"),
                    "project"
                ).state,
                BaseState::Idle
            );
        }
    }

    #[test]
    fn traex_prompt_with_placeholder_is_idle() {
        let set = ManifestSet::load(Path::new("/does/not/exist")).unwrap();
        let content =
            "Worked for 10m 34s\n❯ Summarize recent commits\nGPT-5.6-Sol medium · Context 83% left";
        let result = set.get(AgentKind::Trae).classify(content, "wangyuanlv");
        assert_eq!(result.state, BaseState::Idle);
        assert_eq!(result.rule_id.as_deref(), Some("trae-idle"));

        let empty = set.get(AgentKind::Trae).classify("\n\n", "wangyuanlv");
        assert_eq!(empty.state, BaseState::Idle);
        assert_eq!(empty.rule_id.as_deref(), Some("trae-empty-screen-idle"));
    }

    #[test]
    fn traex_osc_title_tracks_working_spinner() {
        let set = ManifestSet::load(Path::new("/does/not/exist")).unwrap();
        let trae = set.get(AgentKind::Trae);
        let working = trae.classify("", "⠴ word-formula");
        assert_eq!(working.state, BaseState::Working);
        assert_eq!(working.rule_id.as_deref(), Some("trae-title-working"));
        assert!(working.strong_visible_signal);

        let idle = trae.classify("shell output", "word-formula");
        assert_eq!(idle.state, BaseState::Idle);
        assert_eq!(idle.rule_id.as_deref(), Some("trae-title-idle"));
        assert!(!idle.strong_visible_signal);
    }

    #[test]
    fn traex_question_overrides_interrupt_hint_and_spinner() {
        let set = ManifestSet::load(Path::new("/does/not/exist")).unwrap();
        let trae = set.get(AgentKind::Trae);
        let question = "◆ Finished inspecting profiles\n──────────────────\n\
            Question 1/1 (1 unanswered)\nWhich profile should be used?\n\
            ❯ 1. Sync profile\n  2. Keep existing profile\n\
            tab to add notes | enter to submit answer | esc to interrupt\n";
        for title in [
            "[ ! ] Action Required | deployment | project",
            "[ . ] Action Required | deployment | project",
            "⠴ deployment",
            "deployment",
            "",
        ] {
            let result = trae.classify(question, title);
            assert_eq!(result.state, BaseState::Blocked, "{title}");
            assert_eq!(result.reason_category.as_deref(), Some("input"));
            assert_eq!(result.rule_id.as_deref(), Some("trae-question"));
            assert!(result.strong_visible_signal);
        }
        let working = trae.classify(
            &format!("{question}\n──────────────────\n◆ Working (esc to interrupt)"),
            "deployment",
        );
        assert_eq!(working.state, BaseState::Working);
        let idle = trae.classify(
            &format!("{question}\n──────────────────\n❯ Summarize recent commits"),
            "deployment",
        );
        assert_eq!(idle.state, BaseState::Idle);
        assert_eq!(
            trae.classify("◆ Working (esc to interrupt)", "deployment")
                .state,
            BaseState::Working
        );
    }

    #[test]
    fn traex_action_required_distinguishes_automatic_review_from_human_input() {
        let set = ManifestSet::load(Path::new("/does/not/exist")).unwrap();
        let trae = set.get(AgentKind::Trae);
        let title = "[ ! ] Action Required | deployment | project";
        for status in [
            "• Automatically reviewing the approval (3s)",
            "Automatically reviewing approval…",
            "◆ Reviewing approval request (3s • esc to interrupt)",
        ] {
            let result = trae.classify(status, title);
            assert_eq!(result.state, BaseState::Working, "{status}");
            assert_eq!(
                result.rule_id.as_deref(),
                Some("trae-automatic-approval-review")
            );
        }
        for content in [
            "",
            "Would you like to run the following command?\nPress enter to confirm",
            "❯ Explain Automatically reviewing the approval",
            "⚠ Automatic approval review approved (risk: low, authorization: high)",
            "Automatically reviewing approval…\n──────────────────\nWaiting for approval",
        ] {
            assert_eq!(
                trae.classify(content, title).state,
                BaseState::Blocked,
                "{content}"
            );
        }
        let idle = trae.classify(
            "Automatically reviewing approval…\n──────────────────\n❯ Summarize recent commits",
            "deployment",
        );
        assert_eq!(idle.state, BaseState::Idle);
    }

    #[test]
    fn codex_automatic_review_overrides_action_required_until_human_input() {
        let set = ManifestSet::load(Path::new("/does/not/exist")).unwrap();
        let codex = set.get(AgentKind::Codex);
        for status in [
            "• Automatically reviewing the approval (3s)",
            "Automatically reviewing approval…",
            "• Reviewing approval request (3s • esc to interrupt)",
            "Reviewing approval request (17m 30s • esc to interrupt)",
            "Reviewing 2 approval requests (1m 37s • esc to interrupt)",
        ] {
            let content = format!(
                "Would you like to run the following command?\n{status}\n  └ • /bin/zsh -lc 'pwd'\n\n› Ask Codex to do anything\n  GPT-6-Sol high · ~"
            );
            let result = codex.classify(&content, "Action Required");
            assert_eq!(result.state, BaseState::Working, "{status}");
            assert_eq!(
                result.rule_id.as_deref(),
                Some("codex-automatic-approval-review"),
                "{status}"
            );
            assert!(result.strong_visible_signal);
            assert!(result.reason_category.is_none());
        }
        for content in [
            "Would you like to run the following command?\nPress enter to confirm",
            "› Explain Automatically reviewing the approval",
            "The tool printed Reviewing approval request",
        ] {
            assert_eq!(
                codex.classify(content, "Action Required").state,
                BaseState::Blocked
            );
        }
    }

    #[test]
    fn codex_model_selector_does_not_override_lifecycle_state() {
        let set = ManifestSet::load(Path::new("/does/not/exist")).unwrap();
        let codex = set.get(AgentKind::Codex);
        let selector = "⚠ Selected model is at capacity. Please try a different model.\n\n\
            Select Model and Effort\n\
            Access legacy models by running codex -m <model_name> or in your config.toml\n\n\
            1. gpt-6-astra (current)\n\
            › 2. gpt-5.6-sol\n\n\
            Press enter to confirm or esc to go back";
        let working = codex.classify(selector, "⠴ current task");
        assert_eq!(working.state, BaseState::Working);
        assert_eq!(working.rule_id.as_deref(), Some("codex-title-working"));

        let unknown = codex.classify(selector, "");
        assert_eq!(unknown.state, BaseState::Unknown);
        assert!(unknown.rule_id.is_none());
    }

    #[test]
    fn queued_async_question_with_idle_composer_is_not_blocked() {
        let set = ManifestSet::load(Path::new("/does/not/exist")).unwrap();
        let codex = set.get(AgentKind::Codex);
        for prompt in [
            "› Ask Codex to do anything",
            "›⠁Ask Codex to do anything  ⢀ ⠂",
        ] {
            let plain = codex.classify(prompt, "task");
            assert_eq!(plain.state, BaseState::Idle);
            assert!(plain.strong_visible_signal);
            let screen = format!(
                "1 background terminal running
• Queued follow-up inputs
  ? 1 question
    shift + ← to answer
{prompt}
gpt-6-astra medium"
            );
            let idle = codex.classify(&screen, "[ ! ] Action Required | task");
            assert_eq!(idle.state, BaseState::Idle);
            assert_eq!(idle.rule_id.as_deref(), Some("codex-queued-question-idle"));
            assert!(idle.strong_visible_signal);
            let active = codex.classify(
                &format!("• Working (esc to interrupt)\n{screen}"),
                "Action Required",
            );
            assert_eq!(active.state, BaseState::Working);
            let approval = codex.classify(
                &format!("Press enter to confirm\n{screen}"),
                "Action Required",
            );
            assert_eq!(approval.state, BaseState::Blocked);
            let review = codex.classify(
                &format!("• Automatically reviewing approval\n{screen}"),
                "Action Required",
            );
            assert_eq!(review.state, BaseState::Working);
        }
        assert_eq!(
            codex
                .classify(
                    "• Queued follow-up inputs\n? 1 question\nshift + ← to answer",
                    "Action Required"
                )
                .state,
            BaseState::Blocked
        );
    }

    #[test]
    fn codex_live_status_ignores_animated_multiline_draft_and_pending_question_title() {
        let set = ManifestSet::load(Path::new("/does/not/exist")).unwrap();
        let codex = set.get(AgentKind::Codex);
        let working = "• Working (7m 10s • esc to interrupt)\n\n• Queued follow-up inputs\n  ? 2 questions\n    shift + ← to answer\n⠁ ⢀ ⠂\n› explain approval\nPress enter to confirm\nusage limit\n  gpt-6-astra medium · /tmp";
        let result = codex.classify(working, "Action Required | task");
        assert_eq!(result.state, BaseState::Working);
        assert_eq!(
            result.rule_id.as_deref(),
            Some("codex-working-interruptible")
        );
        let idle = working.replace("• Working (7m 10s • esc to interrupt)", "─ Worked for 2m ─");
        assert_eq!(
            codex.classify(&idle, "Action Required | task").state,
            BaseState::Idle
        );
        let approval = "› submitted request\n──────────────────\nWould you like to run the following command?\nPress enter to confirm\n  gpt-6-astra medium";
        assert_eq!(codex.classify(approval, "task").state, BaseState::Blocked);
        let stale = "Would you like to run the following command?\nPress enter to confirm\n──────────────────\n• Working (esc to interrupt)\n› draft\n  gpt-6-astra medium";
        assert_eq!(
            codex.classify(stale, "Action Required").state,
            BaseState::Working
        );
    }

    #[test]
    fn codex_unbulleted_progress_outweighs_idle_composer() {
        let set = ManifestSet::load(Path::new("/does/not/exist")).unwrap();
        let codex = set.get(AgentKind::Codex);
        let footer = "\n› Ask Codex to do anything\n  GPT-6-Sol high · ~";
        for status in [
            "Working (3m 02s)",
            "Running (12s)",
            "Working (4m 00s • esc to interrupt) · 2 background terminals running · /ps to view",
        ] {
            let content = format!(
                "• Queued follow-up inputs\n  ? 1 question\n    shift + ← to answer\n{status}{footer}"
            );
            let result = codex.classify(&content, "Action Required | task");
            assert_eq!(result.state, BaseState::Working, "{status}");
            let expected = if status.contains("esc to interrupt") {
                "codex-working-interruptible"
            } else {
                "codex-working-status"
            };
            assert_eq!(result.rule_id.as_deref(), Some(expected));
        }
        let completed = format!("Working (3m 02s)\n  Worked for 3m 02s · 5:35 PM{footer}");
        let result = codex.classify(&completed, "task");
        assert_eq!(result.state, BaseState::Idle);
        assert_eq!(result.rule_id.as_deref(), Some("codex-idle-prompt"));
    }

    #[test]
    fn codex_osc_title_is_a_strong_stable_signal() {
        let set = ManifestSet::load(Path::new("/does/not/exist")).unwrap();
        let codex = set.get(AgentKind::Codex);
        let working = codex.classify("", "⠹ project");
        assert_eq!(working.state, BaseState::Working);
        assert!(working.strong_visible_signal);
        let idle = codex.classify("", "project");
        assert_eq!(idle.state, BaseState::Idle);
        assert!(!idle.strong_visible_signal);
        assert_eq!(
            codex.classify("", "Action Required").state,
            BaseState::Blocked
        );
    }

    #[test]
    fn claude_btw_overlay_tracks_only_the_foreground_turn() {
        let set = ManifestSet::load(Path::new("/does/not/exist")).unwrap();
        let claude = set.get(AgentKind::Claude);
        let result = claude.classify("/btw investigate this\nesc to close", "");
        assert_eq!(result.state, BaseState::Working);
        assert_eq!(
            result.rule_id.as_deref(),
            Some("claude-btw-overlay-working")
        );
    }

    #[test]
    fn rejects_future_engine_and_honors_visible_state() {
        let future = r#"version = 1
min_engine_version = "99.0.0"
aliases = ["future-agent"]
rules = []"#;
        assert!(Manifest::parse(future).is_err());

        let visible = r#"version = 1
aliases = ["fixture"]
[[rules]]
id = "idle"
visible = "idle"
matcher = { contains = { value = "ready" } }"#;
        let result = Manifest::parse(visible).unwrap().classify("ready", "");
        assert_eq!(result.state, BaseState::Idle);
    }

    #[test]
    fn rejects_duplicate_rule_ids_and_cross_agent_aliases() {
        let duplicate = r#"version = 1
[[rules]]
id = "same"
state = "idle"
matcher = { contains = { value = "one" } }
[[rules]]
id = "same"
state = "working"
matcher = { contains = { value = "two" } }"#;
        assert!(Manifest::parse(duplicate).is_err());

        let temp = tempfile::tempdir().unwrap();
        fs::write(
            temp.path().join("claude.toml"),
            "version = 1\naliases = [\"codex\"]\n",
        )
        .unwrap();
        assert!(ManifestSet::load(temp.path()).is_err());
    }

    #[test]
    fn after_last_rule_ignores_stale_content_above_horizontal_separator() {
        let input = r#"version = 1
[[rules]]
id = "current"
state = "blocked"
region = "after_last_rule"
matcher = { contains = { value = "approval required" } }"#;
        let manifest = Manifest::parse(input).unwrap();
        let stale = "approval required\n────────────\nready for input";
        assert_eq!(manifest.classify(stale, "").state, BaseState::Unknown);

        let current = "old response\n----\napproval required";
        assert_eq!(manifest.classify(current, "").state, BaseState::Blocked);
    }

    #[test]
    fn claude_completion_footer_does_not_look_like_a_spinner() {
        let manifest = Manifest::parse(include_str!("../manifests/claude.toml")).unwrap();
        let complete = "✻ Cogitated for 1m 29s · done 5:25 PM\n\n──────────────\n❯ \n──────────────\n  [DeepSeek-V4.1-Flash]";
        assert_eq!(manifest.classify(complete, "").state, BaseState::Idle);
        let working = format!(
            "✻ Cogitated for 1m 29s · done 5:25 PM\n✢ Generating new TUI\n──────────────\n❯"
        );
        assert_eq!(manifest.classify(&working, "").state, BaseState::Working);
    }

    #[test]
    fn four_agent_fixture_matrix_classifies_states_and_false_positives() {
        let set = ManifestSet::load(Path::new("/does/not/exist")).unwrap();
        let cases = [
            (
                AgentKind::Codex,
                "• Working on tests\nesc to interrupt",
                BaseState::Working,
            ),
            (
                AgentKind::Codex,
                "Would you like to run this command?",
                BaseState::Blocked,
            ),
            (AgentKind::Codex, "› Ask anything", BaseState::Idle),
            (AgentKind::Codex, "ordinary output", BaseState::Unknown),
            (
                AgentKind::Codex,
                "let text = \"Would you like to run this command?\";",
                BaseState::Unknown,
            ),
            (
                AgentKind::Codex,
                "◐ Analyzing updated TUI",
                BaseState::Working,
            ),
            (
                AgentKind::Claude,
                "✶ Thinking\nesc to interrupt",
                BaseState::Working,
            ),
            (
                AgentKind::Claude,
                "╭ Permission\nDo you want to proceed?\nEsc to cancel",
                BaseState::Blocked,
            ),
            (AgentKind::Claude, "❯", BaseState::Idle),
            (AgentKind::Claude, "plain shell", BaseState::Unknown),
            (
                AgentKind::Claude,
                "println!(\"Do you want to proceed?\");",
                BaseState::Unknown,
            ),
            (
                AgentKind::Claude,
                "✻ Generating new TUI",
                BaseState::Working,
            ),
            (AgentKind::Trae, "● Working on task", BaseState::Working),
            (AgentKind::Trae, "Waiting for approval", BaseState::Blocked),
            (AgentKind::Trae, "›", BaseState::Idle),
            (AgentKind::Trae, "shell output", BaseState::Unknown),
            (
                AgentKind::Trae,
                "const x = 'Waiting for approval';",
                BaseState::Unknown,
            ),
            (
                AgentKind::Trae,
                "• Thinking in revised TUI",
                BaseState::Working,
            ),
            (
                AgentKind::Opencode,
                "● Generating response",
                BaseState::Working,
            ),
            (
                AgentKind::Opencode,
                "╭ Permission\nWaiting for permission",
                BaseState::Blocked,
            ),
            (AgentKind::Opencode, ">", BaseState::Idle),
            (AgentKind::Opencode, "normal output", BaseState::Unknown),
            (
                AgentKind::Opencode,
                "value = 'Waiting for permission'",
                BaseState::Unknown,
            ),
            (
                AgentKind::Opencode,
                "• Thinking in new TUI",
                BaseState::Working,
            ),
        ];
        for (kind, content, expected) in cases {
            assert_eq!(
                set.get(kind).classify(content, "").state,
                expected,
                "fixture failed for {kind:?}: {content:?}"
            );
        }
    }
}
