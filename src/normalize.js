/**
 * Normalization and sanitization helpers for CRM and Calendar event records.
 */

const STOP_WORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'for', 'with', 'in', 'on', 'at', 'to', 'of',
  're', 'meeting', 'call', 'session', 'discussion', 'sync', 'review', 'update'
]);

/**
 * Parse a CRM meeting_date string into ISO YYYY-MM-DD.
 * Handles standard YYYY-MM-DD as well as malformed MM-DD/YYYY or MM/DD/YYYY.
 */
export function normalizeDate(rawDate) {
  if (!rawDate || typeof rawDate !== 'string') {
    return { date: null, warning: 'Missing meeting_date' };
  }
  const trimmed = rawDate.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return { date: trimmed, warning: null };
  }

  // Handle MM-DD/YYYY or MM/DD/YYYY or MM-DD-YYYY
  const mdyMatch = trimmed.match(/^(\d{2})[-/](\d{2})[-/](\d{4})$/);
  if (mdyMatch) {
    const [, month, day, year] = mdyMatch;
    const iso = `${year}-${month}-${day}`;
    return {
      date: iso,
      warning: `Normalized non-ISO date "${rawDate}" to "${iso}"`
    };
  }

  return { date: null, warning: `Unrecognized date format "${rawDate}"` };
}

/**
 * Parse a Calendar ISO timestamp (naive local or UTC 'Z').
 */
export function parseCalendarTimestamp(rawTs) {
  if (!rawTs || typeof rawTs !== 'string') {
    return { date: null, time: null, isUtc: false, localEstTime: null, warning: 'Missing timestamp' };
  }
  const trimmed = rawTs.trim();
  const isUtc = trimmed.endsWith('Z');
  const match = trimmed.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::\d{2})?(Z)?$/);
  if (!match) {
    return { date: null, time: null, isUtc, localEstTime: null, warning: `Unrecognized timestamp "${rawTs}"` };
  }

  const [, date, time] = match;
  let localEstTime = time;
  let localEstDate = date;

  if (isUtc) {
    // Convert UTC to US Eastern (EST = UTC-5) for comparison with naive local CRM times
    const d = new Date(trimmed);
    const estMs = d.getTime() - 5 * 60 * 60 * 1000;
    const estDate = new Date(estMs);
    localEstDate = estDate.toISOString().slice(0, 10);
    localEstTime = estDate.toISOString().slice(11, 16);
  }

  return {
    date,
    time,
    isUtc,
    localEstDate,
    localEstTime,
    warning: isUtc ? `Timestamp "${rawTs}" is in UTC (equivalent to ${localEstTime} EST)` : null
  };
}

/**
 * Sanitize an attendee string (fixes '[at]' obfuscation, flags non-email placeholders).
 */
export function normalizeAttendee(raw) {
  if (!raw || typeof raw !== 'string') {
    return { email: null, name: null, domain: null, raw, warning: 'Empty attendee entry' };
  }
  let cleaned = raw.trim();
  let warning = null;

  if (cleaned.includes('[at]')) {
    cleaned = cleaned.replace(/\[at\]/gi, '@');
    warning = `Sanitized malformed email "${raw}" -> "${cleaned}"`;
  }

  if (!cleaned.includes('@')) {
    return {
      email: null,
      name: cleaned.toLowerCase(),
      domain: null,
      raw,
      isPlaceholder: true,
      warning: `Non-email attendee placeholder "${raw}"`
    };
  }

  const [localPart, domainPart] = cleaned.toLowerCase().split('@');
  const name = localPart.replace(/[._-]+/g, ' ').trim();
  const domainRoot = domainPart.split('.')[0];

  return {
    email: cleaned.toLowerCase(),
    name,
    domain: domainPart,
    domainRoot,
    raw,
    isPlaceholder: false,
    warning
  };
}

/**
 * Infer meeting type ('Virtual', 'In-Person', 'Internal') from location and metadata.
 */
export function inferMeetingType(location, explicitType = null) {
  const loc = (location || '').toLowerCase();
  if (/\b(zoom|teams|microsoft teams|google meet|webex)\b/.test(loc) || loc.includes('http')) {
    return 'Virtual';
  }
  if (explicitType === 'Internal') return 'Internal';
  if (loc && !loc.includes('null')) {
    return 'In-Person';
  }
  return explicitType || 'Unknown';
}

/**
 * Normalize status strings to title case.
 */
export function normalizeStatus(status) {
  if (!status || typeof status !== 'string') return 'Unknown';
  const s = status.trim().toLowerCase();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/**
 * Tokenize text into meaningful lowercase keywords for fuzzy title/subject matching.
 */
export function tokenize(text) {
  if (!text || typeof text !== 'string') return [];
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 1 && !STOP_WORDS.has(w));
}

/**
 * Compute Jaccard similarity between two token arrays (0..1).
 */
export function tokenSimilarity(tokensA, tokensB) {
  if (!tokensA.length || !tokensB.length) return 0;
  const setA = new Set(tokensA);
  const setB = new Set(tokensB);
  let intersection = 0;
  for (const t of setA) {
    if (setB.has(t)) intersection++;
  }
  const union = new Set([...setA, ...setB]).size;
  return union === 0 ? 0 : intersection / union;
}

/**
 * Normalize a raw CRM record.
 */
export function normalizeCrmRecord(raw) {
  const warnings = [];
  const { date, warning: dateWarn } = normalizeDate(raw.meeting_date);
  if (dateWarn) warnings.push(dateWarn);

  if (!raw.meeting_time) {
    warnings.push('Missing meeting_time in CRM record');
  }
  if (!raw.location) {
    warnings.push('Missing location in CRM record');
  }

  return {
    source: 'crm',
    id: raw.crm_id,
    subject: raw.subject || '',
    clientName: raw.client_name || null,
    clientCompany: raw.client_company || null,
    owner: raw.relationship_owner || null,
    date,
    time: raw.meeting_time || null,
    meetingType: raw.meeting_type || inferMeetingType(raw.location),
    location: raw.location || null,
    notes: raw.notes || '',
    status: normalizeStatus(raw.status),
    createdAt: raw.created_at || null,
    tokens: tokenize(`${raw.subject || ''} ${raw.client_company || ''} ${raw.client_name || ''}`),
    warnings,
    raw
  };
}

/**
 * Normalize a raw Calendar record.
 */
export function normalizeCalendarRecord(raw) {
  const warnings = [];
  const start = parseCalendarTimestamp(raw.start_time);
  const end = parseCalendarTimestamp(raw.end_time);
  if (start.warning) warnings.push(start.warning);

  const attendees = [];
  for (const att of raw.attendees || []) {
    const parsed = normalizeAttendee(att);
    if (parsed.warning) warnings.push(parsed.warning);
    attendees.push(parsed);
  }

  if (!attendees.length) {
    warnings.push('Empty attendees list in Calendar record');
  }
  if (!raw.location) {
    warnings.push('Missing location in Calendar record');
  }

  const organizer = normalizeAttendee(raw.organizer);
  const inferredType = inferMeetingType(raw.location);

  return {
    source: 'calendar',
    id: raw.event_id,
    title: raw.title || '',
    organizerEmail: organizer.email,
    organizerName: organizer.name,
    attendees,
    date: start.date,
    time: start.time,
    isUtc: start.isUtc,
    localEstDate: start.localEstDate,
    localEstTime: start.localEstTime,
    endTime: end.time,
    endTimeEst: end.localEstTime,
    location: raw.location || null,
    inferredType,
    description: raw.description || '',
    isRecurring: Boolean(raw.is_recurring),
    status: normalizeStatus(raw.status),
    createdAt: raw.created_at || null,
    tokens: tokenize(raw.title || ''),
    warnings,
    raw
  };
}
