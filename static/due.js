import { importStudyDeck, updateStudyDeckOption } from './study-deck.js';
import { dueAnswerFeedback } from './due-answer-feedback.js';

const element = name => document.getElementById('due-' + name);
const deckPicker = element('deck');
const tutorialQueueButton = element('tutorial-queue');
const importButton = element('import');
const importFile = element('import-file');
const importNotice = element('import-status');
const gradeHelp = element('grade-help');
const statusNotice = element('status');
const tutorialReturn = element('tutorial-return');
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
let tutorialQueueSelected = false;
let activeSession = false;
let continueAfterReview = false;
let dueTimer = null;
let lastTimedDue = null;
let staleDraft = false;
let pausedDraft = null;
// Keep an unconfirmed rating only in this tab, with its original URL and body.
let pendingReview = null;
let feedbackAvailable = false;
const feedback = dueAnswerFeedback({
  panel: element('feedback-panel'), button: element('feedback'), status: element('feedback-status'),
  draft, post, onStaleReference: () => {
    retainStaleDraft();
    updateControls();
  },
});

function serverRequest(path, options) {
  const deadline = AbortSignal.timeout(10000);
  const signal = options?.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  return fetch(path, { ...options, redirect: 'error', signal });
}

function duePath(suffix = '') {
  const deckId = deckPicker.value;
  const query = tutorialQueueSelected ? { source: 'tutorial' }
    : deckId ? { source: 'custom', deck_id: deckId } : { source: 'bundled' };
  return '/api/srs/due' + suffix + '?' + new URLSearchParams(query);
}

function post({ path, body, signal }) {
  return serverRequest(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal });
}

function updateControls() {
  importButton.disabled = deckPicker.disabled = busy || loadingCatalog || paused || pendingReview !== null;
  tutorialQueueButton.disabled = busy || loadingCatalog || paused || pendingReview !== null;
  for (const button of [start, retry]) button.disabled = busy;
  refresh.disabled = busy || pendingReview !== null;
  for (const button of [reveal, ...ratings]) button.disabled = busy || staleDraft;
  draft.readOnly = staleDraft;
  stop.disabled = busy || pendingReview !== null;
  feedback.update({
    visible: feedbackAvailable && !answerPanel.hidden && Boolean(snapshot?.card),
    ready: !busy && !staleDraft && pendingReview === null,
    path: duePath('/feedback'),
    snapshot,
  });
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
    scheduleDueCheck();
  }
}

function clearCard() {
  feedback.clear();
  cancelDueCheck();
  snapshot = null;
  staleDraft = false;
  draft.value = '';
  for (const node of [card, answerPanel, reveal, start, retry, refresh, gradeHelp, ...ratings]) node.hidden = true;
  question.textContent = answer.textContent = '';
  tutorialReturn.hidden = true;
  tutorialReturn.removeAttribute('href');
  tutorialReturn.textContent = '';
}

function showCardSide(container, text, format) {
  container.replaceChildren(CardRenderer.renderText(text, format, { explicitCode: true }));
}

function showQueueStatus(next) {
  const counts = next.due_now + ' ready now. ' + next.new_remaining + ' new available.';
  const limit = next.daily_limit_reached
    ? 'Daily limit reached; more new cards are available at 00:00 UTC. ' : '';
  const date = next.next_due_at ? new Date(next.next_due_at) : null;
  let when = '';
  if (date) {
    const localTime = date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
    when = ' Next review: ' + localTime + ' (' + Intl.DateTimeFormat().resolvedOptions().timeZone + ').';
  }
  statusNotice.textContent = limit + (next.learn_ahead ? 'Retrying a missed card early. ' :
    next.card ? '' : 'No reviews are ready. ') + counts + when;
}

function showSnapshot(next) {
  clearCard();
  snapshot = next;
  showQueueStatus(next);
  if (next.card) {
    showCardSide(question, next.card.front, next.card.content_format);
    card.hidden = reveal.hidden = false;
    if (next.tutorial_return_url) {
      tutorialReturn.href = next.tutorial_return_url;
      tutorialReturn.textContent = 'Return to tutorial: ' + next.tutorial_course_title;
      tutorialReturn.hidden = false;
    }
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
  feedbackAvailable = response.headers.get('Flash-Me-Answer-Feedback') === 'available';
  element('draft-hint').textContent = feedbackAvailable
    ? 'Optional. Stays in this tab unless you request feedback.'
    : 'Optional. Stays in this tab.';
  return response.json();
}

function canContinueStudy() {
  return activeSession && document.visibilityState === 'visible' &&
    !paused && !choosingDeck && !staleDraft && !pausedDraft && pendingReview === null;
}

function cancelDueCheck() {
  clearTimeout(dueTimer);
  dueTimer = null;
}

function resetStudyContinuation() {
  continueAfterReview = false;
  lastTimedDue = null;
  cancelDueCheck();
}

function endStudySession() {
  activeSession = false;
  resetStudyContinuation();
}

function scheduleDueCheck() {
  cancelDueCheck();
  if (busy || !canContinueStudy() || !snapshot || snapshot.card || snapshot.new_remaining !== 0) return;
  const dueAt = snapshot.next_due_at;
  if (!dueAt || dueAt === lastTimedDue) return;
  const delay = Date.parse(dueAt) - Date.now();
  if (!(Math.abs(delay) <= 10 * 60 * 1000)) return;
  dueTimer = setTimeout(() => {
    dueTimer = null;
    if (busy || !canContinueStudy()) return;
    // One automatic check per deadline; a slow server clock cannot cause a polling loop.
    lastTimedDue = dueAt;
    refreshOnReturn({ readOnly: true });
  }, Math.max(0, delay));
}

async function continueStudy(focus) {
  if (!continueAfterReview || !snapshot || !canContinueStudy()) return focus;
  continueAfterReview = false;
  if (!snapshot.card && snapshot.new_remaining > 0) return startCard({ automatic: true });
  return focus;
}

async function loadSnapshot({ focus = true } = {}) {
  clearCard();
  statusNotice.textContent = 'Loading due cards…';
  let nextFocus;
  try {
    nextFocus = await continueStudy(showSnapshot(await readSnapshot()));
  } catch {
    nextFocus = offerRefresh('Could not load due cards. Try refreshing.');
  }
  return focus ? nextFocus : null;
}

function sameAttempt(current, next) {
  return current && current.deck_id === next.deck_id && current.card?.id === next.card?.id &&
    current.attempt_id === next.attempt_id;
}

function updateOpenCard(next) {
  // Server time can change the due counts without changing the revision.
  const statusChanged = snapshot.due_now !== next.due_now ||
    snapshot.new_remaining !== next.new_remaining || snapshot.next_due_at !== next.next_due_at ||
    snapshot.learn_ahead !== next.learn_ahead;
  snapshot = next;
  staleDraft = false;
  if (statusChanged || !refresh.hidden) showQueueStatus(next);
  start.hidden = next.card !== null || next.new_remaining === 0;
  refresh.hidden = next.card !== null;
}

function retainStaleDraft(reason = 'This card or queue changed.') {
  staleDraft = true;
  feedback.clear();
  statusNotice.textContent = reason + ' Your answer is still here. Choose Refresh due cards to continue.';
  refresh.hidden = false;
  return refresh;
}

async function refreshQueue({ holdDirty = false } = {}) {
  try {
    const next = await readSnapshot();
    if (snapshot?.card && sameAttempt(snapshot, next)) {
      updateOpenCard(next);
      return;
    }
    if (holdDirty && snapshot?.card && draft.value !== '') return retainStaleDraft();
    const resumeDraft = pausedDraft?.path === duePath() && sameAttempt(pausedDraft.snapshot, next);
    if (holdDirty && pausedDraft && !resumeDraft) {
      showSnapshot(pausedDraft.snapshot);
      draft.value = pausedDraft.text;
      pausedDraft = null;
      return retainStaleDraft();
    }
    const focus = showSnapshot(next);
    if (resumeDraft) draft.value = pausedDraft.text;
    pausedDraft = null;
    return continueStudy(focus);
  } catch {
    // An explicit refresh or Resume does not discard text unless a response identifies the next card.
    statusNotice.textContent = 'Could not update due cards. Try refreshing.';
    refresh.hidden = false;
    return refresh;
  }
}

function refreshOnReturn({ readOnly = false } = {}) {
  // A native file chooser can send the page to the background and back before delivering the file.
  if (document.visibilityState !== 'visible' || busy || paused || pausedDraft || choosingDeck || pendingReview !== null) return;
  const active = document.activeElement;
  void runAction(async () => {
    let replacement;
    try {
      const next = await readSnapshot();
      if (staleDraft && draft.value !== '') {
        replacement = retainStaleDraft();
      } else if (sameAttempt(snapshot, next)) {
        updateOpenCard(next);
      } else if (snapshot?.card && draft.value !== '') {
        replacement = retainStaleDraft();
      } else {
        replacement = showSnapshot(next);
      }
      if (!readOnly) replacement = await continueStudy(replacement);
    } catch {
      // A transient read failure is not a reason to discard the opened card.
      statusNotice.textContent = 'Could not update due cards. Try refreshing.';
      refresh.hidden = false;
    }
    // Disabling controls can blur them. Don't steal focus if the reader moved it.
    if (active !== draft && active !== document.body &&
        (document.activeElement === active || document.activeElement === document.body)) {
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
    tutorialQueueButton.hidden = !decks.some(deck => deck.tutorial === true);
  } catch {
    element('catalog-status').textContent = 'Could not load imported decks. Reload this page to retry the deck list.';
  } finally {
    loadingCatalog = false;
    updateControls();
  }
}

async function startCard({ automatic = false } = {}) {
  const body = JSON.stringify({ revision: snapshot.revision });
  clearCard();
  statusNotice.textContent = 'Starting one new card…';
  try {
    const response = await post({ path: duePath('/start'), body });
    if (response.ok) return showSnapshot(await response.json());
    if (response.status === 409) {
      if (automatic) {
        try {
          // Something may have become due since the last read. Never repeat the start.
          return showSnapshot(await readSnapshot());
        } catch {
          return offerRefresh('The queue changed. Could not update due cards. Try refreshing.');
        }
      }
      return offerRefresh('The queue changed. Refresh before starting a new card.');
    }
  } catch {
    // A lost response may mean the card already started. Refresh rather than start another.
  }
  return offerRefresh('Could not confirm the new card. Refresh to check the current queue.');
}

function declineReview(reason) {
  pendingReview = null;
  if (draft.value === '') return offerRefresh(reason + ' Refresh to check the current queue.');
  gradeHelp.hidden = false;
  for (const button of ratings) button.hidden = false;
  return retainStaleDraft(reason);
}

async function submitReview() {
  feedback.clear();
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
    continueAfterReview = activeSession;
    return loadSnapshot();
  }
  if (response?.status === 409) {
    return declineReview('The card or queue changed, or the card is no longer due.');
  }
  if (response?.status >= 400 && response.status < 500 && ![408, 425, 429].includes(response.status)) {
    return declineReview('The server declined this rating.');
  }
  statusNotice.textContent = 'Could not confirm the rating. Retry to send exactly the same rating.';
  retry.hidden = false;
  return retry;
}

deckPicker.addEventListener('change', () => {
  if (deckPicker.disabled) return;
  tutorialQueueSelected = false;
  tutorialQueueButton.setAttribute('aria-pressed', 'false');
  endStudySession();
  pausedDraft = null;
  void runAction(loadSnapshot);
});
tutorialQueueButton.addEventListener('click', () => {
  if (tutorialQueueButton.disabled || tutorialQueueButton.hidden) return;
  tutorialQueueSelected = true;
  tutorialQueueButton.setAttribute('aria-pressed', 'true');
  deckPicker.selectedIndex = -1;
  endStudySession();
  pausedDraft = null;
  void runAction(loadSnapshot);
});
importButton.addEventListener('click', () => {
  if (importButton.disabled || choosingDeck) return;
  choosingDeck = true;
  cancelDueCheck();
  importFile.click();
});
importFile.addEventListener('cancel', () => {
  choosingDeck = false;
  scheduleDueCheck();
});
importFile.addEventListener('change', () => {
  choosingDeck = false;
  const file = importFile.files[0];
  importFile.value = '';
  if (!file || importButton.disabled) {
    scheduleDueCheck();
    return;
  }
  void runAction(async () => {
    importNotice.textContent = 'Importing server deck…';
    const { deck, message } = await importStudyDeck(file, serverRequest);
    importNotice.textContent = message;
    if (!deck) return importButton;
    const isSameDeck = !tutorialQueueSelected && deckPicker.value === deck.deck_id;
    updateStudyDeckOption(deckPicker, deck);
    if (isSameDeck) return refreshQueue({ holdDirty: true });
    tutorialQueueSelected = false;
    tutorialQueueButton.setAttribute('aria-pressed', 'false');
    endStudySession();
    deckPicker.value = deck.deck_id;
    pausedDraft = null;
    return loadSnapshot();
  });
});
reveal.addEventListener('click', () => {
  if (busy || staleDraft || reveal.hidden || !snapshot?.card) return;
  activeSession = true;
  showCardSide(answer, snapshot.card.back, snapshot.card.content_format);
  answerPanel.hidden = false;
  reveal.hidden = true;
  gradeHelp.hidden = false;
  for (const button of ratings) button.hidden = false;
  updateControls();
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
  if (start.disabled || start.hidden || snapshot?.card !== null || snapshot.new_remaining === 0) return;
  activeSession = true;
  continueAfterReview = false;
  void runAction(startCard);
});
retry.addEventListener('click', () => {
  if (!retry.hidden && pendingReview !== null) void runAction(submitReview);
});
refresh.addEventListener('click', () => {
  if (!refresh.hidden && !refresh.disabled && pendingReview === null) void runAction(refreshQueue);
});
stop.addEventListener('click', () => {
  if (stop.disabled) return;
  paused = true;
  // Pause automatic reads; never resume a write from a previously confirmed grade.
  resetStudyContinuation();
  if (snapshot?.card) {
    pausedDraft = draft.value !== '' ? { path: duePath(), snapshot, text: draft.value } : null;
  }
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
  void runAction(() => refreshQueue({ holdDirty: true }));
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') refreshOnReturn();
  else cancelDueCheck();
});
window.addEventListener('pagehide', cancelDueCheck);
window.addEventListener('pageshow', event => {
  if (event.persisted) refreshOnReturn();
});

const requestedDeck = new URLSearchParams(window.location.hash.slice(1)).get('deck');
if (requestedDeck) {
  void runAction(async () => {
    await loadCatalog();
    if (Array.from(deckPicker.options).some(option => option.value === requestedDeck)) {
      deckPicker.value = requestedDeck;
    }
    return loadSnapshot({ focus: false });
  });
} else {
  void loadCatalog();
  void runAction(() => loadSnapshot({ focus: false }));
}
