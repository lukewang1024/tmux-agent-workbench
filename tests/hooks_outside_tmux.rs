use std::io::Write;
use std::os::unix::net::UnixListener;
use std::process::{Command, Stdio};

use tmux_agent_workbench::ipc::{Response, read_request, write_response};

fn run_hook(root: &std::path::Path, agent: &str, event: &str) {
    run_hook_with_tmux(root, agent, event, false);
}

fn run_hook_with_tmux(root: &std::path::Path, agent: &str, event: &str, stale_tmux: bool) {
    let mut command = Command::new(env!("CARGO_BIN_EXE_tmux-agent-workbench"));
    command
        .args(["hook", "ingest", agent, event])
        .env_remove("TMUX_AGENT_WORKBENCH_TMUX_SOCKET")
        .env("XDG_RUNTIME_DIR", root)
        .env("XDG_CONFIG_HOME", root.join("config"))
        .env("XDG_STATE_HOME", root.join("state"))
        .env("XDG_CACHE_HOME", root.join("cache"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if stale_tmux {
        command
            .env("TMUX", "/tmp/vanished-tmux-socket,123,0")
            .env("TMUX_PANE", "%25");
    } else {
        command.env_remove("TMUX").env_remove("TMUX_PANE");
    }
    let mut child = command.spawn().unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(br#"{"session_id":"outside-tmux-test","cwd":"/tmp","thread_name":"test","agent_pid":42}"#)
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "{agent}/{event}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(output.stderr.is_empty());
    assert_eq!(output.stdout, b"{}\n");
}

#[test]
fn global_hooks_succeed_without_tmux_or_daemon_for_every_agent() {
    let temp = tempfile::tempdir().unwrap();
    for agent in ["codex", "claude", "trae", "opencode"] {
        for event in [
            "SessionStart",
            "UserPromptSubmit",
            "PostToolUse",
            "PermissionRequest",
            "Stop",
        ] {
            run_hook(temp.path(), agent, event);
        }
    }
}

#[test]
fn detached_codex_hook_tolerates_unmatched_pane_and_still_delivers_when_matched() {
    for (agent, matched, stale_tmux) in [
        ("codex", false, false),
        ("codex", true, false),
        ("codex", true, true),
        ("trae", false, false),
        ("trae", true, false),
        ("trae", true, true),
    ] {
        let temp = tempfile::tempdir().unwrap();
        let runtime = temp.path().join("tmux-agent-workbench");
        std::fs::create_dir(&runtime).unwrap();
        let listener = UnixListener::bind(runtime.join("daemon-test.sock")).unwrap();
        let server = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let request = read_request(&stream).unwrap();
            assert_eq!(request.method, "agent.event.ingest");
            assert_eq!(request.params["session_id"], "outside-tmux-test");
            let response = if matched {
                Response::success(request.id, serde_json::json!({}))
            } else {
                Response::error(request.id, "not_found", "no matching live pane")
            };
            write_response(&stream, &response).unwrap();
        });
        run_hook_with_tmux(temp.path(), agent, "Stop", stale_tmux);
        server.join().unwrap();
    }
}

#[test]
fn trae_auxiliary_session_does_not_report_its_parent_pane() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = temp.path().join("tmux-agent-workbench");
    std::fs::create_dir(&runtime).unwrap();
    let listener = UnixListener::bind(runtime.join("daemon-test.sock")).unwrap();
    listener.set_nonblocking(true).unwrap();
    let native_child = r#"{"session_id":"child","agent_id":"native-worker","agent_pid":4242}"#;
    let title_helper = r#"{"session_id":"title-helper","transcript_path":null,"agent_pid":4242}"#;
    for (event, payload) in [
        ("UserPromptSubmit", native_child),
        ("SessionStart", title_helper),
        ("UserPromptSubmit", title_helper),
        ("Stop", title_helper),
    ] {
        let mut child = Command::new(env!("CARGO_BIN_EXE_tmux-agent-workbench"))
            .args(["hook", "ingest", "trae", event])
            .env("XDG_RUNTIME_DIR", temp.path())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(payload.as_bytes())
            .unwrap();
        let output = child.wait_with_output().unwrap();
        assert!(output.status.success());
        assert_eq!(output.stdout, b"{}\n");
        assert_eq!(
            listener.accept().unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock
        );
    }
}

#[test]
fn trae_and_opencode_do_not_bind_an_unverified_shared_backend_by_cwd() {
    for agent in ["trae", "opencode"] {
        let temp = tempfile::tempdir().unwrap();
        let runtime = temp.path().join("tmux-agent-workbench");
        std::fs::create_dir(&runtime).unwrap();
        let listener = UnixListener::bind(runtime.join("daemon-test.sock")).unwrap();
        listener.set_nonblocking(true).unwrap();
        let mut child = Command::new(env!("CARGO_BIN_EXE_tmux-agent-workbench"))
            .args(["hook", "ingest", agent, "UserPromptSubmit"])
            .env("XDG_RUNTIME_DIR", temp.path())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(br#"{"session_id":"unbound","cwd":"/tmp"}"#)
            .unwrap();
        let output = child.wait_with_output().unwrap();
        assert!(output.status.success());
        assert_eq!(output.stdout, b"{}\n");
        assert_eq!(
            listener.accept().unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock
        );
    }
}

#[test]
fn trae_install_uses_cli_home_and_preserves_existing_hooks() {
    let temp = tempfile::tempdir().unwrap();
    let trae_home = temp.path().join("trae");
    let cli_home = temp.path().join("custom-cli");
    std::fs::create_dir_all(&cli_home).unwrap();
    let path = cli_home.join("hooks.json");
    std::fs::write(&path, br#"{"version":1,"hooks":{"Stop":[{"hooks":[{"type":"command","command":"foreign-hook"}]}]}}"#).unwrap();
    let run = |action| {
        Command::new(env!("CARGO_BIN_EXE_tmux-agent-workbench"))
            .args(["hooks", action, "traex"])
            .env("TRAE_HOME", &trae_home)
            .env("TRAECLI_HOME", &cli_home)
            .output()
            .unwrap()
    };
    assert!(run("install").status.success());
    assert!(run("install").status.success());
    let installed = std::fs::read_to_string(&path).unwrap();
    assert!(installed.contains("foreign-hook"));
    assert_eq!(
        installed
            .matches("hook ingest trae UserPromptSubmit")
            .count(),
        1
    );
    assert!(run("check").status.success());
    assert!(!trae_home.join("hooks.json").exists());
    assert!(run("remove").status.success());
    let removed = std::fs::read_to_string(path).unwrap();
    assert!(removed.contains("foreign-hook"));
    assert!(!removed.contains("hook ingest trae"));
}

#[test]
fn large_tool_result_is_consumed_but_only_lifecycle_metadata_is_forwarded() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = temp.path().join("tmux-agent-workbench");
    std::fs::create_dir(&runtime).unwrap();
    let listener = UnixListener::bind(runtime.join("daemon-large.sock")).unwrap();
    listener.set_nonblocking(true).unwrap();
    let server = std::thread::spawn(move || {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        let stream = loop {
            match listener.accept() {
                Ok((stream, _)) => break stream,
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    assert!(
                        std::time::Instant::now() < deadline,
                        "hook did not forward the event"
                    );
                    std::thread::sleep(std::time::Duration::from_millis(10));
                }
                Err(error) => panic!("{error}"),
            }
        };
        stream.set_nonblocking(false).unwrap();
        stream
            .set_read_timeout(Some(std::time::Duration::from_secs(5)))
            .unwrap();
        let request = read_request(&stream).unwrap();
        assert_eq!(request.params["session_id"], "large-result-test");
        assert_eq!(request.params["event"], "activity");
        assert!(serde_json::to_vec(&request.params).unwrap().len() < 4096);
        write_response(
            &stream,
            &Response::success(request.id, serde_json::json!({})),
        )
        .unwrap();
    });
    let payload = serde_json::to_vec(&serde_json::json!({
        "tool_response": {"output": "x".repeat(1024 * 1024)},
        "session_id": "large-result-test", "thread_name": "test", "cwd": "/tmp"
    }))
    .unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_tmux-agent-workbench"))
        .args(["hook", "ingest", "codex", "PostToolUse"])
        .env_remove("TMUX")
        .env_remove("TMUX_PANE")
        .env_remove("TMUX_AGENT_WORKBENCH_TMUX_SOCKET")
        .env("XDG_RUNTIME_DIR", temp.path())
        .env("XDG_CONFIG_HOME", temp.path().join("config"))
        .env("XDG_STATE_HOME", temp.path().join("state"))
        .env("XDG_CACHE_HOME", temp.path().join("cache"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(&payload).unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    server.join().unwrap();
}
