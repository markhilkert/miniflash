(function(root) {
  // Compare JSON metadata independently of object key order.
  function equal(a, b) {
    if (a === b) return true;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
    return Object.keys(a).length === Object.keys(b).length &&
      Object.keys(a).every(key => Object.hasOwn(b, key) && equal(a[key], b[key]));
  }

  function preview(target, source) {
    if (!validDeck(source)) throw Error('Invalid source cards, duplicate IDs, or malformed metadata.');
    if (source.supplied_ids !== true || target.supplied_ids === false) throw Error('Updating requires stable supplied card IDs. Generated row or position IDs cannot be used.');
    if (target.deck_id && target.deck_id !== source.deck_id) throw Error('The source deck_id must match the selected deck.');
    const cards = target.cards.slice();
    const positions = new Map(cards.map((card, index) => [card.id, index]));
    const counts = {added:0, unchanged:0, archived:0, restored:0, metadata:0, conflicts:0};
    const conflicts = [];
    for (const card of source.cards) {
      const index = positions.get(card.id);
      if (index === undefined) {
        cards.push(card);
        counts.added++;
        if (card.archived) counts.archived++;
        continue;
      }
      const old = cards[index];
      if (old.front !== card.front || old.back !== card.back ||
          (card.content_format && card.content_format !== (old.content_format || 'markdown'))) {
        conflicts.push(card.id);
        counts.conflicts++;
        continue;
      }
      const merged = {...old, ...card};
      if (equal(old, merged)) counts.unchanged++;
      else {
        cards[index] = merged;
        if (!old.archived && merged.archived) counts.archived++;
        else if (old.archived && !merged.archived) counts.restored++;
        else counts.metadata++;
      }
    }
    const {key, deck, cards:incomingCards, supplied_ids, ...metadata} = source;
    const result = {...target, ...metadata, cards};
    return {deck:result, counts, conflicts, changed:!equal(target, result)};
  }
  root.DeckUpdate = {preview};
})(globalThis);
