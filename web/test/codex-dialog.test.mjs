import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { codexDialog, codexDialogMatchesCommand } from '../codex-dialog.mjs';
import { codexInputBlock, codexOutput } from '../codex.mjs';
import { LocalNode } from '../tmux.mjs';

// Captured from an isolated Codex 0.177.4 session; the paths were redacted.
const fixtures = JSON.parse(readFileSync(new URL('./fixtures/codex-goal-dialog.json', import.meta.url)));

test('extracts only the foreground from native wide and narrow goal pickers', () => {
  for (const [name, screen] of Object.entries(fixtures)) {
    const dialog = codexDialog(screen);
    assert.equal(dialog?.kind, 'replace_goal', name);
    assert.match(dialog.text, /^Replace goal\?/u);
    assert.match(dialog.text, /New objective:/u);
    const objective = name.startsWith('long-') ? '检查表格与状态'.repeat(28) : '检查表格与状态';
    assert.equal(dialog.objective.replace(/\s+/gu, ''), objective);
    assert.equal(codexDialogMatchesCommand(dialog, '/goal ' + objective), true);
    assert.match(dialog.text, /1\. Replace current goal/u);
    assert.match(dialog.text, /2\. Cancel/u);
    assert.match(dialog.text, /enter select · esc back$/u);
    assert.doesNotMatch(dialog.text, /Ask Codex|GPT-6\.3|xxxxxxxx/u);
    assert.equal(codexInputBlock(screen), 'codex_interaction');
  }
  assert.match(codexDialog(fixtures['wide-first']).text, /› 1\. Replace current goal/u);
  assert.match(codexDialog(fixtures['wide-second']).text, /› 2\. Cancel/u);
  assert.match(codexDialog(fixtures['60']).text, /start it now/u);
  assert.doesNotMatch(codexDialog(fixtures['40']).text, /Set the new objective|Keep the current goal/u);
});

test('foreground extraction excludes changed transcript text on the same rows', async () => {
  const screen = structuredClone(fixtures['wide-first']);
  const rows = screen.text.split('\n');
  rows[0] = '└ success True None'.padEnd(46) + rows[0].slice(46);
  rows[1] = '+ Show details'.padEnd(46) + rows[1].slice(rows[1].indexOf('\x1b[2mNew objective:'));
  rows[3] = '• Ran cleanup'.padEnd(44);
  rows[4] = '└ success'.padEnd(44) + rows[4].slice(44);
  rows[7] = '└ stage removed'.padEnd(46) + rows[7].slice(46);
  rows[4] += ' background-right';
  rows[7] += ' background-right';
  screen.text = rows.join('\n');
  const before = ['└ success True None', '+ Show details', '', '• Ran cleanup', '└ success', '', '', '└ stage removed'].join('\n');
  assert.match(codexOutput(before, screen.text), /success True None\s+Replace goal\?/u);
  const dialog = codexDialog(screen);
  assert.equal(dialog.kind, 'replace_goal');
  assert.doesNotMatch(dialog.text, /success|Show details|Ran cleanup|stage removed|background-right/u);

  const node = new LocalNode({});
  node.codexScreen = async () => screen;
  await assert.rejects(node.requireEmptyCodexComposer({ pane: '%1' }), { status: 409, code: 'codex_interaction_required' });
  const observed = [{ ...screen, text: before, cursorVisible: true }, screen];
  node.codexScreen = async () => observed.shift();
  node.submitCodexCommand = async () => {};
  assert.deepEqual(await node.codexSlashCommand({ pane: { pane: '%1' } }, { text: '/goal 检查表格与状态' }),
    { terminalDialog: dialog, terminalDialogVersion: 1 });
  const incomplete = { ...dialog, objective: dialog.objective.slice(0, -1) };
  assert.equal(codexDialogMatchesCommand(incomplete, '/goal 检查表格与状态'), false);
  assert.equal(codexDialogMatchesCommand({ ...dialog, objective: 'pay 100' }, '/goal pay100'), false);
  assert.equal(codexDialogMatchesCommand({ ...dialog, objective: 'pay100' }, '/goal pay 100'), false);
  assert.equal(codexDialogMatchesCommand({ ...dialog, objective: 'pay\n100' }, '/goal pay 100'), true);
  const second = [{ ...screen, text: before, cursorVisible: true }, screen];
  node.codexScreen = async () => second.shift();
  assert.deepEqual(await node.codexSlashCommand({ pane: { pane: '%1' } }, { text: '/goal different objective' }),
    { terminalDialog: { kind: 'unknown' }, terminalDialogVersion: 1 });
});

test('a fully obscured interaction cannot fall back to a transcript diff', async () => {
  for (const cursorVisible of [false, true]) {
    const node = new LocalNode({});
    const masked = { text: 'unrelated background output\n\x1b[1;7m[obscured]\x1b[0m',
      cursor: 1, x: 20, cols: 80, cursorVisible };
    const observed = [{ ...masked, text: 'previous screen', cursorVisible: true }, masked];
    node.codexScreen = async () => observed.shift();
    node.submitCodexCommand = async () => {};
    assert.equal(codexDialog(masked), null);
    assert.deepEqual(await node.codexSlashCommand({ pane: { pane: '%1' } }, { text: '/goal sample' }),
      { terminalDialog: { kind: 'unknown' }, terminalDialogVersion: 1 });
  }
  const node = new LocalNode({});
  const ready = { text: 'Goal set\n\x1b[1m›\x1b[0m \x1b[2mAsk Codex to do anything\x1b[0m',
    cursor: 1, x: 2, cols: 80, cursorVisible: true };
  const observed = [{ ...ready, text: 'previous screen' }, ready];
  node.codexScreen = async () => observed.shift();
  node.submitCodexCommand = async () => {};
  assert.deepEqual(await node.codexSlashCommand({ pane: { pane: '%1' } }, { text: '/goal sample' }),
    { output: 'Goal set', terminalDialogVersion: 1 });
});

test('ambiguous, masked, truncated, or unstyled pickers do not expose a screen diff', () => {
  const original = fixtures['wide-first'];
  const cases = [
    { ...original, text: original.text.replace('2. Cancel', '2. Canc') },
    { ...original, text: original.text.replace('Replace goal?', 'Replace goal') },
    { ...original, text: original.text.replace(' back ', ' ba   ') },
    { ...original, text: original.text.replace('\x1b[1;7m', '\x1b[1m').replace('\x1b[0;7m', '\x1b[0m') },
    { ...original, text: original.text.replace('\x1b[2mNew objective:', '\x1b[0mNew objective:') },
    { ...original, text: original.text.replace('检查表格与状态\x1b[0m', '检查表格与状态\x1b[0m background') },
    { ...original, text: original.text.replace('Set the new objective and start it now', 'Set the new objective and run unrelated work') },
    { ...original, text: original.text.replace('检查表格与状态', '检查…') },
    { ...original, text: original.text.replace('检查表格与状态', '检查🪟状态') },
    { ...original, cursorVisible: true },
  ];
  for (const screen of cases) assert.deepEqual(codexDialog(screen), { kind: 'unknown' });
  assert.equal(codexDialog({ text: 'ordinary command result\n› ', cursor: 1, x: 2, cols: 80, cursorVisible: true }), null);
});
