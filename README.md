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

## Cart and “Buy a deck”

- **Cart** (header icon, or More → Cart): add listings from any card's “For sale” list, or a whole playset. The cart is
  kept in the browser and grouped by seller. Each time it opens, prices and stock are checked again; changes are shown
  and sold-out listings are marked. “Buy all” buys everything; with payments on it is one card payment.
- **Buy a deck** (More → Buy a deck): paste a decklist. Understood: `3 Name`, `3x Name`, `Name x3`, card numbers
  (`4x OP01-016`, `LOB-EN001`), Moxfield/Arena (`1 Sol Ring (CMM) 400`), Pokémon TCG Live (`4 Pikachu ex SVI 57`);
  headings and comments are skipped. Spelling slips get a “Did you mean …?”. `.ydk` files (card passwords) are not
  supported; export the deck as names.
  - It finds the cheapest copies of each card, in any printing, at or above the chosen condition, from all sellers
    (`offers_for_names`).
  - When it can, it also offers a **fewer sellers** plan: sellers who have several of the cards at no more than 25%
    above the lowest price get them as a group, which saves shipping.
  - Missing cards go to the wishlist with one click, so you are told when they go on sale.

## Seller ratings and notifications

- **Ratings:** once an order is received, the buyer can rate the seller (1 to 5 stars and a comment) from Account →
  Purchases, and change it later. Offers show each seller's average and count, or “New seller”. Clicking a seller
  opens their page with completed sales and recent reviews. One rating per order, only by its buyer
  (`leave_review`); averages come from `seller_stats`.
- **Notifications** (the bell, checked every minute while the page is open):
  - a card on your wishlist goes on sale, gets cheaper, or comes back in stock at or under your max price (once a
    day per listing);
  - new order, shipped, delivered, cancelled (sent to the other side).
  They are made by database triggers, so listings made through the Seller API notify too.

Both need nothing extra: they come with `supabase/schema.sql`.

## Payments (Stripe Connect)

Buyers pay by card at checkout. Binderhouse holds the money until the buyer presses “I received it” (or 14 days after
the order was marked shipped), then sends the seller's share to the seller's bank. Cancelling a paid order before it
ships refunds the buyer. A playset from several sellers is paid in one checkout.

How it works (Stripe's “separate charges and transfers”):

1. The page asks `pay/checkout`. The database reserves the cards (`pay_reserve`; they wait as “Awaiting payment”) and
   Stripe Checkout opens. An unpaid checkout expires after 30 minutes and the cards go back on sale.
2. Stripe tells `pay/webhook` the payment went through: the orders become real orders, the seller is notified.
3. “I received it” (or cancel) queues a transfer (or refund) in `payment_jobs`. `pay/jobs` sends them to Stripe, with
   retries; one that fails five times shows as “Payment problem” on the order, for you to sort out in Stripe.
4. Sellers connect a Stripe Express account under Account → Payouts. Their listings can't be paid for until Stripe has
   switched on their payouts.

Binderhouse keeps `PLATFORM_FEE_PERCENT` of each sale (default 3). Stripe's own card fee is charged to Binderhouse,
so set the fee above it.

Set up:

1. Stripe dashboard: switch on Connect (platform, Express accounts). Copy the secret key.
2. Deploy the function and give it its settings:
   ```
   supabase functions deploy pay --no-verify-jwt
   supabase secrets set STRIPE_SECRET_KEY=sk_live_... SITE_URL=https://your-domain/ CRON_SECRET=<a long random text> PLATFORM_FEE_PERCENT=3
   ```
3. Stripe → Developers → Webhooks: add `https://<your-project>.supabase.co/functions/v1/pay/webhook` with the events
   `checkout.session.completed`, `checkout.session.expired`, `checkout.session.async_payment_succeeded`,
   `checkout.session.async_payment_failed` and `account.updated` (tick “Connected accounts” for that one). Copy its
   signing secret: `supabase secrets set STRIPE_WEBHOOK_SECRET=whsec_...`
4. Supabase SQL editor, so that payouts and the 14-day rule also run when nobody is on the page:
   ```
   create extension if not exists pg_cron;  create extension if not exists pg_net;
   select cron.schedule('bh-auto-receive', '17 3 * * *', 'select public.auto_receive_orders()');
   select cron.schedule('bh-pay-jobs', '*/10 * * * *', $$select net.http_post('https://<your-project>.supabase.co/functions/v1/pay/jobs', '{}'::jsonb, '{}'::jsonb, '{"x-cron-secret":"<the same CRON_SECRET>"}'::jsonb)$$);
   update app_settings set payments_required = true;
   ```
5. `config.js`: `payments: true` and the same `feePercent`.

Test it first with Stripe's test keys (`sk_test_...`) and card 4242 4242 4242 4242. Before taking real payments, check
your terms and refund rules, and the marketplace rules for your country (in the EU, sellers who sell a lot must be
reported to the tax office under DAC7; Stripe Connect can help with that).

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
