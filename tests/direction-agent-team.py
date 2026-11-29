"""Exercise direction permissions against real tmux panes and a mock Codex."""

import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
import uuid

from daemon_fixture import running_daemon


MOCK = r"""
const { readFileSync, writeFileSync, unlinkSync, appendFileSync, renameSync } = require('node:fs');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');
const root = __dirname;
const argv = process.argv.slice(2);
if (argv[0] === 'queue') {
  const reject = process.env.WB_FIXTURE_REJECT_QUEUE === '1';
  appendFileSync(join(root, reject ? 'rejected-queue.jsonl' : 'queue.jsonl'), JSON.stringify(argv) + '\n');
  process.exit(reject ? 1 : 0);
}
if (argv[0] === 'app-server') {
  const input = JSON.parse(argv[1]);
  const result = spawnSync(process.execPath, [
    join(root, 'runtime.js'), JSON.stringify(input),
  ], { encoding: 'utf8', env: { ...process.env, ...input.toolEnvironment }, timeout: 8000 });
  process.stdout.write(result.stdout || '');
  process.stderr.write(result.stderr || '');
  process.exit(result.status === null ? 125 : result.status);
}
const pane = process.env.TMUX_PANE;
const ready = join(root, 'ready-' + pane + '.json');
writeFileSync(ready, JSON.stringify({ argv, cwd: process.cwd(), pid: process.pid }));
const request = join(root, 'request-' + pane + '.json');
setInterval(() => {
  let data;
  try { data = JSON.parse(readFileSync(request, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  unlinkSync(request);
  const result = spawnSync(process.env.WB_FIXTURE_DIRECTION_CORE, [
    'direction', ...data.argv,
  ], { env: { ...process.env, ...data.env }, encoding: 'utf8', timeout: 8000 });
  writeFileSync(data.response + '.tmp', JSON.stringify({
    status: result.status, stdout: result.stdout, stderr: result.stderr,
  }));
  renameSync(data.response + '.tmp', data.response);
}, 20);
"""

RUNTIME = r"""
const { spawnSync } = require('node:child_process');
const input = JSON.parse(process.argv[2]);
const result = spawnSync(process.env.WB_FIXTURE_DIRECTION_CORE,
  ['direction', ...input.argv], {
    env: { ...process.env, ...input.nestedEnvironment }, encoding: 'utf8', timeout: 8000,
  });
process.stdout.write(result.stdout || '');
process.stderr.write(result.stderr || '');
process.exit(result.status === null ? 125 : result.status);
"""


def main():
    core = str(Path(sys.argv[1]).resolve())
    with tempfile.TemporaryDirectory(prefix='wb-dir-team-', dir='/tmp') as temporary:
        root = Path(temporary)
        socket = str(root / 'tmux.sock')
        runtime = root / 'runtime'
        runtime.mkdir(mode=0o700)
        node = shlex.quote(shutil.which('node'))
        codex = root / 'codex'
        codex.write_text(f'#!/bin/sh\nexec {node} {shlex.quote(str(root / "codex.js"))} "$@"\n')
        codex.chmod(0o700)
        (root / 'codex.js').write_text(MOCK)
        (root / 'runtime.js').write_text(RUNTIME)
        config = root / 'config/tmux-agent-workbench'
        config.mkdir(parents=True)
        (config / 'config.toml').write_text('[auto_split]\nenabled = true\nthreshold = 2\nstrategy = "semantic"\n')
        environment = {
            **os.environ,
            'PATH': str(root) + os.pathsep + os.environ['PATH'],
            'TMUX_AGENT_WORKBENCH_TMUX_SOCKET': socket,
            'XDG_CONFIG_HOME': str(root / 'config'),
            'XDG_RUNTIME_DIR': str(runtime),
            'XDG_STATE_HOME': str(root / 'state'),
            'WB_FIXTURE_DIRECTION_CORE': core,
        }
        for key in ('TMUX', 'TMUX_PANE', 'CODEX_THREAD_ID', 'CODEX_SESSION_ID', 'CODEX_TOOL_CALL_ID'):
            environment.pop(key, None)

        def run(argv, *, input=None):
            return subprocess.run(argv, env=environment, input=input, text=True, capture_output=True, timeout=10)

        def tmux(*argv):
            result = run(['tmux', '-S', socket, *argv])
            assert result.returncode == 0, result.stderr
            return result.stdout.strip()

        def success(result):
            assert result['status'] == 0, result
            return json.loads(result['stdout'])

        def failure(result, needle):
            assert result['status'] and needle in result['stderr'], result

        def result(process):
            return {'status': process.returncode, 'stdout': process.stdout, 'stderr': process.stderr}

        def title(pane, thread, name, destination):
            return result(run([core, 'title', 'set', name, '--session', destination,
                               '--pane', pane, '--session-id', thread]))

        def location(pane):
            return tmux('display-message', '-p', '-t', pane, '#{session_id}:#{window_id}')

        def wait(check, what):
            deadline = time.monotonic() + 12
            while time.monotonic() < deadline:
                if value := check():
                    return value
                time.sleep(.04)
            raise AssertionError(what)

        def ready(pane):
            path = root / f'ready-{pane}.json'
            return wait(lambda: path.exists() and json.loads(path.read_text()), f'{pane} did not start')

        def actor(pane, *argv, env=None):
            output = root / f'response-{uuid.uuid4()}'
            request = root / f'request-{pane}.json'
            staging = request.with_suffix('.tmp')
            staging.write_text(json.dumps({'argv': argv, 'env': env or {}, 'response': str(output)}))
            staging.replace(request)
            return wait(lambda: output.exists() and json.loads(output.read_text()), f'{pane} did not run {argv}')

        def human(*argv):
            # Run through the isolated tmux daemon to avoid inheriting the
            # coding agent running the outer test suite as a process ancestor.
            output = root / f'human-{uuid.uuid4()}'
            command = shlex.join([core, 'direction', *argv])
            tmux('run-shell', f'{command} > {shlex.quote(str(output))} 2> {shlex.quote(str(output))}.err; '
                 f'printf "%s" "$?" > {shlex.quote(str(output))}.rc')
            return {'status': int(output.with_suffix('.rc').read_text()), 'stdout': output.read_text(),
                    'stderr': output.with_suffix('.err').read_text()}

        def register(pane):
            pid = ready(pane)['pid']
            thread = str(uuid.uuid4())
            observed = lambda: json.loads(run([core, 'snapshot', '--json']).stdout)['agents']

            def present():
                return any(a['target']['pane_id'] == pane and (a.get('process') or {}).get('pid') == pid
                           for a in observed())

            wait(present, f'{pane} missing in snapshot')
            hook = run([core, 'hook', 'ingest', 'codex', 'SessionStart'],
                       input=json.dumps({'session_id': thread, 'agent_pid': pid}))
            assert hook.returncode == 0, hook.stderr
            wait(lambda: any(a['target']['pane_id'] == pane and a.get('hook_session_id') == thread
                             for a in observed()), f'{pane} missing its thread')
            return thread

        try:
            tmux('-f', '/dev/null', 'new-session', '-ds', 'unmanaged', 'sleep 180')
            with running_daemon(core, environment):
                expert = success(result(run([core, 'direction', 'create', '--name', 'integration'])))['pane']
                root_thread = register(expert)
                primary = success(actor(expert, 'identity'))
                assert primary == {
                    'direction': primary['direction'], 'session': primary['session'], 'pane': expert,
                    'role': 'direction-owner', 'owner': expert, 'socket': str(Path(socket).resolve()),
                }, primary
                other_session = tmux('display-message', '-p', '-t', 'unmanaged:', '#{session_id}')
                failure(actor(expert, 'spawn', '--owner', '--name', 'Outside', '--session', other_session),
                        'only the direction owner')
                failure(human('spawn', '--owner', '--name', 'No actor', '--session', primary['session']),
                        'run from a Workbench agent pane')
                failure(human('spawn', '--session', primary['session']), 'run from a Workbench agent pane')
                assignment = "Complete the fixture's scope.\nKeep results in this direction."
                owner = success(actor(expert, 'spawn', '--owner', '--name', 'Independent owner', '--message', assignment))['pane']
                child_thread = register(owner)
                assert tmux('display-message', '-p', '-t', owner, '#{window_name}') == 'Independent owner'
                child = success(actor(owner, 'identity', env={'TMUX_PANE': expert}))
                assert child == {**primary, 'pane': owner, 'role': 'subdirection-owner', 'owner': owner}, child
                assert (Path(ready(owner)['cwd']) / 'AGENTS.md').is_file()
                assert Path(ready(owner)['cwd']) != Path(ready(expert)['cwd'])
                assert ready(owner)['argv'][0] == '--yolo'
                assert '--no-alt-screen' not in ready(owner)['argv'] and assignment in ready(owner)['argv'][1]
                failure(actor(owner, 'spawn', '--owner', '--name', 'Forbidden'), 'only the direction owner')
                failure(actor(owner, 'spawn', '--session', primary['session']), 'only the direction owner')

                sibling = success(actor(expert, 'spawn', '--session', primary['session']))['pane']
                sibling_thread = register(sibling)
                assert success(actor(sibling, 'identity')) == {**primary, 'pane': sibling, 'role': 'subagent'}
                assert ready(sibling)['argv'][0] == '--yolo'
                tmux('set-option', '-p', '-t', sibling, '@workbench_direction_expert', primary['direction'])
                failure(actor(expert, 'identity'), 'multiple live owners')
                tmux('set-option', '-pu', '-t', sibling, '@workbench_direction_expert')
                worker = tmux('new-window', '-dPF', '#{pane_id}', '-t', primary['session'], '-n', 'Pane Team', 'exec codex')
                for key, value in {'@agent_team': 'fixture-team', '@agent_team_role': 'worker',
                                   '@workbench_direction_parent': owner}.items():
                    tmux('set-option', '-p', '-t', worker, key, value)
                register(worker)
                assert success(actor(worker, 'identity')) == {**primary, 'pane': worker, 'role': 'subagent', 'owner': owner}
                status = success(actor(owner, 'status', env={'TMUX_PANE': '%9999'}))
                by_pane = {member['pane']: member for member in status['members']}
                assert by_pane[expert]['role'] == 'expert'
                assert by_pane[owner]['role'] == 'subagent' and by_pane[owner]['teamRole'] == 'subdirection-owner'
                assert by_pane[worker]['teamPane'] and by_pane[worker]['agentTeamRole'] == 'worker'
                assert by_pane[worker]['owner'] == owner

                # Exceed the configured split threshold with registered windows.
                extra_owners = [
                    success(actor(expert, 'spawn', '--owner', '--name', f'Extra owner {i}'))['pane']
                    for i in range(5)
                ]
                for pane in extra_owners:
                    register(pane)
                owner_windows = {pane: location(pane) for pane in (owner, *extra_owners)}
                assert len(set(owner_windows.values())) == 6
                assert all(window.startswith(primary['session'] + ':') for window in owner_windows.values())

                ordinary = [
                    tmux('new-window', '-dPF', '#{pane_id}', '-t', other_session + ':', 'exec codex')
                    for _ in range(2)
                ]
                for pane in ordinary:
                    register(pane)
                same = success(title(owner, child_thread, 'Reviewed subdirection', 'integration'))
                assert same['status'] in ('renamed', 'preserved'), same
                for destination in ('unmanaged', 'fresh-session'):
                    failure(title(owner, child_thread, 'Move subdirection', destination),
                            'registered Workbench direction members keep their direction')
                assert success(result(run([core, 'auto-split', 'status'])))['pending'] == []
                assert {pane: location(pane) for pane in owner_windows} == owner_windows

                # A plain agent in the same managed session is still movable.
                unregistered = tmux('new-window', '-dPF', '#{pane_id}', '-t', primary['session'] + ':', 'exec codex')
                moved = success(title(unregistered, register(unregistered), 'Ordinary task', 'fresh-session'))
                assert moved['status'] == 'renamed', moved
                assert tmux('display-message', '-p', '-t', unregistered, '#{session_name}') == 'fresh-session'

                success(actor(expert, 'assign', '--pane', owner, '--message', 'fixture parent to owner'))
                success(actor(expert, 'assign', '--pane', sibling, '--message', 'fixture parent to member'))
                failure(actor(expert, 'assign', '--pane', worker, '--message', 'forbidden'), 'Agent Team pane')
                failure(actor(owner, 'assign', '--pane', sibling, '--message', 'forbidden'), 'only the direction owner')
                failure(actor(expert, 'complete', '--pane', worker), 'choose a live subdirection')
                failure(actor(owner, 'complete', '--pane', sibling), 'only the direction owner')
                completion_option = '@workbench_direction_complete'
                owner_pid = tmux('display-message', '-p', '-t', owner, '#{pane_pid}')
                assert success(actor(owner, 'complete')) == {'pane': owner, 'completed': True}
                assert tmux('display-message', '-p', '-t', owner, '#{pane_dead}') == '0'
                assert success(actor(expert, 'complete', '--pane', owner))['completed']
                reopen_message = 'fixture reopens owner'
                reopen = ['assign', '--pane', owner, '--message', reopen_message]
                failure(actor(expert, *reopen, env={'WB_FIXTURE_REJECT_QUEUE': '1'}), 'Codex could not queue')
                assert tmux('show-option', '-pqv', '-t', owner, completion_option) == primary['direction']
                assert any(member['pane'] == owner and member.get('completed')
                           for member in success(actor(expert, 'status'))['members'])
                success(actor(expert, *reopen))
                assert tmux('show-option', '-pqv', '-t', owner, completion_option) == ''
                assert tmux('display-message', '-p', '-t', owner, '#{pane_pid}') == owner_pid
                assert not any(member['pane'] == owner and member.get('completed')
                               for member in success(actor(expert, 'status'))['members'])
                success(actor(owner, 'report', '--message', 'fixture owner to parent'))
                success(actor(sibling, 'report', '--message', 'fixture member to parent'))
                failure(actor(expert, 'report', '--message', 'forbidden'), 'only the direction owner')
                records = [json.loads(line) for line in (root / 'queue.jsonl').read_text().splitlines()]
                rejected = [json.loads(line) for line in (root / 'rejected-queue.jsonl').read_text().splitlines()]
                retry = ['queue', '--thread', child_thread, '--message',
                         f'[Workbench direction · Expert assignment · {expert}]\n{reopen_message}']
                assert rejected == [retry] and records.count(retry) == 1, (rejected, records)
                for thread, message in [(child_thread, 'fixture parent to owner'),
                                        (sibling_thread, 'fixture parent to member'),
                                        (root_thread, 'fixture owner to parent'),
                                        (root_thread, 'fixture member to parent')]:
                    assert any(row[2] == thread and row[4].endswith('\n' + message) for row in records)
                assert all(not row[4].endswith('\nforbidden') for row in records)

                def detached(thread, argv, nested=None, session=None):
                    input = {'argv': argv, 'nestedEnvironment': nested or {}, 'toolEnvironment': {
                        'TMUX_PANE': '%9999',
                        'CODEX_SESSION_ID': session or thread, 'CODEX_THREAD_ID': thread,
                        'CODEX_TOOL_CALL_ID': 'exec-' + str(uuid.uuid4()),
                    }}
                    return result(run([str(codex), 'app-server', json.dumps(input)]))

                assert success(detached(root_thread, ['identity'])) == primary
                overrides = {'TMUX_PANE': expert, 'CODEX_THREAD_ID': root_thread, 'CODEX_SESSION_ID': root_thread}
                assert success(detached(child_thread, ['identity'], overrides)) == child
                failure(detached(child_thread, ['identity'], session=root_thread), 'verify the Codex tool thread')
                failure(detached(str(uuid.uuid4()), ['identity']), 'no verified live pane')
                failure(detached(child_thread, ['spawn', '--owner', '--name', 'Forbidden'], overrides),
                        'only the direction owner')
                failure(human('identity'), 'run from a Workbench agent pane')
                print('PASS direction identity, independent owner launch, Team pane ownership and routing')
        finally:
            run(['tmux', '-S', socket, 'kill-server'])


if __name__ == '__main__':
    main()
