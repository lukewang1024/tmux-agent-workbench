const bottomGap = 2;

function measureInlineGutters(scroller, target) {
  const style = getComputedStyle(scroller);
  const leftBorder = parseFloat(style.borderLeftWidth) || 0;
  const rightBorder = parseFloat(style.borderRightWidth) || 0;
  const left = Math.max(0, scroller.clientLeft - leftBorder);
  const right = Math.max(0, scroller.offsetWidth - scroller.clientWidth - leftBorder - rightBorder - left);
  const [start, end] = style.direction === 'rtl' ? [right, left] : [left, right];
  target.style.setProperty('--scroll-gutter-start', start + 'px');
  target.style.setProperty('--scroll-gutter-end', end + 'px');
}

export function mountScrollableContainer(scroller, { balanceInline = false, fadeBelow = false, followBottom = false, gutterSource = () => scroller } = {}) {
  const edge = scroller.parentElement;
  const end = () => scroller.scrollHeight - scroller.clientHeight;
  let following = followBottom;
  let previousEnd = 0;

  function setFollowing(value) {
    following = value;
    scroller.toggleAttribute('data-follow-bottom', value);
  }

  function paintFade() {
    if (fadeBelow) edge.toggleAttribute('data-more-below', scroller.clientHeight > 0 && end() - scroller.scrollTop > 1);
  }

  function layoutChanged() {
    if ((balanceInline || fadeBelow) && scroller.clientWidth) {
      measureInlineGutters(gutterSource(), scroller);
      if (fadeBelow) {
        edge.parentElement.style.setProperty('--scroll-gutter-start', scroller.style.getPropertyValue('--scroll-gutter-start'));
        edge.parentElement.style.setProperty('--scroll-gutter-end', scroller.style.getPropertyValue('--scroll-gutter-end'));
      }
    }
    if (followBottom && scroller.clientHeight) {
      previousEnd = end();
      if (following && scroller.scrollTop !== previousEnd) scroller.scrollTop = previousEnd;
    }
    paintFade();
  }

  function positionChanged() {
    if (followBottom && scroller.clientHeight) {
      previousEnd = end();
      setFollowing(previousEnd - scroller.scrollTop <= bottomGap);
    }
    paintFade();
  }

  const observer = new ResizeObserver(layoutChanged);
  observer.observe(scroller);
  if (fadeBelow || followBottom) {
    for (const content of scroller.children) observer.observe(content);
    scroller.addEventListener('scroll', () => {
      if (following && end() !== previousEnd) layoutChanged();
      else positionChanged();
    }, { passive: true });
  }
  if (balanceInline) scroller.setAttribute('data-balanced-scroll-padding', '');
  if (followBottom) {
    // A transient shrink can clamp scrollTop even if the layout has the same
    // final height and ResizeObserver never sees the change.
    new MutationObserver(layoutChanged).observe(scroller, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden'] });
    setFollowing(true);
  }
  layoutChanged();
  return { follow() { setFollowing(true); layoutChanged(); }, layoutChanged, positionChanged };
}


// Scroll events can come from follow-to-bottom, layout, or a terminal repaint.
// Observe the input that starts a scroll instead.
export function observeManualScroll(scroller, onScroll, signal) {
  const options = { capture: true, passive: true, signal };
  scroller.addEventListener('wheel', (event) => {
    if (event.isTrusted && !event.ctrlKey && !event.metaKey && (event.deltaY || event.deltaX)) onScroll();
  }, options);
  scroller.addEventListener('touchmove', (event) => {
    if (event.isTrusted && event.touches.length === 1) onScroll();
  }, options);
  scroller.addEventListener('keydown', (event) => {
    if (event.isTrusted && !event.ctrlKey && !event.metaKey && !event.altKey
        && event.target === scroller
        && ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) onScroll();
  }, options);
}
