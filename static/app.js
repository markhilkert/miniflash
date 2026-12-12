const $ = id => document.getElementById(id);
const MAX_DECK_BYTES = 20 * 1024 * 1024, MAX_BACKUP_BYTES = 256 * 1024 * 1024;
let state = {decks: [], active: null, progress: {}, settings: {shuffle: true, missed: false, topic: '', tag: '', subdeck: ''}}, queue = [], setAside = [], retries = [], position = 0, round = 1, revealed = false, undo = null, editing = null;
try { const saved = JSON.parse(localStorage.getItem('flash-me-v1')); if (saved && validState(saved)) state = {...saved, settings:{tag:'',subdeck:'',...saved.settings}}; else if (saved) throw Error('Invalid saved state'); } catch { $('message').textContent = 'Saved data could not be read. Import a backup to recover it.'; }
function save() { state.session = state.active ? {active: state.active, queue, position, round, setAside, retries} : null; try { localStorage.setItem('flash-me-v1', JSON.stringify(state)); $('storage-warning').hidden = true; } catch { $('storage-warning').hidden = false; $('storage-warning').textContent = 'Browser storage is full or unavailable. Changes are in memory only. Export a backup before closing.'; } }
const lunaPreferenceKey = 'flash-me-check-with-luna';
let checkWithLuna = false;
try { checkWithLuna = localStorage.getItem(lunaPreferenceKey) === 'true'; } catch { /* Storage is optional. */ }
$('check-with-luna').checked = checkWithLuna;
function message(text) { $('message').textContent = text; }
function deck() { return state.decks.find(d => d.key === state.active); }
function progress() { return Object.prototype.hasOwnProperty.call(state.progress, state.active) ? state.progress[state.active] : {}; }
const {escapeHTML, renderText} = CardRenderer;
function cardCounts(deck) {
  const archived = deck.cards.filter(card => card.archived).length;
  return `${deck.cards.length - archived} active · ${archived} archived`;
}
function library() {
  $('decks').replaceChildren();
  state.decks.forEach(d => { const button = document.createElement('button'); button.className = 'deck-item' + (d.key === state.active ? ' selected' : ''); button.innerHTML = `<span class="deck-icon">▤</span><span><strong>${escapeHTML(d.deck)}</strong><small>${cardCounts(d)}</small></span><span>→</span>`; button.onclick = () => { if (state.active === d.key) return; state.active = d.key; resetFilters(); state.session = null; initialize(); save(); }; $('decks').append(button); });
}
function initialize(retained = [], keepPresentation = false, keepFilters = !!state.session) {
  undo = null; library(); const d = deck(); $('shuffle').checked = state.settings.shuffle; $('missed').checked = state.settings.missed;
  const choices = {topic: new Set(), tag: new Set(), subdeck: new Set()};
  for (const card of d?.cards || []) {
    if (card.topic) choices.topic.add(card.topic);
    for (const tag of Session.cardTags(card)) choices.tag.add(tag);
    const path = card.source_deck || '';
    if (path) { const parts = path.split('::'); for (let i=1;i<=parts.length;i++) choices.subdeck.add(parts.slice(0,i).join('::')); }
  }
  for (const key of ['topic','tag','subdeck']) {
    $(key).replaceChildren(new Option(`All ${key === 'subdeck' ? 'subdecks' : key === 'tag' ? 'tags' : 'topics'}`, ''));
    [...choices[key]].sort().forEach(value => $(key).add(new Option(value,value)));
    if (keepFilters && state.settings[key] && !choices[key].has(state.settings[key])) {
      choices[key].add(state.settings[key]); $(key).add(new Option(state.settings[key], state.settings[key]));
    }
    if (!choices[key].has(state.settings[key])) state.settings[key] = '';
    $(key).value = state.settings[key];
  }
  Handoff.cleanArchivedSession(state);
  const saved = state.session;
  setAside = saved?.setAside || retained;
  retries = saved?.retries || [];
  if (saved) {
    ({queue, position, round} = saved);
    render(keepPresentation);
  } else {
    round = 1;
    newRound();
  }
}
function newRound() {
  position = 0;
  retries = [];
  const excluded = new Set(setAside);
  const cards = Session.filteredCards(deck()?.cards || [], state.settings).filter(card => !excluded.has(card.id));
  queue = Session.makeQueue(cards, progress(), state.settings.missed, state.settings.shuffle);
  render();
}
const draft = $('draft'), draftHighlight = $('draft-highlight');
let currentCheck = null;
function invalidateCheck() {
  currentCheck?.controller.abort();
  currentCheck = null;
  $('advisory').textContent = '';
}
async function checkAnswer(card) {
  const controller = new AbortController();
  const check = {controller, draft: draft.value};
  currentCheck = check;
  const deadline = setTimeout(() => controller.abort(), 40000);
  $('advisory').textContent = 'Checking with Luna…';
  try {
    const fields = {question: card.front, reference: card.back, draft: draft.value};
    if (Object.values(fields).some(value => new Blob([value]).size > 4096)) {
      throw Error('Luna checks allow up to 4096 UTF-8 bytes each for the question, reference, and draft.');
    }
    const response = await fetch('/api/check-answer', {
      method: 'POST', mode: 'same-origin', redirect: 'error', signal: controller.signal, headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(fields)
    });
    if (response.status === 404) {
      throw Error('HTTP 404: Grading route /api/check-answer not found on this server. Restart python3 server.py from the updated MiniFlash checkout and confirm the browser address and port match the server.');
    }
    const result = await response.json().catch(() => { throw Error('Luna returned invalid JSON.'); });
    if (check !== currentCheck) return;
    if (!response.ok) throw Error(typeof result?.error === 'string' ? result.error : 'The check failed.');
    const {verdict, explanation, recommendation} = result ?? {};
    if (!['correct','partial','incorrect','uncertain'].includes(verdict)) throw Error('Luna returned an invalid advisory.');
    if (typeof explanation !== 'string' || [...explanation].length > 300 ||
        !/[\p{L}\p{N}]/u.test(explanation) || /(?! )[\p{C}\p{Z}]/u.test(explanation)) {
      throw Error('Luna returned an invalid explanation.');
    }
    const rating = typeof recommendation === 'string' ? recommendation.trim().toLowerCase() : null;
    const suggestion = Session.ratings.includes(rating) ? `Suggested: ${ratingLabel(rating)}` : 'Suggested rating unavailable';
    $('advisory').textContent = `Luna · ${verdict} · ${suggestion} — ${explanation}`;
  } catch (error) {
    if (check === currentCheck) $('advisory').textContent = controller.signal.aborted
      ? 'Luna check timed out waiting for the server.' : error.message;
  } finally {
    clearTimeout(deadline);
  }
}
function syncDraftScroll() {
  draftHighlight.scrollTop = draft.scrollTop;
  draftHighlight.scrollLeft = draft.scrollLeft;
}
draft.onscroll = syncDraftScroll;
draft.oninput = () => {
  if (currentCheck && currentCheck.draft !== draft.value) invalidateCheck();
  // A trailing newline needs a final line box to keep both scroll ranges aligned.
  draftHighlight.innerHTML = CardRenderer.highlighted(draft.value) + '\n';
  syncDraftScroll();
};
function render(keepPresentation = false) {
  if (!keepPresentation) {
    draft.value = '';
    invalidateCheck();
    draftHighlight.innerHTML = '';
    revealed = false;
  }
  $('draft-editor').hidden = !queue.length;
  const d = deck(); $('answer').hidden = !revealed; Session.ratings.forEach(id => $(id).hidden = !revealed); $('reveal').hidden = revealed; $('reveal').disabled = !queue.length;
  $('restart').textContent = setAside.length ? `New session · bring back Easy (${setAside.length})` : 'New session';
  $('deck-title').textContent = d?.deck || 'Your next breakthrough starts here.';
  $('restart').disabled = $('delete').disabled = !d; $('undo').disabled = !undo; $('edit').disabled = !queue.length;
  if (!d) { $('stats').replaceChildren(); $('progress').firstElementChild.style.width = '0%'; $('card-label').textContent = 'READY WHEN YOU ARE'; $('front').replaceChildren(renderText('### A little practice. A lot of possibility.\nImport a deck or try the Ruby example to begin.')); $('back').replaceChildren(); $('metadata').textContent = ''; return; }
  const p = progress(), seen = Object.values(p).reduce((n, c) => n + c.seen, 0), got = Object.values(p).reduce((n, c) => n + c.got, 0);
  $('stats').innerHTML = `<span><strong>${d.cards.length}</strong> cards</span><span><strong>${seen}</strong> repetitions</span><span><strong>${seen ? Math.round(got / seen * 100) : 0}%</strong> recalled</span><span class="round">Round ${escapeHTML(round)}</span>`;
  $('progress').firstElementChild.style.width = (queue.length ? position / queue.length * 100 : 0) + '%';
  const card = d.cards.find(c => c.id === queue[position]);
  $('card-label').textContent = card ? `CARD ${position + 1} OF ${queue.length} · THINK IT THROUGH` : 'A CLEAN SLATE';
  $('front').replaceChildren(card ? renderText(card.front, card.content_format) : renderText(d.cards.every(c => c.archived) ? '### All cards archived.\nImport an update with archived set to false to restore cards.' : setAside.length ? '### View complete.\nStart a new session to bring back Easy cards, or change your filters.' : '### All clear.\nNo cards match this view. Turn off missed focus or choose another topic to keep practicing.'));
  $('back').replaceChildren(card ? renderText(card.back, card.content_format) : document.createTextNode(''));
  $('metadata').textContent = card ? [card.topic, card.source_deck, card.source && `Source: ${card.source}`, Session.cardTags(card).join(' ')].filter(Boolean).join(' · ') : '';
  if (!revealed) $('hint').textContent = 'Take your time. Say it out loud. Then check yourself.';
}
function reveal() {
  revealed = true;
  $('answer').hidden = false;
  $('reveal').hidden = true;
  Session.ratings.forEach(id => $(id).hidden = false);
  $('hint').textContent = state.settings.missed
    ? 'Wrong retries after up to 3 cards. Hard, Medium, and Easy clear this miss.'
    : 'Wrong retries after 3 cards, Hard after 6 when possible. Medium returns next round. Easy waits for a new session.';
}
function showAnswer() {
  if (!queue.length || revealed) return;
  reveal();
  if (checkWithLuna && draft.value.trim()) {
    return checkAnswer(deck().cards.find(card => card.id === queue[position]));
  }
}
function ratingLabel(rating) { return rating[0].toUpperCase() + rating.slice(1); }
function cardLabel(id) { return id == null || !String(id).trim() ? 'Card' : `Card #${id}`; }
function rate(rating) {
  if (!revealed || !Session.ratings.includes(rating)) return;
  try {
    const prior = {active: state.active, progress: state.progress, queue, position, round, setAside, retries};
    const id = queue[position];
    const question = Array.from($('front').innerText.replace(/\s+/g, ' ').trim());
    const excerpt = question.length > 72 ? question.slice(0, 71).join('') + '…' : question.join('');
    const updated = Session.rate(progress(), id, rating);
    const next = Session.advance(prior, rating, Session.filteredCards(deck().cards, state.settings), updated, state.settings);
    const candidate = {...state, progress: {...state.progress, [state.active]: updated}, session: {active: state.active, ...next}};
    if (!validState(candidate)) throw Error('This rating could not be saved. Your previous progress was kept.');
    state = candidate;
    undo = prior;
    ({queue, position, round, setAside, retries} = next);
    render();
    save();
    message(`${cardLabel(id)} rated ${ratingLabel(rating)}${excerpt ? ` — ${excerpt}` : '.'}${queue.length ? '' : ' You cleared this view.'}`);
  } catch(error) { message(error.message); }
}
function resetFilters() { state.settings.topic = ''; state.settings.tag = ''; state.settings.subdeck = ''; }
function applyCandidate(candidate, retained = []) {
  if (!validState(candidate)) throw Error('The proposed update is invalid. Your existing decks and progress were kept.');
  state = candidate; initialize(retained); save();
}
async function addDeck(d) {
  if (!validDeck(d)) throw Error('The imported deck contains invalid cards or metadata. Your existing decks were kept.');
  const candidate = structuredClone(state), old = candidate.decks.findIndex(x => x.key === d.key);
  if (old >= 0 && (candidate.decks[old].deck_id !== d.deck_id ||
      (candidate.decks[old].supplied_ids != null && candidate.decks[old].supplied_ids !== d.supplied_ids) ||
      JSON.stringify(candidate.decks[old].cards) !== JSON.stringify(d.cards))) {
    d = {...d, key:`copy-${crypto.randomUUID()}`, deck:`${d.deck} (imported copy)`};
    candidate.decks.push(d);
  } else if (old >= 0) candidate.decks[old] = d;
  else candidate.decks.push(d);
  candidate.active = d.key; candidate.settings = {...candidate.settings,topic:'',tag:'',subdeck:''}; candidate.session = null;
  applyCandidate(candidate, d.key === state.active ? setAside : []);
  message(`Ready: ${d.cards.length} cards in ${d.deck}.${Array.isArray(d.warnings) && d.warnings.length ? ' Import notes: ' + d.warnings.join(' ') : ''}`);
}
$('example').onclick = async () => { try { const response = await fetch('/api/example'); if (!response.ok) throw Error('Could not load the example.'); await addDeck(await response.json()); } catch(e) { message(e.message); } };
$('import').onclick = () => $('file').click();
async function confirmAction(title, copy) {
  $('confirm-title').textContent = title; $('confirm-copy').textContent = copy;
  const dialog = $('confirm-dialog'); dialog.returnValue = ''; dialog.showModal();
  return new Promise(resolve => dialog.addEventListener('close', () => resolve(dialog.returnValue === 'confirm'), {once:true}));
}
function chooseDeckImport() {
  const select = $('update-target'), preview = $('preview-update');
  select.replaceChildren(new Option('Choose a target deck', ''));
  state.decks.forEach(deck => select.add(new Option(`${deck.deck} · ${cardCounts(deck)} · ${deck.key}`, deck.key)));
  select.value = ''; preview.disabled = true;
  select.onchange = () => { preview.disabled = !select.value; };
  const dialog = $('import-dialog');
  dialog.returnValue = ''; dialog.showModal();
  return new Promise(resolve => dialog.addEventListener('close', () => resolve({
    action:dialog.returnValue, target:select.value
  }), {once:true}));
}
async function importDeck(source) {
  if (!validDeck(source)) throw Error('Invalid imported deck. Your data was kept.');
  if (!state.decks.length) return addDeck(source);
  const {action, target:key} = await chooseDeckImport();
  if (action === 'separate') return addDeck(source);
  if (action !== 'update') { message('Deck import canceled.'); return; }
  const target = state.decks.find(d => d.key === key);
  if (!target) throw Error('Select the deck to update.');
  const plan = DeckUpdate.preview(target, source);
  const summary = Object.entries(plan.counts).map(([label,n]) => `${n} ${label}`).join(' · ');
  if (plan.conflicts.length) throw Error(`${summary}. Update rejected. Conflicting card IDs: ${plan.conflicts.join(', ')}`);
  if (!plan.changed) { message(`${summary}. Deck already up to date.`); return; }
  const binding = !target.deck_id && source.deck_id ? ` Bind this deck to source ${source.deck_id}.` : '';
  if (!await confirmAction(`Update ${target.deck}?`, summary + binding)) { message('Deck update canceled.'); return; }
  if (!state.decks.includes(target)) throw Error('Target deck changed. Preview the import again.');
  const active = key === state.active;
  const session = active ? Session.reconcileQueue({active:key, queue, position, round, retries, setAside},
    plan.deck.cards, progress(), state.settings) : state.session;
  const candidate = {...state, decks:state.decks.map(d => d === target ? plan.deck : d), session};
  if (!validState(candidate)) throw Error('Invalid update. Your existing decks and history were kept.');
  const keep = active && queue[position] !== undefined && queue[position] === session.queue[session.position];
  state = candidate;
  if (active) initialize([], keep, true);
  else library();
  save();
  message(`Updated ${target.deck}. ${summary}.`);
}
$('file').onchange = async event => {
  const file = event.target.files[0]; if (!file) return;
  $('import').disabled = true; message('Reading your deck…');
  try {
    if (file.size > MAX_BACKUP_BYTES) throw Error('Backups must be smaller than 256 MB; deck imports must be smaller than 20 MB.');
    const binary = /\.(apkg|colpkg)$/i.test(file.name);
    let text, data, payload;
    if (binary) {
      if (file.size > MAX_DECK_BYTES) throw Error('Choose a deck file smaller than 20 MB.');
      const bytes = new Uint8Array(await file.arrayBuffer()); let encoded = '';
      for (let offset = 0; offset < bytes.length; offset += 32768) encoded += String.fromCharCode(...bytes.subarray(offset, offset + 32768));
      payload = {filename:file.name, base64:btoa(encoded)};
    } else {
      text = await file.text(); try { data = JSON.parse(text); } catch {}
      payload = {filename:file.name, text};
    }
    if (data?.format === 'flash-me-backup-v1') {
      const incoming = Handoff.parseBackup(data);
      const action = await chooseSnapshotImport(data);
      if (action === 'cancel') { message('Snapshot import canceled.'); return; }
      if (action === 'replace' && !await confirmAction('Replace ALL current data?', 'This replaces ALL current decks and progress, including any newer practice, with the incoming snapshot. Export a backup first if you want to keep your current data.')) { message('Snapshot replacement canceled.'); return; }
      if (action === 'keep' && !incoming.decks.length) { message('The incoming snapshot is empty. Your current data was kept.'); return; }
      const candidate = action === 'replace' ? Handoff.replace(state,incoming) : Handoff.keepSnapshot(state,incoming, [data.label,data.exported_at].filter(value => typeof value === 'string' && value.trim()).join(' · ') || `Imported ${new Date().toISOString()}`);
      applyCandidate(candidate);
      message(action === 'replace' ? 'All data replaced with the incoming snapshot.' : 'Snapshot kept separately. Your current data is preserved; the incoming practice view is now active.');
    } else {
      if (file.size > MAX_DECK_BYTES) throw Error('Choose a deck file smaller than 20 MB. Backups may be up to 256 MB.');
      const response = await fetch('/api/import', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(payload)});
      const result = await response.json(); if (!response.ok) throw Error(result.error || 'Import failed.'); await importDeck(result);
    }
  } catch(e) { message(e.message); }
  finally { event.target.value = ''; $('import').disabled = false; }
};
$('undo').onclick = () => {
  if (!undo || undo.active !== state.active) return;
  state.progress = undo.progress; queue = undo.queue; position = undo.position; round = undo.round; setAside = undo.setAside; retries = undo.retries; undo = null; render(); reveal(); save(); message(`Rating undone for ${cardLabel(queue[position])}. Choose your rating again.`);
};
$('delete').onclick = async () => {
  const d = deck(); if (!d || !await confirmAction(`Delete ${d.deck}?`, 'This removes the deck and its saved progress from this browser. Export a backup first to keep a copy.')) return;
  try {
    const candidate = structuredClone(state);
    candidate.decks = candidate.decks.filter(item => item.key !== d.key); delete candidate.progress[d.key];
    candidate.active = candidate.decks[0]?.key || null; candidate.session = null;
    candidate.settings = {...candidate.settings,topic:'',tag:'',subdeck:''}; applyCandidate(candidate); message('Deck deleted.');
  } catch(error) { message(error.message); }
};
function chooseSnapshotImport(envelope) {
  const label = typeof envelope.label === 'string' && envelope.label.trim() ? envelope.label : 'Practice backup';
  $('handoff-copy').textContent = `${label}${typeof envelope.exported_at === 'string' ? ' · Exported ' + envelope.exported_at : ''}. Export time is informational; no progress is merged or ranked by timestamp.`;
  const dialog = $('handoff-dialog'); dialog.returnValue = ''; dialog.showModal();
  return new Promise(resolve => dialog.addEventListener('close', () => resolve(['keep','replace'].includes(dialog.returnValue) ? dialog.returnValue : 'cancel'), {once:true}));
}
function editorFields(card) {
  $('edit-front').value = card?.front || ''; $('edit-back').value = card?.back || '';
  $('edit-topic').value = card?.topic || ''; $('edit-tags').value = card ? Session.cardTags(card).join(' ') : ''; $('edit-subdeck').value = card?.source_deck || '';
}
$('add').onclick = () => {
  editing = {mode:'add'}; editorFields(null);
  $('edit-title').textContent = 'Add a card'; $('edit-copy').textContent = 'Write your front and back in Markdown. New cards start with no ratings. Subdecks use Parent::Child paths.';
  $('target-deck-label').hidden = false; $('target-deck').replaceChildren();
  state.decks.forEach(d => $('target-deck').add(new Option(d.deck,d.key))); $('target-deck').add(new Option('+ New deck',''));
  $('target-deck').value = state.active || ''; $('new-deck-name').value = 'My cards'; $('new-deck-label').hidden = !!state.active; $('edit-dialog').showModal();
};
$('target-deck').onchange = () => { $('new-deck-label').hidden = !!$('target-deck').value; };
$('edit').onclick = async () => {
  const card = deck()?.cards.find(c => c.id === queue[position]); if (!card) return;
  if (card.content_format === 'html' && !await confirmAction('Edit this imported card as Markdown?', 'The editor shows its HTML source. Saving as Markdown resets this card’s ratings because the content format changes.')) return;
  editing = {mode:'edit', deckKey:state.active, cardId:card.id}; editorFields(card);
  $('edit-title').textContent = 'Edit card'; $('edit-copy').textContent = 'Changing the question, answer, or content format resets this card’s ratings. Topic, tags, and subdeck changes preserve ratings.';
  $('target-deck-label').hidden = $('new-deck-label').hidden = true; $('edit-dialog').showModal();
};
$('edit-cancel').onclick = () => { editing = null; $('edit-dialog').close(); };
$('edit-form').onsubmit = e => {
  e.preventDefault();
  if (!editing || !$('edit-front').value.trim() || !$('edit-back').value.trim()) return;
  try {
    const candidate = structuredClone(state), fields = {front:$('edit-front').value,back:$('edit-back').value,topic:$('edit-topic').value.trim(),tags:$('edit-tags').value.trim().split(/\s+/).filter(Boolean),source_deck:$('edit-subdeck').value.trim(),content_format:'markdown'};
    let reset = false;
    if (editing.mode === 'add') {
      let target = candidate.decks.find(d => d.key === $('target-deck').value);
      if (!target) { target = {key:`local-${crypto.randomUUID()}`,deck:$('new-deck-name').value.trim() || 'My cards',cards:[]}; candidate.decks.push(target); }
      target.cards.push({id:crypto.randomUUID(),...fields}); candidate.active = target.key;
      candidate.settings = {...candidate.settings,topic:'',tag:'',subdeck:'',missed:false};
    } else {
      const target = candidate.decks.find(d => d.key === editing.deckKey), card = target?.cards.find(c => c.id === editing.cardId);
      if (!card) throw Error('The card is no longer available. Your data was kept.');
      reset = card.front !== fields.front || card.back !== fields.back || (card.content_format || 'markdown') !== fields.content_format;
      Object.assign(card,fields); if (reset && candidate.progress[target.key]) delete candidate.progress[target.key][card.id];
    }
    const retained = candidate.active === state.active ? setAside.filter(id => !reset || id !== editing.cardId) : [];
    candidate.session = null;
    applyCandidate(candidate, retained);
    editing = null; $('edit-dialog').close();
    message(reset ? 'Card saved. Its previous ratings were reset because the content changed.' : 'Card saved. Export a backup to keep your changes.');
  } catch (error) { message(error.message); }
};
$('backup').onclick = () => { const url = URL.createObjectURL(new Blob([JSON.stringify(Handoff.makeBackup(state), null, 2)], {type:'application/json'})); const a = document.createElement('a'); a.href = url; a.download = 'miniflash-backup.json'; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); message('Backup exported with your decks and progress.'); };
$('check-with-luna').onchange = () => {
  checkWithLuna = $('check-with-luna').checked;
  try { localStorage.setItem(lunaPreferenceKey, String(checkWithLuna)); }
  catch { message('Luna preference changed for this page. Browser storage could not save it.'); }
};
['shuffle', 'missed', 'topic', 'tag', 'subdeck'].forEach(id => $(id).onchange = () => { undo = null; state.settings[id] = ['topic','tag','subdeck'].includes(id) ? $(id).value : $(id).checked; round = 1; newRound(); save(); });
$('reveal').onclick = showAnswer; Session.ratings.forEach(id => $(id).onclick = () => rate(id)); $('restart').onclick = () => { undo = null; setAside = []; round = 1; newRound(); save(); message('New session started. Ratings kept.'); };
document.addEventListener('keydown', e => { if (document.querySelector('dialog[open]') || /INPUT|SELECT|TEXTAREA/.test(e.target.tagName) || e.ctrlKey || e.metaKey || e.altKey) return; if (e.code === 'Space') { if (e.target.tagName === 'BUTTON') return; e.preventDefault(); showAnswer(); } if (/^[1-4]$/.test(e.key)) rate(Session.ratings[Number(e.key) - 1]); });
initialize();
