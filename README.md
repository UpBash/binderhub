# Binderhouse seller hub (prototype)

A trading card seller hub with the full catalogues of Yu-Gi-Oh!, Pokémon, Magic and One Piece.

- `index.html`: the whole app (catalogue browser, stock, orders, CSV import, repricing, API keys, fee calculator).
- `data/<game>/first.json`: the newest set only, so the first screen shows in a fraction of a second.
- `data/<game>/cat.json`: the compact full catalogue (names, types, rarities and versions stored once; rows as indexes; sets as runs).
- `data/<game>/img.json`: image ids, loaded only where remote images can show.
- `data/<game>/hist/<n>.json`: daily reference prices for sets whose index % 32 == n, loaded when a card opens.
- `data/img/`: WebP sprite sheets of 60 cards for the newest sets (`tools/build_sprites.py`).
- `history/<game>.json`: the master price history the build appends to (not served).
- `tools/build_catalogue.py`: downloads the sources and rebuilds `data/`; run `tools/build_sprites.py` after it. Run it once a day to refresh cards and add a price point to every trend chart.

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
