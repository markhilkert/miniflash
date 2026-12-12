# MiniFlash JSON deck format

## Create a deck

Provide a JSON object with a nonempty display name in `deck` and a nonempty `cards` array. Give each deck a stable, unique string `deck_id`. Each card needs a stable `id` and nonempty string values for its question (`front`) and reference answer (`back`). Whitespace-only text is empty.

```json
{
  "deck": "Grid practice",
  "deck_id": "grid-practice-v1",
  "cards": [
    {
      "id": 1,
      "front": "In the row `#..#`, each `#` marks an occupied cell. How many cells are occupied?",
      "back": "Two. The first and last cells are occupied."
    }
  ]
}
```

Save the JSON object directly in a `.json` file. Use JSON escapes for newlines, double quotes, and backslashes inside strings. Markdown backticks need no escaping in JSON.

For new decks, assign integer IDs in sequence and append above the highest ID the deck has used, including archived cards. Keep existing IDs stable. The importer also accepts nonempty string IDs and normalizes integers to strings, so `1` and `"1"` collide. IDs must be unique in a deck. The strings `__proto__`, `constructor`, and `prototype` are reserved.

| Optional card field | Meaning |
| --- | --- |
| `topic`, `source`, `source_deck` | String metadata. Use `Parent::Child` for a nested subdeck. |
| `tags` | A whitespace-delimited string or an array of strings. |
| `content_format` | `"markdown"` or `"html"` for both sides. New cards default to Markdown. |
| `archived` | JSON boolean. Defaults to active for new cards. |
| `supersedes` | An optional relationship to earlier IDs. The app stores it without changing those cards. |

For legacy imports, the app also accepts a bare card array, can derive the display name from the filename, and assigns positional IDs when IDs are absent. Incremental updates require source-supplied IDs. Keep application-managed fields such as `key`, `supplied_ids`, `progress`, and `session` out of source decks.

## Update a deck

Choose **Update existing deck**, select the target, and review the preview. The target keeps its display name, internal key, and rating history. The first update can bind a supplied `deck_id` to an older deck without one. Later updates must supply the same bound ID.

New IDs append cards. Keep the stored `front` and `back` exactly when reusing an ID. Differences on either side, including whitespace, or an explicitly different `content_format` reject the update. Supplied metadata updates matching cards. Omitted metadata and cards retain their previous values and status.

Give replacement material a new ID. To remove the earlier version from practice while retaining its history, include its original ID and unchanged text with `"archived": true`. Set `"archived": false` to restore it.

In Due Today, **Revise cards** → **Rewrite card** → **Archive and replace** applies both changes together. The replacement inherits the card’s format and metadata. Its `supersedes` value is the original card’s ID. Reimporting the original deck without explicit archive values leaves the replacement active and the original archived. Flags and revision notes live separately in the study database.

## Write study cards

Ask one question per card. Include enough context and assumptions for the learner to answer it on its own. Put the answer first and follow with the reasoning or example that supports it. Use reviewed synthetic data for shared project examples.
