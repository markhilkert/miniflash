function clock(ms) {
  const seconds = Math.ceil(ms / 1000);
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
}

export function studyTimer(element, onElapsed) {
  const button = element('timer');
  const label = element('timer-label');
  const dialog = element('timer-dialog');
  const off = element('timer-off');
  const current = element('timer-current');
  let minutes = 0;
  let ratings = 0;
  let remaining = 0;
  let startedAt = null;
  let timeout;

  // Elapsed study time is local to this tab. Server time alone determines when a card is due.
  function left() {
    const elapsed = startedAt === null ? 0 : performance.now() - startedAt;
    return Math.max(0, remaining - elapsed);
  }

  function render() {
    clearTimeout(timeout);
    const ms = left();
    label.textContent = minutes ? clock(ms) : 'Timer';
    button.classList.toggle('active', minutes > 0);
    off.hidden = current.hidden = !minutes;
    current.textContent = ms ? clock(ms) + ' remaining' : 'Time’s up';
    if (startedAt === null) return;
    if (ms > 0) {
      timeout = setTimeout(render, ms % 1000 || 1000);
    } else {
      startedAt = null;
      remaining = 0;
      onElapsed();
    }
  }

  function start(length) {
    minutes = length;
    ratings = 0;
    remaining = length * 60_000;
    startedAt = length && document.visibilityState === 'visible' ? performance.now() : null;
    element('time-note').hidden = true;
    element('options').open = element('options-toggle').hidden = !length;
    render();
  }

  button.addEventListener('click', () => dialog.showModal());
  dialog.addEventListener('close', () => {
    const choice = dialog.returnValue;
    dialog.returnValue = '';
    if (['0', '2', '30'].includes(choice)) start(Number(choice));
  });

  return {
    get expired() { return minutes > 0 && left() === 0; },
    get duration() { return minutes; },
    get ratings() { return ratings; },
    recordRating() { if (minutes) ratings++; },
    restart() { start(minutes); },
    clear() { start(0); },
    setRunning(running) {
      if (!remaining || running === (startedAt !== null)) return;
      remaining = left();
      startedAt = running ? performance.now() : null;
      render();
    },
  };
}
