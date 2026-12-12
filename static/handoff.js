(function(root) {
  const validation = typeof module !== 'undefined' ? require('./validation.js') : root;
  const clone = value => JSON.parse(JSON.stringify(value));

  function cleanArchivedSession(state) {
    const session = state.session;
    if (!session) return;
    const deck = state.decks.find(d => d.key === session.active);
    const archived = new Set(deck.cards.filter(c => c.archived).map(c => c.id));
    if (session.queue.some(id => archived.has(id)) || session.setAside?.some(id => archived.has(id))) {
      const scheduler = typeof module !== 'undefined' ? require('./session.js') : root.Session;
      state.session = scheduler.reconcileQueue(session, deck.cards, state.progress[deck.key] || {}, state.settings);
    }
  }

  function validated(state) {
    if (!validation.validState(state)) throw Error('Invalid snapshot. Current decks and progress were kept.');
    const result = clone(state);
    cleanArchivedSession(result);
    result.settings.tag ??= '';
    result.settings.subdeck ??= '';
    return result;
  }

  function parseBackup(envelope) {
    if (!envelope || envelope.format !== 'flash-me-backup-v1') throw Error('This file is not a MiniFlash snapshot.');
    if (envelope.schema != null && envelope.schema !== 1) throw Error('This snapshot uses an unsupported schema.');
    if (envelope.label != null && typeof envelope.label !== 'string') throw Error('Invalid snapshot label.');
    if (envelope.exported_at != null && (typeof envelope.exported_at !== 'string' || !Number.isFinite(Date.parse(envelope.exported_at)))) throw Error('Invalid snapshot export time.');
    return validated(envelope.state);
  }

  function makeBackup(state, label = '') {
    if (typeof label !== 'string') throw Error('Snapshot label must be text.');
    return {format:'flash-me-backup-v1', schema:1, exported_at:new Date().toISOString(), label, state:validated(state)};
  }

  function keepSnapshot(current, incoming, label = 'Imported snapshot') {
    const result = validated(current);
    const snapshot = validated(incoming);
    if (!snapshot.decks.length) return result;
    if (typeof label !== 'string') throw Error('Snapshot label must be text.');
    const keys = new Set(result.decks.map(deck => deck.key));
    const names = new Set(result.decks.map(deck => deck.deck));
    const mapping = new Map();
    for (const deck of snapshot.decks) {
      let suffix = 1;
      let key;
      do { key = `${deck.key}-snapshot-${suffix++}`; } while (keys.has(key));
      keys.add(key);
      mapping.set(deck.key, key);
      const baseName = `${deck.deck} · ${label.trim() || 'Imported snapshot'}`;
      let name = baseName;
      suffix = 2;
      while (names.has(name)) name = `${baseName} (${suffix++})`;
      names.add(name);
      result.decks.push({...deck, key, deck:name});
      if (Object.hasOwn(snapshot.progress, deck.key)) result.progress[key] = snapshot.progress[deck.key];
    }
    if (snapshot.active !== null) {
      result.active = mapping.get(snapshot.active);
      result.settings = snapshot.settings;
      result.session = snapshot.session ? {...snapshot.session, active:result.active} : null;
    }
    return validated(result);
  }

  function replace(current, incoming) {
    validated(current);
    return validated(incoming);
  }

  const api = {cleanArchivedSession, parseBackup, makeBackup, keepSnapshot, replace};
  if (typeof module !== 'undefined') module.exports = api; else root.Handoff = api;
})(typeof window === 'undefined' ? globalThis : window);
