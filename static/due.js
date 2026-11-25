import { importStudyDeck, updateStudyDeckOption } from './study-deck.js';

const element = name => document.getElementById('due-' + name);
const deckPicker = element('deck');
const importButton = element('import');
const importFile = element('import-file');
const importNotice = element('import-status');
const gradeHelp = element('grade-help');
const statusNotice = element('status');
const card = element('card');
const question = element('question');
const draft = element('draft');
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
let choosingDeck = false;
let staleDraft = false;
let pausedDraft = null;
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
  importButton.disabled = deckPicker.disabled = busy || loadingCatalog || paused || pendingReview !== null;
  for (const button of [start, retry, refresh]) button.disabled = busy;
  for (const button of [reveal, ...ratings]) button.disabled = busy || staleDraft;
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
  staleDraft = false;
  draft.value = '';
  for (const node of [card, answerPanel, reveal, start, retry, refresh, gradeHelp, ...ratings]) node.hidden = true;
  question.textContent = answer.textContent = '';
}

function showCardSide(container, text, format) {
  container.replaceChildren(CardRenderer.renderText(text, format, { explicitCode: true }));
}

function showQueueStatus(next) {
  const counts = next.due_now + ' ready now. ' + next.new_remaining + ' new available.';
  const date = next.next_due_at ? new Date(next.next_due_at) : null;
  let when = '';
  if (date) {
    const localTime = date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
    when = ' Next review: ' + localTime + ' (' + Intl.DateTimeFormat().resolvedOptions().timeZone + ').';
  }
  statusNotice.textContent = (next.card ? '' : 'No reviews are ready. ') + counts + when;
}

function showSnapshot(next) {
  clearCard();
  snapshot = next;
  showQueueStatus(next);
  if (next.card) {
    showCardSide(question, next.card.front, next.card.content_format);
    card.hidden = reveal.hidden = false;
    return reveal;
  }
  start.hidden = next.new_remaining === 0;
  refresh.hidden = false;
  return start.hidden ? statusNotice : start;
}

function offerRefresh(message) {
  clearCard();
  statusNotice.textContent = message;
  refresh.hidden = false;
  return refresh;
}

async function readSnapshot() {
  const response = await serverRequest(duePath());
  if (!response.ok) throw new Error();
  return response.json();
}

async function loadSnapshot(focus = true) {
  clearCard();
  statusNotice.textContent = 'Loading due cards…';
  let nextFocus;
  try {
    nextFocus = showSnapshot(await readSnapshot());
  } catch {
    nextFocus = offerRefresh('Could not load due cards. Try refreshing.');
  }
  return focus ? nextFocus : null;
}

function refreshOnReturn() {
  // A native file chooser can send the page to the background and back before delivering the file.
  if (document.visibilityState !== 'visible' || busy || paused || choosingDeck || pendingReview !== null) return;
  const active = document.activeElement;
  void runAction(async () => {
    let replacement;
    try {
      const next = await readSnapshot();
      if (snapshot && snapshot.deck_id === next.deck_id && snapshot.card?.id === next.card?.id) {
        // Server time can change the due counts without changing the revision.
        const statusChanged = snapshot.due_now !== next.due_now ||
          snapshot.new_remaining !== next.new_remaining || snapshot.next_due_at !== next.next_due_at;
        snapshot = next;
        staleDraft = false;
        if (statusChanged || !refresh.hidden) showQueueStatus(next);
        refresh.hidden = next.card !== null;
      } else if (snapshot?.card && draft.value !== '') {
        staleDraft = true;
        statusNotice.textContent = 'This card is no longer current. Your answer is still here. Choose Refresh due cards to move on.';
        refresh.hidden = false;
      } else {
        replacement = showSnapshot(next);
      }
    } catch {
      // A transient read failure is not a reason to discard the opened card.
      statusNotice.textContent = 'Could not update due cards. Try refreshing.';
      refresh.hidden = false;
    }
    // Disabling controls can blur them. Don't steal focus if the reader moved it.
    if (active !== document.body && (document.activeElement === active || document.activeElement === document.body)) {
      return active.getClientRects().length ? active : replacement;
    }
  });
}

async function loadCatalog() {
  try {
    const response = await serverRequest('/api/srs/decks');
    if (!response.ok) throw new Error();
    const { decks } = await response.json();
    for (const deck of decks) updateStudyDeckOption(deckPicker, deck);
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
  retry.hidden = gradeHelp.hidden = true;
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
importButton.addEventListener('click', () => {
  if (importButton.disabled || choosingDeck) return;
  choosingDeck = true;
  importFile.click();
});
importFile.addEventListener('cancel', () => { choosingDeck = false; });
importFile.addEventListener('change', () => {
  choosingDeck = false;
  const file = importFile.files[0];
  importFile.value = '';
  if (!file || importButton.disabled) return;
  void runAction(async () => {
    importNotice.textContent = 'Importing server deck…';
    const { deck, message } = await importStudyDeck(file, serverRequest);
    importNotice.textContent = message;
    if (!deck) return importButton;
    updateStudyDeckOption(deckPicker, deck);
    deckPicker.value = deck.deck_id;
    return loadSnapshot();
  });
});
reveal.addEventListener('click', () => {
  if (busy || staleDraft || reveal.hidden || !snapshot?.card) return;
  showCardSide(answer, snapshot.card.back, snapshot.card.content_format);
  answerPanel.hidden = false;
  reveal.hidden = true;
  gradeHelp.hidden = false;
  for (const button of ratings) button.hidden = false;
  answer.focus();
});
for (const button of ratings) button.addEventListener('click', () => {
  if (busy || staleDraft || button.hidden || !snapshot?.card || pendingReview !== null) return;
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
  pausedDraft = snapshot?.card && draft.value !== '' ?
    { path: duePath(), cardId: snapshot.card.id, text: draft.value } : null;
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
  void runAction(async () => {
    const focus = await loadSnapshot();
    if (pausedDraft?.path === duePath() && pausedDraft.cardId === snapshot?.card?.id) {
      draft.value = pausedDraft.text;
    }
    pausedDraft = null;
    return focus;
  });
});

document.addEventListener('visibilitychange', refreshOnReturn);
window.addEventListener('pageshow', event => {
  if (event.persisted) refreshOnReturn();
});

void loadCatalog();
void runAction(() => loadSnapshot(false));
