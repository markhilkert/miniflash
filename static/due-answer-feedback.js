const feedbackEnvelopeBytes = 4096; // Keep in step with the Due Today JSON request cap.

// Feedback is advisory. Its lifetime is tied to one rendered card and draft,
// not to the queue's grade/retry machinery.
export function dueAnswerFeedback({ panel, button, status, draft, post }) {
  let context;
  let pending;

  function render() {
    panel.hidden = !context?.visible;
    button.disabled = !context?.ready || !draft.value.trim() || Boolean(pending);
  }

  function clear() {
    pending?.abort();
    pending = null;
    status.textContent = '';
    render();
  }

  function update({ visible, ready, path, snapshot }) {
    const identity = JSON.stringify([path, snapshot?.revision, snapshot?.card?.id, visible]);
    if (identity !== context?.identity) {
      context = { identity, visible, ready, path, snapshot };
      clear();
    } else {
      context.ready = ready;
      render();
    }
  }

  draft.addEventListener('input', clear);
  button.addEventListener('click', async () => {
    if (button.disabled || panel.hidden) return;
    const { path, snapshot } = context;
    const body = JSON.stringify({
      deck_id: snapshot.deck_id, card_id: snapshot.card.id, revision: snapshot.revision, answer: draft.value,
    });
    if (new TextEncoder().encode(body).length > feedbackEnvelopeBytes) {
      status.textContent = 'This answer is too long to send. You can still rate it.';
      return;
    }

    const current = new AbortController();
    const stillCurrent = () => pending === current;
    pending = current;
    render();
    status.textContent = 'Checking your answer…';
    try {
      const response = await post({ path, body, signal: current.signal });
      const result = response.ok ? await response.json() : null;
      if (!stillCurrent()) return;
      if (response.status === 409) {
        status.textContent = 'This card changed. Refresh before requesting feedback.';
      } else if (response.status === 422) {
        status.textContent = 'This card is too long for answer feedback. You can still rate it.';
      } else {
        if (typeof result?.feedback !== 'string') throw new Error();
        status.textContent = result.feedback;
      }
    } catch {
      if (stillCurrent()) status.textContent = 'Could not get feedback. You can still rate your answer.';
    } finally {
      if (stillCurrent()) {
        pending = null;
        render();
      }
    }
  });

  return { update, clear };
}
