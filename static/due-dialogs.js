import { intervalLabel } from './due-pacing.js';

const element = name => document.getElementById('due-' + name);
export const names = { wrong: 'Wrong', hard: 'Hard', medium: 'Medium', easy: 'Easy' };
export const searchText = value => value.toLocaleLowerCase().normalize('NFD').replace(/\p{Mark}/gu, '');

export function browseDecks(request, path) {
  const dialog = element('library');
  const list = element('library-list');
  const message = element('library-message');
  const filter = element('filter');
  const controller = new AbortController();
  const { signal } = controller;
  const priority = deck => deck.due_now ? 0 : deck.new_remaining ? 1 : 2;
  let selected;
  let decks = [];

  function render() {
    const query = searchText(filter.value.trim());
    const matches = decks.filter(deck => searchText(deck.deck).includes(query));
    message.textContent = matches.length ? '' : query ? 'No matching decks.' : 'No saved decks yet.';
    element('library-limit').hidden = !matches.some(deck => deck.tutorial);
    list.replaceChildren(...matches.map(deck => {
      const item = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      const title = document.createElement('strong');
      title.textContent = deck.deck;
      const detail = document.createElement('span');
      const available = deck.daily_limit_reached ? 'Daily limit reached' : deck.new_remaining + ' new';
      detail.textContent = (deck.tutorial ? 'Tutorial · ' : '') + deck.due_now + ' ready · ' + available;
      if (!deck.due_now && deck.next_due_at) {
        detail.textContent += ' · Next ' + new Date(deck.next_due_at).toLocaleString(undefined, {
          year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
        });
      }
      button.append(title, detail);
      button.onclick = () => {
        selected = deck;
        dialog.close();
      };
      item.append(button);
      return item;
    }));
    list.scrollTop = 0;
  }

  async function load() {
    try {
      const response = await request(path, { signal });
      if (!response.ok) throw new Error();
      const result = await response.json();
      if (signal.aborted) return;
      decks = result.decks.sort((a, b) => priority(a) - priority(b) || a.deck.localeCompare(b.deck));
      filter.disabled = false;
      render();
    } catch {
      if (!signal.aborted) message.textContent = 'Could not load saved decks. Close and reopen to try again.';
    }
  }

  return new Promise(resolve => {
    filter.value = '';
    filter.disabled = true;
    filter.oninput = render;
    element('library-limit').hidden = true;
    message.textContent = 'Checking saved decks…';
    dialog.querySelector('button').onclick = () => dialog.close();
    dialog.onclose = () => {
      controller.abort();
      filter.value = '';
      list.replaceChildren();
      filter.oninput = dialog.onclose = null;
      resolve(selected);
    };
    dialog.showModal();
    void load();
  });
}

// A lost response can mean a successful write. Keep the same body and IDs for every retry.
function saveDialog({ dialog, makeRequest, post, conflict, retryLabel }) {
  const form = dialog.querySelector('form');
  const fields = form.querySelector('fieldset');
  const cancel = form.querySelector('[type="button"]');
  const save = form.querySelector('[type="submit"]');
  const status = form.querySelector('[role="status"]');
  const label = save.textContent;
  let pending;
  let result;
  function report(message) {
    status.textContent = message;
    status.scrollIntoView({ block: 'nearest' });
  }
  status.textContent = '';
  fields.disabled = save.disabled = false;
  cancel.onclick = () => dialog.close();
  dialog.oncancel = event => {
    if (cancel.disabled) event.preventDefault();
  };
  form.onsubmit = async event => {
    event.preventDefault();
    if (save.disabled) return;
    if (!pending) {
      const request = makeRequest();
      if (request.error) {
        report(request.error);
        return;
      }
      pending = { path: request.path, body: JSON.stringify(request.body) };
    }
    fields.disabled = save.disabled = cancel.disabled = true;
    status.textContent = 'Saving…';
    try {
      const response = await post(pending);
      if (response.ok) {
        result = { saved: await response.json() };
        dialog.close();
        return;
      }
      if (response.status === 409) {
        result = { conflict: true };
        report(conflict);
        cancel.textContent = 'Close';
        // Keep a conflicting rewrite selectable so it can be copied before closing.
        if (fields.querySelector('textarea')) {
          fields.disabled = false;
          for (const field of fields.querySelectorAll('textarea')) field.readOnly = true;
        }
        return;
      }
      if (response.status >= 400 && response.status < 500 && ![408, 425, 429].includes(response.status)) {
        report(response.status === 413 ? 'This card is too large to save.' : 'The server declined this change.');
        pending = null;
        fields.disabled = save.disabled = false;
        save.textContent = label;
        return;
      }
    } catch {
      // A retry uses the server's existing deduplication rules.
    } finally {
      cancel.disabled = false;
    }
    report('Could not confirm the save. Retry to check without saving twice.');
    save.disabled = false;
    save.textContent = retryLabel;
  };
  return new Promise(resolve => {
    dialog.onclose = () => {
      form.onsubmit = cancel.onclick = dialog.oncancel = dialog.onclose = null;
      form.reset();
      save.textContent = label;
      cancel.textContent = 'Cancel';
      resolve(result ?? (pending ? { uncertain: true } : null));
    };
    dialog.showModal();
  });
}

export function renderSide(content, format = 'markdown') {
  return CardRenderer.renderText(content, format, { explicitCode: true });
}

export function revisionNote(post, path, ref, note) {
  const field = element('note-text');
  field.readOnly = false;
  field.value = note ?? '';
  const result = saveDialog({
    dialog: element('note-dialog'), post, retryLabel: 'Retry save',
    conflict: 'The card changed. Copy your note before closing, then reopen the card.',
    makeRequest: () => ({ path, body: { ...ref, action: 'note', note: field.value.trim() } }),
  });
  field.focus();
  return result;
}

export async function cardEditor({ decks = [], currentDeck, post, original, replacement }) {
  const dialog = element('editor');
  const format = original?.content_format ?? 'markdown';
  const kind = format === 'html' ? 'HTML' : 'Markdown';
  const reminder = element('editor-reminder');
  reminder.hidden = !original?.note;
  reminder.textContent = original?.note ?? '';
  element('editor-title').textContent = replacement ? 'Rewrite card' : original ? 'Make a copy' : 'Add card';
  element('editor-note').textContent = replacement
    ? 'Edit the ' + kind + ' below. The original keeps its history in Archived. The new card starts with a fresh schedule.'
    : original ? 'Save an editable ' + kind + ' copy to a personal deck. The original stays in place.'
      : 'Save a Markdown card on this server.';
  dialog.querySelector('[type="submit"]').textContent = replacement ? 'Archive and replace' : original ? 'Save copy' : 'Save card';
  const target = element('target');
  const name = element('name');
  const front = element('front');
  const back = element('back');
  const preview = element('preview');
  const frontPreview = element('preview-front');
  const backPreview = element('preview-back');
  front.readOnly = back.readOnly = false;
  front.value = original?.front ?? '';
  back.value = original?.back ?? '';
  const initialFront = front.value;
  const initialBack = back.value;
  const editable = decks.filter(deck => !deck.tutorial);
  target.replaceChildren(new Option('Create a new deck', ''), ...editable.map(deck => new Option(deck.deck, deck.deck_id)));
  element('target-field').hidden = !editable.length;
  if (editable.some(deck => deck.deck_id === currentDeck)) target.value = currentDeck;
  target.onchange = () => {
    element('name-field').hidden = name.disabled = Boolean(replacement || target.value);
  };
  target.onchange();
  function refreshPreview() {
    if (!preview.open) return;
    frontPreview.replaceChildren(renderSide(front.value, format));
    backPreview.replaceChildren(renderSide(back.value, format));
  }
  front.oninput = back.oninput = refreshPreview;
  preview.ontoggle = () => {
    refreshPreview();
    if (preview.open) preview.scrollIntoView({ block: 'nearest' });
  };
  const result = saveDialog({
    dialog, post, retryLabel: 'Retry save',
    conflict: replacement ? 'This card or deck changed. Copy your text before closing, then reopen the card.'
      : 'This deck could not accept the card. Copy your text before closing.',
    makeRequest() {
      if (!name.disabled && !name.value.trim()) return { error: 'Enter a name for the new deck.' };
      for (const [side, label] of [[front, 'question'], [back, 'answer']]) {
        const fragment = renderSide(side.value, format);
        if (!fragment.textContent.trim() && !fragment.querySelector('img, audio')) {
          return { error: 'Enter a visible ' + label + '.' };
        }
      }
      if (replacement) {
        if (front.value === initialFront && back.value === initialBack) return { error: 'Change the question or answer first.' };
        // Textareas normalize line endings. Keep the untouched side byte-for-byte.
        return { path: replacement.path, body: {
          ...replacement.ref, action: 'replace',
          front: front.value === initialFront ? original.front : front.value,
          back: back.value === initialBack ? original.back : back.value,
        } };
      }
      const card = { id: crypto.randomUUID(), front: front.value, back: back.value, content_format: format };
      const deck = target.value ? { deck_id: target.value } : { deck_id: crypto.randomUUID(), deck: name.value.trim() };
      return { path: '/api/srs/decks', body: { ...deck, cards: [card] } };
    },
  });
  (name.disabled ? front : name).focus();
  try {
    return await result;
  } finally {
    preview.ontoggle = front.oninput = back.oninput = target.onchange = null;
    preview.open = false;
    target.replaceChildren();
    reminder.textContent = '';
    frontPreview.replaceChildren();
    backPreview.replaceChildren();
  }
}

export async function changeRating(previous, post) {
  const question = element('previous-question');
  const select = element('replacement');
  const { card, intervals, receipt, path, rating } = previous;
  element('original').textContent = 'You rated this card ' + names[rating] + '.';
  question.replaceChildren(renderSide(card.front, card.content_format));
  const choices = Object.keys(names).filter(key => key !== rating).map(key => {
    const timing = intervals?.[key] ? ' · ' + intervalLabel(intervals[key]) : '';
    return new Option(names[key] + timing, key);
  });
  select.replaceChildren(new Option('Choose a rating', ''), ...choices);
  try {
    return await saveDialog({
      dialog: element('correction'), post, retryLabel: 'Retry change',
      conflict: 'This rating can no longer be changed. Close to update your queue.',
      makeRequest: () => ({ path, body: { ...receipt, rating: select.value } }),
    });
  } finally {
    question.replaceChildren();
  }
}
