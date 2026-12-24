# Incident Reports — Lead Desk

This document records the six production incidents investigated and resolved in the Lead Desk application.

---

## Incident 1 (Bug 1): Late-Night Leads Missing from Next Morning's Summary

- **Observed Problem**: Leads submitted late at night in India Standard Time (IST) were missing from the next morning's daily summary email triggered by `POST /api/internal/digest`.
- **Root Cause**: In `server/lib/digest.js`, `digestWindow(now)` computed `ymd` for yesterday in IST (`+05:30`), but constructed `start` as `new Date(\`${ymd}T00:00:00\`)` without a timezone offset, while `end` used `+05:30`. When the server ran in a non-IST timezone (such as UTC), `start` was parsed in local/UTC time rather than IST, shifting the start boundary.
- **Investigation**: Inspected `server/lib/digest.js` (`digestWindow` and `runDigest`) and `server/migrations/001_init.sql` (which stores `leads.created_at` as UTC ISO-8601 strings). Confirmed `start` lacked `+05:30`.
- **Implemented Fix**:
  - `server/lib/digest.js`: Updated `start` in `digestWindow` to `new Date(\`${ymd}T00:00:00+05:30\`)` so both boundaries are explicitly IST and timezone-independent.
- **Regression Test**:
  - `test/leads.test.js` (`digest includes leads across the full IST day without gaps or overlaps`): Verifies leads at `00:00:00.000+05:30`, `23:59:00.000+05:30`, and `23:59:59.999+05:30` are included in that IST day's digest, a lead at `00:01:00.000+05:30` the next day is excluded from the previous day and included in the next day, and adjacent `digestWindow()` boundaries are contiguous (`1` ms apart).

---

## Incident 2 (Bug 2): "Leads today" Counter Resetting on the Live Site

- **Observed Problem**: The "Leads today" counter on the dashboard reset unexpectedly on the live AWS Lambda deployment.
- **Root Cause**: In `server/app.js`, `leadsToday` and `counterDay` were stored in process memory (`let leadsToday = 0;`). On AWS Lambda, multiple instances run concurrently and idle instances are shut down, so each cold start or separate instance started with `leadsToday = 0`.
- **Investigation**: Inspected `server/app.js` (`leadsToday`, `counterDay`, `POST /api/leads`, `GET /api/stats`) and `README.md` (which documents multi-instance AWS Lambda and a shared hosted SQLite database).
- **Implemented Fix**:
  - `server/app.js`: Removed the in-memory `leadsToday` and `counterDay` variables and the increment logic in `POST /api/leads`. Updated `GET /api/stats` to query `SELECT COUNT(*) AS count FROM leads WHERE created_at >= ? AND created_at <= ?` using explicit IST (`+05:30`) day boundaries derived from `clock()`.
- **Regression Tests**:
  - `test/leads.test.js` (`GET /api/stats counts today IST leads across instances and excludes previous IST day`): Verifies previous IST day leads are excluded and two separate `createApp` instances sharing a database return the same count.
  - `test/leads.test.js` (`GET /api/stats persists across separate SQLite connections to the same file`): Verifies two independent `openDb` connections to the same SQLite file return the same persisted count.

---

## Incident 3 (Bug 3): Slow Leads List with Hundreds of Leads

- **Observed Problem**: `GET /api/leads` became slow as the number of leads grew (e.g., 400 seeded leads).
- **Root Cause**: `GET /api/leads` in `server/app.js` executed an N+1 query pattern: 1 query to fetch `leads`, followed by up to 2 additional queries per lead inside `leads.map(...)` (one for `users.name` and one for `COUNT(*) FROM notes`). In production, each query is a network round trip.
- **Investigation**: Inspected `server/app.js` (`GET /api/leads`) and `server/migrations/001_init.sql` / `002_notes.sql`.
- **Implemented Fix**:
  - `server/app.js`: Replaced the per-lead queries in `GET /api/leads` with a single SQL query using `LEFT JOIN users ON users.id = leads.owner_id`, a `LEFT JOIN` to a pre-aggregated `notes` count subquery (`GROUP BY lead_id`), and `COALESCE(note_counts.count, 0) AS notes_count`, while preserving `WHERE ${scope.where}` and `ORDER BY leads.created_at DESC`.
- **Regression Test**:
  - `test/leads.test.js` (`GET /api/leads returns owner_name and notes_count in a constant number of queries`): Verifies `owner_name` (assigned and `null`), `notes_count` (`0`, `1`, and `3` notes without duplicate rows), and that `db.prepare` is called a constant number of times (2: auth lookup + 1 leads query) for 25 leads.

---

## Incident 4 (Bug 4): Sales Managers Accessing Leads from Other Teams

- **Observed Problem**: Sales managers could view and add notes to leads belonging to the Accounts team.
- **Root Cause**:
  1. In `server/lib/access.js`, `leadScope(user)` grouped `manager` with `admin` (`if (user.role === 'admin' || user.role === 'manager') return { where: '1 = 1', params: [] };`), granting managers access to all teams.
  2. In `server/app.js`, `GET /api/leads/:id` and `POST /api/leads/:id/notes` only checked `requireUser` and did not apply `leadScope(req.user)`.
- **Investigation**: Inspected `server/lib/access.js` and `server/app.js` (`GET /api/leads`, `GET /api/leads/:id`, `POST /api/leads/:id/notes`).
- **Implemented Fix**:
  - `server/lib/access.js`: Restricted `1 = 1` to `admin` only, scoped `manager` to `leads.team = ?` with `[user.team]`, and preserved `member` team/ownership scoping.
  - `server/app.js`: Applied `leadScope(req.user)` to `GET /api/leads/:id` and `POST /api/leads/:id/notes`, returning `404` when a lead is outside the user's permitted scope.
- **Regression Tests**:
  - `test/leads.test.js` (`sales manager sees only sales leads and gets 404 for accounts leads`): Verifies a sales manager sees only sales leads, receives `404` on Accounts lead detail and note creation, and an admin still sees both teams.
  - `test/leads.test.js` (`member access is restricted to own or unassigned leads in their team`): Verifies members can access their own and unassigned team leads, but receive `404` on another member's assigned lead.

---

## Incident 5 (Bug 5): Existing Lead Notes Disappearing After Migration

- **Observed Problem**: After applying database migration `003_notes_content.sql`, notes on existing leads appeared empty.
- **Root Cause**: `server/migrations/003_notes_content.sql` added `content TEXT` (which initializes to `NULL` for existing rows) and then ran `UPDATE notes SET content = body WHERE content IS NOT NULL;`, which matched zero existing rows. `GET /api/leads/:id` in `server/app.js` selects `notes.content AS text`, so existing notes returned `null`. Because `schema_migrations` records `003_notes_content.sql` as already applied, editing `003` would not fix already-migrated databases.
- **Investigation**: Inspected `server/migrations/002_notes.sql`, `server/migrations/003_notes_content.sql`, `server/db.js`, and `server/app.js`.
- **Implemented Fix**:
  - `server/migrations/004_backfill_notes_content.sql`: Added a new migration running `UPDATE notes SET content = body WHERE content IS NULL AND body IS NOT NULL;` without modifying `003_notes_content.sql`.
- **Regression Test**:
  - `test/leads.test.js` (`migration 004 preserves existing note content from body`): Applies `001_init.sql` and `002_notes.sql`, inserts a note using `body`, runs `migrate(db)`, and verifies `notes.content` preserves the original `body` text.

---

## Incident 6 (Bug 6): Duplicate Leads and Duplicate Thank-You Messages

- **Observed Problem**: Double-tapping Send on slow connections created duplicate lead records and sent duplicate thank-you emails.
- **Root Cause**:
  1. `web/src/EnquiryForm.jsx` did not disable the submit button while `POST /api/leads` was in flight.
  2. `server/app.js` (`POST /api/leads`) called `mailer.send()` before `INSERT INTO leads` and never checked `submission_id` for duplicates.
  3. `server/migrations/001_init.sql` had no uniqueness constraint on `leads.submission_id`.
- **Investigation**: Inspected `web/src/EnquiryForm.jsx`, `server/app.js`, `server/migrations/001_init.sql`, and `server/lib/mailer.js`.
- **Implemented Fix**:
  - `server/migrations/005_unique_submission_id.sql`: Added `CREATE UNIQUE INDEX idx_leads_submission_id ON leads(submission_id) WHERE submission_id IS NOT NULL;`.
  - `server/app.js`: Moved `INSERT INTO leads` before `mailer.send()`. On `UNIQUE constraint failed: leads.submission_id`, returns `200` with `{ id: existing.id }` without incrementing stats or sending another email. If `mailer.send()` fails after `INSERT`, the lead remains saved in `leads` and a retry with the same `submission_id` returns `200` with the existing lead ID (email delivery is not guaranteed if the provider fails).
  - `web/src/EnquiryForm.jsx`: Added `submitting` state, disabled `<button type="submit" disabled={submitting}>` during submission, and reset `submitting` in `finally`.
- **Regression Tests**:
  - `test/leads.test.js`: Added tests for sequential duplicate `submission_id`s, concurrent duplicate `submission_id`s (`201` and `200` with same ID, 1 lead, 1 email), distinct/missing `submission_id`s, and email failure preserving the inserted lead without resending on retry.
