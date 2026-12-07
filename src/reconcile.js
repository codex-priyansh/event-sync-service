/**
 * Event reconciliation engine:
 * 1. Normalizes CRM & Calendar records
 * 2. Deduplicates in-source Calendar records (e.g., CAL-A5 & CAL-A6)
 * 3. Scores & matches CRM <-> Calendar pairs
 * 4. Merges fields with per-field provenance and structured conflict detection
 */

import {
  normalizeCrmRecord,
  normalizeCalendarRecord,
  tokenSimilarity,
  inferMeetingType
} from './normalize.js';

function timeToMinutes(hhmm) {
  if (!hhmm) return null;
  const [h, m] = hhmm.split(':').map(Number);
  return Number.isNaN(h) || Number.isNaN(m) ? null : h * 60 + m;
}

function normalizeLocationForCompare(loc) {
  if (!loc) return '';
  return loc
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isVirtualLocation(loc) {
  const l = (loc || '').toLowerCase();
  return /\b(zoom|teams|microsoft teams|google meet|webex)\b/.test(l) || l.includes('http');
}

/**
 * Deduplicate Calendar records that represent the same meeting within the Calendar source.
 * Criteria: same date, same organizer, >=1 shared external attendee, start time within 60 minutes.
 */
export function deduplicateCalendar(calRecords) {
  const used = new Set();
  const groups = [];

  for (let i = 0; i < calRecords.length; i++) {
    if (used.has(i)) continue;
    const base = calRecords[i];
    const group = [base];
    used.add(i);

    for (let j = i + 1; j < calRecords.length; j++) {
      if (used.has(j)) continue;
      const cand = calRecords[j];

      if (base.localEstDate !== cand.localEstDate) continue;
      if (base.organizerEmail !== cand.organizerEmail) continue;

      const minA = timeToMinutes(base.localEstTime);
      const minB = timeToMinutes(cand.localEstTime);
      if (minA === null || minB === null || Math.abs(minA - minB) > 60) continue;

      const extA = new Set(
        base.attendees
          .filter((a) => a.email && a.domainRoot !== 'firma')
          .map((a) => a.email)
      );
      const extB = new Set(
        cand.attendees
          .filter((a) => a.email && a.domainRoot !== 'firma')
          .map((a) => a.email)
      );

      let sharedExt = 0;
      for (const e of extA) {
        if (extB.has(e)) sharedExt++;
      }

      if (sharedExt > 0) {
        group.push(cand);
        used.add(j);
      }
    }

    if (group.length === 1) {
      groups.push({ primary: base, duplicates: [] });
    } else {
      // Pick the record with more attendees, or newer created_at as tie-breaker
      group.sort((a, b) => {
        if (b.attendees.length !== a.attendees.length) {
          return b.attendees.length - a.attendees.length;
        }
        return (b.createdAt || '').localeCompare(a.createdAt || '');
      });
      groups.push({ primary: group[0], duplicates: group.slice(1) });
    }
  }

  return groups;
}

/**
 * Score how likely a CRM record and a Calendar record represent the same meeting.
 */
export function scoreMatch(crm, cal) {
  if (!crm.date || !cal.localEstDate || crm.date !== cal.localEstDate) {
    return { score: 0, reasons: [] };
  }

  let score = 0;
  const reasons = [];

  // 1. Client / Attendee matching
  const isInternal = !crm.clientName && !crm.clientCompany;
  if (!isInternal) {
    const clientNameLower = (crm.clientName || '').toLowerCase().trim();
    const companyTokens = (crm.clientCompany || '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 2);

    const attendeeMatch = cal.attendees.some(
      (a) => a.name && clientNameLower && a.name === clientNameLower
    );
    if (attendeeMatch) {
      score += 50;
      reasons.push(`Client "${crm.clientName}" matches calendar attendee`);
    }

    const companyInTitleOrDomain =
      companyTokens.length > 0 &&
      (companyTokens.some((t) => cal.title.toLowerCase().includes(t)) ||
        cal.attendees.some((a) => a.domainRoot && companyTokens.some((t) => a.domainRoot.includes(t.slice(0, 5)))));

    if (companyInTitleOrDomain) {
      score += 25;
      reasons.push(`Company "${crm.clientCompany}" matches calendar title or attendee domain`);
    }

    // Special case: "Multiple" client (e.g. Closing Dinner)
    if (clientNameLower === 'multiple' && cal.attendees.length >= 3) {
      score += 20;
      reasons.push('Group event with multiple attendees');
    }
  } else {
    // Internal meeting: check if all attendees are internal and owner is organizer/attendee
    const allInternal =
      cal.attendees.length > 0 &&
      cal.attendees.every((a) => a.domainRoot === 'firma');
    if (allInternal) {
      score += 20;
      reasons.push('Both records are internal team meetings');
    }
  }

  // 2. Time matching
  const crmMin = timeToMinutes(crm.time);
  const calMin = timeToMinutes(cal.localEstTime);
  if (crmMin !== null && calMin !== null) {
    const diff = Math.abs(crmMin - calMin);
    if (diff === 0) {
      score += 25;
      reasons.push(cal.isUtc ? 'Exact time match after UTC-to-EST conversion' : 'Exact start time match');
    } else if (diff <= 30) {
      score += 18;
      reasons.push(`Close start time (${diff} min difference)`);
    } else if (diff <= 180) {
      score += 10;
      reasons.push(`Same-day time drift (${diff} min difference)`);
    } else {
      score -= 10;
    }
  } else if (crmMin === null) {
    score += 10;
    reasons.push('CRM time missing (matched on date & client)');
  }

  // 3. Subject / Title token similarity
  const titleSim = tokenSimilarity(crm.tokens, cal.tokens);
  if (titleSim > 0) {
    const pts = Math.round(titleSim * 25);
    score += pts;
    reasons.push(`Subject/title keyword overlap (${Math.round(titleSim * 100)}%)`);
  }

  // 4. Owner / Organizer / Attendee match
  if (crm.owner) {
    const ownerLower = crm.owner.toLowerCase();
    if (cal.organizerName === ownerLower) {
      score += 15;
      reasons.push(`Relationship owner "${crm.owner}" is calendar organizer`);
    } else if (cal.attendees.some((a) => a.name === ownerLower)) {
      score += 10;
      reasons.push(`Relationship owner "${crm.owner}" is in calendar attendees`);
    }
  }

  // 5. Location compatibility
  if (crm.location && cal.location) {
    const locA = normalizeLocationForCompare(crm.location);
    const locB = normalizeLocationForCompare(cal.location);
    if (locA && locB && (locA.includes(locB) || locB.includes(locA))) {
      score += 10;
      reasons.push('Matching location');
    }
  }

  return { score, reasons };
}

/**
 * Build a unified meeting object with per-field provenance and conflict detection.
 */
function buildUnifiedMeeting(index, crm, calGroup, matchInfo) {
  const id = `MTG-${String(index + 1).padStart(3, '0')}`;
  const cal = calGroup ? calGroup.primary : null;
  const calDupes = calGroup ? calGroup.duplicates : [];

  const conflicts = [];
  const dataQualityNotes = [];

  if (crm?.warnings?.length) {
    dataQualityNotes.push(...crm.warnings.map((w) => `[CRM ${crm.id}] ${w}`));
  }
  if (cal?.warnings?.length) {
    dataQualityNotes.push(...cal.warnings.map((w) => `[Cal ${cal.id}] ${w}`));
  }
  for (const d of calDupes) {
    dataQualityNotes.push(
      `In-source duplicate: Calendar ${d.id} (${d.time}, "${d.title}") merged into ${cal.id} (${cal.time}, "${cal.title}")`
    );
    if (d.warnings?.length) {
      dataQualityNotes.push(...d.warnings.map((w) => `[Cal ${d.id}] ${w}`));
    }
  }

  // Determine match status
  const matchStatus = crm && cal ? 'matched' : crm ? 'crm_only' : 'calendar_only';

  // Conflict detection when both sources are present
  if (crm && cal) {
    // 1. Time / Timezone conflicts
    if (cal.isUtc && crm.time === cal.localEstTime) {
      conflicts.push({
        field: 'start_time',
        severity: 'medium',
        crm_value: `${crm.date} ${crm.time} (local)`,
        calendar_value: `${cal.date} ${cal.time} UTC`,
        resolution: `Aligned to ${crm.time} EST (UTC-5)`,
        message: 'Calendar timestamp uses UTC (Z) while CRM uses naive local time.'
      });
    } else if (crm.time && cal.localEstTime && crm.time !== cal.localEstTime) {
      conflicts.push({
        field: 'start_time',
        severity: 'high',
        crm_value: crm.time,
        calendar_value: cal.localEstTime,
        resolution: `Showing Calendar time (${cal.localEstTime}) — verify with attendees`,
        message: `Start time mismatch: CRM lists ${crm.time}, Calendar lists ${cal.localEstTime}.`
      });
    }

    // Also check if a deduplicated calendar record had a different time
    for (const d of calDupes) {
      if (d.localEstTime !== cal.localEstTime) {
        conflicts.push({
          field: 'duplicate_time',
          severity: 'medium',
          crm_value: crm.time || 'N/A',
          calendar_value: `${cal.id}: ${cal.localEstTime} vs ${d.id}: ${d.localEstTime}`,
          resolution: `Kept newer/more complete ${cal.id} (${cal.localEstTime})`,
          message: `Duplicate calendar entries (${d.id} at ${d.localEstTime}, ${cal.id} at ${cal.localEstTime}).`
        });
      }
    }

    // 2. Meeting Type / Location conflict
    const crmIsVirtual = crm.meetingType === 'Virtual' || isVirtualLocation(crm.location);
    const calIsVirtual = cal.inferredType === 'Virtual' || isVirtualLocation(cal.location);

    if (
      crm.meetingType !== 'Internal' &&
      crm.location &&
      cal.location &&
      crmIsVirtual !== calIsVirtual
    ) {
      conflicts.push({
        field: 'meeting_type_and_location',
        severity: 'high',
        crm_value: `${crm.meetingType} (${crm.location})`,
        calendar_value: `${cal.inferredType} (${cal.location})`,
        resolution: `Flagged for review; Calendar has ${cal.location}`,
        message: `Mode conflict: CRM says ${crm.meetingType} ("${crm.location}"), Calendar says ${cal.inferredType} ("${cal.location}").`
      });
    } else if (crm.location && cal.location) {
      const normCrm = normalizeLocationForCompare(crm.location);
      const normCal = normalizeLocationForCompare(cal.location);
      if (normCrm !== normCal && !normCrm.includes(normCal) && !normCal.includes(normCrm)) {
        conflicts.push({
          field: 'location',
          severity: 'low',
          crm_value: crm.location,
          calendar_value: cal.location,
          resolution: `Using more specific value`,
          message: `Location wording differs: CRM "${crm.location}" vs Calendar "${cal.location}".`
        });
      }
    }

    // 3. Status conflict
    if (crm.status !== cal.status && !(crm.status === 'Completed' && cal.status === 'Confirmed') && !(crm.status === 'Scheduled' && cal.status === 'Confirmed')) {
      conflicts.push({
        field: 'status',
        severity: crm.status === 'Cancelled' || cal.status === 'Cancelled' ? 'high' : 'medium',
        crm_value: crm.status,
        calendar_value: cal.status,
        resolution: crm.status === 'Cancelled' ? 'Marked Cancelled (per CRM)' : `CRM: ${crm.status} / Calendar: ${cal.status}`,
        message: `Status conflict: CRM is "${crm.status}" while Calendar is "${cal.status}".`
      });
    }

    // 4. Owner vs Organizer mismatch
    if (crm.owner && cal.organizerName && crm.owner.toLowerCase() !== cal.organizerName) {
      conflicts.push({
        field: 'owner_organizer',
        severity: 'medium',
        crm_value: crm.owner,
        calendar_value: cal.organizerEmail,
        resolution: `Owner: ${crm.owner} (CRM), Organizer: ${cal.organizerEmail} (Calendar)`,
        message: `CRM relationship owner (${crm.owner}) differs from Calendar organizer (${cal.organizerEmail}).`
      });
    }
  }

  // Merge fields with per-field provenance
  const pickLongest = (a, b) => {
    if (a && !b) return { val: a, src: 'crm' };
    if (!a && b) return { val: b, src: 'calendar' };
    if (!a && !b) return { val: null, src: 'none' };
    if (a === b) return { val: a, src: 'both' };
    return a.length >= b.length ? { val: a, src: 'crm' } : { val: b, src: 'calendar' };
  };

  const titlePick = pickLongest(crm?.subject, cal?.title);
  const locPick = pickLongest(crm?.location, cal?.location);

  const resolvedDate = crm?.date || cal?.localEstDate || null;
  const resolvedStartTime = cal?.localEstTime || crm?.time || null;
  const resolvedStatus =
    crm?.status === 'Cancelled'
      ? 'Cancelled'
      : crm?.status || cal?.status || 'Unknown';

  const resolvedType =
    crm?.meetingType === 'Internal'
      ? 'Internal'
      : cal?.inferredType && cal.inferredType !== 'Unknown'
      ? cal.inferredType
      : crm?.meetingType || 'Unknown';

  const fields = {
    title: titlePick.val,
    date: resolvedDate,
    start_time: resolvedStartTime,
    end_time: cal?.endTimeEst || null,
    client_name: crm?.clientName || null,
    client_company: crm?.clientCompany || null,
    relationship_owner: crm?.owner || null,
    organizer: cal?.organizerEmail || null,
    attendees: cal ? cal.attendees.map((a) => a.email || a.raw) : [],
    meeting_type: resolvedType,
    location: locPick.val,
    status: resolvedStatus,
    notes: crm?.notes || null,
    calendar_description: cal?.description || null,
    is_recurring: cal?.isRecurring || false
  };

  const provenance = {
    title: {
      source: titlePick.src,
      crm_value: crm?.subject ?? null,
      calendar_value: cal?.title ?? null
    },
    date: {
      source: crm?.date && cal?.localEstDate ? 'both' : crm?.date ? 'crm' : 'calendar',
      crm_value: crm?.raw?.meeting_date ?? null,
      calendar_value: cal?.date ?? null
    },
    start_time: {
      source: cal?.localEstTime && crm?.time
        ? cal.localEstTime === crm.time ? 'both' : 'calendar'
        : cal?.localEstTime ? 'calendar' : crm?.time ? 'crm' : 'none',
      crm_value: crm?.time ?? null,
      calendar_value: cal?.time ? (cal.isUtc ? `${cal.time} UTC` : cal.time) : null
    },
    end_time: {
      source: cal?.endTimeEst ? 'calendar' : 'none',
      crm_value: null,
      calendar_value: cal?.endTimeEst ?? null
    },
    client_name: {
      source: crm?.clientName ? 'crm' : 'none',
      crm_value: crm?.clientName ?? null,
      calendar_value: null
    },
    client_company: {
      source: crm?.clientCompany ? 'crm' : 'none',
      crm_value: crm?.clientCompany ?? null,
      calendar_value: null
    },
    relationship_owner: {
      source: crm?.owner ? 'crm' : 'none',
      crm_value: crm?.owner ?? null,
      calendar_value: null
    },
    organizer: {
      source: cal?.organizerEmail ? 'calendar' : 'none',
      crm_value: null,
      calendar_value: cal?.organizerEmail ?? null
    },
    attendees: {
      source: cal ? 'calendar' : 'none',
      crm_value: null,
      calendar_value: cal ? cal.attendees.map((a) => a.email || a.raw) : null
    },
    meeting_type: {
      source: crm?.meetingType && cal?.inferredType
        ? crm.meetingType === resolvedType ? 'both' : 'derived'
        : crm?.meetingType ? 'crm' : cal?.inferredType ? 'calendar' : 'none',
      crm_value: crm?.meetingType ?? null,
      calendar_value: cal?.inferredType ?? null
    },
    location: {
      source: locPick.src,
      crm_value: crm?.location ?? null,
      calendar_value: cal?.location ?? null
    },
    status: {
      source: crm?.status && cal?.status
        ? crm.status === cal.status ? 'both' : resolvedStatus === crm.status ? 'crm' : 'calendar'
        : crm?.status ? 'crm' : 'calendar',
      crm_value: crm?.status ?? null,
      calendar_value: cal?.status ?? null
    },
    notes: {
      source: crm?.notes ? 'crm' : 'none',
      crm_value: crm?.notes || null,
      calendar_value: null
    },
    calendar_description: {
      source: cal?.description ? 'calendar' : 'none',
      crm_value: null,
      calendar_value: cal?.description || null
    }
  };

  return {
    id,
    match_status: matchStatus,
    match_confidence: matchInfo?.score ?? null,
    match_reasons: matchInfo?.reasons ?? [],
    source_ids: {
      crm: crm ? [crm.id] : [],
      calendar: cal ? [cal.id, ...calDupes.map((d) => d.id)] : []
    },
    fields,
    provenance,
    conflicts,
    has_conflicts: conflicts.length > 0,
    data_quality_notes: dataQualityNotes,
    raw: {
      crm: crm ? [crm.raw] : [],
      calendar: cal ? [cal.raw, ...calDupes.map((d) => d.raw)] : []
    }
  };
}

/**
 * Run the full reconciliation pipeline on raw CRM and Calendar arrays.
 */
export function reconcileEvents(rawCrmEvents, rawCalendarEvents) {
  const crmRecords = rawCrmEvents.map(normalizeCrmRecord);
  const calRecords = rawCalendarEvents.map(normalizeCalendarRecord);
  const calGroups = deduplicateCalendar(calRecords);

  // Build candidate pairs and sort by highest match score
  const candidates = [];
  for (let i = 0; i < crmRecords.length; i++) {
    for (let j = 0; j < calGroups.length; j++) {
      const { score, reasons } = scoreMatch(crmRecords[i], calGroups[j].primary);
      if (score >= 45) {
        candidates.push({ crmIdx: i, calIdx: j, score, reasons });
      }
    }
  }
  candidates.sort((a, b) => b.score - a.score);

  const matchedCrm = new Set();
  const matchedCal = new Set();
  const pairs = [];

  for (const cand of candidates) {
    if (matchedCrm.has(cand.crmIdx) || matchedCal.has(cand.calIdx)) continue;
    matchedCrm.add(cand.crmIdx);
    matchedCal.add(cand.calIdx);
    pairs.push({
      crm: crmRecords[cand.crmIdx],
      calGroup: calGroups[cand.calIdx],
      matchInfo: { score: Math.min(cand.score, 100), reasons: cand.reasons }
    });
  }

  for (let i = 0; i < crmRecords.length; i++) {
    if (!matchedCrm.has(i)) {
      pairs.push({ crm: crmRecords[i], calGroup: null, matchInfo: null });
    }
  }

  for (let j = 0; j < calGroups.length; j++) {
    if (!matchedCal.has(j)) {
      pairs.push({ crm: null, calGroup: calGroups[j], matchInfo: null });
    }
  }

  // Sort chronologically by date and start_time
  pairs.sort((a, b) => {
    const dateA = a.crm?.date || a.calGroup?.primary.localEstDate || '9999-99-99';
    const dateB = b.crm?.date || b.calGroup?.primary.localEstDate || '9999-99-99';
    if (dateA !== dateB) return dateA.localeCompare(dateB);

    const timeA = a.calGroup?.primary.localEstTime || a.crm?.time || '99:99';
    const timeB = b.calGroup?.primary.localEstTime || b.crm?.time || '99:99';
    return timeA.localeCompare(timeB);
  });

  const meetings = pairs.map((p, idx) =>
    buildUnifiedMeeting(idx, p.crm, p.calGroup, p.matchInfo)
  );

  const summary = {
    total_unified_meetings: meetings.length,
    raw_crm_count: rawCrmEvents.length,
    raw_calendar_count: rawCalendarEvents.length,
    matched_count: meetings.filter((m) => m.match_status === 'matched').length,
    crm_only_count: meetings.filter((m) => m.match_status === 'crm_only').length,
    calendar_only_count: meetings.filter((m) => m.match_status === 'calendar_only').length,
    meetings_with_conflicts: meetings.filter((m) => m.has_conflicts).length,
    in_source_duplicates_merged: calRecords.length - calGroups.length
  };

  return {
    synced_at: new Date().toISOString(),
    summary,
    meetings
  };
}
