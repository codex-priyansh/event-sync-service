import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { reconcileEvents } from '../src/reconcile.js';
import { normalizeDate, normalizeAttendee } from '../src/normalize.js';
import { createServer } from '../src/server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '..', 'data');
const rawCrm = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'crm_events.json'), 'utf-8'));
const rawCal = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'calendar_events.json'), 'utf-8'));

describe('Normalization helpers', () => {
  it('normalizes non-ISO MM-DD/YYYY dates', () => {
    const res = normalizeDate('03-15/2025');
    assert.equal(res.date, '2025-03-15');
    assert.ok(res.warning);
  });

  it('sanitizes [at] obfuscated emails and handles placeholders', () => {
    const emailRes = normalizeAttendee('raj.patel[at]atlasvc.com');
    assert.equal(emailRes.email, 'raj.patel@atlasvc.com');
    assert.ok(emailRes.warning);

    const placeholderRes = normalizeAttendee('external-guests');
    assert.equal(placeholderRes.email, null);
    assert.equal(placeholderRes.isPlaceholder, true);
  });
});

describe('Event reconciliation on assessment dataset', () => {
  const result = reconcileEvents(rawCrm, rawCal);

  it('produces expected summary counts', () => {
    assert.equal(result.summary.raw_crm_count, 20);
    assert.equal(result.summary.raw_calendar_count, 22);
    assert.equal(result.summary.in_source_duplicates_merged, 1);
    assert.equal(result.summary.matched_count, 17);
    assert.equal(result.summary.crm_only_count, 3);
    assert.equal(result.summary.calendar_only_count, 4);
    assert.equal(result.summary.total_unified_meetings, 24);
  });

  it('detects In-Person vs Zoom conflict for CRM-1002 / CAL-A2', () => {
    const m = result.meetings.find((x) => x.source_ids.crm.includes('CRM-1002'));
    assert.ok(m);
    assert.deepEqual(m.source_ids.calendar, ['CAL-A2']);
    assert.ok(m.conflicts.some((c) => c.field === 'meeting_type_and_location' && c.severity === 'high'));
  });

  it('deduplicates CAL-A5 and CAL-A6 and links them to CRM-1005', () => {
    const m = result.meetings.find((x) => x.source_ids.crm.includes('CRM-1005'));
    assert.ok(m);
    assert.equal(m.source_ids.calendar.length, 2);
    assert.ok(m.source_ids.calendar.includes('CAL-A5'));
    assert.ok(m.source_ids.calendar.includes('CAL-A6'));
    assert.ok(m.conflicts.some((c) => c.field === 'duplicate_time'));
  });

  it('matches CRM-1004 with UTC CAL-A4 and flags timezone ambiguity', () => {
    const m = result.meetings.find((x) => x.source_ids.crm.includes('CRM-1004'));
    assert.ok(m);
    assert.deepEqual(m.source_ids.calendar, ['CAL-A4']);
    assert.equal(m.fields.start_time, '14:00');
    assert.ok(m.conflicts.some((c) => c.field === 'start_time' && c.severity === 'medium'));
  });

  it('matches CRM-1008 despite malformed date 03-15/2025', () => {
    const m = result.meetings.find((x) => x.source_ids.crm.includes('CRM-1008'));
    assert.ok(m);
    assert.deepEqual(m.source_ids.calendar, ['CAL-A9']);
    assert.equal(m.fields.date, '2025-03-15');
  });

  it('detects Cancelled vs Confirmed conflict for CRM-1009 / CAL-A10', () => {
    const m = result.meetings.find((x) => x.source_ids.crm.includes('CRM-1009'));
    assert.ok(m);
    assert.deepEqual(m.source_ids.calendar, ['CAL-A10']);
    assert.equal(m.fields.status, 'Cancelled');
    assert.ok(m.conflicts.some((c) => c.field === 'status' && c.severity === 'high'));
  });

  it('matches CRM-1016 / CAL-A17 despite 2-hour time conflict', () => {
    const m = result.meetings.find((x) => x.source_ids.crm.includes('CRM-1016'));
    assert.ok(m);
    assert.deepEqual(m.source_ids.calendar, ['CAL-A17']);
    assert.ok(m.conflicts.some((c) => c.field === 'start_time' && c.severity === 'high'));
  });

  it('tracks single-source CRM-only and Calendar-only meetings', () => {
    const crmOnly = result.meetings.filter((m) => m.match_status === 'crm_only').flatMap((m) => m.source_ids.crm);
    const calOnly = result.meetings.filter((m) => m.match_status === 'calendar_only').flatMap((m) => m.source_ids.calendar);
    assert.deepEqual(crmOnly.sort(), ['CRM-1003', 'CRM-1010', 'CRM-1020']);
    assert.deepEqual(calOnly.sort(), ['CAL-A11', 'CAL-A18', 'CAL-A19', 'CAL-A3']);
  });
});

describe('REST API endpoints', () => {
  it('serves /api/meetings, /api/meetings/:id, and /api/sync', async () => {
    const server = createServer();
    await new Promise((resolve) => server.listen(0, resolve));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    try {
      const listRes = await fetch(`${base}/api/meetings?source=crm_only`);
      assert.equal(listRes.status, 200);
      const listData = await listRes.json();
      assert.equal(listData.count, 3);

      const firstId = listData.meetings[0].id;
      const detailRes = await fetch(`${base}/api/meetings/${firstId}`);
      assert.equal(detailRes.status, 200);
      const detailData = await detailRes.json();
      assert.equal(detailData.id, firstId);
      assert.ok(detailData.provenance);

      const notFound = await fetch(`${base}/api/meetings/DOES-NOT-EXIST`);
      assert.equal(notFound.status, 404);

      const syncRes = await fetch(`${base}/api/sync`, { method: 'POST' });
      assert.equal(syncRes.status, 200);
    } finally {
      server.close();
    }
  });
});
