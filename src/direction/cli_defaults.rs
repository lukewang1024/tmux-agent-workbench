use clap::{Subcommand, ValueEnum};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::PathBuf;

use super::{direction_caller, verified_executor_startup};
use crate::paths::Paths;
use crate::server::ServerIdentity;
use crate::status_menu::{LaunchSettings, Tool};

#[derive(Clone, Copy, Debug, ValueEnum)]
pub enum Role {
    Agent,
    Owner,
    Executor,
}

#[derive(Debug, Subcommand)]
pub enum Command {
    Show,
    Set {
        #[arg(long, value_enum)]
        cli: Tool,
        #[arg(long)]
        revision: u32,
    },
    Clear {
        #[arg(long)]
        revision: u32,
    },
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
struct Preference {
    revision: u32,
    cli: Option<Tool>,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
struct Settings {
    owner: Preference,
    executor: Preference,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Source {
    Explicit,
    Machine,
    RecentDirection,
    QuickAgent,
    Installed,
}

pub(crate) struct Selection {
    pub(crate) profile: LaunchSettings,
    pub(crate) source: Source,
}

impl Selection {
    pub(crate) fn issue(&self) -> Option<String> {
        self.profile.direction_available().err().map(|error| {
            if matches!(self.source, Source::Machine) {
                format!("This machine's default Owner CLI is unavailable: {error}. Choose an available CLI for this launch, or update the machine default.")
            } else {
                error.to_string()
            }
        })
    }
}

fn path(paths: &Paths) -> PathBuf {
    paths.config_dir.join("direction-cli-defaults.json")
}

fn load(paths: &Paths) -> Result<Settings, String> {
    crate::state_file::read(&path(paths))
        .map_err(|error| format!("Could not read this machine's direction CLI defaults: {error}"))
}

impl Preference {
    fn owner_selection(&self, paths: &Paths) -> Selection {
        let (profile, source) = match self.cli {
            Some(tool) => (LaunchSettings::new_direction_cli(tool), Source::Machine),
            None => LaunchSettings::inherited_direction_launch(paths),
        };
        Selection { profile, source }
    }

    fn preview(&self, role: Role, paths: &Paths) -> Value {
        match role {
            Role::Agent | Role::Owner => {
                let selection = self.owner_selection(paths);
                json!({ "revision": self.revision, "cli": self.cli, "profile": selection.profile,
                    "source": selection.source, "issue": selection.issue() })
            }
            Role::Executor => {
                let issue = self.cli.and_then(|cli| {
                    LaunchSettings::new_direction_cli(cli)
                        .direction_available()
                        .err()
                        .map(|error| error.to_string())
                        .or_else(|| {
                            (!verified_executor_startup(cli.name())).then(|| {
                                format!(
                                    "This node cannot verify {} before its first task.",
                                    cli.name()
                                )
                            })
                        })
                });
                json!({ "revision": self.revision, "cli": self.cli, "issue": issue })
            }
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq, ValueEnum)]
#[serde(rename_all = "lowercase")]
pub enum LaunchMode {
    #[default]
    Yolo,
    Ask,
    Auto,
    Default,
}

#[derive(Clone, Copy, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Permission {
    revision: u32,
    mode: LaunchMode,
}

fn permission(paths: &Paths) -> Result<Permission, String> {
    crate::state_file::read(&paths.state_dir.join("agent-permission.json"))
}

#[derive(Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Overrides {
    revision: u32,
    modes: std::collections::BTreeMap<String, LaunchMode>,
}
fn overrides(paths: &Paths) -> Result<Overrides, String> {
    crate::state_file::read(&paths.state_dir.join("agent-cli-permissions.json"))
}
pub(crate) fn modes(cli: &str) -> &'static [LaunchMode] {
    use LaunchMode::*;
    match cli {
        "codex" | "traex" | "antigravity" | "claude" => &[Yolo, Auto, Ask, Default],
        "opencode" => &[Auto, Default],
        _ => &[],
    }
}
impl Overrides {
    fn effective(&self, cli: &str, machine: LaunchMode) -> LaunchMode {
        let mode = self.modes.get(cli).copied().unwrap_or(machine);
        if modes(cli).contains(&mode) {
            mode
        } else {
            LaunchMode::Default
        }
    }
    fn apply(
        &mut self,
        cli: &str,
        mode: Option<LaunchMode>,
        revision: u32,
    ) -> Result<Value, String> {
        if revision != self.revision {
            return Err("Agent permissions changed. Reload and try again.".into());
        }
        if modes(cli).is_empty() || mode.is_some_and(|v| !modes(cli).contains(&v)) {
            return Err("Unsupported CLI permission".into());
        }
        if self.modes.get(cli).copied() != mode {
            self.revision = revision
                .checked_add(1)
                .ok_or("Permission revision exhausted")?;
            if let Some(v) = mode {
                self.modes.insert(cli.to_owned(), v);
            } else {
                self.modes.remove(cli);
            }
        }
        Ok(json!(self))
    }
}
pub(crate) fn permission_resolver(paths: Option<&Paths>) -> impl Fn(Tool) -> LaunchMode + use<> {
    let settings = paths.and_then(|p| Some((overrides(p).ok()?, permission(p).ok()?.mode)));
    move |tool| match &settings {
        Some((choices, mode)) => choices.effective(tool.name(), *mode),
        None if modes(tool.name()).contains(&LaunchMode::Ask) => LaunchMode::Ask,
        None => LaunchMode::Default,
    }
}
pub(crate) fn default_permission(tool: Tool) -> LaunchMode {
    permission_resolver(Paths::discover_read_only().ok().as_ref())(tool)
}

pub fn cli_permission(
    paths: &Paths,
    cli: &str,
    mode: Option<LaunchMode>,
    revision: Option<u32>,
) -> Result<Value, String> {
    if modes(cli).is_empty() {
        return Err("Unsupported CLI permission".into());
    }
    if let Some(rev) = revision {
        if direction_caller(paths, ServerIdentity::discover().ok().as_ref())?.is_some() {
            return Err(
                "Manage Agent permissions in Workbench Settings or from an outside shell.".into(),
            );
        }
        return crate::state_file::update(
            &paths.state_dir.join("agent-cli-permissions.json"),
            |current: &mut Overrides| current.apply(cli, mode, rev),
        );
    }
    let current = overrides(paths)?;
    Ok(
        json!({"mode":current.effective(cli,permission(paths)?.mode),"override":current.modes.get(cli),"revision":current.revision}),
    )
}
#[test]
fn per_cli_mode_is_revision_checked_and_can_inherit() {
    use LaunchMode::*;
    let mut o = Overrides::default();
    o.apply("codex", Some(Ask), 0).unwrap();
    assert_eq!(o.effective("codex", Yolo), Ask);
    assert_eq!(o.effective("traex", Yolo), Yolo);
    assert_eq!(o.effective("opencode", Yolo), Default);
    assert!(o.apply("codex", None, 0).is_err());
    assert!(o.apply("opencode", Some(Yolo), 1).is_err());
    o.apply("codex", None, 1).unwrap();
    assert_eq!(o.effective("codex", Yolo), Yolo);
}
impl Settings {
    // Older machines stored two independent values. Prefer the session CLI
    // when both are set and mirror the unified choice for older readers on save.
    fn agent(&self) -> Preference {
        Preference {
            revision: self.owner.revision.max(self.executor.revision),
            cli: self.owner.cli.or(self.executor.cli),
        }
    }
}

pub(crate) fn machine_cli(paths: &Paths) -> Result<Option<Tool>, String> {
    Ok(load(paths)?.agent().cli)
}

pub fn agent_permission(paths: &Paths, change: Option<(LaunchMode, u32)>) -> Result<Value, String> {
    let Some((mode, revision)) = change else {
        return permission(paths).map(|p| json!(p));
    };
    let server = ServerIdentity::discover().ok();
    if direction_caller(paths, server.as_ref())?.is_some() {
        return Err(
            "Manage Agent permissions in Workbench Settings or from an outside shell.".into(),
        );
    }
    crate::state_file::update(
        &paths.state_dir.join("agent-permission.json"),
        |current: &mut Permission| {
            if current.mode != mode {
                if current.revision != revision {
                    return Err(
                        "Agent permission changed. Reload the setting and try again.".into(),
                    );
                }
                current.revision = revision
                    .checked_add(1)
                    .ok_or("Permission revision exhausted.")?;
                current.mode = mode;
            }
            Ok(json!(current))
        },
    )
}

pub(crate) fn catalog(paths: &Paths) -> Value {
    match load(paths) {
        Ok(settings) => json!({
            "permission": permission(paths).ok(),"permissionOverrides":overrides(paths).ok(),
            "agent": settings.agent().preview(Role::Agent, paths),
            "owner": settings.agent().preview(Role::Owner, paths),
            "executor": settings.agent().preview(Role::Executor, paths),
        }),
        Err(error) => json!({ "error": error }),
    }
}

pub(crate) fn remember_recent(paths: &Paths) -> bool {
    load(paths).is_ok_and(|settings| settings.agent().cli.is_none())
}

pub(crate) fn current_owner(paths: &Paths, revision: Option<u32>) -> Result<Selection, String> {
    let preference = load(paths)?.agent();
    if revision.is_some_and(|revision| revision != preference.revision) {
        return Err(
            "This machine's Owner default changed. Reopen New direction and try again.".into(),
        );
    }
    Ok(preference.owner_selection(paths))
}

pub(crate) fn executor_cli(paths: &Paths, explicit: bool) -> Result<Option<Tool>, String> {
    match load(paths) {
        Ok(settings) => Ok(settings.agent().cli),
        Err(_) if explicit => Ok(None),
        Err(error) => Err(error),
    }
}

pub fn run(
    paths: &Paths,
    server: Option<&ServerIdentity>,
    role: Role,
    command: Command,
) -> Result<Value, String> {
    let (revision, cli) = match command {
        Command::Show => {
            let settings = load(paths)?;
            let preference = settings.agent();
            return Ok(preference.preview(role, paths));
        }
        Command::Set { revision, cli } => (revision, Some(cli)),
        Command::Clear { revision } => (revision, None),
    };
    if direction_caller(paths, server)?.is_some() {
        return Err(
            "Manage machine defaults in Workbench Settings or from a shell outside an Agent."
                .into(),
        );
    }
    Ok(apply(paths, revision, cli)?.preview(role, paths))
}

fn apply(paths: &Paths, revision: u32, cli: Option<Tool>) -> Result<Preference, String> {
    crate::state_file::update(&path(paths), |settings: &mut Settings| {
        let mut current = settings.agent();
        if current.cli == cli && settings.owner.cli == settings.executor.cli {
            return Ok(current);
        }
        if current.revision != revision {
            return Err(
                "This machine's CLI default changed. Reload the setting and try again.".into(),
            );
        }
        if let Some(tool) = cli {
            if tool.native_replacement().is_some() {
                return Err("Choose an available native CLI for this machine.".into());
            }
            LaunchSettings::new_direction_cli(tool)
                .direction_available()
                .map_err(|error| error.to_string())?;
        }
        current.revision = current
            .revision
            .checked_add(1)
            .ok_or("CLI default revision exhausted.")?;
        current.cli = cli;
        settings.owner = current.clone();
        settings.executor = current.clone();
        Ok(current)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agent_default_updates_both_launch_paths_atomically() {
        let root = tempfile::tempdir().unwrap();
        let paths = Paths {
            state_dir: root.path().join("s"),
            config_dir: root.path().join("c"),
            runtime_dir: root.path().join("r"),
            cache_dir: root.path().join("b"),
        };
        crate::state_file::update(&path(&paths), |settings: &mut Settings| {
            settings.owner = Preference {
                revision: 1,
                cli: Some(Tool::Codex),
            };
            settings.executor = Preference {
                revision: 2,
                cli: Some(Tool::Traex),
            };
            Ok(())
        })
        .unwrap();
        assert!(apply(&paths, 1, None).is_err());
        assert_eq!(apply(&paths, 2, None).unwrap().revision, 3);
        let settings = load(&paths).unwrap();
        assert_eq!((settings.owner.cli, settings.executor.cli), (None, None));
        assert_eq!(
            (settings.owner.revision, settings.executor.revision),
            (3, 3)
        );
    }

    #[test]
    fn clearing_machine_cli_preserves_history_and_detects_conflicts() {
        let root = tempfile::tempdir().unwrap();
        let machine = |name: &str| Paths {
            state_dir: root.path().join(name).join("state"),
            config_dir: root.path().join(name).join("config"),
            runtime_dir: root.path().join(name).join("run"),
            cache_dir: root.path().join(name).join("cache"),
        };
        let first = machine("first");
        let second = machine("second");
        assert_eq!(load(&first).unwrap().owner.revision, 0);
        crate::state_file::update(&path(&first), |settings: &mut Settings| {
            settings.owner = Preference {
                revision: 3,
                cli: Some(Tool::Traex),
            };
            settings.executor = Preference {
                revision: 2,
                cli: Some(Tool::Antigravity),
            };
            Ok(())
        })
        .unwrap();
        std::fs::create_dir_all(&first.state_dir).unwrap();
        let history = first.state_dir.join("last-direction-launch.json");
        let recent = r#"{"tool":"antigravity","preset":"single"}"#;
        std::fs::write(&history, recent).unwrap();
        assert_eq!(executor_cli(&first, false).unwrap(), Some(Tool::Traex));
        assert!(current_owner(&first, Some(2)).is_err());
        assert!(apply(&first, 2, None).is_err());
        assert_eq!(load(&first).unwrap().owner.cli, Some(Tool::Traex));
        for _ in 0..2 {
            let cleared = apply(&first, 3, None).unwrap();
            assert_eq!(cleared.revision, 4);
            assert_eq!(cleared.cli, None);
        }
        assert_eq!(executor_cli(&first, false).unwrap(), None);
        assert!(remember_recent(&first));
        assert_eq!(std::fs::read_to_string(history).unwrap(), recent);
        assert_eq!(load(&second).unwrap().owner.revision, 0);

        std::fs::write(path(&first), "invalid").unwrap();
        assert!(apply(&first, 2, None).is_err());
        assert_eq!(std::fs::read_to_string(path(&first)).unwrap(), "invalid");
    }
}
