# Binderhouse seller hub (prototype)

A trading card seller hub with the full catalogues of Yu-Gi-Oh!, Pokémon, Magic and One Piece.

- `index.html`: the whole app (catalogue browser, stock, orders, CSV import, repricing, API keys, fee calculator).
- `data/<game>.json`: compact catalogues, one printing per row: `[name, set index, number, rarity, version, image id, reference price, type]`.
- `data/history/<game>.json`: daily reference prices, keyed by `set|number|version|image`.
- `tools/build_catalogue.py`: downloads the sources and rebuilds `data/`. Run it once a day to refresh cards and add a price point to every trend chart.

```
python3 tools/build_catalogue.py            # all games
python3 tools/build_catalogue.py magic      # one game
python3 tools/build_catalogue.py --offline  # rebuild from the .cache downloads
```

| Game | Source | Reference price |
|---|---|---|
| Magic | Scryfall bulk data (Default Cards, paper only) | EUR, Cardmarket trend via Scryfall |
| Pokémon | github.com/PokemonTCG/pokemon-tcg-data | none in this source |
| Yu-Gi-Oh! | YGOPRODeck card database (TCG printings) | USD, TCGplayer per printing |
| One Piece | optcgapi.com (boosters and starter decks; promos not included) | USD, TCGplayer market |

Card images are linked from each source's image host. Before launch, cache images on our own storage
(YGOPRODeck asks apps not to hotlink) and check each source's terms for commercial use.
Serve the folder over HTTP (`python3 -m http.server`) because the app fetches `data/` files.
