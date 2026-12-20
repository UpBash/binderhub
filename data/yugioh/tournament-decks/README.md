# Yu-Gi-Oh! TCG tournament deck intake

This directory is the curated input to Cardstoa's competitive deck search index.

For each verified tournament top-cut decklist, add:
- `<unique-id>.ydk` — the original YDK export, retaining its card passcodes.
- `<unique-id>.json` — metadata sidecar in the format below.

```json
{
  "tournament": "YCS Example",
  "date": "2026-12-01",
  "placement": "Top 8",
  "players": 1200,
  "player": "Player name",
  "archetype": "Deck name",
  "url": "https://source.example/deck/123",
  "format": "TCG",
  "tier": "Premier"
}
```

Only TCG results are accepted. Prefer YCS, WCQ, Nationals, Continental Championships and verified Regional top cuts. Keep the original result/decklist URL. Do not add casual lists, Master Duel lists, OCG-only lists or unverified user submissions.

Run from the repository root:

```sh
python3 tools/build_ygo_tops.py
```

The builder resolves YDK passcodes using the YGOPRODeck TCG card database, then matches names to Cardstoa's catalogue. Missing cards are reported rather than guessed. Outputs:
- `data/yugioh/tournament-decks.json` — source-attributed deck records and card frequency.
- `data/yugioh/archetypes.json` — archetype search index built from those results.

The YGOPRODeck card response is cached in `data/yugioh/source/cards-tcg.json`; it can be refreshed by rerunning the builder online. Never commit credentials or personal data in sidecars.
