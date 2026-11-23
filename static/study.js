const deckPicker = document.getElementById('study-deck');
const importButton = document.getElementById('study-import');
const importFile = document.getElementById('study-import-file');
const importNotice = document.getElementById('study-import-status');
const studyActions = document.querySelector('.server-study-actions');
const statusNotice = document.getElementById('study-status');
const cardPanel = document.getElementById('study-card');
const question = document.getElementById('study-question');
const answerPanel = document.getElementById('study-answer-panel');
const answer = document.getElementById('study-answer');
const reveal = document.getElementById('study-reveal');
const retry = document.getElementById('study-retry');
const refresh = document.getElementById('study-refresh');
const ratings = [...document.querySelectorAll('[data-study-rating]')];

let current = null;
let busy = false;
let catalogLoading = true;
// Never persist the pending command or replace it when a response is lost.
let pendingReview = null;

function serverRequest(path, options) {
  return fetch(path, { ...options, redirect: 'error', signal: AbortSignal.timeout(10000) });
}

// Serialize deck changes and card operations. An unacknowledged review must
// be retried in its original deck using its original request body.
function updateDeckControls() {
  deckPicker.disabled = importButton.disabled = busy || catalogLoading || pendingReview !== null;
}

async function runStudyAction(action) {
  if (busy) return;
  busy = true;
  updateDeckControls();
  try {
    await action();
  } finally {
    busy = false;
    updateDeckControls();
  }
}

function addDeckOption({ deck_id, deck }) {
  const existing = Array.from(deckPicker.options).find(option => option.value === deck_id);
  if (existing) existing.textContent = deck;
  else deckPicker.add(new Option(deck, deck_id));
}

async function loadCatalog() {
  const response = await serverRequest('/api/srs/decks');
  if (!response.ok) throw new Error();
  const { decks } = await response.json();
  for (const deck of decks) addDeckOption(deck);
}

function showRatings(visible) {
  for (const button of ratings) button.hidden = !visible;
}

function offerRefresh(message, restoreFocus = true) {
  statusNotice.textContent = message;
  refresh.hidden = false;
  if (restoreFocus) refresh.focus();
}

async function loadCard({ restoreFocus = false } = {}) {
  const deckId = deckPicker.value;
  current = null;
  cardPanel.hidden = true;
  answerPanel.hidden = true;
  answer.textContent = '';
  question.textContent = '';
  reveal.hidden = true;
  refresh.hidden = true;
  showRatings(false);
  statusNotice.textContent = 'Loading server card…';
  try {
    const path = deckId
      ? '/api/srs/custom/next?' + new URLSearchParams({ deck_id: deckId })
      : '/api/srs/next';
    const response = await serverRequest(path);
    if (!deckId && response.status === 409) {
      statusNotice.textContent = 'The saved queue does not match the bundled sample. Ask the server owner to choose a separate study data directory.';
      if (restoreFocus) statusNotice.focus();
      return;
    }
    if (!response.ok) throw new Error();
    const next = await response.json();
    if (next.card === null) {
      statusNotice.textContent = deckId
        ? 'Deck complete. There are no more cards in this pass.'
        : 'Sample complete. There are no more cards in this pass.';
      if (restoreFocus) statusNotice.focus();
      return;
    }
    question.textContent = next.card.front;
    current = next;
    cardPanel.hidden = false;
    reveal.hidden = false;
    statusNotice.textContent = deckId ? 'Next deck card is ready.' : 'Next sample card is ready.';
    if (restoreFocus) reveal.focus();
  } catch {
    offerRefresh('The server card is unavailable. Try refreshing the server card.', restoreFocus);
  }
}

async function submitReview() {
  if (pendingReview === null) return;
  retry.hidden = true;
  showRatings(false);
  statusNotice.textContent = 'Saving rating…';
  let response;
  try {
    response = await serverRequest(pendingReview.path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: pendingReview.body,
    });
  } catch {
    // No acknowledgement: this exact command is safe to resend explicitly.
  }

  if (response?.ok) {
    pendingReview = null;
    await loadCard({ restoreFocus: true });
  } else if (response?.status === 409) {
    pendingReview = null;
    offerRefresh('The card or queue may have changed. The server declined this attempt. Refresh to check the current card.');
  } else if (response?.status >= 400 && response.status < 500 &&
      ![408, 425, 429].includes(response.status)) {
    pendingReview = null;
    offerRefresh('The server declined this attempt. Refresh the server card or return to Cram.');
  } else {
    statusNotice.textContent = 'Could not confirm the rating. Retry to send the same rating.';
    retry.hidden = false;
    retry.focus();
  }
}

async function uploadDeck(file) {
  studyActions.inert = true;
  importNotice.textContent = 'Importing server deck…';
  try {
    const response = await serverRequest('/api/srs/decks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: file,
    });
    if (!response.ok) {
      if (response.status === 409) {
        importNotice.textContent = 'The server declined this update because it conflicts with the saved deck.';
      } else if (response.status === 413) {
        importNotice.textContent = 'This JSON file is too large for the server.';
      } else if (response.status === 400 || response.status === 422) {
        importNotice.textContent = 'Check that this is a valid deck JSON file with stable deck and card IDs.';
      } else {
        importNotice.textContent = 'Could not confirm the import. You can select the same JSON file to try again.';
      }
      return;
    }
    const imported = await response.json();
    addDeckOption(imported);
    deckPicker.value = imported.deck_id;
    importNotice.textContent = imported.changed ? 'Server deck saved.' : 'Server deck already up to date.';
    await Promise.all([
      loadCard(),
      loadCatalog().catch(() => {
        importNotice.textContent += ' Could not refresh the full deck list. Reload the page to try again.';
      }),
    ]);
  } catch {
    importNotice.textContent = 'Could not confirm the import. You can select the same JSON file to try again.';
  } finally {
    studyActions.inert = false;
  }
}

deckPicker.addEventListener('change', () => {
  if (!deckPicker.disabled) void runStudyAction(() => loadCard({ restoreFocus: true }));
});
importButton.addEventListener('click', () => importFile.click());
importFile.addEventListener('change', () => {
  const file = importFile.files[0];
  importFile.value = '';
  if (file && !importButton.disabled) void runStudyAction(() => uploadDeck(file));
});

reveal.addEventListener('click', () => {
  if (busy || !current || reveal.hidden) return;
  answer.textContent = current.card.back;
  answerPanel.hidden = false;
  reveal.hidden = true;
  showRatings(true);
  answer.focus();
});

for (const button of ratings) button.addEventListener('click', () => {
  if (busy || !current || button.hidden || pendingReview !== null) return;
  pendingReview = {
    path: deckPicker.value ? '/api/srs/custom/reviews' : '/api/srs/reviews',
    body: JSON.stringify({
      deck_id: current.deck_id,
      card_id: current.card.id,
      revision: current.revision,
      request_id: crypto.randomUUID(),
      rating: button.dataset.studyRating,
    }),
  };
  void runStudyAction(submitReview);
});

retry.addEventListener('click', () => {
  if (!retry.hidden) void runStudyAction(submitReview);
});
refresh.addEventListener('click', () => {
  if (!refresh.hidden) void runStudyAction(() => loadCard({ restoreFocus: true }));
});
void runStudyAction(loadCard);
void loadCatalog().catch(() => {
  importNotice.textContent = 'Could not load imported decks. Reload the page to try again.';
}).finally(() => {
  catalogLoading = false;
  updateDeckControls();
});
