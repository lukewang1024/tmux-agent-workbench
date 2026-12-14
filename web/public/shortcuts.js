const apple = /^(?:mac|iphone|ipad)/i.test(navigator.userAgentData?.platform || navigator.platform);

function primary(key) {
  const label = key.toUpperCase();
  return {
    label: apple ? '⌘' + label : 'Ctrl+' + label,
    aria: (apple ? 'Meta+' : 'Control+') + label,
    matches(event) {
      return !event.isComposing && !event.altKey && !event.shiftKey
        && event.metaKey === apple && event.ctrlKey !== apple
        && event.key.toUpperCase() === label;
    },
  };
}

export const shortcuts = {
  search: primary('k'),
  settings: primary(','),
  closeView: primary('w'),
  navigation: { agents: primary('1'), kanban: primary('2'), sessions: primary('3'), favorites: primary('4') },
  submitText: 'Enter',
  removeLastAttachment: (event) => event.key === 'Backspace' && !event.repeat
    && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey,
  ultrafast: {
    label: 'Shift+Enter',
    matches: (event) => event.key === 'Enter' && event.shiftKey,
  },
  copySelectedMessages: (event) => (event.ctrlKey || event.metaKey) && event.key.toUpperCase() === 'C',
  copyTerminal: (event) => event.ctrlKey && event.shiftKey && event.key.toUpperCase() === 'C',
};
