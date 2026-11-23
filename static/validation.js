(function(root) {
  const safeKey = key => typeof key === 'string' && key.trim().length > 0 && !['__proto__','prototype','constructor'].includes(key);
  const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  const optionalString = (value, field) => value[field] == null || typeof value[field] === 'string';
  function validDeck(d) {
    if (!record(d) || !safeKey(d.key) || typeof d.deck !== 'string' || !d.deck.trim() || !Array.isArray(d.cards) || !d.cards.length) return false;
    if (d.warnings != null && (!Array.isArray(d.warnings) || !d.warnings.every(w => typeof w === 'string'))) return false;
    if ('deck_id' in d && (typeof d.deck_id !== 'string' || !d.deck_id.trim())) return false;
    if ('supplied_ids' in d && typeof d.supplied_ids !== 'boolean') return false;
    const ids = new Set();
    for (const c of d.cards) {
      if (!record(c) || !safeKey(c.id) || ids.has(c.id) || typeof c.front !== 'string' || !c.front.trim() || typeof c.back !== 'string' || !c.back.trim()) return false;
      if ('archived' in c && typeof c.archived !== 'boolean') return false;
      if (!['topic','source','source_deck'].every(field => optionalString(c, field))) return false;
      if (c.content_format != null && !['markdown','html'].includes(c.content_format)) return false;
      if (c.tags != null && typeof c.tags !== 'string' && !(Array.isArray(c.tags) && c.tags.every(tag => typeof tag === 'string'))) return false;
      ids.add(c.id);
    }
    return true;
  }
  function validProgress(c) {
    if (!record(c) || !['seen','misses','got'].every(k => Number.isSafeInteger(c[k]) && c[k] >= 0)
        || c.seen < 1 || c.misses + c.got !== c.seen) return false;
    if (!Object.hasOwn(c, 'events')) {
      return !('legacyLast' in c) && ((c.last === 'again' && c.misses > 0) || (c.last === 'got' && c.got > 0));
    }
    if (!Array.isArray(c.events) || !c.events.length || c.events.length > c.seen) return false;
    let wrong = 0;
    for (const event of c.events) {
      if (!record(event) || !['wrong','hard','medium','easy'].includes(event.rating)
          || typeof event.timestamp !== 'string') return false;
      const date = new Date(event.timestamp);
      if (!Number.isFinite(date.getTime()) || date.toISOString() !== event.timestamp) return false;
      if (event.rating === 'wrong') wrong++;
    }
    const historicalMisses = c.misses - wrong;
    const historicalGot = c.got - (c.events.length - wrong);
    if (c.seen > c.events.length) {
      if (!(c.legacyLast === 'again' && historicalMisses > 0 || c.legacyLast === 'got' && historicalGot > 0)) return false;
    } else if ('legacyLast' in c) return false;
    return c.last === c.events[c.events.length - 1].rating && wrong <= c.misses && c.events.length - wrong <= c.got;
  }
  function validState(state) {
    if (!record(state) || !Array.isArray(state.decks) || !record(state.progress)) return false;
    const keys = new Set();
    for (const d of state.decks) {
      if (!validDeck(d) || keys.has(d.key)) return false;
      keys.add(d.key);
    }
    if (state.active !== null && !keys.has(state.active)) return false;
    const settings = state.settings;
    if (!record(settings) || typeof settings.shuffle !== 'boolean' || typeof settings.missed !== 'boolean' || typeof settings.topic !== 'string') return false;
    for (const field of ['tag','subdeck']) if (settings[field] != null && typeof settings[field] !== 'string') return false;
    for (const [key, p] of Object.entries(state.progress)) {
      const deck = state.decks.find(deck => deck.key === key);
      if (!safeKey(key) || !deck || !record(p)) return false;
      const ids = new Set(deck.cards.map(card => card.id));
      for (const [id, c] of Object.entries(p)) {
        if (!safeKey(id) || !ids.has(id) || !validProgress(c)) return false;
      }
    }
    const s = state.session;
    if (s != null) {
      if (!record(s)) return false;
      const d = state.decks.find(d => d.key === s.active);
      if (!d || s.active !== state.active) return false;
      const ids = new Set(d.cards.map(card => card.id));
      const validList = list => Array.isArray(list) && new Set(list).size === list.length && list.every(id => ids.has(id));
      if (!validList(s.queue) || !Number.isSafeInteger(s.round) || s.round < 1 || !Number.isSafeInteger(s.position)
          || s.position < 0 || (s.queue.length ? s.position >= s.queue.length : s.position !== 0)) return false;
      const queued = new Set(s.queue);
      if ('setAside' in s && (!validList(s.setAside) || s.setAside.some(id => queued.has(id)))) return false;
      if ('retries' in s) {
        const pending = new Set(s.queue.slice(s.position));
        if (!Array.isArray(s.retries) || !s.retries.every(r => record(r) && pending.has(r.id)
            && Number.isInteger(r.remaining) && r.remaining >= 0 && r.remaining <= 6)
            || new Set(s.retries.map(r => r.id)).size !== s.retries.length) return false;
      }
    }
    return true;
  }
  const api = {validState, validDeck};
  if (typeof module !== 'undefined') module.exports = api; else Object.assign(root, api);
})(typeof window === 'undefined' ? globalThis : window);
