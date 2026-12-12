import { importStudyDeck, updateStudyDeckOption } from './study-deck.js';
import { dueAnswerFeedback } from './due-answer-feedback.js';
import { showIntervals, studyStatsDialog } from './due-pacing.js';
import { cardEditor, browseDecks, changeRating, revisionDraft, revisionNote } from './due-dialogs.js';
import { reviseCards } from './due-revisions.js';
import { studyTimer } from './due-timer.js';

const element = name => document.getElementById('due-' + name);
const deckPicker = element('deck');
// Server deck IDs must contain a non-whitespace character. The sample already uses ''.
const allDueOption = new Option('All due · saved decks', ' ');
deckPicker.add(allDueOption);
const catalog = new Map();
const addButton = element('add');
const changeButton = element('change');
const changeStatus = element('change-status');
const flag = element('flag');
const note = element('note');
const flagStatus = element('flag-status');
const revise = element('revise');
const revisionCount = element('revision-count');
const tutorialQueueButton = element('tutorial-queue');
const importButton = element('import');
const importFile = element('import-file');
const importNotice = element('import-status');
const gradeHelp = element('grade-help');
const statusNotice = element('status');
const statsButton = element('stats');
const showStats = studyStatsDialog(element, serverRequest);
const pace = element('pace');
const rest = element('rest');
const countdown = element('countdown');
const early = element('early');
const tutorialReturn = element('tutorial-return');
const card = element('card');
const question = element('question');
const draft = element('draft');
const answerPanel = element('answer-panel');
const answer = element('answer');
const reveal = element('reveal');
const start = element('start');
const browse = element('browse');
const retry = element('retry');
const refresh = element('refresh');
const stop = element('stop');
const resume = element('resume');
const repeat = element('repeat');
const ratings = [...document.querySelectorAll('[data-due-rating]')];

let snapshot = null;
let loadingCatalog = true;
let busy = false;
let paused = false;
let choosingDeck = false;
let tutorialQueueSelected = false;
let newInBatch = 0;
let rated = 0;
const timer = studyTimer(element, checkTimeLimit);
let continueAfterReview = false;
let dueTimer = null;
let countdownTimer = null;
let lastTimedDue = null;
let staleDraft = false;
let pausedDraft = null;
// Keep an unconfirmed rating only in this tab, with its original URL and body.
let pendingReview = null;
let lastRating = null;
let countRequest;
let revising = false;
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

function currentSource() {
  if (tutorialQueueSelected) return { source: 'tutorial' };
  if (allDueOption.selected) return { source: 'all' };
  return deckPicker.value ? { source: 'custom', deck_id: deckPicker.value } : { source: 'bundled' };
}

function duePath(suffix = '') {
  return '/api/srs/due' + suffix + '?' + new URLSearchParams(currentSource());
}

function rememberView() {
  // Keep reloads on this deck without putting its ID in a shared URL.
  try {
    history.replaceState({ ...history.state, dueView: { ...currentSource(), pace: pace.value } }, '');
  } catch { /* Study still works when browser history is unavailable. */ }
}

function queueName() {
  return tutorialQueueSelected ? 'All tutorials' : deckPicker.selectedOptions[0]?.textContent;
}

function post({ path, body, signal }) {
  return serverRequest(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal });
}

function updateControls() {
  element('options').hidden = paused;
  element('queue-name').textContent = queueName();
  const count = timer.duration ? timer.ratings : rated;
  element('count').hidden = !count || (paused && timer.expired);
  element('count').textContent = count + ' rated this session';
  importButton.disabled = deckPicker.disabled = busy || loadingCatalog || paused || pendingReview !== null;
  element('timer').disabled = statsButton.disabled = pace.disabled = tutorialQueueButton.disabled = deckPicker.disabled;
  element('pace-field').hidden = allDueOption.selected;
  addButton.disabled = deckPicker.disabled || choosingDeck;
  changeButton.hidden = !lastRating || paused;
  changeButton.disabled = deckPicker.disabled || staleDraft || choosingDeck;
  flag.disabled = deckPicker.disabled || choosingDeck || staleDraft || !snapshot?.edit_revision;
  note.disabled = flag.disabled;
  note.hidden = !snapshot?.flagged && !snapshot?.revision_note;
  note.textContent = !note.hidden && noteDraft() ? 'Resume note' : snapshot?.revision_note ? 'Edit note' : 'Add note';
  flag.setAttribute('aria-pressed', String(Boolean(snapshot?.flagged)));
  flag.querySelector('span').textContent = snapshot?.flagged ? 'Flagged' : snapshot?.revision_note ? 'Flag' : 'Flag for revision';
  flag.title = snapshot?.flagged ? 'Remove flag (F)' : 'Save this card in Revise cards (F)';
  revise.disabled = busy || loadingCatalog || choosingDeck || pendingReview !== null;
  repeat.disabled = resume.disabled = busy;
  for (const button of [start, retry, early, browse]) button.disabled = busy;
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

async function runAction(action, { allowPaused = false } = {}) {
  if (busy || (paused && !allowPaused)) return;
  busy = true;
  updateControls();
  try {
    const focus = await action();
    busy = false;
    updateControls();
    if (focus === reveal) focusStudyContent(reveal, card);
    else focus?.focus();
  } finally {
    busy = false;
    updateControls();
    checkTimeLimit();
    scheduleDueCheck();
  }
}

function focusStudyContent(target, content) {
  target.focus({ preventScroll: true });
  const top = content.getBoundingClientRect().top;
  const bottom = reveal.parentElement.getBoundingClientRect().bottom;
  if (top < 12 || bottom - top > window.innerHeight - 24) content.scrollIntoView({ block: 'start' });
  else if (bottom > window.innerHeight - 12) window.scrollBy(0, bottom - window.innerHeight + 12);
}

function clearCard() {
  feedback.clear();
  flagStatus.textContent = '';
  countRequest?.abort();
  revisionCount.hidden = true;
  cancelDueCheck();
  snapshot = null;
  staleDraft = false;
  draft.value = '';
  element('time-note').hidden = true;
  for (const node of [card, answerPanel, reveal, start, browse, early, rest, retry, refresh, gradeHelp, ...ratings]) node.hidden = true;
  question.textContent = answer.textContent = '';
  tutorialReturn.hidden = true;
  tutorialReturn.removeAttribute('href');
  tutorialReturn.textContent = '';
}

function showCardSide(container, text, format) {
  container.replaceChildren(CardRenderer.renderText(text, format, { explicitCode: true }));
}

function showQueueStatus(next) {
  const ready = next.learn_ahead ? 'Retrying a missed card early. ' :
    next.card ? next.due_now + ' ready now. ' : 'No reviews are ready. ';
  const limit = next.daily_limit_reached
    ? 'Daily limit reached. More new cards are available at 00:00 UTC. ' : '';
  const date = next.next_due_at ? new Date(next.next_due_at) : null;
  let when = '';
  if (date && !next.card) {
    const localTime = date.toLocaleString(undefined, {
      month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
    });
    when = ' Next review: ' + localTime + '.';
  }
  const pool = allDueOption.selected ? 'Reviews only across saved decks.' : next.new_remaining + ' new available.';
  statusNotice.textContent = allDueOption.selected && !next.card ? when.trim() || pool : limit + ready + pool + when;
}

async function countRevisions() {
  countRequest?.abort();
  countRequest = new AbortController();
  const { signal } = countRequest;
  try {
    const response = await serverRequest(duePath('/revisions/count'), { signal });
    if (!response.ok) throw new Error();
    const { count } = await response.json();
    if (signal.aborted) return;
    revisionCount.textContent = String(count);
    revisionCount.hidden = !count;
  } catch {
    if (!signal.aborted) revisionCount.hidden = true;
  }
}

function hasNewCardInBatch() {
  return !snapshot.card && snapshot.new_remaining > 0 && newInBatch < Number(pace.value);
}

function showRest() {
  const available = snapshot.new_remaining > 0;
  const reviewsOnly = Number(pace.value) === 0;
  const batchDone = !reviewsOnly && newInBatch >= Number(pace.value);
  if (!continueAfterReview || !canContinueStudy() || !hasNewCardInBatch()) void countRevisions();
  const offer = snapshot.earlyOffer;
  rest.hidden = false;
  start.hidden = !available || reviewsOnly;
  browse.hidden = !allDueOption.selected || !catalog.size;
  start.textContent = batchDone ? 'Start next batch' : 'Start studying';
  early.hidden = !offer;
  refresh.hidden = false;
  const title = element('rest-title');
  const note = element('rest-note');
  if (!start.hidden) {
    title.textContent = batchDone ? 'Batch complete' : 'Ready for new cards';
    const count = Math.min(snapshot.new_remaining, Number(pace.value) - (batchDone ? 0 : newInBatch));
    note.textContent = (batchDone ? 'Take a break or continue with ' : 'Start with ') +
      count + (count === 1 ? ' new card.' : ' new cards.') + ' Scheduled reviews come first.';
    if (snapshot.learn_next) note.textContent += ' Your rewrite is the next new card.';
  } else {
    title.textContent = snapshot.next_due_at || rated ? 'Caught up for now' : 'No cards to review';
    if (allDueOption.selected) {
      if (!catalog.size) title.textContent = 'Create your first deck';
      note.textContent = catalog.size
        ? 'Choose a deck to learn new cards or check upcoming reviews.'
        : 'Add a card or import a deck, then start studying in that deck.';
    } else if (offer) note.textContent = 'Give the missed card a little time. If you retry early, your rating still changes its schedule.';
    else if (available) note.textContent = 'To add new material, choose a batch size under New cards.';
    else if (snapshot.next_due_at) note.textContent = 'Your ratings are saved. Come back at the next review.';
    else if (snapshot.daily_limit_reached) note.textContent = 'You’ve finished today’s new tutorial cards.';
    else note.textContent = 'Select another deck or import a deck with active cards.';
  }
}

function showSnapshot(next, { acceptEarly = false } = {}) {
  clearCard();
  // A learn-ahead candidate is an offer. Only an explicit choice opens that attempt.
  snapshot = next.learn_ahead && !acceptEarly
    ? { ...next, card: null, learn_ahead: false, earlyOffer: next }
    : next;
  showQueueStatus(snapshot);
  if (snapshot.card) {
    showSourceDeck(next);
    showCardSide(question, next.card.front, next.card.content_format);
    card.hidden = reveal.hidden = false;
    if (next.tutorial_return_url) {
      tutorialReturn.href = next.tutorial_return_url;
      tutorialReturn.textContent = 'Return to tutorial: ' + next.tutorial_course_title;
      tutorialReturn.hidden = false;
    }
    return reveal;
  }
  showRest();
  return start.hidden ? statusNotice : start;
}

function showSourceDeck(next) {
  element('from').hidden = !next.deck_title;
  element('from').textContent = next.deck_title ?? '';
}

function offerRefresh(message) {
  clearCard();
  statusNotice.textContent = message;
  refresh.hidden = false;
  return refresh;
}

async function parseSnapshot(response) {
  // The sample and a saved copy may have identical deck and card IDs but separate schedules.
  return { ...await response.json(), bundled: currentSource().source === 'bundled' };
}

async function readSnapshot() {
  const requestedAt = Date.now();
  const response = await serverRequest(duePath());
  if (!response.ok) throw new Error();
  feedbackAvailable = response.headers.get('Flash-Me-Answer-Feedback') === 'available';
  element('draft-hint').textContent = feedbackAvailable
    ? 'Optional. Stays in this tab unless you request feedback.'
    : 'Optional. Stays in this tab.';
  const next = await parseSnapshot(response);
  const serverTime = Number(response.headers.get('Flash-Me-Server-Time'));
  if (next.next_due_at && serverTime) {
    const due = Date.parse(next.next_due_at);
    const receivedAt = Date.now();
    // Account for a skewed device clock, but don't start a fresh wait for a deadline crossed in transit.
    next.checkAt = requestedAt < due && due <= receivedAt ? due : receivedAt + Math.max(0, due - serverTime);
  }
  return next;
}

function canContinueStudy() {
  return document.visibilityState === 'visible' && !timer.expired &&
    !paused && !choosingDeck && !staleDraft && !pausedDraft && pendingReview === null;
}

function cancelDueCheck() {
  clearTimeout(dueTimer);
  clearInterval(countdownTimer);
  countdown.hidden = true;
  dueTimer = null;
  countdownTimer = null;
}

function resetStudyContinuation() {
  continueAfterReview = false;
  lastTimedDue = null;
  cancelDueCheck();
}

function endStudySession() {
  newInBatch = rated = 0;
  lastRating = null;
  changeStatus.textContent = '';
  resetStudyContinuation();
  rememberView();
}

function scheduleDueCheck() {
  cancelDueCheck();
  if (busy || !canContinueStudy() || !snapshot || snapshot.card) return;
  const dueAt = snapshot.next_due_at;
  if (!dueAt || dueAt === lastTimedDue) return;
  const deadline = snapshot.checkAt ?? Date.parse(dueAt);
  const delay = deadline - Date.now();
  if (!(Math.abs(delay) <= 15 * 60 * 1000)) return;
  function tick() {
    const seconds = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
    countdown.textContent = 'Next review in ' + Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
  }
  countdown.hidden = false;
  tick();
  countdownTimer = setInterval(tick, 1000);
  dueTimer = setTimeout(() => {
    cancelDueCheck();
    if (busy || !canContinueStudy()) return;
    // One automatic check per deadline; a slow server clock cannot cause a polling loop.
    lastTimedDue = dueAt;
    refreshOnReturn({ readOnly: true });
  }, Math.max(0, delay));
}

async function continueStudy(focus) {
  if (!continueAfterReview || !snapshot || !canContinueStudy()) return focus;
  continueAfterReview = false;
  if (hasNewCardInBatch()) return startCard({ automatic: true });
  return focus;
}

async function loadSnapshot({ focus = true } = {}) {
  clearCard();
  statusNotice.textContent = 'Loading due cards…';
  let nextFocus;
  try {
    const next = await readSnapshot();
    if (continueAfterReview && timer.expired) return pauseSession();
    nextFocus = await continueStudy(showSnapshot(next));
  } catch {
    nextFocus = offerRefresh('Could not load due cards. Try refreshing.');
  }
  return focus ? nextFocus : null;
}

function sameAttempt(current, next) {
  return current?.card && current.bundled === next.bundled && current.deck_id === next.deck_id && current.card.id === next.card?.id &&
    current.attempt_id === next.attempt_id;
}

function updateOpenCard(next) {
  // Server time can change the due counts without changing the revision.
  const statusChanged = snapshot.revision !== next.revision || snapshot.due_now !== next.due_now ||
    snapshot.new_remaining !== next.new_remaining || snapshot.next_due_at !== next.next_due_at ||
    snapshot.learn_ahead !== next.learn_ahead;
  snapshot = next;
  flagStatus.textContent = '';
  staleDraft = false;
  showSourceDeck(next);
  if (!answerPanel.hidden) showIntervals(ratings, next.intervals_ms);
  if (statusChanged || !refresh.hidden) showQueueStatus(next);
  refresh.hidden = true;
}

function retainStaleDraft(reason = 'This card or queue changed.') {
  staleDraft = true;
  feedback.clear();
  statusNotice.textContent = reason + ' Your answer is still here. Choose Refresh due cards to continue.';
  refresh.hidden = false;
  return refresh;
}

async function refreshQueue({ holdDirty = false, switching = false, readOnly = false } = {}) {
  try {
    if (allDueOption.selected && !catalog.size) await loadCatalog();
    const next = await readSnapshot();
    if (snapshot?.card && sameAttempt(snapshot, next)) {
      updateOpenCard(next);
      return;
    }
    if (holdDirty && snapshot?.card && draft.value !== '') return retainStaleDraft();
    const resumeDraft = pausedDraft?.path === duePath() && sameAttempt(pausedDraft.snapshot, next);
    if (holdDirty && pausedDraft && !resumeDraft) {
      showSnapshot(pausedDraft.snapshot, { acceptEarly: true });
      draft.value = pausedDraft.text;
      pausedDraft = null;
      return retainStaleDraft();
    }
    const focus = showSnapshot(next, { acceptEarly: resumeDraft });
    if (resumeDraft) draft.value = pausedDraft.text;
    pausedDraft = null;
    return readOnly ? focus : continueStudy(focus);
  } catch {
    if (switching && snapshot?.card) {
      if (draft.value !== '') return retainStaleDraft('Could not load the selected deck.');
      return offerRefresh('Could not load the selected deck. Try refreshing.');
    }
    // An explicit refresh or Resume does not discard text unless a response identifies the next card.
    statusNotice.textContent = 'Could not update due cards. Try refreshing.';
    refresh.hidden = false;
    return refresh;
  }
}

function switchQueue() {
  endStudySession();
  return refreshQueue({ holdDirty: true, switching: true });
}

function refreshOnReturn({ readOnly = false } = {}) {
  // A native file chooser can send the page to the background and back before delivering the file.
  if (document.visibilityState !== 'visible' || busy || paused || pausedDraft || choosingDeck || pendingReview !== null) return;
  const active = document.activeElement;
  void runAction(async () => {
    let replacement;
    try {
      if (allDueOption.selected && !catalog.size) await loadCatalog();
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

function registerDeck(deck) {
  catalog.set(deck.deck_id, deck);
  updateStudyDeckOption(deckPicker, deck);
  if (deck.tutorial) tutorialQueueButton.hidden = false;
}

async function loadCatalog() {
  try {
    const response = await serverRequest('/api/srs/decks');
    if (!response.ok) throw new Error();
    const { decks } = await response.json();
    for (const deck of decks) registerDeck(deck);
    element('catalog-status').textContent = '';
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
  importNotice.textContent = '';
  statusNotice.textContent = 'Starting one new card…';
  try {
    const response = await post({ path: duePath('/start'), body });
    if (response.ok) {
      const next = await parseSnapshot(response);
      newInBatch++;
      return showSnapshot(next);
    }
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
  importNotice.textContent = '';
  retry.hidden = gradeHelp.hidden = true;
  for (const button of ratings) button.hidden = true;
  statusNotice.textContent = 'Saving rating…';
  changeStatus.textContent = '';
  let response;
  let receipt;
  try {
    response = await post(pendingReview);
    if (response.ok) receipt = await response.json();
  } catch {
    // The server may have saved the rating despite the lost response.
  }

  if (receipt?.revision && receipt.request_id === pendingReview.requestId) {
    lastRating = {
      card: snapshot.card, intervals: snapshot.intervals_ms, rating: pendingReview.rating,
      path: duePath('/corrections'),
      receipt: { request_id: receipt.request_id, revision: receipt.revision, deck_id: snapshot.deck_id, card_id: snapshot.card.id },
    };
    pendingReview = null;
    rated++;
    timer.recordRating();
    if (timer.expired) {
      clearCard();
      return pauseSession();
    }
    continueAfterReview = true;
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

function revisionReference() {
  return { deck_id: snapshot.deck_id, card_id: snapshot.card.id, revision: snapshot.edit_revision };
}

function noteDraft() {
  return snapshot?.card && revisionDraft('note', duePath('/revisions'), revisionReference()).value;
}

note.addEventListener('click', () => {
  if (note.disabled || note.hidden || !snapshot?.card) return;
  void runAction(async () => {
    const result = await revisionNote(post, duePath('/revisions'), revisionReference(), snapshot.revision_note,
      snapshot.deck_title ?? queueName());
    if (result?.saved) {
      snapshot.edit_revision = result.saved.edit_revision;
      snapshot.revision_note = result.saved.revision_note;
      flagStatus.textContent = '';
    } else if (result) return refreshQueue({ holdDirty: true, readOnly: true });
    else flagStatus.textContent = noteDraft() ? 'Note draft kept in this tab.' : '';
    return snapshot.flagged || snapshot.revision_note ? note : flag;
  });
});

function toggleFlag(focus) {
  if (flag.disabled || !snapshot?.card) return;
  const action = snapshot.flagged ? 'unflag' : 'flag';
  const body = JSON.stringify({ ...revisionReference(), action });
  void runAction(async () => {
    flagStatus.textContent = '';
    try {
      const response = await post({ path: duePath('/revisions'), body });
      if (response.status === 409) {
        const previous = snapshot;
        const target = await refreshQueue({ holdDirty: true, readOnly: true });
        if (sameAttempt(previous, snapshot) && !staleDraft && snapshot.flagged !== (action === 'flag')) {
          flagStatus.textContent = 'This card changed. Check the flag and try again.';
        }
        return target ?? focus;
      }
      if (!response.ok) throw new Error();
      const result = await response.json();
      if (result.action !== action || !result.edit_revision) throw new Error();
      snapshot.flagged = result.flagged;
      snapshot.edit_revision = result.edit_revision;
      snapshot.revision_note = result.revision_note;
    } catch {
      flagStatus.textContent = 'Could not confirm the flag. Tap again to retry.';
    }
    return focus;
  });
}

flag.addEventListener('click', () => toggleFlag(flag));

revise.addEventListener('click', () => {
  if (revise.disabled) return;
  void runAction(async () => {
    revising = true;
    timer.setRunning(false);
    cancelDueCheck();
    function deckChanged(id) {
      if (lastRating?.receipt.deck_id === id && currentSource().source !== 'bundled') lastRating = null;
    }
    try {
      await reviseCards({
        source: currentSource(), title: queueName(), request: serverRequest, post,
        decks: [...catalog.values()], onDeckChange: deckChanged,
        onCopy(deck) {
          registerDeck(deck);
          deckChanged(deck.deck_id);
        },
      });
    } finally {
      revising = false;
      timer.setRunning(!paused && document.visibilityState === 'visible');
    }
    if (paused) void countRevisions();
    else await refreshQueue({ holdDirty: true, readOnly: true });
    return revise;
  }, { allowPaused: true });
});

statsButton.addEventListener('click', () => {
  void showStats(duePath('/stats'), queueName());
});
changeButton.addEventListener('click', () => {
  if (!lastRating || changeButton.disabled) return;
  void runAction(async () => {
    const result = await changeRating(lastRating, post);
    if (!result) return changeButton;
    lastRating = null;
    changeStatus.textContent = result.saved ? 'Rating changed. Your schedule has been updated.' :
      result.conflict ? 'Rating unchanged. The deck or latest rating changed.' : 'Could not confirm the rating change.';
    return refreshQueue({ holdDirty: true });
  });
});
browse.addEventListener('click', () => {
  if (browse.disabled || browse.hidden) return;
  void runAction(async () => {
    const deck = await browseDecks(serverRequest, duePath('/library'));
    if (!deck || timer.expired) return browse;
    registerDeck(deck);
    deckPicker.value = deck.deck_id;
    importNotice.textContent = '';
    return switchQueue();
  });
});
addButton.addEventListener('click', () => {
  if (addButton.disabled) return;
  void runAction(async () => {
    const result = await cardEditor({ decks: [...catalog.values()], currentDeck: deckPicker.value, post });
    if (!result) return addButton;
    if (!result.saved) {
      importNotice.textContent = result.conflict ? 'Card not added.' : 'Could not confirm the save. Check the deck before adding again.';
      if (result.uncertain) await loadCatalog();
      return addButton;
    }
    const deck = result.saved;
    registerDeck(deck);
    importNotice.textContent = 'Card saved to ' + deck.deck + '.';
    if (currentSource().deck_id === deck.deck_id || (allDueOption.selected && snapshot?.card)) {
      if (lastRating?.receipt.deck_id === deck.deck_id) lastRating = null;
      return refreshQueue({ holdDirty: true });
    }
    if (snapshot?.card || pausedDraft) return addButton;
    tutorialQueueSelected = false;
    tutorialQueueButton.setAttribute('aria-pressed', 'false');
    deckPicker.value = deck.deck_id;
    endStudySession();
    return loadSnapshot();
  });
});
pace.addEventListener('change', () => {
  newInBatch = 0;
  rememberView();
  if (snapshot && !snapshot.card) showRest();
});
deckPicker.addEventListener('change', () => {
  if (deckPicker.disabled) return;
  tutorialQueueSelected = false;
  tutorialQueueButton.setAttribute('aria-pressed', 'false');
  importNotice.textContent = '';
  void runAction(switchQueue);
});
tutorialQueueButton.addEventListener('click', () => {
  if (tutorialQueueButton.disabled || tutorialQueueButton.hidden) return;
  tutorialQueueSelected = true;
  tutorialQueueButton.setAttribute('aria-pressed', 'true');
  deckPicker.selectedIndex = -1;
  importNotice.textContent = '';
  void runAction(switchQueue);
});
importButton.addEventListener('click', () => {
  if (importButton.disabled || choosingDeck) return;
  choosingDeck = true;
  cancelDueCheck();
  importFile.click();
});
importFile.addEventListener('cancel', () => {
  choosingDeck = false;
  checkTimeLimit();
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
    registerDeck(deck);
    if (isSameDeck) {
      if (deck.changed) lastRating = null;
      return refreshQueue({ holdDirty: true });
    }
    tutorialQueueSelected = false;
    tutorialQueueButton.setAttribute('aria-pressed', 'false');
    deckPicker.value = deck.deck_id;
    return switchQueue();
  });
});
reveal.addEventListener('click', () => {
  if (busy || staleDraft || reveal.hidden || !snapshot?.card) return;
  showCardSide(answer, snapshot.card.back, snapshot.card.content_format);
  answerPanel.hidden = false;
  reveal.hidden = true;
  gradeHelp.hidden = false;
  showIntervals(ratings, snapshot.intervals_ms);
  for (const button of ratings) button.hidden = false;
  updateControls();
  focusStudyContent(answer, answerPanel);
});
for (const button of ratings) button.addEventListener('click', () => {
  if (busy || staleDraft || button.hidden || !snapshot?.card || pendingReview !== null) return;
  const requestId = crypto.randomUUID();
  const rating = button.dataset.dueRating;
  pendingReview = {
    path: duePath('/reviews'), requestId, rating,
    body: JSON.stringify({
      deck_id: snapshot.deck_id,
      card_id: snapshot.card.id,
      revision: snapshot.revision,
      request_id: requestId,
      rating,
    }),
  };
  void runAction(submitReview);
});
start.addEventListener('click', () => {
  if (start.disabled || start.hidden || snapshot?.card !== null || snapshot.new_remaining === 0) return;
  if (newInBatch >= Number(pace.value)) newInBatch = 0;
  continueAfterReview = false;
  void runAction(startCard);
});
early.addEventListener('click', () => {
  if (early.disabled || early.hidden || !snapshot?.earlyOffer) return;
  const offer = snapshot.earlyOffer;
  void runAction(async () => {
    try {
      const next = await readSnapshot();
      return showSnapshot(next, { acceptEarly: sameAttempt(offer, next) });
    } catch {
      return offerRefresh('Could not load the missed card. Try refreshing.');
    }
  });
});
retry.addEventListener('click', () => {
  if (!retry.hidden && pendingReview !== null) void runAction(submitReview);
});
refresh.addEventListener('click', () => {
  if (!refresh.hidden && !refresh.disabled && pendingReview === null) void runAction(refreshQueue);
});
function checkTimeLimit() {
  if (!timer.expired || paused || busy || choosingDeck || pendingReview || pausedDraft || staleDraft ||
      element('timer-dialog').open) return;
  if (snapshot?.card) element('time-note').hidden = false;
  else if (snapshot) pauseSession().focus();
}

function pauseSession() {
  paused = true;
  timer.setRunning(false);
  // Pause automatic reads; never resume a write from a previously confirmed grade.
  resetStudyContinuation();
  if (snapshot?.card) {
    pausedDraft = draft.value !== '' ? { path: duePath(), snapshot, text: draft.value } : null;
  }
  clearCard();
  stop.hidden = true;
  void countRevisions();
  resume.hidden = false;
  if (timer.expired) {
    rest.hidden = false;
    element('rest-title').textContent = timer.duration + '-minute session complete';
    element('rest-note').textContent = timer.ratings + (timer.ratings === 1 ? ' rating recorded.' : ' ratings recorded.') +
      ' Take a break or keep studying when you’re ready.';
    repeat.textContent = 'Another ' + timer.duration + ' min';
    repeat.hidden = false;
    resume.textContent = 'Continue untimed';
  }
  updateControls();
  statusNotice.textContent = timer.expired ? queueName() : 'Session stopped. Saved ratings are kept.';
  return resume;
}

function resumeSession(another) {
  if (!paused || busy) return;
  if (another) timer.restart();
  else if (timer.expired) timer.clear();
  else timer.setRunning(document.visibilityState === 'visible');
  paused = false;
  stop.hidden = false;
  repeat.hidden = resume.hidden = true;
  rest.hidden = true;
  resume.textContent = 'Resume session';
  void runAction(() => refreshQueue({ holdDirty: true }));
}

stop.addEventListener('click', () => {
  if (!stop.disabled) pauseSession().focus();
});
repeat.addEventListener('click', () => resumeSession(true));
resume.addEventListener('click', () => resumeSession(false));
element('timer-dialog').addEventListener('close', () => {
  updateControls();
  checkTimeLimit();
});

document.addEventListener('keydown', event => {
  if (event.defaultPrevented || event.repeat || event.isComposing || event.altKey || event.ctrlKey ||
      event.metaKey || event.shiftKey || busy || staleDraft || card.hidden || pendingReview ||
      event.target.closest('input, select, textarea, a, summary, dialog, [contenteditable]')) return;
  if (event.key.toLowerCase() === 'f' && !flag.disabled) {
    event.preventDefault();
    toggleFlag(event.target);
    return;
  }
  if (event.target.closest('button')) return;
  const button = event.key === ' ' ? reveal : ratings.find(item => item.getAttribute('aria-keyshortcuts') === event.key);
  if (button && !button.hidden && !button.disabled) {
    event.preventDefault();
    button.click();
  }
});

document.addEventListener('visibilitychange', () => {
  timer.setRunning(!paused && !revising && document.visibilityState === 'visible');
  if (document.visibilityState === 'visible') refreshOnReturn();
  else cancelDueCheck();
});
window.addEventListener('pagehide', () => {
  timer.setRunning(false);
  cancelDueCheck();
});
window.addEventListener('pageshow', event => {
  timer.setRunning(!paused && !revising && document.visibilityState === 'visible');
  if (event.persisted) refreshOnReturn();
});

const savedView = history.state?.dueView;
const fragment = new URLSearchParams(window.location.hash.slice(1));
const requestedDeck = savedView ? savedView.deck_id : fragment.get('deck');
const installed = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const requestedSource = savedView?.source ?? fragment.get('queue') ?? (installed && !requestedDeck ? 'all' : null);
if (savedView && Array.from(pace.options).some(option => option.value === savedView.pace)) pace.value = savedView.pace;
if (requestedDeck || requestedSource === 'all' || requestedSource === 'tutorial') {
  void runAction(async () => {
    await loadCatalog();
    if (requestedSource === 'tutorial' && !tutorialQueueButton.hidden) {
      tutorialQueueSelected = true;
      tutorialQueueButton.setAttribute('aria-pressed', 'true');
      deckPicker.selectedIndex = -1;
    } else if (requestedSource === 'all') {
      allDueOption.selected = true;
    } else if (catalog.has(requestedDeck)) {
      deckPicker.value = requestedDeck;
    }
    return loadSnapshot({ focus: false });
  });
} else {
  void loadCatalog();
  void runAction(() => loadSnapshot({ focus: false }));
}
