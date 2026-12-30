"""Exercise the checkout lifecycle against a disposable repository and board."""
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest


@unittest.skipUnless(sys.platform.startswith('linux') and sys.version_info >= (3, 9), 'Linux worktree timer')
class TaskTree(unittest.TestCase):
    def setUp(self):
        sandbox = tempfile.TemporaryDirectory()
        self.addCleanup(sandbox.cleanup)
        root = Path(sandbox.name)
        self.repo = root / 'repo'
        self.repo.mkdir()
        self.script = self.repo / 'bin/workbench-worktree'
        self.script.parent.mkdir()
        shutil.copy2(Path(__file__).resolve().parents[1] / 'bin/workbench-worktree', self.script)
        self.check = root / 'check.py'
        self.check.write_text("""import json, pathlib, sys
p = pathlib.Path(sys.argv[1])
print(json.dumps({'candidates': [{'path': str(p.resolve()), 'inode': p.stat().st_ino,
    'mounts': [], 'processes': []}], 'read_errors': {}}))
""")
        tmux = root / 'tmux'
        tmux.write_text('#!/bin/sh\nprintf "%s\\n" "${TEST_PANE:-/}"\n')
        tmux.chmod(0o700)
        self.env = dict(os.environ, HOME=str(root), XDG_CACHE_HOME=str(root / 'cache'),
                        XDG_STATE_HOME=str(root), PATH=str(root) + ':' + os.environ['PATH'],
                        WORKBENCH_PATH_USE_CHECK=str(self.check))
        self.env.pop('CARGO_TARGET_DIR', None)
        self.git('init', '-q', '-b', 'main')
        self.git('config', 'user.name', 'Test')
        self.git('config', 'user.email', 'test@example.invalid')
        self.git('add', '.')
        self.git('commit', '-qm', 'initial')
        self.state = root / 'tmux-agent-workbench'
        db = self.state / 'sqlite-v1/state.sqlite'
        db.parent.mkdir(parents=True)
        self.db = sqlite3.connect(db)
        self.addCleanup(self.db.close)
        self.db.executescript('CREATE TABLE cards(id INTEGER PRIMARY KEY,body TEXT);'
                              'CREATE TABLE documents(path TEXT,body TEXT);')
        self.card('in-progress')
        self.info = json.loads(self.cmd('start', '17'))
        self.tree = Path(self.info['tree'])

    def git(self, *args):
        return subprocess.check_output(['git', *args], cwd=self.repo, env=self.env, text=True).strip()

    def cmd(self, *args):
        return subprocess.check_output([sys.executable, self.script, *args], env=self.env,
                                       cwd=self.repo, text=True, stderr=subprocess.STDOUT)

    def card(self, state, **fields):
        self.db.execute('REPLACE INTO cards VALUES (17,?)', (json.dumps(dict(id=17, state=state, **fields)),))
        self.db.commit()

    def test_done_unmerged_then_integrated(self):
        self.assertIn('task not done', self.cmd('sweep', '--apply'))
        self.git('-C', self.tree, 'commit', '--allow-empty', '-qm', 'work')
        self.card('done')
        self.assertIn('waiting for integration', self.cmd('sweep', '--apply'))
        evidence = Path(self.info['evidence'])
        (evidence / 'passed').touch()
        self.assertTrue(list(evidence.parent.glob('*.bundle')))
        self.git('merge', '--ff-only', self.info['branch'])
        self.cmd('sweep')
        self.assertTrue(self.tree.exists())
        self.assertIn('removed checkout', self.cmd('sweep', '--apply'))
        self.assertFalse(self.tree.exists())
        self.assertTrue((evidence / 'passed').exists())
        self.assertEqual(self.git('rev-parse', self.info['branch']), self.git('rev-parse', 'main'))
        self.assertEqual('', self.cmd('sweep', '--apply'))

    def test_hold_changes_notices_and_busy_panes(self):
        self.card('done', delivery={'key': 'pending'})
        self.assertIn('pending delivery', self.cmd('sweep', '--apply'))
        self.card('done')
        self.db.execute('INSERT INTO documents VALUES (?,?)',
                        ('confirmations/local/board.json', '{"open":{"taskId":17}}'))
        self.db.commit()
        self.assertIn('pending confirmation', self.cmd('sweep', '--apply'))
        self.db.execute('DELETE FROM documents')
        self.db.commit()
        (self.tree / 'draft').touch()
        self.assertIn('untracked', self.cmd('sweep', '--apply'))
        (self.tree / 'draft').unlink()
        self.env['TEST_PANE'] = str(self.tree)
        self.assertIn('tmux working directory', self.cmd('sweep', '--apply'))
        self.assertTrue(self.tree.exists())
        self.git('-C', self.tree, 'switch', '-qc', 'manual')
        self.assertIn('branch changed', self.cmd('sweep', '--apply'))
