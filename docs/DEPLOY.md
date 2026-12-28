# Deploy

`bankpipe.pages.dev` is a Cloudflare Pages project named `bankpipe`. It is **not**
connected to GitHub, so a push alone does not redeploy it. `.github/workflows/gate.yml`
runs the CI gate on every pull request and push to `main`; when the gate succeeds for a
push to `main`, `.github/workflows/deploy.yml` builds and deploys with Wrangler.

## What the workflow does

On a push to `main` whose gate passes, or a manual run from the Actions tab:

1. Checks out the commit that the gate tested (or the selected branch on a manual run).
2. Reads the commit production currently serves from `version.json` and checks whether
   anything between that commit and the gated commit changed a deploy input: `web/**`,
   `worker/**`, `scripts/pages/**`, `scripts/version-assets.mjs`,
   `scripts/check-pages-privacy.mjs`, `scripts/build-pages.sh`, or
   `.github/workflows/deploy.yml`. A docs-only or generated-docs push with no pending
   app change ends without deploying. Comparing against production, rather than only
   the tip commit, means a multi-commit push or a docs-only push that supersedes an
   in-flight app push still catches up the app. If production is unreachable or reports
   an unknown commit, the job deploys. A pushed commit message containing
   `[skip deploy]` also skips the deploy; manual runs do not carry a commit message
   check.
3. Runs `bash scripts/build-pages.sh`, which writes `build/pages/` from `web/`, the
   OAuth broker in `worker/`, and the same-origin router in `scripts/pages/`. The
   `private/` directory and test fixtures are excluded.
4. Deploys `build/pages` to the `bankpipe` Pages project on the `main` branch, which is
   the production environment.
5. Polls `https://bankpipe.pages.dev/version.json` until it reports the commit that was
   built. A deploy that exits zero but serves an old commit fails the job.

Pull requests run the gate, which builds the bundle, but never deploy and do not need
Cloudflare secrets. A failed gate never triggers a deploy.

## One-time setup

Create a scoped Cloudflare API token:

1. Open <https://dash.cloudflare.com/profile/api-tokens>.
2. **Create Token** → **Custom token**.
3. Permissions: **Account** → **Cloudflare Pages** → **Edit**.
4. Account resources: include the account that owns `bankpipe`.
5. Create the token and copy it once.

Add two repository secrets in **Settings → Secrets and variables → Actions**:

| Secret | Value |
|---|---|
| `CLOUDFLARE_API_TOKEN` | the token from the step above |
| `CLOUDFLARE_ACCOUNT_ID` | the account ID from `wrangler whoami` |

The account ID is not sensitive, but keeping it as a secret means the workflow has one
place to read both values.

Then push to `main`, or open **Actions → deploy → Run workflow**. The first run should
finish with `production is <commit>`.

## Your database

The ledger is not on the Pages server. It is in the browser's IndexedDB under
`bankpipe.db.v1`, sealed with your passphrase. A deploy replaces static files on the
same origin; it does not clear or upload IndexedDB.

The Pages project secrets (`CLIENT_SECRET`, `COOKIE_KEY`) also persist across
deployments. `wrangler pages deploy` changes the assets, not the project configuration.

To be extra careful before a deploy, use **Settings → Backup → Back up now** and keep
the encrypted file. That is good practice anyway, not a requirement for this change.

## Rollback

Cloudflare dashboard → **Workers & Pages** → `bankpipe` → **Deployments** → pick the
previous deployment → **Rollback**. The database is unaffected because it never left the
browser.

## Manual fallback

If Actions is unavailable:

```bash
BP_COMMIT="$(git rev-parse --short HEAD)" bash scripts/build-pages.sh
cd build/pages
npx wrangler@4.153.0 pages deploy --project-name bankpipe --branch main --commit-dirty=true
```

Check `https://bankpipe.pages.dev/version.json` afterwards. Its `commit` field must match
`git rev-parse --short HEAD`.

## Secrets and limits

- The token is account-scoped, not a user OAuth token. Do not commit it.
- Wrangler 4.153 requires Node 22 or newer. The workflow uses Node 22; the manual
  fallback needs it too. The Wrangler version is pinned; bump it deliberately when
  Cloudflare changes the deploy format.
- The production verify polls for up to 90 seconds. A slow Cloudflare propagation can
  fail the job even when the deploy eventually succeeds; rerun the job or check the
  deployment URL.
- The workflow only deploys `main`. A manual run from another branch builds the bundle
  but skips the deploy step and runs outside the main deploy queue.
- Concurrency is applied at job level, so a failed or cancelled gate run that skips the
  deploy job never takes a queue slot from a pending healthy deploy.
- A manual run of the `deploy` workflow does not wait for the gate; use it only when the
  gate is unavailable or you explicitly intend to deploy the selected commit.
- A push that changes only `.github/workflows/gate.yml` runs the gate but does not deploy
  the app; the next app change deploys with the updated CI definition.
