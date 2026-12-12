export function intervalLabel(ms) {
  const minutes = ms / 60_000;
  if (minutes < 60) return minutes + ' min';
  const hours = minutes / 60;
  if (hours < 24) return '≈ ' + Math.round(hours) + ' hr';
  const days = hours / 24;
  if (days >= 365) return '≈ ' + Number((days / 365).toFixed(1)) + ' yr';
  const rounded = days < 7 ? Number(days.toFixed(1)) : Math.round(days);
  return (days === rounded ? '' : '≈ ') + rounded + (rounded === 1 ? ' day' : ' days');
}

export function showIntervals(buttons, intervals) {
  for (const button of buttons) {
    const ms = intervals?.[button.dataset.dueRating];
    button.querySelector('small').textContent = Number.isFinite(ms) ? intervalLabel(ms) : '';
  }
}

export function studyStatsDialog(element, request) {
  const dialog = element('stats-dialog');
  const status = element('stats-status');
  const data = element('stats-data');

  function renderComparison(comparison) {
    const note = element('comparison-note');
    element('comparison').hidden = !comparison?.reviews;
    if (!comparison?.reviews) {
      note.textContent = 'New reviews of learned cards will appear here after a gap of at least 24 hours.';
      return;
    }
    const { reviews, recalled, mean_prediction, late } = comparison;
    for (const [id, value] of [['observed', recalled / reviews], ['predicted', mean_prediction]]) {
      const meter = element(id);
      meter.value = value;
      meter.nextElementSibling.textContent = Math.round(value * 100) + '%';
    }
    note.textContent = 'On learned cards, you got ' + recalled + ' of ' + reviews + ' right. FSRS used your actual review times. ' +
      late + (late === 1 ? ' review was' : ' reviews were') + ' at least a day late.';
  }

  function render({ desired_retention, window_days, delayed_reviews, recalled, due_now, upcoming, comparison }) {
    element('recall').textContent = delayed_reviews
      ? Math.round(100 * recalled / delayed_reviews) + '% · ' + recalled + ' of ' + delayed_reviews + ' recalled'
      : 'No reviews after a 24-hour gap yet';
    element('recall-detail').textContent = 'In the last ' + window_days + ' days, only ratings at least 24 hours after the last attempt on the same card count. ' +
      'Wrong is a miss. FSRS aims for ' + Math.round(desired_retention * 100) +
      '% recall when due. Late reviews and small samples can skew the result.';
    renderComparison(comparison);
    const total = upcoming.reduce((sum, count) => sum + count, 0);
    element('forecast').textContent = due_now + ' ready now · ' + total + ' more scheduled';
    const max = Math.max(1, ...upcoming);
    element('days').replaceChildren(...upcoming.map((count, index) => {
      const item = document.createElement('li');
      const bar = document.createElement('span');
      bar.style.height = (count / max * 100) + '%';
      const label = document.createElement('small');
      label.textContent = 'Day ' + (index + 1);
      item.setAttribute('aria-label', label.textContent + ', ' + count + ' scheduled');
      item.append(String(count), bar, label);
      return item;
    }));
  }

  return async (path, deck) => {
    element('stats-deck').textContent = deck;
    data.hidden = true;
    status.textContent = 'Loading study stats…';
    dialog.showModal();
    const controller = new AbortController();
    const { signal } = controller;
    dialog.addEventListener('close', () => controller.abort(), { once: true });
    try {
      const response = await request(path, { signal });
      if (!response.ok) throw new Error();
      const stats = await response.json();
      if (signal.aborted) return;
      render(stats);
      status.textContent = '';
      data.hidden = false;
    } catch {
      if (!signal.aborted) status.textContent = 'Could not load study stats. Close and reopen to try again.';
    }
  };
}
