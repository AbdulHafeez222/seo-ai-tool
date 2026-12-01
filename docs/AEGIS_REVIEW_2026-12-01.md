# Aegis review implementation — release candidate

This is a draft for review, not a deployed release. Approval is required before merging, deploying, changing production settings, or enabling live payments.

## Starting point

Read-only checks confirmed draft PR #5 (`codex/beta-hardening-2026-10-29`) at `3c6d9e6cac2bd39c02983a5d01aea19fb6bbbdbc`. Railway production's successful deployment `a0d6d5d2-5d7d-4205-874e-7f5b587c6f9d` reported the same commit. The new branch `codex/aegis-review-2026-12-01` starts there and targets the existing PR branch, preserving its beta improvements. The exact tested candidate commit is recorded in the draft PR description.

## Changes

- The dashboard stays at `/`, with its noindex directive reinforced by an HTTP header. Signed-out visitors see **Log in to scan** before any scan request. Login preserves the website, competitor URLs and keyword context, then requires explicit confirmation. HTTP 401 is handled before parsing the response body, retaining the form and prompting sign-in without the generic analysis/quota-retry error.
- `/sample-report.html` is public and uses only a static fixture. No suitable sanitized customer report was available in repository data, so it is clearly labeled illustrative and dated 2026-12-01. The fictional example.com report has two supported example fixes, unavailable measurements, and no Search Console observations. It performs no authentication, scan or quota calls.
- **Top 3 fixes** appears before diagnostic and score sections, using the existing evidence-based page actions. Each item identifies the affected URL, captured evidence, change, and verification. It never pads the list. Zero and unavailable scores remain distinct. Heuristic labels use **AI readiness score** and explain their limitations.
- Saved-report comparison retains existing ownership/page/project checks. Findings match by check plus affected element: unique DOM ID where available, otherwise semantic target and occurrence. Content checks record coverage and per-element results; HTTP samples retain URL/status outcomes. A failed or uncovered check cannot establish a fix. Older reports without coverage metadata, incompatible methodologies, and unknown sampled responses are shown as unavailable. New scans use analysis version `2026-12-01-issue-checks-v4`.
- `/welcome` is the canonical indexable public landing page, with product explanation, actual interface screenshots using the illustrative fixture, sample link, and signup. `/welcome.html` redirects to it. Signup opens the existing account flow at `/?signup=1`. Robots and sitemap expose the public landing, while private report/project APIs still require authentication. No private reports were published.
- New interface copy, sample and landing use the existing English, Urdu, Pashto and Arabic language system. Captured website evidence remains in its source language. Existing optional Search Console CSV and Google workflows remain separate and sourced.

## Verification

Commands use Node 22. Test MongoDB is restricted to the isolated loopback replica set `127.0.0.1:27019/seo_beta_acceptance`; tests never use production credentials or data.

- `npm run check`: JavaScript and inline syntax, handlers and lockfile checks pass.
- `npm test`: 81 tests, 75 pass; six database-dependent tests are skipped without the isolated URI and are executed separately below.
- `npm audit --omit=dev --audit-level=high`: zero vulnerabilities.
- Database acceptance command below: six tests pass, covering accounts/concurrent quotas, ownership/report persistence, free workflows, Google grant storage and disconnect, recovery, sandbox premium boundaries and deletion when premium collections do not exist.
- `node scripts/browser-acceptance.mjs`: real Chromium and HTTP APIs with isolated MongoDB. Signed-out desktop and Arabic mobile gate; retained URL/competitor/keyword after login; no automatic scan; expired-cookie prompt retains fields with no quota charge. Public landing and sample work without cookies; sample makes no private API requests. Dashboard stays noindex, landing returns index/follow with self-canonical, and private project/report APIs return 401.
- Browser comparison shows Fixed, Still present, New and unavailable issues; unit fixtures cover unique element IDs, changed image URLs, bounded coverage, method differences and timed-out URLs. Existing CSV import, Google OAuth/pull/disconnect fixtures, saved-report reopening, explicit fresh rescan and exports pass without extra workflow quota.
- Reports are checked at 1440px and 390px in en/ur/ps/ar without horizontal overflow. Print styles and PDFs are generated at both widths in each language, plus desktop English/mobile Arabic sample PDFs. The print command invokes the local print dialog. English PDF text extraction confirms findings and verification content. Public sample screenshots were visually inspected.
- `node scripts/backup-rehearsal.mjs`: encrypted isolated dump/restore passes; restored documents/indexes, report, password and encrypted grant verified; wrong key/tampering rejected; fixture databases cleaned up. No production backup claim is implied.

```sh
TEST_MONGODB_URI='mongodb://127.0.0.1:27019/seo_beta_acceptance?replicaSet=beta-test' \
  node --test test/database-acceptance.test.js test/free-workflows-acceptance.test.js \
  test/google-search-console-acceptance.test.js test/password-recovery-acceptance.test.js \
  test/premium-acceptance.test.js
```

Browser evidence is written to `work/browser-acceptance/` and existing CI uploads it. Regenerate the committed public screenshots deliberately with `UPDATE_PUBLIC_SCREENSHOTS=1`; ordinary acceptance runs write screenshots only to the evidence directory.

## Release boundaries and unverified items

No merge, deployment, production variable change, migration, live payment or paid AI call was performed. Website/PSI and Google provider responses are controlled fixtures; live Google consent, external page fetch variability and real provider billing are not verified by this work. Production smoke testing of this candidate must follow an approved deployment. Index eligibility is verified locally; actual Google indexing cannot be established before publication and crawling. Native-speaker review of translations and physical printer output are not verified. This work does not clear pre-existing commercial-launch requirements in the beta/premium release documents.
