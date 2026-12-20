# Yu-Gi-Oh! TCG tournament deck data

This directory contains manually curated, source-attributed tournament deck exports.
Cardstoa does **not** scrape tournament websites. Import only lists that are publicly
published for reuse or supplied with permission, and retain the original source URL.

## Add a tournament deck

For every decklist, add two files with the same basename:

- `<unique-id>.ydk`: the deck export, with YDK passcodes and Main/Extra/Side sections.
- `<unique-id>.json`: source and format metadata.

Example metadata:

```json
{
  "tournament": "YCS Example",
  "date": "2026-12-01",
  "placement": "Top 8",
  "players": 1200,
  "player": "Player name",
  "archetype": "Invoked",
  "url": "https://example.com/published-decklist",
  "format": "TCG",
  "format_id": "2026-10",
  "format_label": "October 2026 TCG format",
  "tier": "Premier"
}
```

`format_id` identifies the competitive format window (normally the banlist/release
period). Use the same ID for all lists that belong to that window. If omitted, the
builder uses the deck's YYYY-MM date. The date is the event date, not the import date.

## What Cardstoa calculates

For each archetype and format window, separately for Main, Extra, Side and the full
deck, the index records:

- inclusion percentage: number of lists containing the card / all lists in that group;
- average copies: total copies / all lists, including lists that do not play the card;
- ratio distribution: how many lists run 1, 2, 3, etc. copies;
- total copies and the most common ratio.

Each deck record retains its individual card counts and event provenance. This makes
the statistics auditable and allows the format index to be rebuilt when lists arrive.

## Build and validate

```sh
python3 tools/build_ygo_tops.py
python3 -m unittest discover -s tests -p 'test_ygo_tops.py'
```

The builder refreshes the YGOPRODeck card database API cache and uses it only to map
YDK passcodes to canonical card names. Use `--offline-cache` to build from the existing
cache. It does not retrieve tournament lists. Unknown IDs and catalogue mismatches are
reported rather than guessed.

The generated files are:

- `data/yugioh/tournament-decks.json`: individual verified deck records and provenance.
- `data/yugioh/archetypes.json`: format-scoped archetype/card statistics for the site.

Do not add casual, Master Duel, OCG-only or unattributed lists to this TCG dataset.
