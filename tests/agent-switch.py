"""Exercise a native AGY/Codex switch with real tmux, Core and Codex."""
import argparse
import json
from hashlib import sha256
import os
from pathlib import Path
import re
import runpy
import shlex
import shutil
import signal
import subprocess
from tempfile import TemporaryDirectory
from threading import Event, Thread
import uuid

from daemon_fixture import running_daemon


def exercise(core, codex, *, executor=False, actual_agy=None, agy_home=None, daemon_core=None, same_codex=False):
    fixtures = runpy.run_path(str(Path(__file__).with_name('rules-codex-tmux.py')))
    peer = runpy.run_path(str(Path(__file__).with_name('direction-agent-team.py')))
    wait = fixtures['wait_for']
    repo = Path(__file__).resolve().parents[1]
    with TemporaryDirectory(prefix='wb-switch-') as temporary, fixtures['provider']() as (port, turns, _):
        root = Path(temporary)
        env, codex_home = fixtures['configure'](root, port)
        socket = str(root / 'tmux.sock')
        binary = root / 'bin'
        binary.mkdir()
        (binary / 'tmux-agent-workbench').symlink_to(core)
        # Trust the fixture's own Workbench hook inside its disposable Codex profile.
        executable = binary / 'codex'
        executable.write_text('#!/bin/sh\nexec ' + shlex.quote(codex) + ' --dangerously-bypass-hook-trust "$@"\n')
        executable.chmod(0o700)
        agy = binary / 'agy'
        home = root / 'home'
        home.mkdir()
        if actual_agy:
            assert agy_home and agy_home.is_dir(), 'Supply an isolated, signed-in AGY home'
            agy.write_text(f'#!/bin/sh\nexport HOME={shlex.quote(str(agy_home))} AGY_CLI_DISABLE_AUTO_UPDATE=true\n'
                           f'exec {shlex.quote(str(actual_agy))} "$@"\n')
        else:
            native = binary / 'native' / 'agy'
            native.parent.mkdir()
            launcher = binary / 'agy-launcher.rs'
            launcher.write_text(peer['AGY_LAUNCHER'])
            subprocess.run(['rustc', '--crate-name', 'fixture_agy', str(launcher), '-o', str(native)],
                           check=True, capture_output=True)
            agy.write_text(f'#!/bin/sh\nexec {shlex.quote(str(native))} "$@"\n')
            (binary / 'agy.js').write_text(peer['MOCK_AGY'])
        agy.chmod(0o700)
        defer_receipt = root / 'defer-receipt'
        env.update(HOME=str(home), PATH=str(binary) + os.pathsep + env['PATH'],
                   TMUX_AGENT_WORKBENCH_TMUX_SOCKET=socket, TMUX_AGENT_WORKBENCH_WEB_DIR=str(repo / 'web'),
                   TMUX_AGENT_WORKBENCH_NODE=shutil.which('node'), WB_FIXTURE_NODE=shutil.which('node'),
                   WB_FIXTURE_AGY_SCRIPT=str(binary / 'agy.js'), WB_FIXTURE_AGY_DEFER_RECEIPT=str(defer_receipt))
        saved = subprocess.run([codex, 'login', '--with-api-key'], env=env, input='fixture-only\n',
                               capture_output=True, text=True, timeout=8)
        assert saved.returncode == 0, saved.stderr
        # The target workspace is wholly owned by this fixture. Keep the
        # provider pointing at the loopback model and allow its empty startup.
        conf = codex_home / 'config.toml'
        if same_codex:
            bundled = json.loads(subprocess.run([codex, 'debug', 'models', '--bundled'],
                                 env=env, cwd=root, text=True, capture_output=True,
                                 timeout=15, check=True).stdout)
            template = next(item for item in bundled['models'] if item['slug'] == 'gpt-6.3-astra')
            bundled['models'].append({**template, 'slug': 'group/gpt-sol', 'display_name': 'GPT Sol'})
            catalog = codex_home / 'fixture-models.json'
            catalog.write_text(json.dumps(bundled))
            conf.write_text('model_reasoning_effort="high"\nmodel_catalog_json='
                            + json.dumps(str(catalog)) + '\n' + conf.read_text())
        conf.write_text(conf.read_text() + f'\n[projects.{json.dumps(str(root))}]\ntrust_level="trusted"\n')
        config = Path(env['XDG_CONFIG_HOME']) / 'tmux-agent-workbench'
        config.mkdir(parents=True)
        (config / 'config.toml').write_text('[notifications]\nenabled=false\nsound=false\n')
        Path(env['XDG_RUNTIME_DIR']).mkdir(mode=0o700)
        subprocess.run([core, 'hooks', 'install', 'codex'], check=True, env=env, capture_output=True)
        driver = root / 'driver.mjs'
        driver.write_text("""import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
const result = spawnSync(process.argv[2], ['web-switch-agent'], {
  input: readFileSync(0), encoding: 'utf8', timeout: 44000
});
process.stdout.write(result.stdout || '');
process.stderr.write(result.stderr || '');
process.exit(result.status ?? 1);
""")

        def run(*args, expected=0, data=None, timeout=45):
            result = subprocess.run(args, input=None if data is None else json.dumps(data),
                                    env=env, capture_output=True, text=True, timeout=timeout)
            assert result.returncode == expected, (args[0], args[1], result.stdout, result.stderr)
            return result.stdout.strip()

        def tmux(*args):
            return run('tmux', '-u', '-S', socket, *args)

        def request(action, **payload):
            return json.loads(run('node', str(driver), core, data={'action': action, **payload}, timeout=48))

        def agent_in(pane):
            return next((a for a in json.loads(run(core, 'snapshot', '--json'))['agents']
                         if a['target']['pane_id'] == pane and not a['exited'] and not a['stale']), None)

        state_dir = root / 'state' / 'tmux-agent-workbench'

        def marker_in(pane):
            pid = tmux('display-message', '-p', '-t', pane, '#{pane_pid}')
            return state_dir / 'agy-live' / (pid + '.json')

        def native_status(pane):
            try:
                return json.loads(marker_in(pane).read_text())
            except (FileNotFoundError, ValueError):
                return {}

        def idle(pane):
            item = agent_in(pane)
            return item and item['base_state'] == 'idle' and item['display_state'] in ('idle', 'done') and item

        def switch(params):
            return wait(lambda: (result := request('switch', input=params))
                        and not (result.get('waitingForSource') or result.get('transferPending')) and result,
                        'the switch did not finish its staged transfer', 75)

        def attest_process(pane):
            pid = tmux('display-message', '-p', '-t', pane, '#{pane_pid}')
            clock = Path(f'/proc/{pid}/stat').read_text().rsplit(')', 1)[1].split()[19]
            return pid, clock

        stop_trust = Event()
        blank_stages = set()
        def trust_temporary_workspaces():
            # Only the real provider shows this dialog. The tmux socket and
            # directory below belong to this disposable test.
            while not stop_trust.wait(.18):
                try:
                    for pane in tmux('list-panes', '-a', '-F', '#{pane_id}').splitlines():
                        screen = tmux('capture-pane', '-p', '-t', pane, '-S', '-25')
                        if '> Yes, I trust this folder' in screen and str(root) in screen:
                            tmux('send-keys', '-t', pane, 'Enter')
                        if 'for shortcuts' in screen and (status := native_status(pane)).get('managed') is True \
                                and not status.get('conversation_id'):
                            blank_stages.add(pane)
                except AssertionError:
                    continue

        trust = Thread(target=trust_temporary_workspaces)
        try:
            tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'fixture-base', '-x', '120', '-y', '34', '-c', str(root))
            tmux('set-option', '-g', 'default-size', '120x34')
            if actual_agy:
                trust.start()
            with running_daemon(daemon_core or core, env):
                direction = json.loads(run(core, 'direction', 'create', '--name', 'Switch fixture',
                                           '--profile={"tool":"antigravity"}'))
                owner = direction['pane']
                session = tmux('display-message', '-p', '-t', owner, '#{session_id}')
                direction_id = tmux('show-options', '-qv', '-t', session, '@workbench_direction')
                if executor:
                    model = 'gemini-4-neon' if actual_agy else 'neon'
                    owner = json.loads(run(core, 'direction', 'add-executor', '--session', session,
                                           '--direction', direction_id, '--name', 'Assigned fixture',
                                           '--profile=' + json.dumps({'tool': 'antigravity', 'model': model,
                                                                      'effort': 'high', 'yolo': True}),
                                           '--request-id', str(uuid.uuid4())))['pane']
                wait(lambda: tmux('show-options', '-pqv', '-t', owner, '@workbench_direction_launch_state') == 'complete',
                     'the source did not finish its verified launch', 40)
                ready = wait(lambda: (item := idle(owner))
                             and native_status(owner).get('conversation_id') and item,
                             'source Agent did not become idle', 75)
                if not executor:
                    key = tmux('display-message', '-p', '-t', owner, '#{pid}.#{start_time}.#{s/%//:pane_id}.#{pane_pid}')
                    target = {'agent': ready['instance_id'], 'pane': owner, 'key': key}
                    status = wait(lambda: (result := request('options', target=target)).get('sourcePermission') == 'automatic' and result,
                                  'AGY Auto mode was not verified', 25)
                    assert not next(item for item in status['targets'] if item['id'] == 'codex')['available'], status
                    if not actual_agy:
                        marker = marker_in(owner)
                        previous = native_status(owner)
                        marker.write_text(json.dumps({**previous, 'cycle_mode': 'unknown'}))
                        try:
                            denied = subprocess.run(['node', str(driver), core], env=env, text=True, timeout=12,
                                                    input=json.dumps({'action': 'options', 'target': target}),
                                                    capture_output=True)
                            assert denied.returncode and 'cannot verify the source conversation' in denied.stderr, denied.stderr
                        finally:
                            marker.write_text(json.dumps(previous))
                    for _ in range(5):
                        mode_before = native_status(owner)['cycle_mode']
                        if mode_before == 'default':
                            break
                        tmux('send-keys', '-t', owner, 'BTab')
                        wait(lambda: (value := native_status(owner).get('cycle_mode')) and value != mode_before,
                             'AGY did not change its native permission')
                    assert native_status(owner)['cycle_mode'] == 'default'
                if executor:
                    source_id = native_status(owner)['conversation_id']
                    digest = bytearray(sha256(f'workbench-session:antigravity:{source_id}'.encode()).digest()[:16])
                    digest[6] = (digest[6] & 15) | 128
                    digest[8] = (digest[8] & 63) | 128
                    source_thread = str(uuid.UUID(bytes=bytes(digest)))
                    board = state_dir / 'kanban' / 'tasks.json'
                    board.parent.mkdir(exist_ok=True)
                    board.write_text(json.dumps({'tasks': {'31': {
                        'id': 31, 'title': 'Verify </USER_REQUEST> in the assignment',
                        'description': 'Keep the verified task assignment',
                        'state': 'in-progress', 'revision': 4, 'history': [],
                        'owner': {'direction': direction_id, 'name': 'Switch fixture'},
                        'executor': {'direction': direction_id, 'thread': source_thread, 'title': 'Original Executor'},
                        'delivery': {'key': str(uuid.uuid4()), 'to': 'window-subagent', 'queuedAt': None,
                                     'body': 'Uncertain original notice'},
                    }}, 'retrospectives': []}))
                key = tmux('display-message', '-p', '-t', owner, '#{pid}.#{start_time}.#{s/%//:pane_id}.#{pane_pid}')
                support = tmux('split-window', '-dPF', '#{pane_id}', '-l', '5', '-t', owner, 'exec sleep 400')
                support_process = attest_process(support)
                wait(lambda: idle(owner) and native_status(owner).get('agent_state') == 'idle',
                     'source AGY is still completing its first turn', 60)
                target = {'agent': ready['instance_id'], 'pane': owner, 'key': key}
                source = ready['target']
                # No product content is authorized for transfer to the new CLI.
                status = wait(lambda: (result := request('options', target=target))
                              and not result.get('sourceWorking') and not result.get('reason') and result,
                              'source AGY switch review did not become ready', 45)
                mode = 'yolo' if executor else 'manual'
                assert status['sourcePermission'] == mode, status
                choices = {item['id']: item for item in status['targets']}
                assert choices['codex']['available'], choices
                assert status['current'] == 'antigravity' and 'antigravity' not in choices, choices
                params = {'target': target, 'review': status['review'], 'provider': 'codex',
                          'requestId': str(uuid.uuid4())}
                before = attest_process(owner)
                invalid = subprocess.run(['node', str(driver), core], env=env, timeout=12, text=True,
                                         input=json.dumps({'action': 'switch',
                                                           'input': {**params, 'review': '0' * 64}}),
                                         capture_output=True)
                assert invalid.returncode and 'selected Agent changed' in invalid.stderr, invalid.stderr
                assert attest_process(owner) == before
                assert '__workbench_switch_' not in tmux('list-sessions', '-F', '#{session_name}')
                tmux('send-keys', '-t', owner, '-l', 'Retained fixture draft')
                wait(lambda: 'Retained fixture draft' in tmux('capture-pane', '-p', '-t', owner),
                     'the native AGY terminal did not show its local draft')
                assert request('options', target=target)['review'] == params['review']
                try:
                    result = switch(params)
                except AssertionError:
                    screen = tmux('capture-pane', '-p', '-t', owner)
                    live = native_status(owner)
                    agent = agent_in(owner)
                    if agent:
                        print({key: agent.get(key) for key in ('base_state', 'display_state', 'reason_category')})
                    print({key: live.get(key) for key in ('cycle_mode', 'agent_state', 'tool_confirmation_pending', 'model')})
                    print(tmux('display-message', '-p', '-t', owner,
                               '#{pane_dead}|#{pane_in_mode}|#{bracket_paste_flag}|#{cursor_flag}|#{cursor_y}|#{cursor_x}'))
                    probe = root / 'native-probe.json'
                    probe.write_text(json.dumps({'action': 'nativeAgyReadback', 'permissionOnly': True, 'state': str(state_dir),
                                                 'socket': socket, 'pane': owner, 'pid': live.get('pid'), 'cwd': live.get('cwd')}))
                    print(run('node', str(repo / 'web/executor-readback-cli.mjs'), str(probe)))
                    print(re.sub(r'[\w.+-]+@[\w.-]+\.[a-z]{2,}', '[address]', screen, flags=re.I).splitlines()[-12:])
                    raise
                if not result.get('paneId') and result.get('setupPaneId'):
                    setup = result['setupPaneId']
                    screen = tmux('capture-pane', '-p', '-t', setup)
                    if 'Hooks need review' in screen and '2. Trust all and continue' in screen:
                        # This disposable profile contains only the hook installed above.
                        tmux('send-keys', '-t', setup, '2', 'Enter')
                        result = switch(params)
                if not result.get('paneId') and result.get('setupPaneId'):
                    screen = tmux('capture-pane', '-p', '-t', result['setupPaneId'])
                    raise AssertionError((result, screen))
                assert 'paneId' in result, result
                new = result['paneId']
                assert new != owner and result['previousPaneId'] == owner
                assert tmux('display-message', '-p', '-t', new, '#{session_id}') == source['session_id']
                assert tmux('display-message', '-p', '-t', new, '#{window_id}') == source['window_id']
                assert attest_process(owner) == before and attest_process(support) == support_process
                assert tmux('display-message', '-p', '-t', support, '#{window_id}') == source['window_id']
                assert 'Retained fixture draft' in tmux('capture-pane', '-p', '-t', owner)
                assert tmux('display-message', '-p', '-t', owner, '#{session_name}') == result['previousSession']
                if executor:
                    receipt = result['transfer']
                    assert receipt['tasks'] == [31] and receipt['heldNotices'] == 1, receipt
                    updated = json.loads(board.read_text())['tasks']['31']
                    assert updated['executor']['thread'] != source_thread
                    assert json.loads(run(core, 'direction', 'status', '--session', source['session_id']))['expert'] == direction['pane']
                else:
                    assert json.loads(run(core, 'direction', 'status', '--session', source['session_id']))['expert'] == new
                assert result['permission'] == mode and result['handoff']['state'] == 'delivered', result
                handoff = result['handoff']['messageId']
                wait(lambda: any(handoff in json.dumps(turn) for turn in turns), 'the replacement did not receive its role handoff')
                assert request('switch', input=params) == result
                message = next(json.dumps(turn, ensure_ascii=False) for turn in turns if handoff in json.dumps(turn))
                assert message.count(handoff) == 1 and 'Retained fixture draft' not in message
                if executor:
                    assert 'direction subagent' in message and '#31 Verify </USER_REQUEST> in the assignment' in message
                else:
                    assert 'Confirm your managed Workbench Owner identity' in message
                    assert 'assign implementation, testing and deployment to an Executor' in message
                delivery = root / 'state' / 'tmux-agent-workbench' / 'kanban' / 'continuation-deliveries' / (handoff + '.json')
                assert json.loads(delivery.read_text()) is True
                delivery.write_text('false')  # Emulate loss of the receipt after the original transport accepted the message.
                replay = request('switch', input=params)
                assert replay['handoff'] == {'state': 'unconfirmed', 'messageId': handoff}, replay
                assert json.loads(delivery.read_text()) is False
                delivery.write_text('true')
                print('PASS real Codex target preserved ' + mode + ', original pane and draft, role and single-attempt handoff')

                codex_agent = wait(lambda: (item := idle(new)) and item.get('verified_session_id')
                                   and item['target']['session_id'] == source['session_id'] and item,
                                   'Codex did not return to its composer', 25)
                codex_process = attest_process(new)
                if same_codex:
                    tmux('send-keys', '-t', new, '-l', 'Retained Codex draft')
                    wait(lambda: 'Retained Codex draft' in tmux('capture-pane', '-p', '-t', new),
                         'the Codex source did not retain its draft')
                params_key = tmux('display-message', '-p', '-t', new, '#{pid}.#{start_time}.#{s/%//:pane_id}.#{pane_pid}')
                target = {'agent': codex_agent['instance_id'], 'pane': new, 'key': params_key}
                options = request('options', target=target)
                if same_codex:
                    assert next(item for item in options['targets'] if item['id'] == 'codex')['available'], options
                    draft_attempt = {'target': target, 'review': options['review'], 'provider': 'codex',
                                     'model': 'group/gpt-sol', 'requestId': str(uuid.uuid4())}
                    blocked = subprocess.run(['node', str(driver), core], env=env, timeout=25, text=True,
                                             input=json.dumps({'action': 'switch', 'input': draft_attempt}),
                                             capture_output=True)
                    assert blocked.returncode and 'could not read the active Codex permission' in blocked.stderr
                    assert 'Retained Codex draft' in tmux('capture-pane', '-p', '-t', new)
                    tmux('send-keys', '-t', new, 'C-u')  # Clear only the disposable fixture draft.
                    wait(lambda: 'Retained Codex draft' not in tmux('capture-pane', '-p', '-t', new),
                         'the disposable fixture draft was not cleared')
                    options = request('options', target=target)
                    same = {'target': target, 'review': options['review'], 'provider': 'codex',
                            'model': 'group/gpt-sol', 'requestId': str(uuid.uuid4())}
                    replaced = switch(same)
                    if replaced.get('profileReview'):
                        same['profileReview'] = replaced['profileReview']
                        replaced = switch(same)
                    if not replaced.get('paneId') and replaced.get('setupPaneId'):
                        print('fixture replacement screen:', tmux('capture-pane', '-p', '-t', replaced['setupPaneId']).splitlines()[-10:])
                    assert replaced.get('paneId'), replaced
                    assert replaced['previousPaneId'] == new and attest_process(new) == codex_process
                    assert replaced['handoff']['state'] == 'delivered', replaced
                    handoff_id = replaced['handoff']['messageId']
                    delivered = wait(lambda: next((turn for _, turn in turns if handoff_id in json.dumps(turn)), None),
                                     'the replacement did not receive its role handoff')
                    assert delivered.get('model') == 'group/gpt-sol', delivered.get('model')
                    assert codex_agent['verified_session_id'] in json.dumps(delivered)
                    if executor:
                        assert replaced['transfer']['tasks'] == [31], replaced
                    assert request('switch', input=same) == replaced
                    changed = subprocess.run(['node', str(driver), core], env=env, timeout=12, text=True,
                                             input=json.dumps({'action': 'switch',
                                                               'input': {**same, 'model': 'group/gpt-astra'}}),
                                             capture_output=True)
                    assert changed.returncode and 'another model selection' in changed.stderr, changed.stderr
                    print('PASS Codex to Codex switch retains source and binds the selected model to retries')
                    return
                assert next(item for item in options['targets'] if item['id'] == 'antigravity')['available'], options
                params = {'target': target, 'review': options['review'], 'provider': 'antigravity',
                          'requestId': str(uuid.uuid4())}
                if not actual_agy and not executor:
                    defer_receipt.touch()
                returned = switch(params)
                if actual_agy:
                    for _ in range(2):
                        reason = returned.get('reason', '')
                        if ("setup changed" not in reason and "did not show a verified ready input" not in reason
                                and "did not accept the first handoff" not in reason):
                            break
                        setup = returned['setupPaneId']
                        assert attest_process(new) == codex_process
                        returned = switch(params)
                        assert returned.get('paneId', returned.get('setupPaneId')) == setup, returned
                if defer_receipt.exists():
                    setup = returned['setupPaneId']
                    assert 'unconfirmed' in returned['reason'], returned
                    assert attest_process(new) == codex_process and attest_process(owner) == before
                    assert 'Retained fixture draft' in tmux('capture-pane', '-p', '-t', owner)
                    withheld = list(home.glob('.gemini/antigravity-cli/brain/*/.system_generated/logs/*.deferred'))
                    assert len(withheld) == 1, withheld
                    assert 'unconfirmed' in request('switch', input=params)['reason']
                    assert len(withheld[0].read_text().splitlines()) == 1
                    defer_receipt.unlink()
                    withheld[0].rename(withheld[0].with_suffix(''))
                    returned = switch(params)
                    assert returned['paneId'] == setup, returned
                if 'paneId' not in returned:
                    setup = returned.get('setupPaneId')
                    live = native_status(setup) if setup else {}
                    raise AssertionError((returned, {key: live.get(key) for key in
                                          ('cycle_mode', 'agent_state', 'tool_confirmation_pending', 'model')}))
                native = returned['paneId']
                assert returned['permission'] == mode and returned['handoff']['state'] == 'delivered', returned
                assert returned['previousPaneId'] == new and attest_process(new) == codex_process
                assert tmux('display-message', '-p', '-t', native, '#{window_id}') == source['window_id']
                assert attest_process(owner) == before and attest_process(support) == support_process
                assert 'Retained fixture draft' in tmux('capture-pane', '-p', '-t', owner)
                assert request('switch', input=params) == returned
                state = native_status(native)
                args = Path('/proc/' + str(state['pid']) + '/cmdline').read_bytes().split(b'\0')
                assert (b'--dangerously-skip-permissions' in args) == executor
                if not executor:
                    assert state['cycle_mode'] == 'default'
                assert state['managed'] is True and uuid.UUID(state['conversation_id'])
                transcript = (agy_home or home) / '.gemini' / 'antigravity-cli' / 'brain' / state['conversation_id'] \
                    / '.system_generated' / 'logs' / 'transcript.jsonl'
                receipts = [item for line in transcript.read_text().splitlines()
                            if (item := json.loads(line))['type'] == 'USER_INPUT'
                            and returned['handoff']['messageId'] in item.get('content', '')]
                assert len(receipts) == 1 and 'Retained fixture draft' not in receipts[0]['content']
                if actual_agy:
                    assert native in blank_stages, blank_stages
                print('PASS native AGY target preserved ' + mode + ', confirmed the first message and kept the original processes')
                if not executor:
                    record = Path(state['cwd']) / 'native-antigravity-owner.json'
                    saved = json.loads(record.read_text())
                    assert saved['provider_id'] == saved['id'] == state['conversation_id'] and saved['mode'] == 'default'
                    wait(lambda: idle(native) and native_status(native).get('agent_state') == 'idle',
                         'Antigravity Owner did not finish its isolated handoff', 75)
                    pid, _ = attest_process(native)
                    assert int(pid) == state['pid']
                    role_file = Path(state['cwd']) / 'AGENTS.md'
                    assert 'confirm your managed Owner identity' in role_file.read_text()
                    role_file.unlink()
                    os.kill(state['pid'], signal.SIGTERM)
                    restored = wait(lambda: (view := native_status(native)) and view['pid'] != state['pid']
                                    and view.get('conversation_id') and view.get('resume_permission_ready') is True and view,
                                    'the daemon did not verify the switched Owner conversation and permission', 45)
                    assert 'confirm your managed Owner identity' in role_file.read_text()
                    assert restored['conversation_id'] == state['conversation_id']
                    assert restored['workbench_id'] == saved['id']
                    assert restored['cycle_mode'] == 'default' and restored['resume_permission_ready'] is True, {
                        key: restored.get(key) for key in ('cycle_mode', 'resume_permission_ready')
                    }
                    assert tmux('display-message', '-p', '-t', native, '#{window_id}') == source['window_id']
                    assert attest_process(owner) == before and attest_process(support) == support_process
                    assert 'Retained fixture draft' in tmux('capture-pane', '-p', '-t', owner)
                    print('PASS daemon reopened the switched native Owner in place with its original conversation and Manual')
                if executor and daemon_core:
                    task = json.loads(board.read_text())['tasks']['31']
                    query = {'mode': 'continue-target', 'executor': task['executor'], 'direction': direction_id, 'launch': False}
                    def continuation(core_binary, launch=False):
                        return json.loads(run(core_binary, 'web-kanban-call', data={**query, 'launch': launch}))

                    wait(lambda: continuation(core).get('status') == 'ready',
                         'candidate did not archive its verified native AGY Executor', 75)
                    thread = task['executor']['thread']
                    archive = state_dir / 'executor-sessions' / direction_id / (thread + '.json')
                    saved = json.loads(archive.read_text())
                    assert saved['native_antigravity_mode'] == 'yolo' and saved['provider_id'] == state['conversation_id']
                    tmux('kill-pane', '-t', native)
                    plan = continuation(daemon_core)
                    assert plan['status'] == 'restorable', plan
                    resume = continuation(daemon_core, launch=True)
                    assert resume['status'] == 'starting', resume
                    resumed = wait(lambda: (view := continuation(daemon_core))
                                   and view.get('status') == 'ready' and view, 'rollback Core could not recover the native Executor', 75)
                    assert resumed['pane'] == resume['pane'] and resumed['resumed'] is True
                    assert resumed['executor']['thread'] == thread
                    assert native_status(resume['pane'])['conversation_id'] == state['conversation_id']
                    args = Path('/proc/' + str(native_status(resume['pane'])['pid']) + '/cmdline').read_bytes().split(b'\0')
                    assert b'--dangerously-skip-permissions' in args
                    assert attest_process(owner) == before and attest_process(support) == support_process
                    print('PASS rollback Core reopened the candidate-native Executor with its original thread and YOLO')
        finally:
            stop_trust.set()
            if trust.ident is not None:
                trust.join()
            fixtures['stop_fixture'](tmux, codex, env)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('core', type=Path)
    parser.add_argument('codex', type=Path)
    parser.add_argument('--executor', action='store_true')
    parser.add_argument('--agy', type=Path)
    parser.add_argument('--agy-home', type=Path)
    parser.add_argument('--daemon-core', type=Path)
    parser.add_argument('--same-codex', action='store_true')
    args = parser.parse_args()
    exercise(str(args.core.resolve()), str(args.codex.resolve()), executor=args.executor,
             actual_agy=args.agy, agy_home=args.agy_home, daemon_core=args.daemon_core,
             same_codex=args.same_codex)
