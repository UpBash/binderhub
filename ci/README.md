# Cardstoa releases

Work in feature branches. Open a pull request into dev, then promote dev into test and test into main with merge commits. Keep main as the production branch. Use a revert pull request to roll back a release. Database changes need a separate recovery plan.

## Before enabling deployment

- Give both founders write access or higher so CODEOWNERS can request reviews. Require one independent review and passing checks for promotion and verification on dev, test and main. Disable force pushes and deletion. Check the rules on GitHub after transferring the repository.
- Create GitHub environments dev, test and prod. Limit each to its matching branch, using main for prod. Require an independent production approval where available. Protect github-pages too while the legacy deployment is active.
- Use three separate Supabase projects. Apply the base schema and supabase/relay.sql to each new workspace. Use synthetic data for previews. Set Auth redirect origins per project. Discord is optional and should use separate channels.
- Set repository variables DEV_PROJECT and TEST_PROJECT to the two nonproduction Supabase project references. Each GitHub environment needs PROJECT_REF and PUBLISHABLE_KEY for its own database. The build rejects duplicate project references and secret keys. Never put service keys or connection strings in the browser build.
- For each environment set PAGES_PROJECT and CLOUDFLARE_ACCOUNT_ID as variables and CLOUDFLARE_API_TOKEN as an environment secret. Use separate Pages projects with production branches dev, test and main respectively. Limit token access to the intended account. Disable overlapping Git-connected builds before enabling Actions deployment. Raw development checkouts run in local demo mode.
- Set repository variable CLOUDFLARE_PREVIEWS to true after configuring both preview projects. Push to dev and test and verify the site, auth and Card Relay against their respective databases. Until enabled the deployment job is skipped.
- Keep CLOUDFLARE_PROD unset until the Cloudflare production project, price history and domain cutover are ready. The original GitHub Pages pipeline remains the default on main. Setting it to true switches publishing to Cloudflare and leaves daily history collection running. Cloudflare packages the committed data, without the legacy publisher's generated price charts. Keep the existing publisher until chart parity is verified.
- The legacy database workflow runs only on main in prod. Move SUPABASE_DB_URL to the prod environment and remove the repository-wide copy. It applies binderhub_setup.sql only. Do not assume it applies separate migration files.

## Local checks

Use Node 24 and Python 3. Run from the repository root.

```sh
npm ci --prefix ci --ignore-scripts --no-audit
node ci/check.cjs
python3 -m unittest discover -s tests -p test_ygo_tops.py
node tests/test_deck_search.js
NODE_PATH="$PWD/ci/node_modules" node tests/relay.cjs
```
