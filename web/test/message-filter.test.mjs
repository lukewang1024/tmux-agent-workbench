import assert from 'node:assert/strict';
import test from 'node:test';
import { messageFilterType, readMessageFilter, saveMessageFilter } from '../public/message-filter.js';

test('conversation stays visible and system cards use four categories', () => {
  assert.equal(messageFilterType({ role: 'user' }), '');
  assert.equal(messageFilterType({ role: 'user', text: '[Note] body', workbench: { kind: 'bracketNotice', title: 'Note', headerLength: 6 } }), 'other');
  assert.equal(messageFilterType({ role: 'assistant', workbench: { kind: 'future' } }), '');
  assert.equal(messageFilterType({ role: 'workbench', workbench: { kind: 'task' } }), 'task');
  assert.equal(messageFilterType({ role: 'workbench', workbench: { kind: 'report' } }), 'report');
  assert.equal(messageFilterType({ role: 'workbench', workbench: { kind: 'assignment' } }), 'assignment');
  assert.equal(messageFilterType({ role: 'completed' }), '');
  assert.equal(messageFilterType({ role: 'skill' }), '');
  assert.equal(messageFilterType({ role: 'workbench', workbench: { kind: 'future' } }), 'other');
});

test('message filter preferences tolerate unavailable and malformed storage', () => {
  let value;
  const storage = () => ({ getItem: () => value, setItem: (_key, saved) => { value = saved; } });
  saveMessageFilter(storage, new Set(['task', 'other']));
  assert.deepEqual([...readMessageFilter(storage)], ['task', 'other']);
  value = '["task", "user", "assistant", "unknown"]';
  assert.deepEqual([...readMessageFilter(storage)], ['task']);
  value = '{bad';
  assert.equal(readMessageFilter(storage).size, 0);
  assert.equal(readMessageFilter(() => { throw new Error('unavailable'); }).size, 0);
  assert.doesNotThrow(() => saveMessageFilter(() => { throw new Error('unavailable'); }, new Set()));
});
