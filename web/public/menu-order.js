// Assign actions by purpose, never by translated text: creation, access,
// pinning, naming, other organization, filtering, then destructive actions.
// New actions belong in the closest category; equal ranks keep their order.
// Non-action elements are barriers so headings and existing groups stay intact.
const order = Object.freeze({ add: 10, access: 20, agentTerminal: 20, pin: 30, rename: 40, organize: 45, filter: 50, close: 90 });

export function menuAction(row, purpose) {
  if (!Object.hasOwn(order, purpose)) throw new TypeError('Unknown menu action purpose');
  row.dataset.menuPurpose = purpose;
  return row;
}

export function orderMenuActions(items) {
  const result = [];
  let group = [];
  function flush() {
    group.sort((a, b) => (order[a.dataset.menuPurpose] ?? order.organize) - (order[b.dataset.menuPurpose] ?? order.organize));
    result.push(...group);
    group = [];
  }
  for (const item of items) {
    if (item?.dataset?.menuPurpose || item?.classList?.contains('sheet-row')) group.push(item);
    else { flush(); result.push(item); }
  }
  flush();
  return result;
}
