# Contributing

Thank you for helping. A pull request is checked by CI before anyone looks at it, and you can run the same checks yourself.

## Run the checks

```sh
npm ci
npm run typecheck      # server, web and tests
npm test               # unit tests (Node 22.18+ or 24.11+)
npm run build
npm run test:e2e       # screen tests in a real browser (see below)
```

`npm run test:e2e` needs a Chromium from Playwright once (`npx playwright-core install chromium-headless-shell`; WebKit too for the iPhone checks: `npx playwright-core install --with-deps webkit`). When a Paseo daemon and the Kiro CLI are installed it also creates two quick agents and checks the chat screens; without them (as in CI) those screens are skipped and the rest run. Everything the test creates is removed afterwards.

The storage tests can run against real databases: set `HUB_TEST_DATABASE_URLS` (a space-separated list of `postgres://` or `mysql://` URLs for empty databases) and run `node --import tsx --test --test-concurrency=1 test/storage-contract.test.ts test/storage.test.ts`.

## What CI runs

`.github/workflows/ci.yml` on every pull request and push to `main`: typecheck, unit tests and build on Node 22 and 24; the screen tests; the storage tests against PostgreSQL and MySQL; `npm audit` (high and above). It uses no secrets, so a pull request from a fork gets the same checks.

## Pull requests

- One change per pull request, with a test for what it does. A bug fix has a test that fails without the fix.
- The UI is Korean and is checked at desktop, dark and phone sizes (and iPhone in WebKit): a new screen needs to fit the screen tests' rules (one screen tall, no sideways scroll, fields at 16px or more).
- Do not put hostnames, addresses, tokens or any other detail of your own setup in the code, tests or docs.
- A user-visible change adds an entry at the top of `HUB_NOTES` in `web/patchnotes.ts` and, when the maintainer releases it, bumps `package.json` to the same version (a test checks they match).

## Releases

The maintainer tags a version (`v1.2.3`) on `main`. `.github/workflows/release.yml` checks that the tag is the version in `package.json`, tests, builds the image for amd64 and arm64, starts it once, and publishes `ghcr.io/tkfka1/paseo-agent-hub:1.2.3`, `:latest` and `:<commit>`. The GitHub release carries the patch notes.
