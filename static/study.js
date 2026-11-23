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
// Never persist the pending command or replace it when a response is lost.
let pendingReview = null;

function serverRequest(path, options) {
  return fetch(path, { ...options, redirect: 'error', signal: AbortSignal.timeout(10000) });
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
    const response = await serverRequest('/api/srs/next');
    if (response.status === 409) {
      statusNotice.textContent = 'The saved queue does not match the bundled sample. Ask the server owner to choose a separate study data directory.';
      if (restoreFocus) statusNotice.focus();
      return;
    }
    if (!response.ok) throw new Error();
    const next = await response.json();
    if (next.card === null) {
      statusNotice.textContent = 'Sample complete. There are no more cards in this pass.';
      if (restoreFocus) statusNotice.focus();
      return;
    }
    question.textContent = next.card.front;
    current = next;
    cardPanel.hidden = false;
    reveal.hidden = false;
    statusNotice.textContent = 'Next sample card is ready.';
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
    response = await serverRequest('/api/srs/reviews', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: pendingReview,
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

reveal.addEventListener('click', () => {
  if (!current || reveal.hidden) return;
  answer.textContent = current.card.back;
  answerPanel.hidden = false;
  reveal.hidden = true;
  showRatings(true);
  answer.focus();
});

for (const button of ratings) button.addEventListener('click', () => {
  if (!current || button.hidden || pendingReview !== null) return;
  pendingReview = JSON.stringify({
    deck_id: current.deck_id,
    card_id: current.card.id,
    revision: current.revision,
    request_id: crypto.randomUUID(),
    rating: button.dataset.studyRating,
  });
  void submitReview();
});

retry.addEventListener('click', () => {
  if (!retry.hidden) void submitReview();
});
refresh.addEventListener('click', () => {
  if (!refresh.hidden) void loadCard({ restoreFocus: true });
});
void loadCard();
