use std::ffi::{OsStr, OsString};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

const NPM_ENTRY: &str = "@deepseek-ai/dsh/lib/bin.js";

fn official_entry(path: &Path) -> Option<PathBuf> {
    let path = path.canonicalize().ok()?;
    path.ends_with(NPM_ENTRY).then_some(path)
}

pub(crate) fn launcher() -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    launcher_on_path(&path)
}

fn launcher_on_path(path: &OsStr) -> Option<PathBuf> {
    std::env::split_paths(path).find_map(|directory| {
        let entry = official_entry(&directory.join("dsh"))?;
        std::fs::metadata(&entry)
            .is_ok_and(|metadata| metadata.is_file() && metadata.permissions().mode() & 0o111 != 0)
            .then_some(entry)
    })
}

// The published package's dsh bin is a Node script. Only the official Web
// profile represents a human-facing service in a Workbench pane.
pub(crate) fn is_web_process(args: &[OsString]) -> bool {
    let Some((script, arguments)) = args.get(1..).and_then(|args| args.split_first()) else {
        return false;
    };
    let mut arguments = arguments.iter().map(OsString::as_os_str);
    let web = match arguments.next().and_then(OsStr::to_str) {
        Some("web" | "--profile=web") => true,
        Some("--profile") => arguments.next() == Some(OsStr::new("web")),
        _ => false,
    };
    let script = Path::new(script);
    web && script.is_absolute()
        && !arguments.any(|arg| {
            matches!(
                arg.to_str(),
                Some(
                    "-h" | "--help"
                        | "-V"
                        | "--version"
                        | "--dump-config"
                        | "--dump-default-config"
                        | "--dump-config-schema"
                )
            )
        })
        && (script.ends_with(NPM_ENTRY) || official_entry(script).is_some())
}

pub(crate) fn is_workbench_process(args: &[OsString]) -> bool {
    let Some(script) = args.get(1).map(Path::new) else {
        return false;
    };
    if !script.is_absolute() || !script.ends_with("dsh-live/terminal.mjs") {
        return false;
    }
    let Ok(paths) = crate::paths::Paths::discover_read_only() else {
        return false;
    };
    let helper = paths.state_dir.join("dsh-live/terminal.mjs");
    script == helper
        && args
            .get(2)
            .is_some_and(|launcher| official_entry(Path::new(launcher)).is_some())
}

pub(crate) fn is_antigravity_workbench_process(args: &[OsString]) -> bool {
    let Some(script) = args.get(1).map(Path::new) else {
        return false;
    };
    if !script.is_absolute() || !script.ends_with("agy-acp/terminal.mjs") {
        return false;
    }
    let Ok(paths) = crate::paths::Paths::discover_read_only() else {
        return false;
    };
    same_helper(script, &paths.state_dir.join("agy-acp/terminal.mjs"))
        && args.get(2).is_some_and(|launcher| launcher == "agy")
}

fn same_helper(script: &Path, installed: &Path) -> bool {
    script == installed
        || script
            .canonicalize()
            .ok()
            .zip(installed.canonicalize().ok())
            .is_some_and(|(script, installed)| script == installed)
}

pub(crate) const WEB_ARGS: &[&str] = &[
    "--profile",
    "web",
    "--host",
    "127.0.0.1",
    "--port",
    "0",
    "--no-open",
];

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    #[test]
    fn helper_recognition_accepts_a_symlinked_state_root_only_for_the_same_file() {
        let root = tempfile::tempdir().unwrap();
        let real = root.path().join("real/agy-acp");
        std::fs::create_dir_all(&real).unwrap();
        let installed = real.join("terminal.mjs");
        std::fs::write(&installed, "").unwrap();
        symlink(root.path().join("real"), root.path().join("alias")).unwrap();
        assert!(same_helper(
            &root.path().join("alias/agy-acp/terminal.mjs"),
            &installed
        ));
        let other = root.path().join("other.mjs");
        std::fs::write(&other, "").unwrap();
        assert!(!same_helper(&other, &installed));
        assert!(!same_helper(&root.path().join("missing"), &installed));
    }

    #[test]
    fn launch_and_discovery_require_the_official_npm_entry() {
        let root = tempfile::tempdir().unwrap();
        let unrelated = root.path().join("unrelated");
        let bin = root.path().join("bin");
        let entry = root.path().join("node_modules").join(NPM_ENTRY);
        for dir in [&unrelated, &bin, entry.parent().unwrap()] {
            std::fs::create_dir_all(dir).unwrap();
        }
        std::fs::write(unrelated.join("dsh"), "").unwrap();
        std::fs::write(&entry, "").unwrap();
        std::fs::set_permissions(&entry, std::fs::Permissions::from_mode(0o755)).unwrap();
        symlink(&entry, bin.join("dsh")).unwrap();

        let path = std::env::join_paths([&unrelated, &bin]).unwrap();
        assert_eq!(launcher_on_path(&path), Some(entry.clone()));
        assert_eq!(launcher_on_path(unrelated.as_os_str()), None);
        let args = |script: &Path, profile: &[&str]| {
            [OsString::from("node"), script.as_os_str().into()]
                .into_iter()
                .chain(profile.iter().map(OsString::from))
                .collect::<Vec<_>>()
        };
        assert!(is_web_process(&args(&entry, WEB_ARGS)));
        assert!(is_web_process(&args(&bin.join("dsh"), &["web"])));
        assert!(is_web_process(&args(&entry, &["--profile=web"])));
        assert!(!is_web_process(&args(&unrelated.join("dsh"), &["web"])));
        for profile in [
            &["--profile", "acp"][..],
            &["headless", "web"],
            &["web", "--help"],
            &["web", "--dump-config"],
        ] {
            assert!(!is_web_process(&args(&entry, profile)));
        }
    }
}
