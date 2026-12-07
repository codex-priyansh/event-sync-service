# Event Sync Service

A full-stack Event Sync & Reconciliation Service that ingests meeting records from a CRM export (`/data/crm_events.json`) and a Calendar export (`/data/calendar_events.json`), reconciles records representing the same real-world meeting, surfaces field-level provenance and data conflicts, and serves the unified view over a REST API and web UI.

---

## Quick Start (Single Command)

**Prerequisites:** Node.js `>= 20.0.0` (verified on Node `v24.14.1`). Zero external npm dependencies are required.

```bash
npm start
```

Then open **http://localhost:3000** in your browser.

To run on a custom port:
```bash
PORT=4000 npm start
```

To run the automated test suite:
```bash
npm test
```

---

## Architecture & Project Structure

```
.
├── data/
│   ├── crm_events.json        # Source A: 20 CRM meeting records
│   └── calendar_events.json   # Source B: 22 Calendar event records
├── src/
│   ├── normalize.js           # Date/time normalization, email sanitization, type inference
│   ├── reconcile.js           # In-source dedup, cross-source scoring, provenance & conflict detection
│   ├── store.js               # In-memory store with disk ingestion & filtering
│   └── server.js              # Zero-dependency Node HTTP server (REST API + static UI)
├── public/
│   ├── index.html             # Single-page UI
│   ├── styles.css             # Clean layout & conflict/provenance badges
│   └── app.js                 # Search, filters, summary cards, provenance & conflict inspector
├── test/
│   └── reconcile.test.js      # Unit & API integration tests (node:test)
└── package.json
```

---

## REST API

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/api/health` | Health check and last sync timestamp |
| `GET` | `/api/meetings` | List unified meetings (supports `?source=matched\|crm_only\|calendar_only`, `?hasConflicts=true\|false`, `?status=...`, `?search=...`) |
| `GET` | `/api/meetings/:id` | Fetch a single unified meeting with full provenance, conflicts, and raw source payloads |
| `POST` | `/api/sync` | Re-ingest both JSON files from `/data/` and re-run reconciliation |

---

## Reconciliation Approach & Key Decisions

### 1. Ingestion & Normalization (`src/normalize.js`)
Real-world exports contain inconsistent formats. Before matching, every record is normalized while preserving the original raw payload for auditability:
- **Non-ISO Dates:** `CRM-1008` has `meeting_date: "03-15/2025"` (`MM-DD/YYYY`). `normalizeDate()` converts it to `2025-03-15` and logs a data-hygiene note.
- **Timezone Ambiguity (`Z` vs Naive Local):** Calendar timestamps are mostly naive local times (`2025-03-10T14:00:00`), except `CAL-A4` (`2025-03-13T19:00:00Z`), which is UTC. `parseCalendarTimestamp()` converts `Z` timestamps to EST (`UTC-5`) for matching (`14:00`), while flagging the timezone discrepancy so reviewers are aware.
- **Malformed & Non-Email Attendees:** `CAL-A16` contains `"raj.patel[at]atlasvc.com"` (sanitized to `@`), and `CAL-A20` contains `"external-guests"` (kept as a non-email placeholder without breaking email domain extraction).
- **Missing Fields:** `CRM-1007` (`meeting_time: null`), `CAL-A11` (`attendees: []`, `location: null`, `description: null`), and null locations are handled gracefully without penalizing valid matches.

### 2. In-Source Deduplication (`deduplicateCalendar` in `src/reconcile.js`)
`CAL-A5` ("Investor Update - Pinnacle", `11:00`, 2 attendees) and `CAL-A6` ("Pinnacle Group - Q1 Update", `11:30`, 3 attendees including CIO Sandra Mills) are two calendar entries for the same meeting (`CRM-1005`).
- **Decision:** Group Calendar events sharing the same date, organizer, at least one external attendee, and start times within 60 minutes. Keep the more complete/newer entry (`CAL-A6`) as primary, attach `CAL-A5` under `source_ids.calendar`, and surface the `11:00` vs `11:30` time difference as a conflict.

### 3. Cross-Source Matching (`scoreMatch` in `src/reconcile.js`)
Because CRM and Calendar records share no common ID, pairs on the same normalized date are scored using weighted signals (threshold `>= 45`, greedy 1-to-1 assignment):
- **Client / Attendee Match (+50):** CRM `client_name` matched against parsed attendee names (`"David Park"` ↔ `david.park@meridiancap.com`), plus company/domain/title overlap (+25) and group-event heuristics (`"Multiple"` ↔ 3+ attendees, +20).
- **Internal Meetings (+20):** CRM records with `client_name: null` match Calendar events where all attendees are internal (`@firma.com`) and subject/title tokens overlap.
- **Start Time (+25 exact / +18 within 30m / +10 within 3h or missing CRM time):** Allows matching rescheduled/drifted meetings like `CRM-1016` (`13:00`) ↔ `CAL-A17` (`15:00`) instead of splitting them into false singles.
- **Subject/Title Token Similarity (up to +25):** Jaccard similarity over meaningful keywords.
- **Owner / Organizer (+15) & Location (+10).**

On the provided dataset, this reconciles **20 CRM + 22 Calendar** records into **24 unified meetings**:
- **17 Matched** (including `CRM-1005` ↔ `CAL-A5` + `CAL-A6`)
- **3 CRM-only** (`CRM-1003`, `CRM-1010`, `CRM-1020`)
- **4 Calendar-only** (`CAL-A3`, `CAL-A11`, `CAL-A18`, `CAL-A19`)

### 4. Conflict Detection & Field Provenance
Rather than silently overwriting one source with another, the service preserves **per-field provenance** (`crm`, `calendar`, `both`, `derived`, `none`) and surfaces structured conflicts with severity (`high`, `medium`, `low`):
- **High:** Mode/location contradictions (`CRM-1002` In-Person NYC Office vs `CAL-A2` Zoom link), status contradictions (`CRM-1009` Cancelled vs `CAL-A10` Confirmed), and large time drifts (`CRM-1016` 13:00 vs `CAL-A17` 15:00).
- **Medium:** Timezone ambiguity (`CRM-1004` vs `CAL-A4`), duplicate calendar times (`CAL-A5` vs `CAL-A6`), and owner vs organizer differences (`CRM-1013` Sarah Chen vs `CAL-A14` Priya Sharma).
- **Low:** Minor location wording differences (`"The Palm - DC"` vs `"The Palm Restaurant"`).

### 5. Zero-Dependency Stack Choice
Using Node's built-in `node:http`, `node:fs`, `node:test`, and vanilla HTML/CSS/JS keeps the service completely self-contained with instant startup (`npm start`) and no build or dependency-install friction.

---

## Time Spent & Future Improvements

- **Time Spent:** ~1.5 hours (data exploration, normalization/reconciliation engine, REST API, provenance UI, unit tests, and documentation).
- **With More Time:**
  - Persist reconciled state and manual conflict-resolution overrides in SQLite/Postgres rather than in-memory.
  - Add an interactive "Resolve Conflict" action in the UI so sales ops can pin a preferred value.
  - Support configurable timezone rules per office location (e.g., `America/New_York` DST-aware conversion instead of fixed EST `UTC-5`).
