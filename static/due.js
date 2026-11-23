const element = name => document.getElementById('due-' + name);
const deckPicker = element('deck');
const statusNotice = element('status');
const card = element('card');
const question = element('question');
const answerPanel = element('answer-panel');
const answer = element('answer');
const reveal = element('reveal');
const start = element('start');
const retry = element('retry');
const refresh = element('refresh');
const stop = element('stop');
const resume = element('resume');
const ratings = [...document.querySelectorAll('[data-due-rating]')];

let snapshot = null;
let loadingCatalog = true;
let busy = false;
let paused = false;
// Keep an unconfirmed rating only in this tab, with its original URL and body.
let pendingReview = null;

function serverRequest(path, options) {
  return fetch(path, { ...options, redirect: 'error', signal: AbortSignal.timeout(10000) });
}

function duePath(suffix = '') {
  const deckId = deckPicker.value;
  const query = deckId ? { source: 'custom', deck_id: deckId } : { source: 'bundled' };
  return '/api/srs/due' + suffix + '?' + new URLSearchParams(query);
}

function post({ path, body }) {
  return serverRequest(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
}

function updateControls() {
  deckPicker.disabled = busy || loadingCatalog || paused || pendingReview !== null;
  for (const button of [reveal, start, retry, refresh, ...ratings]) button.disabled = busy;
  stop.disabled = busy || pendingReview !== null;
}

async function runAction(action) {
  if (busy || paused) return;
  busy = true;
  updateControls();
  try {
    const focus = await action();
    busy = false;
    updateControls();
    focus?.focus();
  } finally {
    busy = false;
    updateControls();
  }
}

function clearCard() {
  snapshot = null;
  for (const node of [card, answerPanel, reveal, start, retry, refresh, ...ratings]) node.hidden = true;
  question.textContent = answer.textContent = '';
}

function showSnapshot(next) {
  clearCard();
  snapshot = next;
  const counts = next.due_now + ' ready now. ' + next.new_remaining + ' new available.';
  const date = next.next_due_at ? new Date(next.next_due_at) : null;
  let when = '';
  if (date) {
    const localTime = date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
    when = ' Next review: ' + localTime + ' (' + Intl.DateTimeFormat().resolvedOptions().timeZone + ').';
  }
  if (next.card) {
    question.textContent = next.card.front;
    card.hidden = reveal.hidden = false;
    statusNotice.textContent = counts + when;
    return reveal;
  }
  start.hidden = next.new_remaining === 0;
  refresh.hidden = false;
  statusNotice.textContent = 'No reviews are ready. ' + counts + when;
  return start.hidden ? statusNotice : start;
}

function offerRefresh(message) {
  clearCard();
  statusNotice.textContent = message;
  refresh.hidden = false;
  return refresh;
}

async function loadSnapshot(focus = true) {
  clearCard();
  statusNotice.textContent = 'Loading due cards…';
  let nextFocus;
  try {
    const response = await serverRequest(duePath());
    if (!response.ok) throw new Error();
    nextFocus = showSnapshot(await response.json());
  } catch {
    nextFocus = offerRefresh('Could not load due cards. Try refreshing.');
  }
  return focus ? nextFocus : null;
}

async function loadCatalog() {
  try {
    const response = await serverRequest('/api/srs/decks');
    if (!response.ok) throw new Error();
    const { decks } = await response.json();
    for (const { deck_id, deck } of decks) deckPicker.add(new Option(deck, deck_id));
  } catch {
    element('catalog-status').textContent = 'Could not load imported decks. Reload this page to retry the deck list.';
  } finally {
    loadingCatalog = false;
    updateControls();
  }
}

async function startCard() {
  const body = JSON.stringify({ revision: snapshot.revision });
  clearCard();
  statusNotice.textContent = 'Starting one new card…';
  try {
    const response = await post({ path: duePath('/start'), body });
    if (response.ok) return showSnapshot(await response.json());
    if (response.status === 409) return offerRefresh('The queue changed. Refresh before starting a new card.');
  } catch {
    // A lost response may mean the card already started. Refresh rather than start another.
  }
  return offerRefresh('Could not confirm the new card. Refresh to check the current queue.');
}

async function submitReview() {
  retry.hidden = true;
  for (const button of ratings) button.hidden = true;
  statusNotice.textContent = 'Saving rating…';
  let response;
  try {
    response = await post(pendingReview);
  } catch {
    // The server may have saved the rating despite the lost response.
  }

  if (response?.ok) {
    pendingReview = null;
    return loadSnapshot();
  }
  if (response?.status === 409) {
    pendingReview = null;
    return offerRefresh('The card or queue changed, or the card is no longer due. Refresh to see what is ready.');
  }
  if (response?.status >= 400 && response.status < 500 && ![408, 425, 429].includes(response.status)) {
    pendingReview = null;
    return offerRefresh('The server declined this rating. Refresh to check the current queue.');
  }
  statusNotice.textContent = 'Could not confirm the rating. Retry to send exactly the same rating.';
  retry.hidden = false;
  return retry;
}

deckPicker.addEventListener('change', () => {
  if (!deckPicker.disabled) void runAction(() => loadSnapshot());
});
const lengths = [...document.querySelectorAll('[data-due-minutes]')];
for (const choice of lengths) {
  choice.addEventListener('click', () => {
    for (const button of lengths) button.setAttribute('aria-pressed', String(button === choice));
    element('goal').textContent = 'Aim for ' + choice.dataset.dueMinutes + ' minutes. You can stop anytime.';
  });
}
reveal.addEventListener('click', () => {
  if (busy || reveal.hidden || !snapshot?.card) return;
  answer.textContent = snapshot.card.back;
  answerPanel.hidden = false;
  reveal.hidden = true;
  for (const button of ratings) button.hidden = false;
  answer.focus();
});
for (const button of ratings) button.addEventListener('click', () => {
  if (busy || button.hidden || !snapshot?.card || pendingReview !== null) return;
  pendingReview = {
    path: duePath('/reviews'),
    body: JSON.stringify({
      deck_id: snapshot.deck_id,
      card_id: snapshot.card.id,
      revision: snapshot.revision,
      request_id: crypto.randomUUID(),
      rating: button.dataset.dueRating,
    }),
  };
  void runAction(submitReview);
});
start.addEventListener('click', () => {
  if (!start.hidden && snapshot?.card === null && snapshot.new_remaining > 0) void runAction(startCard);
});
retry.addEventListener('click', () => {
  if (!retry.hidden && pendingReview !== null) void runAction(submitReview);
});
refresh.addEventListener('click', () => {
  if (!refresh.hidden) void runAction(() => loadSnapshot());
});
stop.addEventListener('click', () => {
  if (stop.disabled) return;
  paused = true;
  clearCard();
  stop.hidden = true;
  resume.hidden = false;
  updateControls();
  statusNotice.textContent = 'Session stopped. Saved ratings are kept.';
  resume.focus();
});
resume.addEventListener('click', () => {
  paused = false;
  stop.hidden = false;
  resume.hidden = true;
  void runAction(() => loadSnapshot());
});

void loadCatalog();
void runAction(() => loadSnapshot(false));
