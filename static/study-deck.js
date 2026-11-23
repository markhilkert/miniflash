// Both study screens use the same protected native format upload.
export async function importStudyDeck(file, request) {
  const unconfirmed = 'Could not confirm the import. You can select the same JSON file to try again.';
  try {
    const response = await request('/api/srs/decks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: file,
    });
    if (response.ok) {
      const deck = await response.json();
      return { deck, message: deck.changed ? 'Server deck saved.' : 'Server deck already up to date.' };
    }
    const messages = {
      400: 'Check that this is a valid deck JSON file with stable deck and card IDs.',
      409: 'The server declined this update because it conflicts with the saved deck.',
      413: 'This JSON file is too large for the server.',
    };
    return { message: messages[response.status === 422 ? 400 : response.status] ?? unconfirmed };
  } catch {
    return { message: unconfirmed };
  }
}

export function updateStudyDeckOption(picker, { deck_id, deck }) {
  const existing = Array.from(picker.options).find(option => option.value === deck_id);
  if (existing) existing.textContent = deck;
  else picker.add(new Option(deck, deck_id));
}
