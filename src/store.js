import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { reconcileEvents } from './reconcile.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DATA_DIR = path.resolve(__dirname, '..', 'data');

export class EventStore {
  constructor(dataDir = DEFAULT_DATA_DIR) {
    this.dataDir = dataDir;
    this.state = null;
    this.sync();
  }

  sync() {
    const crmPath = path.join(this.dataDir, 'crm_events.json');
    const calPath = path.join(this.dataDir, 'calendar_events.json');

    const rawCrm = JSON.parse(fs.readFileSync(crmPath, 'utf-8'));
    const rawCal = JSON.parse(fs.readFileSync(calPath, 'utf-8'));

    this.state = reconcileEvents(rawCrm, rawCal);
    return this.state;
  }

  getAll({ status, hasConflicts, source, search } = {}) {
    let items = this.state.meetings;

    if (source && source !== 'all') {
      items = items.filter((m) => m.match_status === source);
    }
    if (hasConflicts === 'true' || hasConflicts === true) {
      items = items.filter((m) => m.has_conflicts);
    } else if (hasConflicts === 'false' || hasConflicts === false) {
      items = items.filter((m) => !m.has_conflicts);
    }
    if (status && status !== 'all') {
      items = items.filter(
        (m) => m.fields.status.toLowerCase() === status.toLowerCase()
      );
    }
    if (search && search.trim()) {
      const q = search.trim().toLowerCase();
      items = items.filter((m) => {
        const haystack = [
          m.id,
          m.fields.title,
          m.fields.client_name,
          m.fields.client_company,
          m.fields.relationship_owner,
          m.fields.organizer,
          m.fields.location,
          ...m.source_ids.crm,
          ...m.source_ids.calendar
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        return haystack.includes(q);
      });
    }

    return {
      synced_at: this.state.synced_at,
      summary: this.state.summary,
      count: items.length,
      meetings: items
    };
  }

  getById(id) {
    return this.state.meetings.find((m) => m.id === id) || null;
  }
}
