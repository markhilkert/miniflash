import { cardEditor, names, renderSide, revisionNote, searchText } from './due-dialogs.js';

const element = name => document.getElementById('due-revisions-' + name);
const base = '/api/srs/due/revisions';
const batch = 40;

function reason(item) {
  const reasons = [];
  if (item.archived) reasons.push('Archived');
  if (item.flagged) reasons.push('Flagged');
  if (item.repeated) reasons.push(item.misses + ' misses in 30 days');
  if (item.has_note) reasons.push('Note');
  return reasons.join(' · ');
}

function label(tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

function reference({ deck_id, card_id, revision }) {
  return { deck_id, card_id, revision };
}

function questionLabel(item) {
  const fragment = renderSide(item.question, item.content_format);
  for (const node of fragment.querySelectorAll('p, li, pre, br, h1, h2, h3, h4, h5, h6')) node.after(' ');
  return fragment.textContent.trim().replace(/\s+/g, ' ') || 'Open card to view question';
}

function showHistory(history) {
  const recent = element('recent');
  recent.hidden = !history.length;
  recent.open = false;
  element('history').replaceChildren(...history.map(({ reviewed_ms, rating }) => {
    const item = document.createElement('li');
    const time = new Date(reviewed_ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
    item.append(label('span', time), label('strong', names[rating]));
    return item;
  }));
}

export function reviseCards({ source, title, request, post, decks, onDeckChange, onCopy }) {
  const dialog = document.getElementById('due-revisions');
  const scope = element('scope');
  const list = element('list');
  const search = element('search');
  const back = element('back');
  const close = element('close');
  const status = element('message');
  const browser = element('browser');
  const detail = element('detail');
  const more = element('more');
  const reload = element('reload');
  const controller = new AbortController();
  const { signal } = controller;
  let archived = false;
  let selected;
  let selectedButton;
  let card;
  let cards = [];
  let limit = batch;
  let writing = false;
  const path = (suffix = '') => base + suffix + '?' + scope.value;

  function busy(value, write = false) {
    writing = value && write;
    close.disabled = writing;
    browser.inert = detail.inert = back.disabled = value;
    dialog.setAttribute('aria-busy', String(value));
  }

  function message(text = '', error = false) {
    status.textContent = text;
    status.classList.toggle('error', error);
  }

  function showList() {
    element('title').textContent = 'Revise cards';
    back.hidden = detail.hidden = true;
    browser.hidden = false;
    element('question').replaceChildren();
    element('answer').replaceChildren();
    element('note-text').textContent = '';
    element('history').replaceChildren();
    dialog.scrollTop = 0;
    card = undefined;
  }

  function render() {
    const words = searchText(search.value).split(/\s+/).filter(Boolean);
    const matches = cards.filter(item => words.every(word => item.search.includes(word)));
    element('empty').textContent = matches.length ? '' : words.length ? 'No matching cards.' :
      archived ? 'No archived cards.' : 'No cards to revise. Use the flag on a question to save it here.';
    list.replaceChildren(...matches.slice(0, limit).map(item => {
      const row = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      const meta = label('span', item.deck);
      const why = label('small', reason(item));
      why.classList.toggle('flagged', item.flagged);
      item.label ??= questionLabel(item);
      button.append(meta, label('strong', item.label), why);
      button.onclick = () => {
        selectedButton = button;
        void openCard(item);
      };
      row.append(button);
      return row;
    }));
    more.hidden = matches.length <= limit;
  }

  async function load(notice = '', error = false) {
    showList();
    busy(true);
    list.replaceChildren();
    selected = undefined;
    reload.hidden = more.hidden = true;
    element('active').setAttribute('aria-pressed', String(!archived));
    element('archived').setAttribute('aria-pressed', String(archived));
    element('help').textContent = archived
      ? 'Restore a card to resume its original schedule.'
      : 'Flags appear first, followed by cards you missed at least 24 hours apart in the last 30 days.';
    element('empty').textContent = 'Loading cards…';
    message(notice, error);
    try {
      const response = await request(path(archived ? '/archived' : ''), { signal });
      if (!response.ok) throw new Error();
      const data = await response.json();
      if (signal.aborted) return;
      cards = data.cards;
      for (const item of cards) item.search = searchText(item.deck + ' ' + item.question);
      search.disabled = !cards.length && !search.value;
      render();
    } catch {
      if (signal.aborted) return;
      cards = [];
      search.disabled = true;
      element('empty').textContent = 'Could not load this list.';
      reload.hidden = false;
    } finally {
      if (!signal.aborted) busy(false);
    }
  }

  function confirmArchive(confirm) {
    element('actions').hidden = confirm;
    element('confirmation').hidden = !confirm;
    const hint = element('hint');
    if (confirm) {
      hint.textContent = 'Remove this card from Due Today and Server study? You can restore its history and schedule from Archived.';
    } else if (archived) {
      hint.textContent = 'The original will resume its old schedule. Any replacement will stay active.';
    } else {
      hint.textContent = (selected.read_only ? 'This deck is read-only. You can edit a personal copy. ' : '') +
        'Choose “Keep as is” to clear the flag and dismiss this suggestion until another miss.';
    }
  }

  async function openCard(item) {
    busy(true);
    message('Opening card…');
    try {
      const response = await post({ path: path('/card'), body: JSON.stringify(reference(item)), signal });
      if (signal.aborted) return;
      if (response.status === 409) return load('The card changed. The list has been refreshed.', true);
      if (!response.ok) throw new Error();
      const data = await response.json();
      if (signal.aborted) return;
      selected = item;
      card = data;
      element('deck').textContent = item.deck;
      element('reason').textContent = reason(item);
      element('note').hidden = archived && !data.note;
      element('note-text').textContent = data.note ?? '';
      element('edit-note').textContent = data.note ? 'Edit note' : 'Add note';
      element('question').replaceChildren(renderSide(data.front, data.content_format));
      element('answer').replaceChildren(renderSide(data.back, data.content_format));
      showHistory(data.history);
      element('title').textContent = archived ? 'Archived card' : 'Revise card';
      element('rewrite').textContent = item.read_only ? 'Make a copy' : 'Rewrite card';
      element('rewrite').hidden = element('keep').hidden = archived;
      element('archive').hidden = archived || item.read_only;
      element('restore').hidden = !archived;
      confirmArchive(false);
      browser.hidden = true;
      detail.hidden = back.hidden = false;
      message();
      busy(false);
      dialog.scrollTop = 0;
      back.focus();
    } catch {
      if (signal.aborted) return;
      message('Could not open this card. Select it again to retry.', true);
      busy(false);
    }
  }

  async function change(action) {
    busy(true, true);
    message('Saving…');
    try {
      const response = await post({ path: path(), body: JSON.stringify({ ...reference(selected), action }) });
      if (response.status === 409) return load('The card changed. The list has been refreshed.', true);
      if (!response.ok) throw new Error();
      if (action !== 'keep') onDeckChange(selected.deck_id);
      const notice = { archive: 'Card archived.', restore: 'Card restored.', keep: 'Card kept. Its schedule is unchanged.' };
      await load(notice[action]);
      close.focus();
    } catch {
      message('Could not confirm the change. Try the same action again to check.', true);
      busy(false);
      dialog.scrollTop = 0;
    }
  }

  async function rewrite() {
    const copy = selected.read_only;
    const replacement = copy ? null : { path: path('/replace'), ref: reference(selected) };
    const result = await cardEditor({ post, original: card, decks: copy ? decks : [], replacement });
    if (!result) return;
    if (result.saved && copy) {
      onCopy(result.saved);
      message('Copy saved in ' + result.saved.deck + '. The original is unchanged.');
      dialog.scrollTop = 0;
      return;
    }
    if (!copy && !result.conflict) onDeckChange(selected.deck_id);
    const notice = result.saved ? 'Original archived. Your new card is ready in ' + selected.deck + '.' :
      result.conflict ? 'The card changed. The list has been refreshed.' : 'Save unconfirmed. Check the deck before making another copy.';
    await load(notice, !result.saved);
    close.focus();
  }

  function switchList(value) {
    archived = value;
    limit = batch;
    search.value = '';
    void load();
  }

  scope.replaceChildren(new Option(title, new URLSearchParams(source).toString()));
  if (source.source !== 'all') scope.add(new Option('All saved decks', 'source=all'));
  if (source.source !== 'bundled') scope.add(new Option('Bundled Ruby sample', 'source=bundled'));
  scope.addEventListener('change', () => switchList(archived), { signal });
  search.addEventListener('input', () => {
    limit = batch;
    render();
    list.scrollTop = 0;
  }, { signal });

  function click(name, handler) {
    element(name).addEventListener('click', handler, { signal });
  }

  click('close', () => dialog.close());
  click('active', () => switchList(false));
  click('archived', () => switchList(true));
  click('reload', () => load());
  click('more', () => {
    const first = limit;
    limit += batch;
    render();
    list.children[first]?.querySelector('button').focus();
  });
  click('back', () => {
    message();
    showList();
    selectedButton.focus();
  });
  click('keep', () => change('keep'));
  click('edit-note', async () => {
    const result = await revisionNote(post, path(), reference(selected), card.note);
    if (!result) return;
    if (!result.saved) {
      await load(result.conflict ? 'The card changed. The list has been refreshed.' : 'Save unconfirmed. Reopen the card to check.', true);
      return;
    }
    selected.revision = result.saved.edit_revision;
    selected.has_note = !!result.saved.revision_note;
    selectedButton.querySelector('small').textContent = reason(selected);
    await openCard(selected);
  });
  click('rewrite', rewrite);
  click('restore', () => change('restore'));
  click('archive', () => {
    confirmArchive(true);
    element('cancel').focus();
  });
  click('cancel', () => {
    confirmArchive(false);
    element('archive').focus();
  });
  click('confirm', () => change('archive'));
  dialog.addEventListener('cancel', event => {
    if (writing) event.preventDefault();
  }, { signal });
  return new Promise(resolve => {
    dialog.addEventListener('close', () => {
      controller.abort();
      showList();
      list.replaceChildren();
      scope.replaceChildren();
      search.value = '';
      element('deck').textContent = '';
      message();
      resolve();
    }, { once: true });
    dialog.showModal();
    switchList(false);
  });
}
