import { isISODate } from '../domain/dates';
import { timeMinutes } from '../domain/intervals';
import type { Center, Session } from '../domain/models';

/** The one owner of the session CSV header; the template download and the parser both use it. */
export const sessionCsvColumns = ['kind', 'center', 'title', 'date', 'start', 'end', 'staff'] as const;
export const sessionCsvTemplate = `${sessionCsvColumns.join(',')}\n`;
/** Keeps one file inside the 64 KiB request envelope after JSON escaping and bounds preview and promotion work. */
export const maxSessionCsvBytes = 32 * 1024;
const maxSessionCsvRows = 500;

export interface SessionCsvRow extends Pick<Session, 'kind' | 'centerId' | 'title' | 'date' | 'start' | 'end' | 'timeZone' | 'requiredStaffCount'> { row: number }
export interface SessionCsvError { row: number | null; message: string }
export interface SessionCsvPlan { sessions: Array<SessionCsvRow>; skipped: Array<SessionCsvRow>; errors: Array<SessionCsvError> }

interface CsvRecord { row: number; fields: Array<string> }

/** RFC 4180 records; `row` is the file line where each record starts, so it matches a spreadsheet row. */
function parseRecords(text: string): Array<CsvRecord> | SessionCsvError {
  const records: Array<CsvRecord> = [];
  let fields: Array<string> = [];
  let value = '';
  let quoted = false;
  let line = 1;
  let start = 1;
  const endRecord = () => {
    fields.push(value);
    if (fields.length > 1 || fields[0]!.trim()) {records.push({ row: start, fields });}
    fields = []; value = ''; start = line;
  };
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    if (quoted) {
      if (char === '"' && text[index + 1] === '"') { value += '"'; index++; }
      else if (char === '"') {quoted = false;}
      else { if (char === '\n') {line++;} value += char; }
    } else if (char === '"') {quoted = true;}
    else if (char === ',') { fields.push(value); value = ''; }
    else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[index + 1] === '\n') {index++;}
      line++; endRecord();
    } else {value += char;}
  }
  if (quoted) {return { row: start, message: 'A quoted value is missing its closing quote.' };}
  endRecord();
  return records;
}

const sessionKey = (session: Pick<Session, 'kind' | 'centerId' | 'date' | 'start' | 'end'>) =>
  JSON.stringify([session.kind, session.centerId ?? null, session.date, session.start, session.end]);

const minutes = (value: string) => { try { return timeMinutes(value); } catch { return null; } };

/** Validates a whole session CSV against current centers and sessions; it never changes either. */
export function planSessionCsv(text: string, centers: ReadonlyArray<Center>, existing: ReadonlyArray<Session>, timeZone: string): SessionCsvPlan {
  const plan: SessionCsvPlan = { sessions: [], skipped: [], errors: [] };
  if (new TextEncoder().encode(text).byteLength > maxSessionCsvBytes) {
    plan.errors.push({ row: null, message: `The file is larger than ${maxSessionCsvBytes / 1024} KiB. Split it into smaller files.` });
    return plan;
  }
  const records = parseRecords(text.replace(/^\uFEFF/, ''));
  if (!Array.isArray(records)) { plan.errors.push(records); return plan; }
  const [head, ...rows] = records;
  const columns = head?.fields.map(name => name.trim().toLowerCase()) ?? [];
  const index = Object.fromEntries(sessionCsvColumns.map(name => [name, columns.indexOf(name)])) as Record<typeof sessionCsvColumns[number], number>;
  if (head?.row !== 1 || columns.length !== sessionCsvColumns.length || Object.values(index).some(position => position < 0)) {
    plan.errors.push({ row: 1, message: `Row 1 must be the header: ${sessionCsvColumns.join(',')}.` });
    return plan;
  }
  if (rows.length > maxSessionCsvRows) {
    plan.errors.push({ row: null, message: `The file has more than ${maxSessionCsvRows} session rows. Split it into smaller files.` });
    return plan;
  }
  // An active center wins over an inactive one with the same name.
  const centersByName = new Map([...centers].sort((a, b) => Number(a.active) - Number(b.active)).map(center => [center.name.trim().toLowerCase(), center] as const));
  const present = new Set(existing.map(sessionKey));
  const seen = new Map<string, number>();
  for (const { row, fields } of rows) {
    const fail = (message: string) => { plan.errors.push({ row, message }); };
    if (fields.length !== sessionCsvColumns.length) { fail(`Row has ${fields.length} values; expected ${sessionCsvColumns.length}.`); continue; }
    const value = (name: typeof sessionCsvColumns[number]) => fields[index[name]]!.trim();
    const errorCount = plan.errors.length;
    const kind = value('kind');
    if (kind !== 'center' && kind !== 'univ100') {fail('Kind must be center or univ100.');}
    const centerName = value('center');
    const center = centersByName.get(centerName.toLowerCase());
    if (kind === 'center' && !centerName) {fail('Center is required for a center session.');}
    else if (kind === 'center' && !center) {fail(`Center "${centerName}" does not match an active center.`);}
    else if (kind === 'center' && !center!.active) {fail(`Center "${centerName}" is inactive.`);}
    else if (kind === 'univ100' && centerName) {fail('Leave center blank for a univ100 class.');}
    if (!value('title')) {fail('Title is required.');}
    if (!isISODate(value('date'))) {fail('Date must be a real date in YYYY-MM-DD format.');}
    const start = minutes(value('start'));
    const end = minutes(value('end'));
    if (start === null) {fail('Start must be a 24-hour time in HH:MM format.');}
    if (end === null) {fail('End must be a 24-hour time in HH:MM format.');}
    if (start !== null && end !== null && end <= start) {fail('End must be after start.');}
    if (!['0', '1', '2'].includes(value('staff'))) {fail('Staff must be 0, 1 or 2.');}
    if (plan.errors.length > errorCount) {continue;}
    const session: SessionCsvRow = { row, kind: kind as Session['kind'], centerId: kind === 'center' ? center!.id : null, title: value('title'),
      date: value('date'), start: value('start'), end: value('end'), timeZone, requiredStaffCount: Number(value('staff')) };
    const key = sessionKey(session);
    const duplicate = seen.get(key);
    if (duplicate !== undefined) { fail(`Duplicates row ${duplicate}.`); continue; }
    seen.set(key, row);
    (present.has(key) ? plan.skipped : plan.sessions).push(session);
  }
  return plan;
}
