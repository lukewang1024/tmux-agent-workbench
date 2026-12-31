use std::path::PathBuf;
use std::process::Output;

use clap::{Subcommand, ValueEnum};

use crate::kanban::routing::{Policy, Profile, Source, Tier};

use super::*;

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, ValueEnum)]
#[serde(rename_all = "kebab-case")]
pub enum MemberRole {
    #[default]
    Executor,
    Subdirection,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Settings {
    pub revision: u64,
    pub defaults: Option<Value>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Selection {
    pub source: Source,
    pub recommended: Profile,
    pub selected: Profile,
    pub revision: u64,
    pub strict: bool,
    pub scene: Option<String>,
}

#[derive(Deserialize)]
struct Resolution {
    version: u64,
    direction: Uuid,
    role: MemberRole,
    scene: Option<String>,
    source: Source,
    recommended: Profile,
    selected: Profile,
    legacy: bool,
}

#[derive(Debug, Subcommand)]
pub enum Command {
    /// View the defaults saved for your direction.
    Show,
    /// Save a CLI and optional model and per-tier settings as JSON.
    Set {
        #[arg(long)]
        revision: u64,
        #[arg(long)]
        defaults: String,
    },
    /// Clear the saved preference and inherit the global dispatch defaults.
    Clear {
        #[arg(long)]
        revision: u64,
    },
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Update {
    revision: u64,
    defaults: Option<Value>,
}

fn path(paths: &Paths, direction: Uuid) -> PathBuf {
    paths
        .state_dir
        .join("directions")
        .join(direction.to_string())
        .join("executor-defaults.json")
}

fn agent_team(operation: &str, request: Option<&Value>) -> std::io::Result<Output> {
    let mut command = crate::command::new("agent-team");
    command.args(["dispatch", operation]);
    if let Some(request) = request {
        command.arg(format!("--request={request}"));
    }
    crate::manager_session::command_output_with_stderr(&mut command, Duration::from_secs(5))
}

fn reply(output: std::io::Result<Output>) -> Result<Value, String> {
    let output =
        output.map_err(|_| "The execution node could not run the Agent Team dispatch resolver.")?;
    if !output.status.success() {
        let reason = String::from_utf8_lossy(&output.stderr);
        return Err(reason
            .lines()
            .last()
            .unwrap_or("Agent Team could not resolve these Executor settings.")
            .chars()
            .take(500)
            .collect());
    }
    serde_json::from_slice(&output.stdout)
        .map_err(|_| "Agent Team returned invalid Executor settings.".into())
}

pub fn capabilities() -> Option<Value> {
    reply(agent_team("capabilities", None))
        .ok()
        .filter(|data| data["version"] == 1)
}

pub(crate) fn valid_scene(scene: &str) -> bool {
    !scene.is_empty()
        && scene.len() <= 40
        && scene.as_bytes()[0].is_ascii_alphanumeric()
        && scene
            .bytes()
            .all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || matches!(ch, b'-' | b'_'))
}

fn normalize(defaults: Value) -> Result<Value, String> {
    if !defaults.is_object() || defaults.to_string().len() > 24_576 {
        return Err("Supply Executor settings as a JSON object of up to 24 KiB.".into());
    }
    let result = reply(agent_team("validate", Some(&defaults)))?;
    if result["version"] != 1 || !result["defaults"].is_object() {
        return Err(
            "Update Agent Team on the Owner node before editing direction Executor defaults."
                .into(),
        );
    }
    Ok(result["defaults"].clone())
}

impl Settings {
    pub(crate) fn load(paths: &Paths, direction: Uuid) -> Result<Self, String> {
        crate::state_file::read(&path(paths, direction))
    }

    pub(crate) fn validate(&self) -> Result<(), String> {
        if self
            .defaults
            .as_ref()
            .is_some_and(|value| !value.is_object() || value.to_string().len() > 24_576)
        {
            return Err("Invalid direction Executor defaults.".into());
        }
        Ok(())
    }

    pub(crate) fn resolve(
        &self,
        policy: &Policy,
        machine_cli: Option<Tool>,
        direction: Uuid,
        role: MemberRole,
        tier: Tier,
        scene: Option<&str>,
        explicit: Option<&Profile>,
    ) -> Result<Selection, String> {
        self.validate()?;
        if scene.is_some_and(|scene| !valid_scene(scene)) {
            return Err("Enter a valid Executor scene ID.".into());
        }
        let global = policy.profile(tier);
        let cell = |cli: &str| {
            if scene.is_none() {
                policy.matrix.cell(tier, cli)
            } else {
                None
            }
        };
        let legacy = cell(&global.cli).unwrap_or(global);
        let capabilities = capabilities();
        let supports_machine = capabilities
            .as_ref()
            .is_some_and(|value| value["machineCliDefault"] == true);
        if machine_cli.is_some() && !supports_machine && explicit.is_none() {
            return Err("Update Agent Team on this node to resolve its machine Executor default, or select a verified profile for this launch.".into());
        }
        if capabilities.is_none() {
            let configured = self.defaults.is_some() || scene.is_some();
            if configured && explicit.is_none() {
                return Err("Update Agent Team on this node to resolve the direction or scene, or select a verified profile for this launch.".into());
            }
            return Ok(Selection {
                recommended: if configured {
                    explicit.unwrap_or(legacy).clone()
                } else {
                    legacy.clone()
                },
                selected: explicit.unwrap_or(legacy).clone(),
                source: if explicit.is_some() {
                    Source::Explicit
                } else {
                    Source::Global
                },
                revision: self.revision,
                strict: configured || machine_cli.is_some(),
                scene: scene.map(str::to_owned),
            });
        }
        let mut request = json!({"direction": direction, "role": role, "tier": tier, "scene": scene,
            "defaults": self.defaults, "override": explicit, "legacy": global});
        if supports_machine && let Some(cli) = machine_cli {
            request["machine_cli"] = json!(cli);
        }
        let mut resolution: Resolution =
            serde_json::from_value(reply(agent_team("resolve", Some(&request)))?)
                .map_err(|_| "Agent Team returned an invalid dispatch selection.")?;
        if resolution.version != 1
            || resolution.direction != direction
            || resolution.role != role
            || resolution.scene.as_deref() != scene
            || (explicit.is_some() && resolution.source != Source::Explicit)
        {
            return Err(
                "Agent Team resolved a different Executor request; refresh and retry.".into(),
            );
        }
        // Resolve the CLI first. Preserve explicit task, group and scene rules.
        if matches!(resolution.source, Source::Machine | Source::Global)
            && let Some(profile) = cell(&resolution.selected.cli)
        {
            resolution.selected = profile.clone();
            resolution.recommended = profile.clone();
            resolution.source = Source::Machine;
            resolution.legacy = false;
        }
        Ok(Selection {
            source: resolution.source,
            recommended: resolution.recommended,
            selected: resolution.selected,
            strict: !resolution.legacy || self.defaults.is_some() || machine_cli.is_some(),
            revision: self.revision,
            scene: resolution.scene,
        })
    }
}

pub fn preview(
    paths: &Paths,
    direction: Uuid,
    role: MemberRole,
    tier: Tier,
    scene: Option<&str>,
    settings: &Settings,
) -> Result<Value, String> {
    let selection = settings.resolve(
        &Policy::load(paths)?,
        cli_defaults::executor_cli(paths, false)?,
        direction,
        role,
        tier,
        scene,
        None,
    )?;
    let cli = &selection.selected.cli;
    let launch = LaunchSettings::for_dispatch(&selection.selected, tier);
    let issue = launch
        .and_then(|profile| {
            profile
                .direction_available()
                .map_err(|error| error.to_string())
        })
        .err()
        .or_else(|| {
            (selection.strict && !verified_executor_startup(cli))
                .then(|| format!("This node cannot verify {cli} before its first task."))
        });
    let mut result = json!({ "profile": selection.selected, "source": selection.source,
        "scene": selection.scene, "revision": selection.revision, "requiresVerification": selection.strict });
    if let Some(issue) = issue {
        result["issue"] = json!(issue);
    }
    Ok(result)
}

fn apply(paths: &Paths, direction: Uuid, mut update: Update) -> Result<Settings, String> {
    update.defaults = update
        .defaults
        .map(normalize)
        .transpose()?
        .filter(|defaults| {
            defaults
                .as_object()
                .is_some_and(|fields| !fields.is_empty())
        });
    persist(paths, direction, update)
}

fn persist(paths: &Paths, direction: Uuid, update: Update) -> Result<Settings, String> {
    crate::state_file::update(&path(paths, direction), |current: &mut Settings| {
        if current.defaults == update.defaults
            && (current.revision == update.revision
                || update.revision.checked_add(1) == Some(current.revision))
        {
            return Ok(current.clone());
        }
        if current.revision != update.revision {
            return Err(
                "The direction's Executor defaults changed. Reload the settings and retry.".into(),
            );
        }
        current.revision = current
            .revision
            .checked_add(1)
            .ok_or("Executor defaults revision exhausted.")?;
        current.defaults = update.defaults;
        Ok(current.clone())
    })
}

pub fn run(paths: &Paths, server: &ServerIdentity, command: Command) -> Result<Settings, String> {
    let caller = require_caller(paths, server)?;
    if caller.identity.role != Role::DirectionOwner {
        return Err("Only the direction Owner can manage its Executor defaults.".into());
    }
    let direction =
        Uuid::parse_str(&caller.identity.direction).map_err(|error| error.to_string())?;
    if caller.thread != Some(kanban_owner_thread(paths, server, direction)?) {
        return Err("Workbench could not verify the direction Owner.".into());
    }
    match command {
        Command::Show => Settings::load(paths, direction),
        Command::Set { revision, defaults } => apply(
            paths,
            direction,
            Update {
                revision,
                defaults: Some(serde_json::from_str(&defaults).map_err(|error| error.to_string())?),
            },
        ),
        Command::Clear { revision } => apply(
            paths,
            direction,
            Update {
                revision,
                defaults: None,
            },
        ),
    }
}

pub fn web(
    paths: &Paths,
    server: &ServerIdentity,
    direction: Uuid,
    owner: Uuid,
    update: Option<Update>,
) -> Result<Settings, String> {
    // The browser authenticates a Workbench Owner and the node's write grant.
    // An agent invoking the underlying CLI still has to own this direction.
    if let Some(source) = direction_caller(paths, Some(server))? {
        let caller = verified_caller(paths, server, source)?;
        if caller.identity.role != Role::DirectionOwner
            || caller.identity.direction != direction.to_string()
            || caller.thread != Some(owner)
        {
            return Err("Only the direction Owner can manage its Executor defaults.".into());
        }
    }
    if kanban_owner_thread(paths, server, direction)? != owner {
        return Err("The verified direction Owner changed. Reopen the direction and retry.".into());
    }
    match update {
        Some(update) => apply(paths, direction, update),
        None => Settings::load(paths, direction),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versioned_defaults_are_isolated_and_compare_and_swap_across_writers() {
        let root = tempfile::tempdir().unwrap();
        let paths = Paths {
            state_dir: root.path().join("state"),
            runtime_dir: root.path().join("run"),
            cache_dir: root.path().join("cache"),
            config_dir: root.path().join("config"),
        };
        let direction = Uuid::new_v4();
        let other = Uuid::new_v4();
        assert_eq!(
            Settings::load(&paths, direction).unwrap(),
            Settings::default()
        );
        let update = |revision, cli| Update {
            revision,
            defaults: Some(json!({"default": {"cli": cli}})),
        };
        let outcomes = std::thread::scope(|scope| {
            let first = scope.spawn(|| persist(&paths, direction, update(0, "codex")));
            let second = scope.spawn(|| persist(&paths, direction, update(0, "traex")));
            (first.join().unwrap(), second.join().unwrap())
        });
        assert_ne!(outcomes.0.is_ok(), outcomes.1.is_ok());
        let stored = Settings::load(&paths, direction).unwrap();
        let repeated = persist(
            &paths,
            direction,
            Update {
                revision: 0,
                defaults: stored.defaults.clone(),
            },
        )
        .unwrap();
        assert_eq!(stored, repeated);
        assert_eq!(Settings::load(&paths, other).unwrap(), Settings::default());
        let cleared = persist(
            &paths,
            direction,
            Update {
                revision: 1,
                defaults: None,
            },
        )
        .unwrap();
        assert_eq!(cleared.revision, 2);
        assert!(cleared.defaults.is_none());
        assert!(persist(&paths, direction, update(0, "codex")).is_err());
        assert!(
            paths
                .state_dir
                .join("directions")
                .join(direction.to_string())
                .join("executor-defaults.json")
                .is_file()
        );
    }
}
