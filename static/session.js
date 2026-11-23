(function(root) {
  const cardProgress = (progress, id) => Object.prototype.hasOwnProperty.call(progress, id) ? progress[id] : undefined;
  const ratings = ['wrong', 'hard', 'medium', 'easy'];
  function tagsFor(card) {
    return Array.isArray(card.tags) ? card.tags : typeof card.tags === 'string' ? card.tags.split(/\s+/).filter(Boolean) : [];
  }
  function filteredCards(cards, {topic = '', tag = '', tags = '', subdeck = ''} = {}) {
    const selectedTag = tag || tags;
    return cards.filter(card => !card.archived && (!topic || card.topic === topic) && (!selectedTag || tagsFor(card).includes(selectedTag)) && (!subdeck || card.source_deck === subdeck || card.source_deck?.startsWith(subdeck + '::')));
  }
  function makeQueue(cards, progress, missed, shuffle, random = Math.random) {
    const queue = cards.filter(c => !c.archived && (!missed || ['again', 'wrong'].includes(cardProgress(progress, c.id)?.last))).map(c => c.id);
    return orderQueue(queue, shuffle, random);
  }
  function orderQueue(queue, shuffle, random = Math.random) {
    if (shuffle) for (let i = queue.length - 1; i > 0; i--) { const j = Math.floor(random() * (i + 1)); [queue[i], queue[j]] = [queue[j], queue[i]]; }
    return queue;
  }
  function reconcileQueue(session, cards, progress, settings) {
    const active = new Set(cards.filter(c => !c.archived).map(c => c.id));
    const setAside = (session.setAside || []).filter(id => active.has(id));
    const eligible = new Set(makeQueue(filteredCards(cards, settings), progress, settings.missed, false));
    for (const id of setAside) eligible.delete(id);
    const queue = session.queue.filter(id => eligible.has(id));
    let position = session.queue.slice(0, session.position).filter(id => eligible.has(id)).length;
    const present = new Set(queue);
    for (const id of eligible) if (!present.has(id)) queue.push(id);
    let round = session.round;
    if (position === queue.length) {
      position = 0;
      if (queue.length) { round++; orderQueue(queue, settings.shuffle); }
    }
    const retries = (session.retries || []).filter(r => eligible.has(r.id));
    return {...session, queue, position, round, retries, setAside};
  }
  function rate(progress, id, rating) {
    if (!ratings.includes(rating)) throw Error('Unknown rating.');
    const old = cardProgress(progress, id) || {seen: 0, misses: 0, got: 0};
    const wrong = rating === 'wrong';
    const events = [...(old.events || []), {rating, timestamp: new Date().toISOString()}];
    const legacy = ['again', 'got'].includes(old.last) ? {legacyLast: old.last} : {};
    return {...progress, [id]: {...old, ...legacy, seen: old.seen + 1, misses: old.misses + Number(wrong),
      got: old.got + Number(!wrong), last: rating, events}};
  }

  function advance({queue, position, round, setAside = [], retries = []}, rating, cards, progress, settings) {
    const id = queue[position];
    if (rating === 'easy') setAside = [...setAside, id];
    const excluded = new Set(setAside);
    const eligible = makeQueue(cards.filter(card => !excluded.has(card.id)), progress, settings.missed, false);
    const gap = rating === 'wrong' ? 3 : 6;
    retries = retries.filter(retry => retry.id !== id)
      .map(retry => ({id: retry.id, remaining: Math.max(0, retry.remaining - 1)}));
    const retryCurrent = (rating === 'wrong' || rating === 'hard') && eligible.includes(id);
    if (retryCurrent) {
      retries.push({id, remaining: Math.min(gap, eligible.length - 1)});
      retries.sort((a, b) => a.remaining - b.remaining);
    }

    const waiting = new Set(retries.map(retry => retry.id));
    let completed = queue.slice(0, position);
    if (!retryCurrent && eligible.includes(id)) completed.push(id);
    let fresh = queue.slice(position + 1).filter(card => !waiting.has(card));
    // A new round releases Medium cards while outstanding retries keep their countdowns.
    if (!fresh.length && (!retries.length || retries[0].remaining > 0 || eligible.length <= 1)) {
      round++;
      completed = [];
      fresh = orderQueue(eligible.filter(card => !waiting.has(card)), settings.shuffle);
    }
    const pending = [...fresh, ...waiting];
    const next = retries[0]?.remaining === 0 || !fresh.length
      ? (retries.find(retry => retry.id !== id) || retries[0])?.id
      : fresh[0];
    if (next !== undefined) {
      pending.splice(pending.indexOf(next), 1);
      pending.unshift(next);
    }
    return {queue: [...completed, ...pending], position: completed.length, round, setAside, retries};
  }
  const api = {ratings, reconcileQueue, makeQueue, rate, advance, filteredCards, tagsFor, cardTags:tagsFor};
  if (typeof module !== 'undefined') module.exports = api; else root.Session = api;
})(typeof window === 'undefined' ? globalThis : window);
