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

## Accounts: sign up, buy, sell, wishlist

- `js/backend.js`: one interface for accounts, listings, wishlist and orders, with two implementations.
  With `config.js` filled in it uses Supabase; with it empty it runs in **demo mode**, keeping everything in the visitor's browser.
- `config.js`: the Supabase project URL and anon public key. The anon key is meant to be public; row level security protects the data.
- `vendor/supabase.js`: supabase-js 2.120.0 (MIT), bundled so the site needs no CDN. It loads only when Supabase is configured.
- `supabase/schema.sql`: tables (`profiles`, `listings`, `wishlist`, `orders`), row level security, and the two functions
  that change orders: `buy_listing` (checks and takes stock in one locked step) and `set_order_status`
  (seller ships, buyer confirms receipt, either cancels before shipping, which returns the stock).

### Connect Supabase

1. Create a free project at supabase.com.
2. SQL Editor → New query → paste `supabase/schema.sql` → Run.
3. Authentication → URL Configuration: set Site URL to the site's address (for example `https://binderhouse.com`)
   and add it under Redirect URLs, so confirmation and password reset emails link back to the site.
4. Project Settings → API: copy the Project URL and the anon public key into `config.js`.

### Google and Facebook sign-in

The buttons listed in `providers` in `config.js` show in the sign-in window. Each provider sends people back to
Supabase's callback address, `https://<your-project>.supabase.co/auth/v1/callback`, which Supabase shows on each
provider's settings page. Accounts made this way get a username from the person's name; they can change it in Settings.

**Google**
1. console.cloud.google.com → create a project → APIs & Services → OAuth consent screen: app name, support email,
   your domain, and links to your home page and privacy policy.
2. Credentials → Create credentials → OAuth client ID → Web application. Authorized JavaScript origins: your site's
   address. Authorized redirect URIs: the Supabase callback address above.
3. Supabase → Authentication → Sign In / Providers → Google: switch on, paste the client ID and client secret.

**Facebook**
1. developers.facebook.com → My Apps → Create app → use case "Authenticate and request data from users with Facebook Login".
2. Facebook Login → Settings → Valid OAuth Redirect URIs: the Supabase callback address above.
3. App settings → Basic: add a privacy policy address and data deletion instructions, then switch the app to Live
   (until then only people you add to the app can sign in).
4. Supabase → Authentication → Sign In / Providers → Facebook: switch on, paste the App ID and App secret.

Orders are placed without payment for now: the buyer and seller arrange it. Card payments (for example Stripe Connect)
are the next step before real trading.

## Seller API

Sellers make keys on the Seller API page (More → Seller API). A key is shown once; the database keeps only its SHA-256
fingerprint. Each key has scopes (`listings:read`, `listings:write`, `orders:read`, `orders:write`), a limit of 600
requests a minute, and can be revoked at any time. Third-party tools are allowed.

- `supabase/functions/api/`: the API, a Supabase Edge Function. `handler.ts` checks the key, its scope and the rate
  limit, then calls one `api_*` database function. Only the function's own database connection can run those.
- Base address: `https://<your-project>.supabase.co/functions/v1/api/v1` (set `apiUrl` in `config.js` if you put it
  behind your own domain, for example `https://api.binderhouse.com/v1`).

Deploy (needs the Supabase CLI and your project ref):

```
supabase login
supabase link --project-ref <your-project-ref>
supabase functions deploy api --no-verify-jwt
```

`--no-verify-jwt` is needed because callers send Binderhouse API keys, not Supabase sign-in tokens.
The endpoint list and examples are on the Seller API page.

## Decks, engines and staples

`cat.json` can carry `tags` (deck families) with `nameTags` (tags per card name), and `staples` (name indexes):

| Game | Decks | Staples |
|---|---|---|
| Yu-Gi-Oh! | archetypes from YGOPRODeck (decks and engines) | YGOPRODeck's staple list (`cardinfo.php?staple=yes`) |
| One Piece | card types (Straw Hat Crew, Navy…) | none in the source |
| Magic | none in the source | Commander staples: top 300 by EDHREC rank, via Scryfall |
| Pokémon | none in the source | none in the source |

Under the search box, Decks opens a searchable list and Staples toggles the staple filter; both show one printing per card.
Archetype and type names are also searchable text. In a card window, Buy a playset (3 for Yu-Gi-Oh!, 4 for the other
games) buys the cheapest copies across sellers, and List a playset lists that many.
