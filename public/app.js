const summaryGrid = document.getElementById('summaryGrid');
const meetingList = document.getElementById('meetingList');
const detailPane = document.getElementById('detailPane');
const resultCount = document.getElementById('resultCount');
const syncedAtEl = document.getElementById('syncedAt');
const searchInput = document.getElementById('searchInput');
const sourceFilter = document.getElementById('sourceFilter');
const conflictFilter = document.getElementById('conflictFilter');
const syncBtn = document.getElementById('syncBtn');

let currentMeetings = [];
let selectedId = null;

function esc(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function sourceBadge(src) {
  const labels = {
    both: 'Both Sources',
    crm: 'CRM',
    calendar: 'Calendar',
    derived: 'Derived',
    none: 'Missing'
  };
  return `<span class="badge badge-${esc(src)}">${labels[src] || esc(src)}</span>`;
}

function matchStatusBadge(status) {
  if (status === 'matched') return '<span class="badge badge-both">Matched</span>';
  if (status === 'crm_only') return '<span class="badge badge-crm">CRM Only</span>';
  return '<span class="badge badge-calendar">Calendar Only</span>';
}

function renderSummary(summary) {
  const cards = [
    { value: summary.total_unified_meetings, label: 'Unified Meetings' },
    { value: summary.matched_count, label: 'Matched (CRM + Cal)' },
    { value: summary.crm_only_count, label: 'CRM Only' },
    { value: summary.calendar_only_count, label: 'Calendar Only' },
    { value: summary.meetings_with_conflicts, label: 'With Conflicts' },
    { value: summary.in_source_duplicates_merged, label: 'Duplicates Merged' }
  ];
  summaryGrid.innerHTML = cards
    .map(
      (c) => `
      <div class="stat-card">
        <div class="stat-value">${c.value}</div>
        <div class="stat-label">${esc(c.label)}</div>
      </div>`
    )
    .join('');
}

function renderList() {
  resultCount.textContent = `${currentMeetings.length} shown`;
  if (!currentMeetings.length) {
    meetingList.innerHTML = '<div class="empty-detail">No meetings match the current filters.</div>';
    return;
  }

  meetingList.innerHTML = currentMeetings
    .map((m) => {
      const f = m.fields;
      const isActive = m.id === selectedId ? 'active' : '';
      const clientText = f.client_name
        ? `${f.client_name}${f.client_company ? ` (${f.client_company})` : ''}`
        : 'Internal';
      const ids = [...m.source_ids.crm, ...m.source_ids.calendar].join(', ');
      const highCount = m.conflicts.filter((c) => c.severity === 'high').length;
      const conflictBadge = m.has_conflicts
        ? `<span class="badge badge-conflict-${highCount > 0 ? 'high' : 'medium'}">${m.conflicts.length} conflict${m.conflicts.length > 1 ? 's' : ''}</span>`
        : '';
      const statusBadge =
        f.status === 'Cancelled'
          ? '<span class="badge badge-cancelled">Cancelled</span>'
          : `<span class="badge badge-none">${esc(f.status)}</span>`;

      return `
        <div class="meeting-row ${isActive}" data-id="${esc(m.id)}">
          <div class="row-top">
            <div class="row-title">${esc(f.title || '(Untitled)')}</div>
            <span class="muted">${esc(m.id)}</span>
          </div>
          <div class="row-meta">
            <span>${esc(f.date || '?')} ${esc(f.start_time || 'TBD')}${f.end_time ? `–${esc(f.end_time)}` : ''}</span>
            <span>•</span>
            <span>${esc(clientText)}</span>
            <span>•</span>
            <span>${esc(f.location || 'No location')}</span>
          </div>
          <div class="row-badges">
            ${matchStatusBadge(m.match_status)}
            ${statusBadge}
            ${conflictBadge}
            <span class="muted">${esc(ids)}</span>
          </div>
        </div>`;
    })
    .join('');

  meetingList.querySelectorAll('.meeting-row').forEach((el) => {
    el.addEventListener('click', () => {
      selectedId = el.dataset.id;
      renderList();
      renderDetail(currentMeetings.find((m) => m.id === selectedId));
    });
  });
}

function formatVal(v) {
  if (v === null || v === undefined || v === '') return '<span class="muted">—</span>';
  if (Array.isArray(v)) {
    return v.length ? v.map(esc).join('<br>') : '<span class="muted">[]</span>';
  }
  return esc(v);
}

function renderDetail(m) {
  if (!m) {
    detailPane.innerHTML = '<div class="empty-detail">Select a meeting to inspect details.</div>';
    return;
  }

  const f = m.fields;
  const conflictsHtml = m.conflicts.length
    ? m.conflicts
        .map(
          (c) => `
          <div class="conflict-box ${esc(c.severity)}">
            <div><strong>${esc(c.field)}</strong> (${esc(c.severity)}): ${esc(c.message)}</div>
            <div class="muted" style="margin-top:4px">
              CRM: <code>${esc(c.crm_value)}</code> | Calendar: <code>${esc(c.calendar_value)}</code><br>
              Resolution: ${esc(c.resolution)}
            </div>
          </div>`
        )
        .join('')
    : '<p class="muted">No conflicts detected between sources.</p>';

  const provRows = Object.entries(m.provenance)
    .map(([field, info]) => {
      const unifiedVal = f[field];
      return `
        <tr>
          <td><strong>${esc(field)}</strong></td>
          <td>${sourceBadge(info.source)}</td>
          <td>${formatVal(unifiedVal)}</td>
          <td>${formatVal(info.crm_value)}</td>
          <td>${formatVal(info.calendar_value)}</td>
        </tr>`;
    })
    .join('');

  const matchReasonsHtml = m.match_reasons.length
    ? `<div class="section-title">Match Reasoning (Score: ${m.match_confidence}/100)</div>
       <ul class="note-list">${m.match_reasons.map((r) => `<li>${esc(r)}</li>`).join('')}</ul>`
    : '';

  const qualityHtml = m.data_quality_notes.length
    ? `<div class="section-title">Data Hygiene &amp; Normalization Notes</div>
       <ul class="note-list">${m.data_quality_notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>`
    : '';

  detailPane.innerHTML = `
    <div class="detail-header">
      <h2>${esc(f.title || '(Untitled)')}</h2>
      <div class="row-badges">
        ${matchStatusBadge(m.match_status)}
        <span class="badge badge-none">${esc(f.meeting_type)}</span>
        <span class="badge badge-none">${esc(f.status)}</span>
        ${f.is_recurring ? '<span class="badge badge-calendar">Recurring</span>' : ''}
      </div>
      <div class="muted" style="margin-top:6px">
        Unified ID: <strong>${esc(m.id)}</strong> |
        CRM: <strong>${m.source_ids.crm.join(', ') || 'None'}</strong> |
        Calendar: <strong>${m.source_ids.calendar.join(', ') || 'None'}</strong>
      </div>
    </div>

    <div class="section-title">Source Conflicts (${m.conflicts.length})</div>
    ${conflictsHtml}

    ${matchReasonsHtml}
    ${qualityHtml}

    <div class="section-title">Field-by-Field Provenance</div>
    <table class="provenance-table">
      <thead>
        <tr>
          <th>Field</th>
          <th>Source</th>
          <th>Unified Value</th>
          <th>CRM Value</th>
          <th>Calendar Value</th>
        </tr>
      </thead>
      <tbody>${provRows}</tbody>
    </table>

    <details>
      <summary class="btn" style="display:inline-block">Inspect Raw Source JSON</summary>
      <pre>${esc(JSON.stringify(m.raw, null, 2))}</pre>
    </details>
  `;
}

async function loadMeetings() {
  const params = new URLSearchParams();
  if (sourceFilter.value !== 'all') params.set('source', sourceFilter.value);
  if (conflictFilter.value !== 'all') params.set('hasConflicts', conflictFilter.value);
  if (searchInput.value.trim()) params.set('search', searchInput.value.trim());

  const res = await fetch(`/api/meetings?${params.toString()}`);
  const data = await res.json();

  syncedAtEl.textContent = `Last synced: ${new Date(data.synced_at).toLocaleString()}`;
  renderSummary(data.summary);
  currentMeetings = data.meetings;

  if (selectedId && !currentMeetings.some((m) => m.id === selectedId)) {
    selectedId = currentMeetings[0]?.id || null;
  } else if (!selectedId && currentMeetings.length) {
    selectedId = currentMeetings[0].id;
  }

  renderList();
  renderDetail(currentMeetings.find((m) => m.id === selectedId));
}

syncBtn.addEventListener('click', async () => {
  syncBtn.disabled = true;
  syncBtn.textContent = 'Syncing...';
  try {
    await fetch('/api/sync', { method: 'POST' });
    await loadMeetings();
  } finally {
    syncBtn.disabled = false;
    syncBtn.textContent = 'Re-sync Sources';
  }
});

searchInput.addEventListener('input', loadMeetings);
sourceFilter.addEventListener('change', loadMeetings);
conflictFilter.addEventListener('change', loadMeetings);

loadMeetings();
