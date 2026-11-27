// Observe the scroll box and its content so the fade follows pagination and streaming.
export function bindScrollEdges(scroller) {
  const edge = scroller.parentElement;
  let frame;
  function update() {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = undefined;
      const bottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
      edge.toggleAttribute('data-more-below', scroller.clientHeight > 0 && bottom > 1);
    });
  }
  const observer = new ResizeObserver(update);
  observer.observe(scroller);
  for (const content of scroller.children) observer.observe(content);
  scroller.addEventListener('scroll', update, { passive: true });
  update();
}

export function bindFollowBottom(scroller) {
  const tolerance = 2;
  let following = true;
  let previousEnd = 0;
  const end = () => scroller.scrollHeight - scroller.clientHeight;

  function setFollowing(value) {
    following = value;
    scroller.toggleAttribute('data-follow-bottom', value);
  }

  function align() {
    if (!scroller.clientHeight) return;
    previousEnd = end();
    if (following && scroller.scrollTop !== previousEnd) scroller.scrollTop = previousEnd;
  }

  function positionChanged() {
    if (!scroller.clientHeight) return;
    const currentEnd = end();
    // A resize can queue a scroll event before the observer realigns the end.
    if (following && currentEnd !== previousEnd
        && Math.abs(scroller.scrollTop - Math.min(previousEnd, currentEnd)) <= tolerance) return;
    setFollowing(currentEnd - scroller.scrollTop <= tolerance);
    previousEnd = currentEnd;
  }

  const observer = new ResizeObserver(align);
  observer.observe(scroller);
  for (const content of scroller.children) observer.observe(content);
  scroller.addEventListener('scroll', positionChanged, { passive: true });
  setFollowing(true);
  return {
    follow() { setFollowing(true); align(); },
    positionChanged,
  };
}
