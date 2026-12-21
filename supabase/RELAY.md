# Card Relay

Apply relay.sql after schema.sql on the development Supabase project. The app calls public.relay through the existing authenticated client. The UI can validate lists without a backend, but saving, matching, and negotiating require this migration. Demo mode has no shared marketplace.

For optional shared Discord alerts, enable pg_net and Vault. Create a webhook in a dedicated channel and store it as relay_discord_webhook in Vault. Store the HTTPS origin of the corresponding deployment as relay_site_url. Run relay_discord.sql only after both secrets are present. The opt-in checkbox appears once the trigger is installed. It sends a summary to the channel only when the buyer opts in. No handles, private offers, or seller inventory are sent. Delivery is best effort. Check net._http_response for failures. Remove the relay_share trigger to disable sharing.

Buyers can post five requests per day. Each lasts 14 days. Seller lists are private and separate from active listings. Quantities are matched by exact English card name. The whole-list option restricts offers. Accepted quantities reduce the request and invalidate overlapping offers. A seller can prepare a public lot, add a photo and publish it. Agreement does not create an order or reserve inventory. Existing shop checkout handles payment and shipping. No new fees apply.

Run node tests/relay.cjs with @electric-sql/pglite available to Node. It uses a disposable database with stub accounts and an offline webhook queue. For a live smoke test, use separate development accounts, save stock as a seller, post a matching request as a buyer, and check the bell, counteroffer, agreement and remaining quantities.

## TrAId

TrAId is a private in-app Yu-Gi-Oh! command assistant: WTB creates a Relay buy request and WTS creates a regular listing after explicit confirmation. Buy requests use the total budget (not a per-card price); seller preferences for printing, condition and language are visible on the request. They guide negotiation rather than automatically filtering or reserving inventory. New active listings also notify matching buyers and sellers (deduplicated per request and recipient per day, up to 100 matches per listing). It reuses Relay's matching and quote mechanisms and never shares conversations or requests to Discord.

On an existing **development** database, re-run the idempotent `relay.sql` after the base schema; it adds the preferences column and authenticated `traid_request` action. Do not apply to production until reviewed. Older database versions reject this action rather than silently dropping preferences. The UI also supports demo accounts: both sell listings and demo buy requests persist in that browser only (no shared inventory or notifications).

Test locally with `node tests/traid.cjs` and the Relay SQL checks above. To smoke-test, sign into the preview, open TrAId, try `wtb 3x impulse` and `wts 3x bandit`, pick the exact card and printing, answer the remaining questions and confirm. Check Card Relay for a live buy request and Account → Listings for a sell listing; in demo mode the buy request appears under the chat.
