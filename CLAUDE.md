# Timetracker — Project Notes

## CRITICAL RULES — READ FIRST

- **Always push directly to `master`** — `git push origin HEAD:master`. Never create a PR.
- **Feature parity** — every feature goes in both `src/index.html` and `tasks-web/index.html` (time tracking is the only desktop-only exception).
- **Never build locally** — never run `npm run dist` or `gh release create`. CI handles all releases automatically on push to master.

## Architecture

- **Desktop app**: `src/index.html` (Electron)
- **PWA**: `tasks-web/index.html` — deployed to GitHub Pages via `.github/workflows/deploy-web.yml` (triggers on changes to `tasks-web/`)
- **Shared Firestore backend**: both apps read/write the same Firebase project

## Feature parity rule

**All features must be implemented in both `src/index.html` AND `tasks-web/index.html`.**  
The only exception is **time tracking**, which is desktop-only.

When adding a new feature, always update both files and push — the deploy workflow handles the PWA automatically.

## PWA cache

The service worker cache version in `tasks-web/sw.js` must be bumped (e.g. `tt-tasks-v7` → `tt-tasks-v8`) whenever `tasks-web/index.html` changes, so users receive the update.

## Branding

The app is intended to be sold to other agencies, so never hard-code Nimble Panda (or any agency) details, colours or logos. Everything on a document comes from the brand profile. `src/invoice-template.js` holds the pure rendering functions used by the settings preview, invoice preview and PDF; `brandRef()` in `src/index.html` is the only place that knows where a profile is stored.

## Desktop builds & releases

**Releases are fully automatic — never build or publish manually.**

`.github/workflows/release.yml` fires on every push to `master` and:
1. Reads `major.minor` from `package.json` and appends the GitHub Actions run number as the patch (e.g. `1.0.47`) — **never manually bump the patch version**
2. Runs `npm run dist -- --publish always` to build and push assets to GitHub Releases
3. Rewrites `dist/latest.yml` with absolute GitHub Releases download URLs and commits it to `tasks-web/updates/` so the Pages CDN also has it

**Never run `npm run dist` or `gh release create` locally** — the CI will race you and one of you will 404.

The auto-updater uses `setFeedURL` in `src/main.js` pointing to GitHub Pages (`provider: 'generic'`). This is intentional — **do not remove it**. Without it, electron-updater hits the GitHub Releases API directly, which rate-limits and returns transient 404s. The CI patches `latest.yml` with absolute GitHub Releases download URLs before publishing to Pages, so the manifest check comes from Pages (reliable) and the `.exe` download comes from GitHub Releases (where it actually lives).

Just push to master. The CI does the rest.

## Claude connector

`claude-connector/` is a local MCP server that lets Claude Code on this PC use to-dos and ideas (setup in its README). It has its own `claude@` login, which `firestore.rules` limits: no deleting, and no time, proposals, invoices or settings. Rules are published by hand in the Firebase console.

## Firestore collections

- `customers` — name
- `projects` — name, customerId
- `tasks` — title, status, customerId, customerName, projectId, projectName, createdAt, inProgressAt, notes, claudeMovedAt (set when Claude changes the status, so the desktop app starts or stops the timer)
- `entries` — time log entries (desktop only); time on something under an idea also has itemId, itemText
- `ideas` — title, notes, status, createdAt, items (map of id → text, done, createdAt; older ones also have an unused kind)
- `proposals` — title, customerId, customerName, value, notes, status, createdAt
- `settings/app` — rates, contact details, invoice prefix, budget alerts (desktop only)
- `settings/brand` — logo, colour, font, layout, company/VAT/payment details (desktop only)
- `invoices` — (desktop only)
