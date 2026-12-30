use super::*;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub(super) enum Mode {
    Manual,
    Yolo,
    Automatic,
    ReadOnly,
    Plan,
}

pub(super) fn observed(tool: Tool, settings: &Value) -> Option<Mode> {
    use Mode::*;
    if tool == Tool::Antigravity && settings["transport"] == "native" {
        return match (
            settings["permission"].as_str()?,
            settings["switchYolo"].as_bool()?,
        ) {
            ("yolo", true) => Some(Yolo),
            ("default", false) => Some(Manual),
            ("auto" | "accept-edits", false) => Some(Automatic),
            ("plan", false) => Some(Plan),
            _ => None,
        };
    }
    match (tool, settings["permission"].as_str()?) {
        (Tool::Codex | Tool::Claude, "manual") | (Tool::Traex | Tool::Antigravity, "default") => {
            Some(Manual)
        }
        (Tool::Codex, "yolo")
        | (Tool::Traex, "full-access")
        | (Tool::Claude, "bypassPermissions") => Some(Yolo),
        (Tool::Antigravity, "auto")
            if settings["transport"].is_null() && settings["switchYolo"] == true =>
        {
            Some(Yolo)
        }
        (Tool::Codex, "automatic") | (_, "auto" | "acceptEdits") => Some(Automatic),
        (Tool::Codex, "read-only") => Some(ReadOnly),
        (Tool::Claude | Tool::Traex, "plan") => Some(Plan),
        _ => None,
    }
}

fn source_settings(paths: &Paths, tmux_command: &Tmux, source: &Source) -> Option<Value> {
    let tool = provider(source.agent.kind);
    let fingerprint = source.agent.process.as_ref()?;
    // The reader must write its private request outside the user's checkout.
    let cwd = tmux(
        tmux_command,
        &[
            "display-message",
            "-p",
            "-t",
            &source.role.pane,
            "#{pane_current_path}",
        ],
    )
    .ok()?;
    live_readback(
        paths,
        &source.role.pane,
        &cwd,
        fingerprint.pid,
        tool.name(),
        tmux_command,
        LiveReadback::Permission,
    )
}

pub(super) fn native_idle_draft(paths: &Paths, tmux_command: &Tmux, source: &Source) -> bool {
    source.agent.kind == AgentKind::Antigravity
        && source_settings(paths, tmux_command, source).is_some_and(|settings| {
            settings["transport"] == "native" && settings["idleDraft"] == true
        })
}

pub(super) fn source_mode(paths: &Paths, tmux_command: &Tmux, source: &Source) -> Option<Mode> {
    let tool = provider(source.agent.kind);
    let mut settings = source_settings(paths, tmux_command, source)?;
    if tool == Tool::Antigravity
        && settings["transport"].is_null()
        && settings["permission"] == "auto"
        && settings["switchYolo"] != true
    {
        settings["switchYolo"] = legacy_agy_yolo(source.agent.process.as_ref()?).into();
    }
    observed(tool, &settings)
}

#[cfg(target_os = "linux")]
fn legacy_agy_yolo(fingerprint: &crate::model::ProcessFingerprint) -> bool {
    use std::os::unix::ffi::OsStringExt;
    let agent = AgentProcess {
        kind: AgentKind::Antigravity,
        fingerprint: fingerprint.clone(),
        resume_session_id: None,
    };
    if !process::is_live_agent(&agent) {
        return false;
    }
    let Ok(bytes) = fs::read(format!("/proc/{}/cmdline", fingerprint.pid)) else {
        return false;
    };
    let argv = bytes
        .split(|byte| *byte == 0)
        .map(|arg| std::ffi::OsString::from_vec(arg.to_vec()))
        .collect::<Vec<_>>();
    crate::dsh::is_antigravity_workbench_process(&argv)
        && argv
            .get(4)
            .and_then(|options| options.to_str())
            .and_then(|options| serde_json::from_str::<Value>(options).ok())
            .is_some_and(|options| options["yolo"] == true)
        && process::is_live_agent(&agent)
}

#[cfg(not(target_os = "linux"))]
fn legacy_agy_yolo(_: &crate::model::ProcessFingerprint) -> bool {
    false
}

pub(super) fn codex_probe(
    paths: &Paths,
    tmux_command: &Tmux,
    pane: &str,
    key: &str,
) -> Option<Mode> {
    let helper = live_readback_helper()?;
    let request = json!({"action": "probeCodexSwitchPermission", "socket": tmux_command.server().socket_path,
        "pane": pane, "key": key});
    let settings = executor_readback_request(&helper, &paths.state_dir, &request)?;
    observed(Tool::Codex, &settings)
}

pub(super) fn require_target(tool: Tool, mode: Mode, _owner: bool) -> Result<(), String> {
    if !matches!(
        tool,
        Tool::Codex | Tool::Traex | Tool::Claude | Tool::Antigravity
    ) {
        return Err(format!(
            "{} does not expose a verified equivalent permission mode for this switch.",
            label(tool)
        ));
    }
    if !matches!(mode, Mode::Manual | Mode::Yolo) {
        return Err(
            "Workbench cannot verify an equivalent target for the current permission mode.".into(),
        );
    }
    Ok(())
}

pub(super) fn confirm_source(
    paths: &Paths,
    tmux_command: &Tmux,
    source: &Source,
    key: &str,
) -> Result<Mode, String> {
    source_mode(paths, tmux_command, source)
        .or_else(|| (source.agent.kind == AgentKind::Codex).then(|| codex_probe(paths, tmux_command, &source.role.pane, key)).flatten())
        .ok_or_else(|| {
            if source.agent.kind == AgentKind::Codex {
                "Workbench could not read the active Codex permission. Keep any draft intact and close other terminal controls, or display the Codex /permissions menu and review the switch again.".into()
            } else {
                format!("Workbench could not verify the active permission mode in this {} session.", label(provider(source.agent.kind)))
            }
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn distinguishes_provider_bypass_from_automatic_review_and_unknown_modes() {
        for (tool, permission) in [
            (Tool::Codex, "yolo"),
            (Tool::Claude, "bypassPermissions"),
            (Tool::Traex, "full-access"),
        ] {
            assert_eq!(
                observed(tool, &json!({"permission": permission})),
                Some(Mode::Yolo)
            );
        }
        assert_eq!(
            observed(Tool::Antigravity, &json!({"permission": "auto"})),
            Some(Mode::Automatic)
        );
        assert_eq!(
            observed(
                Tool::Antigravity,
                &json!({"permission": "auto", "switchYolo": true})
            ),
            Some(Mode::Yolo)
        );
        assert_eq!(observed(Tool::Pi, &json!({"permission": null})), None);
        assert!(require_target(Tool::Codex, Mode::Automatic, false).is_err());
        assert!(require_target(Tool::Antigravity, Mode::Yolo, true).is_ok());
        assert!(require_target(Tool::Antigravity, Mode::Yolo, false).is_ok());
        assert!(require_target(Tool::Opencode, Mode::Yolo, false).is_err());
    }

    #[test]
    fn native_antigravity_requires_consistent_permission_and_bypass_readback() {
        for (permission, switch_yolo, expected) in [
            ("yolo", true, Some(Mode::Yolo)),
            ("yolo", false, None),
            ("auto", false, Some(Mode::Automatic)),
            ("auto", true, None),
            ("accept-edits", false, Some(Mode::Automatic)),
            ("default", false, Some(Mode::Manual)),
            ("default", true, None),
            ("plan", false, Some(Mode::Plan)),
            ("unexpected", true, None),
        ] {
            assert_eq!(
                observed(
                    Tool::Antigravity,
                    &json!({
                        "transport": "native", "permission": permission, "switchYolo": switch_yolo,
                    })
                ),
                expected
            );
        }
        assert_eq!(
            observed(
                Tool::Antigravity,
                &json!({
                    "transport": "native", "permission": "yolo",
                })
            ),
            None
        );
    }
}
