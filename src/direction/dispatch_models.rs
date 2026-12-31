//! Per-execution-machine overrides. The CLI is selected independently.
use crate::kanban::routing::{self, Policy, Profile, Tier};
use crate::{paths::Paths, server::ServerIdentity, state_file, status_menu::LaunchSettings};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Matrix {
    revision: u32,
    cells: BTreeMap<Tier, BTreeMap<String, Profile>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Update {
    revision: u32,
    tier: Tier,
    cli: String,
    profile: Value,
}

impl Matrix {
    pub(crate) fn load(paths: &Paths) -> Result<Self, String> {
        state_file::read(&paths.state_dir.join("dispatch-models.json"))
    }
    pub(crate) fn cell(&self, tier: Tier, cli: &str) -> Option<&Profile> {
        self.cells.get(&tier)?.get(cli)
    }
    fn apply(&mut self, change: Update, profile: Option<Profile>) -> Result<Value, String> {
        if self.revision != change.revision {
            return Err("Dispatch models changed. Reload and try again.".into());
        }
        if self.cell(change.tier, &change.cli) != profile.as_ref() {
            self.revision = self.revision.checked_add(1).ok_or("Revision exhausted")?;
            let row = self.cells.entry(change.tier).or_default();
            if let Some(p) = profile {
                row.insert(change.cli, p);
            } else {
                row.remove(&change.cli);
            }
            if row.is_empty() {
                self.cells.remove(&change.tier);
            }
        }
        Ok(json!(self))
    }
}

fn validate(tier: Tier, cli: &str, p: &Profile) -> Result<LaunchSettings, String> {
    if cli != p.cli || p.model.is_empty() {
        return Err("Choose a CLI and model on this machine.".into());
    }
    let launch = LaunchSettings::for_dispatch(p, tier)?;
    if cli == "codex" {
        launch.validate_executor_launch()?;
    } else {
        launch.dispatch_model_args()?;
    }
    let models = match cli {
        "codex" => return Ok(launch),
        "traex" => routing::traex_models()?,
        "pi" => routing::live_provider_models("--pi-models", "Pi")?,
        "opencode" => routing::live_provider_models("--opencode-models", "OpenCode")?,
        "claude" => routing::claude_models()?,
        "antigravity" => routing::antigravity_models()?,
        _ => return Err("Unsupported dispatch CLI".into()),
    };
    routing::validate_provider_model(p, &models)?;
    Ok(launch)
}

pub fn run(
    paths: &Paths,
    update: Option<&str>,
    lookup: Option<(String, Tier)>,
) -> Result<Value, String> {
    if let Some(raw) = update {
        if super::direction_caller(paths, ServerIdentity::discover().ok().as_ref())?.is_some() {
            return Err("Manage dispatch models in Workbench Settings or an outside shell.".into());
        }
        let change: Update =
            serde_json::from_str(raw).map_err(|_| "Invalid dispatch model change")?;
        if !matches!(
            change.cli.as_str(),
            "codex" | "traex" | "claude" | "antigravity" | "opencode" | "pi" | "dsh"
        ) {
            return Err("Unknown CLI".into());
        }
        let profile: Option<Profile> = serde_json::from_value(change.profile.clone())
            .map_err(|_| "Invalid dispatch profile")?;
        if let Some(p) = &profile {
            validate(change.tier, &change.cli, p)?;
        }
        return state_file::update(
            &paths.state_dir.join("dispatch-models.json"),
            |matrix: &mut Matrix| matrix.apply(change, profile),
        );
    }
    let policy = Policy::load(paths)?;
    if let Some((cli, tier)) = lookup {
        let profile = policy.matrix.cell(tier, &cli).or_else(|| {
            let global = policy.profile(tier);
            (global.cli == cli).then_some(global)
        });
        let args = match profile {
            Some(p) => validate(tier, &cli, p)?.dispatch_model_args()?,
            None if matches!(cli.as_str(), "pi" | "opencode")
                || super::verified_executor_startup(&cli) =>
            {
                vec![]
            }
            None => {
                return Err("This machine cannot verify the requested CLI before dispatch.".into());
            }
        };
        return Ok(json!({"profile":profile,"args":args}));
    }
    Ok(json!({"matrix":policy.matrix,"policy":policy}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn dispatch_matrix_is_scoped_and_revision_checked() {
        let mut m = Matrix::default();
        let p = Policy::default().terra;
        let change = |revision| Update {
            revision,
            tier: Tier::Luna,
            cli: "codex".into(),
            profile: Value::Null,
        };
        m.apply(change(0), Some(p.clone())).unwrap();
        assert_eq!(m.cell(Tier::Luna, "codex"), Some(&p));
        assert!(m.cell(Tier::Luna, "traex").is_none());
        assert!(m.cell(Tier::Sol, "codex").is_none());
        assert!(m.apply(change(0), None).is_err());
        m.apply(change(1), None).unwrap();
        assert_eq!(m.revision, 2);
        assert!(m.cells.is_empty());
    }
}
