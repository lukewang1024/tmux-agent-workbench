import assert from 'node:assert/strict';
import test from 'node:test';
import { menuAction, orderMenuActions } from '../public/menu-order.js';

const row = (purpose, id, disabled = false) => menuAction({ dataset: {}, disabled,
  classList: { contains: (name) => name === 'sheet-row' }, id }, purpose);

test('menu order is semantic, stable, and preserves group boundaries and disabled rows', () => {
  const a = row('close', 'close', true), b = row('rename', 'rename'), c = row('pin', 'pin');
  const d = row('agentTerminal', 'terminal'), e = row('add', 'add'), f = row('filter', 'filter');
  const barrier = { id: 'heading', dataset: {}, classList: { contains: () => false } };
  const later = [row('close', 'other-close'), row('access', 'open')];
  assert.deepEqual(orderMenuActions([a, b, c, d, e, f, barrier, ...later]).map(({ id }) => id),
    ['add', 'terminal', 'pin', 'rename', 'filter', 'close', 'heading', 'open', 'other-close']);
  assert.equal(a.disabled, true);
  assert.deepEqual(orderMenuActions([row('pin', 'pin'), row('pin', 'unpin')]).map(({ id }) => id), ['pin', 'unpin']);
});
