export function primaryShortcut(key, platform = navigator.userAgentData?.platform || navigator.platform) {
  const apple = /^(?:mac|iphone|ipad)/i.test(platform);
  const letter = key.toUpperCase();
  return {
    label: apple ? '⌘' + letter : 'Ctrl+' + letter,
    aria: (apple ? 'Meta+' : 'Control+') + letter,
    matches(event) {
      return !event.isComposing && !event.altKey && !event.shiftKey
        && event.metaKey === apple && event.ctrlKey !== apple
        && event.key.toUpperCase() === letter;
    },
  };
}
