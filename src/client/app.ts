import { compareSchedule } from '../shared/domain/schedule-diff';
import { ApiClient, ApiError } from './api';
import type { Candidate, Session, Shortfall, Volunteer, VolunteerChangeKind } from '../shared/domain/models';
import { formatSessionTitle } from '../shared/domain/session-label';
import { groupWeeklyScheduleRows, ruleDescriptions, shortfallText } from '../shared/domain/schedule-presentation';
import { proposalSearch, publicationRequest } from '../shared/domain/schedule-proposal';
import type { Proposal } from '../shared/domain/schedule-proposal';
import type { GroupedScheduleRow, ScheduleOccurrence } from '../shared/domain/schedule-presentation';
import { instantMilliseconds, sessionsStartingAfter } from '../shared/domain/availability';
import { RuleViolationsSchema } from '../shared/api/schemas';
import type { ResultOf } from '../shared/api/schemas';
import { maxSessionCsvBytes, sessionCsvTemplate } from '../shared/imports/sessionsCsv';
import { Schema } from 'effect';

declare global {
  interface Window { google?: { accounts: { id: { initialize(options: { client_id: string; callback: (response: { credential: string }) => void }): void; renderButton(element: HTMLElement, options: Record<string, unknown>): void; disableAutoSelect(): void } } } }
}
let api: ApiClient;
let app: HTMLDivElement;
let clientFetch: typeof fetch;
let confirmAction: (message: string) => boolean;
let promptAction: (message: string) => string | null;
const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const rosterOptionCollator = new Intl.Collator(undefined, { sensitivity: 'base' });
let zone = 'America/New_York';
let me: ResultOf<'session.me'> | undefined;
let activeTab = '';
let pageGeneration = 0;
let viewEdits = 0;
let status: HTMLElement;
let content: HTMLElement;
let nav: HTMLElement;
let signingIn = false;
const hasUnsavedWork = () => !!content.querySelector('form[data-dirty="true"]') || content.dataset.reviewing === 'true';
const syncTime = (value: string | null) => value ? new Intl.DateTimeFormat('en-US', { timeZone: zone, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(value)) : 'Not yet checked';

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text = '', className = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag); node.textContent = text; node.className = className; return node;
}
function append(parent: HTMLElement, ...nodes: Array<HTMLElement | string>) { parent.append(...nodes); return parent; }
function button(label: string, action: () => void | Promise<void>, kind = '') {
  const node = el('button', label, kind); node.type = 'button'; node.addEventListener('click', () => { void execute(action, node); }); return node;
}
async function execute(action: () => void | Promise<void>, control?: HTMLButtonElement) {
  if (control) {control.disabled = true;}
  status.textContent = ''; status.className = 'status';
  try { await action(); }
  catch (error) {
    if (error instanceof ApiError && error.code === 'UNAUTHORIZED') {signOut();}
    status.className = 'status error';
    status.textContent = error instanceof ApiError && error.code === 'STALE_REVISION'
      ? 'The schedule or availability changed while you were working. Reload this view, review the latest information, and submit again.'
      : error instanceof ApiError ? error.message : 'Something went wrong. Please reload and try again.';
    status.focus();
  } finally { if (control) {control.disabled = false;} }
}
function notify(message: string) { status.className = 'status success'; status.textContent = message; }
function card(title: string, description?: string) {
  const node = el('section', '', 'card'); append(node, el('h2', title)); if (description) {node.append(el('p', description, 'muted'));} return node;
}
function panelToolbar(panel: HTMLElement, control: HTMLElement) {
  const toolbar = el('div', '', 'panel-toolbar'); const heading = el('div', '', 'panel-heading');
  const title = panel.querySelector(':scope > h2'); const description = panel.querySelector(':scope > .muted');
  if (title) {heading.append(title);} if (description) {heading.append(description);}
  append(toolbar, heading, control); panel.prepend(toolbar);
}
function statusPill(value: string) {
  const tone = ['cancelled', 'failed'].includes(value) ? ' session-status-cancelled'
    : ['confirmed', 'completed', 'available'].includes(value) ? ' session-status-success' : '';
  return el('span', value, `session-status${tone}`);
}
function empty(parent: HTMLElement, message: string) { parent.append(el('p', message, 'empty')); }
function field(label: string, control: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement) {
  const wrapper = el('label', '', 'field'); append(wrapper, el('span', label), control); return wrapper;
}
function input(type: string, value = '', required = true) { const node = el('input'); node.type = type; node.value = value; node.required = required; return node; }
function select(options: Array<[string, string]>, value?: string) { const node = el('select'); options.forEach(([key, label]) => { const option = el('option', label); option.value = key; node.append(option); }); if (value !== undefined) {node.value = value;} return node; }
function markDirty(node: HTMLFormElement) { node.dataset.dirty = 'true'; viewEdits++; }
function form(parent: HTMLElement, label: string, action: () => Promise<void>) {
  const node = el('form', '', 'form'); const submit = el('button', label); submit.type = 'submit';
  for (const event of ['input', 'change']) {node.addEventListener(event, () => markDirty(node));}
  node.addEventListener('submit', event => { event.preventDefault(); if (node.reportValidity()) {void execute(action, submit);} });
  parent.append(node); return { node, submit };
}
function validRange(start: HTMLInputElement, end: HTMLInputElement) { end.setCustomValidity(start.value < end.value ? '' : 'End time must be later than start time.'); return end.reportValidity(); }
function table(headers: Array<string>, rows: Array<Array<HTMLElement | string>>) {
  const wrapper = el('div', '', 'table-scroll'); const node = el('table'); const head = el('thead'); const heading = el('tr');
  wrapper.tabIndex = 0; wrapper.setAttribute('role', 'region'); wrapper.setAttribute('aria-label', `Table with ${headers.join(', ')} columns`);
  headers.forEach(title => { const cell = el('th', title); cell.scope = 'col'; heading.append(cell); }); head.append(heading); node.append(head);
  const body = el('tbody'); rows.forEach(row => { const line = el('tr'); row.forEach(value => { const cell = el('td'); cell.append(value); line.append(cell); }); body.append(line); }); node.append(body); wrapper.append(node); return wrapper;
}
const timeText = (time: string) => {
  const [hours, minutes] = time.split(':');
  const hour = Number(hours);
  return `${hour % 12 || 12}:${minutes} ${hour < 12 ? 'AM' : 'PM'}`;
};
const timeRange = (start: string, end: string) => `${timeText(start)}–${timeText(end)}`;
const sessionText = (session: Session, centers: ResultOf<'volunteer.dashboard'>['centers']) => `${formatSessionTitle(session, centers)} · ${session.date} · ${timeRange(session.start, session.end)}`;
const unfilledPlaces = (session: Session, assignedCount: number) => session.status === 'cancelled' ? 0 : Math.max(0, session.requiredStaffCount - assignedCount);
const names = (ids: ReadonlyArray<string>, volunteers: ReadonlyArray<Volunteer>) => ids.map(id => volunteers.find(volunteer => volunteer.id === id)?.name ?? 'Volunteer').join(', ') || '—';
const compareRoster = (left: Pick<Volunteer, 'id' | 'name' | 'email'>, right: Pick<Volunteer, 'id' | 'name' | 'email'>) =>
  rosterOptionCollator.compare(left.name, right.name)
    || rosterOptionCollator.compare(left.email, right.email)
    || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
const sortedRosterOptions = (volunteers: ResultOf<'admin.sync.read'>['volunteers']) => [...volunteers]
  .sort(compareRoster)
  .map(volunteer => [volunteer.id, `${volunteer.name} (${volunteer.email})`] as [string, string]);

function shell() {
  app.replaceChildren();
  const header = el('header', '', 'header'); const brand = el('div', '', 'brand');
  const logo = el('img', '', 'brand-logo'); logo.src = '/umd-mindfulness-icon.svg'; logo.alt = ''; logo.width = 96; logo.height = 60;
  const badge = el('div', '', 'brand-badge'); badge.append(logo);
  append(brand, badge, el('div', 'UMD Mindfulness Society', 'brand-name'));
  const identity = el('div', '', 'identity'); if (me) {append(identity, el('span', me.user.email), button('Sign out', signOut, 'quiet'));}
  append(header, brand, identity); app.append(header);
  const main = el('main');
  if (me) {main.append(el('h1', 'Volunteer scheduling', 'sr-only'));}
  else { const intro = el('div', '', 'intro'); intro.append(el('h1', 'Volunteer scheduling')); main.append(intro); }
  status = el('div', '', 'status'); status.role = 'alert'; status.tabIndex = -1; main.append(status);
  nav = el('nav', '', 'tabs'); nav.setAttribute('aria-label', 'Workspace'); main.append(nav); content = el('div', '', 'content'); main.append(content); app.append(main);
}
function signOut() { pageGeneration++; api.signOut(); me = undefined; activeTab = ''; window.google?.accounts.id.disableAutoSelect(); shell(); void signInView(); }
async function signInView() {
  content.classList.add('signin-workspace');
  const panel = card('Welcome back', 'Use your society-approved Google account to continue.'); panel.classList.add('signin-panel'); content.append(panel);
  const target = el('div', '', 'google-signin'); panel.append(target);
  let clientId = '';
  try {
    const response = await clientFetch('/client-config'); if (!response.ok) {throw new Error();}
    const config = await response.json() as { oauthClientId?: unknown; timeZone?: unknown };
    if (typeof config.timeZone === 'string') {zone = config.timeZone;}
    if (typeof config.oauthClientId === 'string') {clientId = config.oauthClientId;}
  } catch { empty(panel, 'Sign-in configuration is unavailable. Please reload.'); return; }
  if (!clientId || clientId.includes('placeholder') || clientId.includes('operator') || clientId.startsWith('replace-with-')) { empty(panel, 'Google sign-in is not configured yet. Contact your coordinator.'); return; }
  let attempts = 0;
  const render = () => {
    if (!target.isConnected || me) {return;}
    if (!window.google) { if (++attempts < 100) {window.setTimeout(render, 100);} else {empty(panel, 'Google sign-in could not load. Check your connection and reload.');} return; }
    window.google.accounts.id.initialize({ client_id: clientId, callback: response => {
      if (signingIn) {return;}
      signingIn = true;
      void execute(async () => {
        try { api.signIn(response.credential); me = await api.call('session.me', {}); shell(); configureTabs(); }
        finally { signingIn = false; }
      });
    } });
    window.google.accounts.id.renderButton(target, { theme: 'outline', size: 'large', shape: 'pill', text: 'signin_with' });
  };
  render();
}
function configureTabs() {
  const roles = me!.user.roles;
  const tabs: Array<[string, string]> = [];
  if (roles.includes('volunteer')) {tabs.push(['volunteer', 'My availability']);}
  if (roles.includes('administrator')) {tabs.push(['schedule', 'Schedule'], ['imports', 'Availability sync'], ['insights', 'Insights'], ['volunteers', 'Volunteers'], ['sessions', 'Add sessions']);}
  if (roles.includes('administrator') || roles.includes('center-contact')) {tabs.push(['candidates', 'Center proposals']);}
  tabs.forEach(([key, title]) => {
    const control = button(title, async () => {
      if (key === activeTab) {return;}
      if (!hasUnsavedWork() || confirmAction('Leave this view and discard your unsaved changes or preview?')) {await showTab(key);}
    }, 'tab');
    control.dataset.tab = key; nav.append(control);
  });
  nav.append(button('Reload view', () => { if (!hasUnsavedWork() || confirmAction('Reload this view and discard your unsaved changes or preview?')) {return refreshView(activeTab);} }, 'quiet reload'));
  void execute(async () => { await showTab(tabs[0]?.[0] ?? ''); });
}
// Capture at replacement time: a user can move focus or scroll while a read is in flight.
function replaceView(render: () => void, keepPosition: boolean) {
  const scrollY = window.scrollY; const scrollX = window.scrollX;
  const regions = new Map([...content.querySelectorAll<HTMLElement>('.table-scroll')].map(node => [node.getAttribute('aria-label'), { top: node.scrollTop, left: node.scrollLeft }]));
  const controls = [...content.querySelectorAll<HTMLElement>('button, input, select, textarea, [tabindex]')];
  const focused = controls.find(node => node === document.activeElement);
  const focusKey = focused?.dataset.focusKey;
  const focusIndex = focused ? controls.indexOf(focused) : -1;
  const focusLabel = focused?.getAttribute('aria-label');
  content.replaceChildren(); delete content.dataset.reviewing; render();
  if (!keepPosition) {return;}
  for (const region of content.querySelectorAll<HTMLElement>('.table-scroll')) {
    const saved = regions.get(region.getAttribute('aria-label'));
    if (saved) { region.scrollTop = saved.top; region.scrollLeft = saved.left; }
  }
  const candidates = [...content.querySelectorAll<HTMLElement>('button, input, select, textarea, [tabindex]')];
  const target = focusKey ? candidates.find(node => node.dataset.focusKey === focusKey)
    : focusLabel ? candidates.find(node => node.getAttribute('aria-label') === focusLabel)
    : candidates[focusIndex];
  if (target && target.tagName === focused?.tagName) {target.focus({ preventScroll: true });}
  window.scrollTo({ top: scrollY, left: scrollX, behavior: 'instant' });
}
async function showTab(tab: string, keepContent = false) {
  activeTab = tab; const generation = ++pageGeneration;
  const editsAtStart = viewEdits;
  const reviewingAtStart = content.dataset.reviewing;
  let painted = false;
  nav.querySelectorAll<HTMLButtonElement>('.tab').forEach(control => control.setAttribute('aria-current', control.dataset.tab === tab ? 'page' : 'false'));
  if (!keepContent) { content.replaceChildren(el('p', 'Loading…', 'empty')); }
  content.setAttribute('aria-busy', 'true');
  const paint = (render: () => void) => {
    if (generation !== pageGeneration) {return;}
    if (keepContent && (viewEdits !== editsAtStart || content.dataset.reviewing !== reviewingAtStart)) {
      notify('Your newer edits were kept. Reload view when you are ready to review saved data.');
      return;
    }
    replaceView(() => { content.className = 'content'; render(); }, keepContent);
    painted = true;
  };
  try {
    if (tab === 'volunteer') { const data = await api.call('volunteer.dashboard', {}); paint(() => volunteerView(data)); }
    else if (tab === 'schedule') {
      // Delivery status is secondary: its failure must not hide the schedule.
      const [data, emails] = await Promise.all([api.call('admin.schedule.read', {}), api.call('admin.schedule.emails.read', {}).catch(() => undefined)]);
      paint(() => scheduleView(data, emails === undefined ? undefined : emails.delivery));
    }
    else if (tab === 'candidates') { const data = await api.call('center.candidate.read', {}); paint(() => candidatesView(data)); }
    else if (tab === 'insights') { const data = await api.call('admin.insights.read', {}); paint(() => insightsView(data)); }
    else if (tab === 'imports') { const data = await api.call('admin.sync.read', {}); paint(() => importsView(data)); }
    else if (tab === 'volunteers') { const data = await api.call('admin.volunteer.read', {}); paint(() => volunteersView(data)); }
    else if (tab === 'sessions') {paint(sessionImportView);}
  } finally { if (generation === pageGeneration) {content.setAttribute('aria-busy', 'false');} }
  return painted;
}
async function refreshView(tab: string, message = '', focusSelector?: string, preserveRosterLinks?: { consumedParticipantId?: string }) {
  const drafts = tab === 'imports' && preserveRosterLinks ? [...content.querySelectorAll<HTMLSelectElement>('form[data-dirty="true"] select[data-participant-id]')]
    .flatMap(control => control.dataset.participantId !== preserveRosterLinks.consumedParticipantId ? [{ participantId: control.dataset.participantId!, volunteerId: control.value }] : []) : [];
  const top = content.getBoundingClientRect().top;
  const generation = pageGeneration + 1;
  const painted = await showTab(tab, true);
  if (activeTab !== tab || pageGeneration !== generation) {return;}
  if (!painted) { window.scrollBy({ top: content.getBoundingClientRect().top - top, behavior: 'instant' }); return; }
  let restored = 0;
  for (const draft of drafts) {
    const control = [...content.querySelectorAll<HTMLSelectElement>('select[data-participant-id]')].find(node => node.dataset.participantId === draft.participantId);
    if (control && [...control.options].some(option => option.value === draft.volunteerId)) {
      control.value = draft.volunteerId; control.closest('form')!.dataset.dirty = 'true'; restored++;
    }
  }
  const preservation = restored ? ` ${restored} unsaved roster link${restored === 1 ? '' : 's'} preserved. Review the latest source details before linking.` : '';
  const invalid = drafts.length > restored ? ' Some link drafts need review because a participant is no longer linkable or a roster record changed.' : '';
  if (message || preservation || invalid) {notify(message + preservation + invalid);}
  if (focusSelector) {
    const target = content.querySelector<HTMLElement>(focusSelector);
    if (target) { if (!target.matches('button, input, select, textarea')) {target.tabIndex = -1;} target.focus({ preventScroll: true }); }
  }
  window.scrollBy({ top: content.getBoundingClientRect().top - top, behavior: 'instant' });
}

function calendarEntryState(control: HTMLButtonElement, enabled: boolean) {
  const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  icon.setAttribute('viewBox', '0 0 24 24'); icon.setAttribute('width', '18'); icon.setAttribute('height', '18');
  icon.setAttribute('aria-hidden', 'true'); icon.setAttribute('focusable', 'false');
  const addShape = (name: 'rect' | 'line', attributes: Record<string, string>) => {
    const shape = document.createElementNS('http://www.w3.org/2000/svg', name);
    Object.entries(attributes).forEach(([key, value]) => shape.setAttribute(key, value));
    shape.setAttribute('fill', 'none'); shape.setAttribute('stroke', 'currentColor'); shape.setAttribute('stroke-width', '1.8');
    icon.append(shape);
  };
  addShape('rect', { x: '3', y: '5', width: '18', height: '16', rx: '2' });
  addShape('line', { x1: '3', y1: '10', x2: '21', y2: '10' });
  addShape('line', { x1: '8', y1: '3', x2: '8', y2: '7' });
  addShape('line', { x1: '16', y1: '3', x2: '16', y2: '7' });
  control.replaceChildren(icon, el('span', enabled ? 'Calendar sync on' : 'Sync to calendar'));
  control.setAttribute('aria-label', enabled ? 'Calendar sync on' : 'Sync to calendar');
  control.classList.toggle('calendar-entry-on', enabled);
  if (enabled) {
    const indicator = el('span', '', 'calendar-indicator');
    indicator.setAttribute('aria-hidden', 'true'); control.append(indicator);
  }
}

function calendarSetupDialog(data: ResultOf<'volunteer.dashboard'>, trigger: HTMLButtonElement, currentRevision: { value: number }) {
  const dialog = el('dialog', '', 'calendar-dialog');
  const title = el('h2', 'Sync to calendar'); title.id = 'calendar-dialog-title';
  dialog.setAttribute('aria-labelledby', title.id);
  const close = button('×', () => dialog.close(), 'quiet calendar-close');
  close.setAttribute('aria-label', 'Close sync to calendar dialog');
  const heading = el('div', '', 'calendar-dialog-heading'); append(heading, title, close);
  const body = el('div', '', 'calendar-dialog-body');
  const footer = el('div', '', 'calendar-footer');
  const loadStatus = el('p', 'Checking calendar sync…', 'calendar-status');
  loadStatus.setAttribute('role', 'status'); loadStatus.setAttribute('aria-live', 'polite');
  dialog.append(heading, body, footer);
  let subscription: ResultOf<'volunteer.calendar.read'> | undefined;
  let linkInput: HTMLInputElement | undefined;
  let copyButton: HTMLButtonElement | undefined;
  let offMessage = '';

  const closeDialog = () => { dialog.remove(); trigger.focus(); };
  dialog.addEventListener('close', closeDialog);
  const doneAction = () => button('Done', () => dialog.close(), 'quiet');
  const reportProblem = (message: string, retry?: () => Promise<void>) => {
    title.textContent = 'Sync to calendar'; body.replaceChildren();
    const problem = el('p', message, 'calendar-error'); problem.setAttribute('role', 'alert');
    body.append(problem);
    if (retry) {body.append(button('Try again', retry));}
    doneInFooter();
  };
  const showLoading = (message = 'Checking calendar sync…') => {
    loadStatus.textContent = message;
    body.replaceChildren(loadStatus); footer.replaceChildren();
  };
  const updateTriggerState = (enabled: boolean) => calendarEntryState(trigger, enabled);
  const applyOwnMutation = (result: { enabled: boolean; dataRevision: number; schedulingInputRevision: number }) => {
    currentRevision.value = result.dataRevision;
    updateTriggerState(result.enabled);
  };
  const upcomingAssignments = () => {
    const sessions = data.assignmentSessions ?? data.sessions;
    const futureSessionIds = new Set(sessionsStartingAfter(sessions, Date.now()).map(session => session.id));
    return data.assignments.some(assignment => {
      if (assignment.status !== 'assigned') {return false;}
      const session = sessions.find(item => item.id === assignment.sessionId);
      return !!session && session.status !== 'cancelled'
        && futureSessionIds.has(session.id);
    });
  };
  const doneInFooter = () => {
    footer.classList.remove('calendar-confirmation-footer');
    footer.replaceChildren(doneAction());
  };

  const renderDisabled = (message = '', statusText = '') => {
    title.textContent = 'Sync to calendar';
    updateTriggerState(false);
    body.replaceChildren(el('p', 'Add your published assignments to a calendar app with a personal, read-only link.'));
    body.append(el('p', 'The link includes only your upcoming published assignments. New assignments appear after they are published.', 'muted'));
    if (statusText) { const state = el('p', statusText, 'calendar-enabled'); state.setAttribute('role', 'status'); body.append(state); }
    if (message) { const error = el('p', message, 'calendar-error'); error.setAttribute('role', 'alert'); body.append(error); }
    body.append(button('Create calendar link', createLink));
    doneInFooter();
  };
  const renderEnabled = (message = '') => {
    if (!subscription?.token) {return reportProblem('The calendar link could not be loaded. Try again.', load);}
    title.textContent = 'Sync to calendar';
    updateTriggerState(true);
    body.replaceChildren(el('p', 'Your published assignments, kept up to date in your calendar app. Refresh timing depends on the app.'));
    if (!upcomingAssignments()) {body.append(el('p', 'No upcoming assignments are on your calendar yet.', 'calendar-empty'));}
    linkInput = input('url', new URL(`/calendar/${subscription.token}.ics`, window.location.origin).toString(), false);
    linkInput.id = 'calendar-subscription-url';
    linkInput.setAttribute('aria-label', 'Your calendar link');
    linkInput.readOnly = true; linkInput.spellcheck = false; linkInput.classList.add('calendar-url');
    const linkField = el('div', '', 'calendar-link-field');
    const label = el('label', 'Your calendar link', 'calendar-link-label'); label.htmlFor = linkInput.id;
    const linkRow = el('div', '', 'calendar-link-row');
    copyButton = button('Copy link', copyLink, 'calendar-copy-button');
    const statusMessage = el('p', '', 'calendar-copy-status'); statusMessage.setAttribute('role', 'status');
    statusMessage.setAttribute('aria-live', 'polite');
    append(linkRow, linkInput, copyButton); append(linkField, label, linkRow, statusMessage);
    body.append(linkField);
    body.append(el('p', 'Anyone with this link can see your assignments. Keep it private.', 'muted calendar-privacy'));
    const google = el('section', '', 'calendar-instructions');
    google.append(el('h3', 'Add to Google Calendar'));
    const steps = el('ol', '', 'calendar-steps');
    steps.append(el('li', 'Copy your link above.'),
      el('li', 'On a computer, open Google Calendar. Next to “Other calendars,” select +, then From URL.'),
      el('li', 'Paste your link and select Add calendar.'),
      el('li', 'The calendar appears under “Other calendars” and in the Google Calendar app on your phone.'));
    google.append(steps); body.append(google);
    const otherApps = el('section', '', 'calendar-instructions');
    otherApps.append(el('h3', 'Other calendar apps'),
      el('p', 'In Apple Calendar, Outlook or similar, look for “Subscribe to calendar” or “Add from internet” and paste the same link.'));
    body.append(otherApps);
    const management = el('section', '', 'calendar-manage');
    management.append(el('h3', 'Manage your link'));
    const actions = el('div', '', 'actions calendar-manage-actions');
    actions.append(button('Reset link', () => confirmChange('reset'), 'quiet danger'));
    actions.append(button('Turn off sync', () => confirmChange('disable'), 'quiet danger'));
    management.append(actions, el('p', 'Resetting replaces your link. Turning off stops it. Either way, calendars using the old link stop updating.', 'muted'));
    body.append(management);
    if (message) { const error = el('p', message, 'calendar-error'); error.setAttribute('role', 'alert'); body.append(error); }
    doneInFooter();
  };
  async function load() {
    showLoading();
    try {
      subscription = await api.call('volunteer.calendar.read', {});
      if (subscription.enabled && subscription.token) {renderEnabled();}
      else {renderDisabled('', offMessage);}
    } catch {
      reportProblem('Calendar settings could not be loaded. Check your connection and try again.', load);
    }
  }
  async function createLink() {
    showLoading('Creating your calendar link…');
    try {
      const result = await api.call('volunteer.calendar.enable', {}, currentRevision.value);
      applyOwnMutation(result);
      offMessage = '';
      subscription = undefined;
      await load();
    } catch {
      renderDisabled('Calendar link could not be created. Check your connection and try again.');
    }
  }
  async function copyLink() {
    const statusMessage = body.querySelector<HTMLElement>('.calendar-copy-status');
    if (!linkInput || !statusMessage || !copyButton) {return;}
    try {
      await navigator.clipboard.writeText(linkInput.value);
      const check = el('span', '✓'); check.setAttribute('aria-hidden', 'true');
      copyButton.replaceChildren(check, el('span', 'Copied'));
      copyButton.dataset.copied = 'true';
      statusMessage.textContent = 'Link copied. Paste it into your calendar app.';
    } catch {
      linkInput.focus(); linkInput.select();
      statusMessage.textContent = 'Copy is unavailable here. The link is selected; copy it from the field above.';
    }
  }
  function confirmChange(action: 'reset' | 'disable') {
    title.textContent = action === 'reset' ? 'Reset your calendar link?' : 'Turn off calendar sync?';
    body.replaceChildren(el('p', action === 'reset'
      ? 'We’ll create a new link and the current one will stop working right away. Calendars using the old link will stop updating, and events already added may stay until you remove that calendar. You’ll need to subscribe again with the new link.'
      : 'Your link will stop working right away. Calendars using it will stop updating and no new events will appear. This doesn’t erase events already cached in calendar apps. If you turn sync on again later, you’ll get a new link.'));
    body.append(el('p', 'Your assignments aren’t affected.', 'muted'));
    footer.replaceChildren(
      button('Cancel', () => renderEnabled(), 'quiet'),
      button(action === 'reset' ? 'Reset link' : 'Turn off sync', () => { void updateSubscription(action); }, 'danger'),
    );
    footer.classList.add('calendar-confirmation-footer');
    footer.querySelector<HTMLButtonElement>('button')?.focus();
  }
  async function updateSubscription(action: 'reset' | 'disable') {
    if (!subscription) {return;}
    const current = subscription;
    showLoading(action === 'reset' ? 'Replacing your calendar link…' : 'Turning off calendar sync…');
    try {
      const result = await api.call(action === 'reset' ? 'volunteer.calendar.reset' : 'volunteer.calendar.disable', {}, currentRevision.value);
      applyOwnMutation(result);
      offMessage = action === 'disable' ? 'The personal link is off.' : '';
      subscription = undefined;
      footer.classList.remove('calendar-confirmation-footer');
      await load();
    } catch {
      subscription = current;
      footer.classList.remove('calendar-confirmation-footer');
      if (current.enabled) {renderEnabled('Calendar sync could not be changed. Your current link is still shown; try again.');}
      else {renderDisabled('Calendar sync could not be changed. Check your connection and try again.');}
    }
  }

  document.body.append(dialog);
  dialog.showModal();
  void load();
  return dialog;
}

function volunteerView(data: ResultOf<'volunteer.dashboard'>) {
  const currentRevision = { value: data.dataRevision };
  content.className = 'content volunteer-workspace';
  const assignments = card('Your assignments'); assignments.classList.add('assignments-panel'); content.append(assignments);
  const calendarButton = button('', () => { calendarSetupDialog(data, calendarButton, currentRevision); }, 'quiet calendar-entry');
  calendarEntryState(calendarButton, data.calendarEnabled);
  calendarButton.setAttribute('aria-haspopup', 'dialog');
  panelToolbar(assignments, calendarButton);
  const assignmentSessions = data.assignmentSessions ?? data.sessions;
  const rows = data.assignments.filter(item => item.status === 'assigned').map(assignment => {
    const session = assignmentSessions.find(item => item.id === assignment.sessionId);
    const cancel = button('Cancel assignment', async () => {
      if (!confirmAction(`Cancel your assignment for ${session ? sessionText(session, data.centers) : 'this session'}? This will mark you unavailable for the session and notify the coordinator.`)) {return;}
      const reason = promptAction('Reason for cancellation (optional):') ?? '';
      await api.call('volunteer.assignment.cancel', { assignmentId: assignment.id, reason }, currentRevision.value); await refreshView('volunteer', 'Assignment cancelled.', '.assignments-panel h2');
    }, 'danger quiet');
    return [session ? assignmentSession(session, data.centers) : 'Session', cancel];
  });
  if (rows.length) {assignments.append(table(['Session', 'Action'], rows));} else {empty(assignments, 'No upcoming assignments.');}
  const recurring = card('Weekly availability', 'Update in WhenIsGood. Availability is checked automatically every 30 minutes.'); recurring.append(el('p', `Last successful sync: ${syncTime(data.freshness?.lastSuccessAt ?? null)}.${data.freshness?.problem ? ' The latest check failed; your saved availability is preserved.' : ''}`, 'muted sync-freshness')); content.append(recurring);
  if (data.recurringAvailability.length) {
    const saved = table(['Day', 'Time'], data.recurringAvailability.map(interval => [days[interval.weekday - 1]!, timeRange(interval.start, interval.end)]));
    saved.querySelector('table')?.classList.add('weekly-availability-table'); recurring.append(saved);
  } else {empty(recurring, 'No weekly availability saved.');}
  const exceptions = card('Date exceptions'); content.append(exceptions);
  const date = input('date'); const kind = select([['unavailable', 'Unavailable'], ['available', 'Available']]); const start = input('time', '09:00'); const end = input('time', '12:00'); const reason = input('text', '', false);
  const exceptionForm = form(exceptions, 'Save exception', async () => {
    if (!validRange(start, end)) {return;}
    await api.call('volunteer.availability.exception.create', { date: date.value, kind: kind.value as 'available' | 'unavailable', start: start.value, end: end.value, timeZone: zone, reason: reason.value }, currentRevision.value);
    await refreshView('volunteer', 'Exception saved.', '.exception-form button[type=submit]');
  });
  exceptionForm.node.classList.add('exception-form');
  append(exceptionForm.node, field('Date', date), field('Availability', kind), field('From', start), field('Until', end), field('Reason (optional)', reason), exceptionForm.submit);
  [start, end].forEach(control => control.addEventListener('input', () => end.setCustomValidity('')));
  if (data.availabilityExceptions.length) {exceptions.append(table(['Date', 'Availability', 'Time', 'Reason'], data.availabilityExceptions.map(item => [item.date, statusPill(item.kind), timeRange(item.start, item.end), item.reason ?? '—'])));}
  else {empty(exceptions, 'No exceptions.');}
  const upcoming = card('Upcoming sessions'); content.append(upcoming);
  const sessions = data.sessions.filter(session => session.status !== 'cancelled').sort((a, b) => instantMilliseconds(a.date, a.start, a.timeZone) - instantMilliseconds(b.date, b.start, b.timeZone) || a.id.localeCompare(b.id));
  if (sessions.length) { upcoming.append(table(['Session', 'Date', 'Time', 'Status'], sessions.map(session => [formatSessionTitle(session, data.centers), session.date, timeRange(session.start, session.end), statusPill(session.status)]))); }
  else { empty(upcoming, 'No upcoming sessions.'); }
}

const shortScheduleDate = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' });
const fullScheduleDate = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });

function assignmentSession(session: Session, centers: ResultOf<'admin.schedule.read'>['centers']) {
  const cell = el('div', '', 'schedule-session');
  append(cell, el('span', formatSessionTitle(session, centers), 'session-name'), el('span', `${session.date} · ${timeRange(session.start, session.end)}`, 'session-time'));
  return cell;
}

function scheduleSession(group: GroupedScheduleRow, centers: ResultOf<'admin.schedule.read'>['centers'], diff = false, showDateChips = false) {
  const session = group.occurrences[0]!.session;
  const cell = el('div', '', 'schedule-session');
  append(cell, el('span', formatSessionTitle(session, centers), 'session-name'));
  if (group.weekly) {
    append(cell, el('span', `${days[group.weekday - 1]} · ${timeRange(session.start, session.end)}${diff ? ` · ${group.occurrences.length} dates` : ''}`, 'session-time'));
    const first = group.occurrences[0]!.session.date;
    const last = group.occurrences.at(-1)!.session.date;
    const details = el('details', '', 'schedule-dates');
    details.append(el('summary', `View ${group.occurrences.length} dates · ${shortScheduleDate.format(new Date(`${first}T12:00:00Z`))} to ${shortScheduleDate.format(new Date(`${last}T12:00:00Z`))}`));
    const dateList = el('ol');
    for (const occurrence of group.occurrences) {
      const actualDate = el('time', fullScheduleDate.format(new Date(`${occurrence.session.date}T12:00:00Z`)));
      actualDate.dateTime = occurrence.session.date;
      const item = el('li'); item.append(actualDate); dateList.append(item);
    }
    details.append(dateList);
    if (showDateChips && group.occurrences.length <= 4) {
      const chips = el('div', '', 'schedule-date-chips');
      for (const occurrence of group.occurrences) {
        const date = el('time', new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' }).format(new Date(`${occurrence.session.date}T12:00:00Z`)));
        date.dateTime = occurrence.session.date; chips.append(date);
      }
      cell.append(chips);
    } else {cell.append(details);}
  } else {append(cell, el('span', `${session.date} · ${timeRange(session.start, session.end)}`, 'session-time'));}
  return cell;
}
function scheduleShortfall(count: number, shortfall?: Shortfall) {
  const badge = el('span', String(count), count > 0 ? 'shortfall has-shortfall' : 'shortfall');
  if (count === 0) {return badge;}
  return append(el('div', '', 'shortfall-cell'), badge, ...(shortfall ? [el('span', shortfallText(shortfall), 'session-time shortfall-reasons')] : []));
}

type ScheduleAssignmentDisplay = { sessionId: string; volunteerId: string; status?: 'assigned' | 'cancelled' };
type ScheduleBackupDisplay = { sessionId: string; volunteerId: string; position: number; status?: 'available' | 'promoted' | 'skipped' };

function scheduleOccurrences(
  sessions: ReadonlyArray<Session>,
  assignments: ReadonlyArray<ScheduleAssignmentDisplay>,
  backups: ReadonlyArray<ScheduleBackupDisplay>,
  shortfalls: ReadonlyArray<Shortfall>,
): Array<ScheduleOccurrence> {
  return sessions.map(session => {
    const assignedVolunteerIds = assignments.flatMap(item => item.sessionId === session.id && (item.status === undefined || item.status === 'assigned') ? [item.volunteerId] : []);
    const orderedBackupVolunteerIds = backups.filter(item => item.sessionId === session.id && (item.status === undefined || item.status === 'available'))
      .sort((left, right) => left.position - right.position).map(item => item.volunteerId);
    const unfilledCount = unfilledPlaces(session, assignedVolunteerIds.length);
    const occurrence: ScheduleOccurrence = { session, assignedVolunteerIds, orderedBackupVolunteerIds, unfilledCount };
    const shortfall = unfilledCount > 0 ? shortfalls.find(item => item.sessionId === session.id) : undefined;
    if (shortfall) {occurrence.shortfall = shortfall;}
    return occurrence;
  });
}


/**
 * Runs the schedule search a slice at a time, handing the page back between slices so it stays responsive.
 * Gives up, returning undefined, once `wanted` says the result is no longer needed.
 */
async function proposeInSlices(inputs: ResultOf<'admin.schedule.preview'>, wanted: () => boolean): Promise<Proposal | undefined> {
  const steps = proposalSearch(inputs);
  for (;;) {
    // Pausing before the first slice too lets the page show that the search is running.
    await new Promise(resolve => { setTimeout(resolve, 0); });
    if (!wanted()) {return undefined;}
    const step = steps.next();
    if (step.done) {return step.value;}
  }
}

const volunteerCount = (count: number) => `${count} volunteer${count === 1 ? '' : 's'}`;
function scheduleView(data: ResultOf<'admin.schedule.read'>, emails: ResultOf<'admin.schedule.emails.read'>['delivery'] | undefined) {
  const schedule = card('Session schedule'); schedule.classList.add('schedule-panel'); content.append(schedule);
  const heading = el('div', '', 'schedule-heading'); heading.append(schedule.querySelector('h2')!);
  const description = el('p', '', 'muted publication-state'); heading.append(description);
  function publishedState() {
    description.replaceChildren();
    if (data.run) {append(description, el('span', 'Published', 'publication-pill'), el('span', `Version ${data.run.outputRevision}`));}
    else {description.textContent = 'Not yet published';}
  }
  const toolbar = el('div', '', 'schedule-toolbar'); toolbar.append(heading); schedule.append(toolbar);
  const staleNotice = el('p', 'Sessions or availability changed. Preview the updated schedule before publishing.', 'notice');
  if (data.stale) {schedule.append(staleNotice);}
  if (emails === undefined) {schedule.append(el('p', 'Change email delivery status is unavailable. Reload view to try again.', 'notice change-email-status'));}
  else if (emails) {
    if (emails.failed.length) {schedule.append(el('p', `Version ${emails.scheduleRevision} change emails could not be sent to ${volunteerCount(emails.failed.length)} after 3 attempts: ${emails.failed.map(row => `${row.volunteerName} (${row.recipient})`).join(', ')}. Contact them directly.`, 'status error change-email-status'));}
    if (emails.pending) {schedule.append(el('p', `Version ${emails.scheduleRevision} change emails: ${emails.pending} waiting to send.`, 'notice change-email-status'));}
  }
  const scheduleArea = el('div'); let previewRevision: number | undefined;
  let reviewed: { preview: ResultOf<'admin.schedule.preview'>; proposal: Proposal } | undefined;
  const searching = el('p', 'Optimizing…', 'muted schedule-search-state'); searching.setAttribute('role', 'status'); searching.hidden = true;
  const searchLimit = el('p', 'Stopped at the search limit. This schedule is valid and at least as good as the old scheduler, but may not be the best possible.', 'notice schedule-search-limit');
  searchLimit.hidden = true;
  const rejection = el('div', '', 'notice schedule-rejection'); rejection.hidden = true; rejection.setAttribute('role', 'alert');
  /** Lists the hard rules a rejected publication broke, naming the volunteer and session of each. */
  function showRejection(error: unknown) {
    const listed = error instanceof ApiError && error.code === 'CONFLICT' ? Schema.decodeUnknownOption(RuleViolationsSchema)(error.details) : undefined;
    if (!reviewed || !listed || listed._tag !== 'Some') {return;}
    const { preview } = reviewed;
    const items = listed.value.violations.map(violation => {
      const session = preview.sessions.find(item => item.id === violation.sessionId);
      const other = preview.sessions.find(item => item.id === violation.otherSessionId);
      const volunteer = preview.volunteers.find(item => item.id === violation.volunteerId)?.name ?? 'A volunteer';
      const gone = 'a session that no longer exists';
      return el('li', `${volunteer} ${ruleDescriptions[violation.rule]} (${session ? sessionText(session, data.centers) : gone}${other ? `, with ${sessionText(other, data.centers)}` : ''}).`);
    });
    const more = listed.value.total - items.length;
    rejection.replaceChildren(el('strong', 'This schedule was not published because it breaks scheduling rules. Preview the schedule again.'), append(el('ul'), ...items), ...(more > 0 ? [el('p', `And ${more} more.`)] : []));
    rejection.hidden = false;
  }
  const publish = button('Publish schedule', async () => {
    if (previewRevision === undefined || !reviewed) {return;}
    if (!confirmAction('Publish this reviewed schedule? This creates a new published schedule.')) {return;}
    try { await api.call('admin.schedule.rerun', publicationRequest(reviewed.preview, reviewed.proposal.assignments), previewRevision); }
    catch (error) { showRejection(error); throw error; }
    await refreshView('schedule', 'The reviewed schedule has been published.', '.schedule-toolbar button');
  }); publish.disabled = true; publish.hidden = true;
  const publishedOccurrences = scheduleOccurrences(data.sessions, data.assignments, data.backups, data.shortfalls);
  let previewOccurrences: Array<ScheduleOccurrence> | undefined;
  let comparison: ReturnType<typeof compareSchedule> | undefined;
  type ScheduleMode = 'Published' | 'Preview' | 'Changes';
  let mode: ScheduleMode = 'Published';
  const comparisonBar = el('div', '', 'schedule-comparison'); comparisonBar.hidden = true;
  const segments = el('div', '', 'schedule-segments'); segments.setAttribute('role', 'group'); segments.setAttribute('aria-label', 'Schedule view');
  const summary = el('p', '', 'muted schedule-change-summary'); summary.setAttribute('aria-live', 'polite');
  const modeButtons = new Map<ScheduleMode, HTMLButtonElement>();
  for (const value of ['Published', 'Preview', 'Changes'] as const) {
    const control = button(value, () => { mode = value; renderMode(); }, 'quiet');
    modeButtons.set(value, control); segments.append(control);
  }
  append(comparisonBar, segments, summary);
  const previewButton = button('Preview schedule', async () => {
    const preview = await api.call('admin.schedule.preview', {});
    if (preview.dataRevision !== data.dataRevision) {throw new ApiError('STALE_REVISION', 'Reload the schedule and review a new preview.');}
    // The browser computes the proposal from the inputs; the server checks it again when it is published.
    searching.hidden = false; publish.disabled = true;
    const proposal = await proposeInSlices(preview, () => schedule.isConnected).finally(() => { searching.hidden = true; publish.disabled = !reviewed; });
    if (!proposal) {return;}
    reviewed = { preview, proposal }; rejection.hidden = true;
    content.dataset.reviewing = 'true';
    previewRevision = preview.dataRevision;
    const previewSessions = sessionsStartingAfter(preview.sessions, Date.parse(preview.now)).filter(session => session.status !== 'cancelled');
    const previewSessionIds = new Set(previewSessions.map(session => session.id));
    previewOccurrences = scheduleOccurrences(previewSessions, proposal.assignments, proposal.backups, proposal.shortfalls);
    const comparablePublished = publishedOccurrences.filter(row => previewSessionIds.has(row.session.id));
    comparison = compareSchedule(comparablePublished, previewOccurrences);
    mode = comparison.changedDates ? 'Changes' : 'Preview';
    previewButton.textContent = 'Refresh preview'; previewButton.classList.add('quiet');
    comparisonBar.hidden = false; publish.disabled = false; publish.hidden = false;
    renderMode();
  });
  toolbar.append(append(el('div', '', 'actions'), previewButton, publish)); schedule.append(searching, rejection, searchLimit, comparisonBar, scheduleArea);
  function occurrenceTable(rows: ReadonlyArray<ScheduleOccurrence>, published: boolean) {
    return table(published ? ['Session', 'Status', 'Assigned volunteers', 'Backups (in order)', 'Unfilled'] : ['Session', 'Assigned volunteers', 'Backups (in order)', 'Unfilled'], groupWeeklyScheduleRows(rows).map(group => {
      const occurrence = group.occurrences[0]!;
      return [scheduleSession(group, data.centers), ...(published ? [statusPill(occurrence.session.status)] : []), names(occurrence.assignedVolunteerIds, data.volunteers), names(occurrence.orderedBackupVolunteerIds, data.volunteers), scheduleShortfall(occurrence.unfilledCount, occurrence.shortfall)];
    }));
  }
  function staffing(row: ScheduleOccurrence, previous?: ScheduleOccurrence) {
    const cell = el('div', '', 'schedule-staffing');
    const assignmentChanged = previous && JSON.stringify([...row.assignedVolunteerIds].sort()) !== JSON.stringify([...previous.assignedVolunteerIds].sort());
    cell.append(el(assignmentChanged && row.assignedVolunteerIds.length ? 's' : 'span', row.assignedVolunteerIds.length ? names(row.assignedVolunteerIds, data.volunteers) : 'No volunteer'));
    if (row.orderedBackupVolunteerIds.length) {cell.append(el('span', `Backup${row.orderedBackupVolunteerIds.length > 1 ? 's (in order)' : ''}: ${names(row.orderedBackupVolunteerIds, data.volunteers)}`, 'session-time'));}
    if (!previous && !row.assignedVolunteerIds.length) {cell.classList.add('schedule-staffing-unfilled');}
    return cell;
  }
  function renderMode() {
    schedule.querySelector('h2')!.textContent = mode === 'Published' ? 'Session schedule' : 'Schedule preview';
    if (mode === 'Published') {publishedState();} else {description.textContent = 'Preview · Unpublished changes';}
    staleNotice.hidden = mode !== 'Published';
    searchLimit.hidden = mode === 'Published' || !reviewed?.proposal.search.exhausted;
    for (const [value, control] of modeButtons) {control.setAttribute('aria-pressed', String(value === mode));}
    if (comparison) {
      modeButtons.get('Changes')!.textContent = `Changes · ${comparison.groups.length}`;
      summary.replaceChildren(el('strong', `${comparison.groups.length} sessions changed`), document.createTextNode(` · ${comparison.newlyUnfilled} dates now unfilled · ${comparison.newlyFilled} dates newly filled`));
    }
    scheduleArea.replaceChildren();
    if (mode === 'Published') {
      if (!data.sessions.length) {empty(scheduleArea, 'No upcoming sessions.');}
      else {scheduleArea.append(occurrenceTable(publishedOccurrences, true));}
    } else if (mode === 'Preview') {
      if (!previewOccurrences?.length) {empty(scheduleArea, 'No upcoming sessions to preview.');}
      else {scheduleArea.append(occurrenceTable(previewOccurrences, false));}
    } else if (comparison) {
      const frame = el('div', '', 'schedule-diff-frame'); scheduleArea.append(frame);
      if (!comparison.groups.length) {empty(scheduleArea, 'No staffing changes. The preview matches the current schedule.');}
      else {
        const changesTable = table(['Session', 'Change', 'Published', 'Preview', 'Unfilled'], comparison.groups.map(({ group, change }, index) => {
          const labels = el('div', '', 'schedule-change-labels');
          const label = change.labels.find(value => !['Newly unfilled', 'Newly filled'].includes(value)) ?? change.labels[0]!;
          labels.append(el('span', label, 'session-status'));
          const unfilled = el('div', '', 'schedule-unfilled-change');
          append(unfilled, el('span', `each date: ${change.published.unfilledCount} →`, 'session-time'), scheduleShortfall(change.preview.unfilledCount, change.preview.shortfall));
          return [scheduleSession(group, data.centers, true, index === 0), labels, staffing(change.published, change.preview), staffing(change.preview), unfilled];
        }));
        changesTable.classList.add('schedule-diff'); frame.append(changesTable);
      }
      if (comparison.unchanged.length) {
        const unchanged = el('details', '', 'schedule-unchanged');
        unchanged.append(el('summary', 'Show unchanged sessions'), occurrenceTable(comparison.unchanged, false));
        frame.append(unchanged);
      }
    }
  }
  renderMode();
  scheduleVersions(data);
}

const restoreDropReason = (reason: 'started' | keyof typeof ruleDescriptions) => reason === 'started' ? 'cannot be restored because the session has already started' : ruleDescriptions[reason];
/** Past published versions, paged newest first; reviewing one shows what restoring it would change before anything is saved. */
function scheduleVersions(data: ResultOf<'admin.schedule.read'>) {
  const panel = el('details', '', 'card schedule-versions'); panel.append(el('summary', 'Published versions'));
  const list = el('div'); const review = el('div', '', 'restore-review'); review.setAttribute('aria-live', 'polite');
  const shown: Array<ResultOf<'admin.schedule.revisions'>['revisions'][number]> = []; let older: ResultOf<'admin.schedule.revisions'>['older'] = null; let loaded = false;
  const more = button('Show older versions', async () => {
    const page = await api.call('admin.schedule.revisions', { before: older! });
    shown.push(...page.revisions); older = page.older; renderVersions();
  }, 'quiet'); more.hidden = true;
  let latestReview = 0;
  async function reviewRestore(outputRevision: number) {
    const requested = ++latestReview;
    const preview = await api.call('admin.schedule.restore.preview', { outputRevision });
    // Reviewing another version or cancelling since replaces this answer, so a late one is not shown.
    if (requested !== latestReview) {return;}
    const volunteerName = (id: string) => preview.volunteers.find(volunteer => volunteer.id === id)?.name ?? 'A volunteer';
    const sessionLabel = (id: string) => { const session = preview.sessions.find(item => item.id === id); return session ? sessionText(session, preview.centers) : 'a session that no longer exists'; };
    const section = (title: string, items: Array<string>) => {
      const group = el('details', '', 'restore-group'); group.open = true; group.append(el('summary', `${title} (${items.length})`), append(el('ul'), ...items.map(item => el('li', item))));
      return items.length ? [group] : [];
    };
    const line = (row: { sessionId: string; volunteerId: string }) => `${volunteerName(row.volunteerId)} · ${sessionLabel(row.sessionId)}`;
    const nothingChanges = !preview.added.length && !preview.removed.length;
    const restore = button(`Restore version ${outputRevision}`, async () => {
      if (!confirmAction(`Restore version ${outputRevision}? This publishes it as a new version, and volunteers whose upcoming assignments change are emailed. Earlier versions are kept.`)) {return;}
      await api.call('admin.schedule.restore', { outputRevision, schedulingInputRevision: preview.schedulingInputRevision, publishedRevision: preview.publishedRevision, plan: preview.plan }, preview.dataRevision);
      await refreshView('schedule', `Version ${outputRevision} has been restored as a new published version.`, '.schedule-toolbar button');
    });
    review.replaceChildren(el('h3', `Restore version ${outputRevision}?`),
      el('p', nothingChanges ? 'Restoring would not change any upcoming assignment.' : `Compared with the published schedule: ${plural(preview.added.length, 'assignment')} added, ${plural(preview.removed.length, 'assignment')} removed.`, 'muted'),
      ...section('Added', preview.added.map(line)), ...section('Removed', preview.removed.map(line)),
      ...section('Dropped, because it is no longer valid', preview.dropped.map(row => `${volunteerName(row.volunteerId)} ${row.reasons.map(restoreDropReason).join('; ')} (${sessionLabel(row.sessionId)}).`)),
      ...section('Kept as published, because this version did not staff these sessions', preview.kept.map(line)),
      ...section('Sessions that would have fewer volunteers than now', preview.shortfalls.map(row => `${sessionLabel(row.sessionId)}: ${row.missing} of ${row.required} places unfilled`)),
      append(el('div', '', 'actions'), restore, button('Cancel', () => { latestReview++; review.replaceChildren(); }, 'quiet')));
    review.querySelector('h3')!.setAttribute('tabindex', '-1'); review.querySelector<HTMLElement>('h3')!.focus();
  }
  function renderVersions() {
    list.replaceChildren();
    if (!shown.length) {empty(list, 'No published versions yet.');}
    else {
      const published = data.run?.outputRevision;
      list.append(table(['Version', 'Published', 'By', 'Action'], shown.map(row => [
        row.outputRevision === published ? `${row.outputRevision} (published now)` : String(row.outputRevision), row.publishedAt ? syncTime(row.publishedAt) : 'Unknown',
        row.publishedBy ?? 'Unknown', row.outputRevision === published ? '—' : button('Review restore', () => reviewRestore(row.outputRevision), 'quiet'),
      ])));
    }
    more.hidden = !older;
  }
  panel.addEventListener('toggle', () => {
    if (!panel.open || loaded) {return;}
    loaded = true;
    void execute(async () => {
      const page = await api.call('admin.schedule.revisions', {});
      shown.push(...page.revisions); older = page.older; renderVersions();
    }).finally(() => { loaded = shown.length > 0; });
  });
  append(panel, el('p', 'Restoring publishes an earlier version\'s staffing as a new version. Assignments that are no longer valid are dropped, and nothing is erased.', 'muted'), list, more, review);
  content.append(panel);
}

function candidatesView(data: ResultOf<'center.candidate.read'>) {
  const administrator = me!.user.roles.includes('administrator');
  const panel = el('section', '', 'card proposals-panel'); content.append(panel);
  let editing: Candidate | undefined;
  const center = select(data.centers.filter(item => item.active).map(item => [item.id, item.name])); const day = select(days.slice(0, 5).map((label, i) => [String(i + 1), label])); const start = input('time', '09:00'); const end = input('time', '10:00'); const staff = select([['0', '0 volunteers'], ['1', '1 volunteer'], ['2', '2 volunteers']], '1'); const heading = el('h2', 'New proposal');
  const editor = form(panel, 'Save proposal', async () => {
    if (!validRange(start, end)) {return;}
    const fields = { centerId: center.value, weekday: Number(day.value) as 1 | 2 | 3 | 4 | 5, start: start.value, end: end.value, timeZone: editing?.timeZone ?? zone, requestedStaffCount: Number(staff.value) };
    await api.call('center.candidate.update', editing ? { candidateId: editing.id, ...fields } : fields, data.dataRevision);
    await refreshView('candidates', 'Proposal saved.', '.proposal-form button[type=submit]');
  });
  editor.node.classList.add('proposal-form');
  const cancelEdit = button('Cancel editing', () => { editing = undefined; delete editor.node.dataset.dirty; heading.textContent = 'New proposal'; editor.submit.textContent = 'Save proposal'; center.value = data.centers.find(item => item.active)?.id ?? ''; day.value = '1'; start.value = '09:00'; end.value = '10:00'; staff.value = '1'; end.setCustomValidity(''); cancelEdit.hidden = true; center.focus(); }, 'quiet'); cancelEdit.hidden = true;
  const proposalActions = el('div', '', 'form-actions'); append(proposalActions, editor.submit, cancelEdit);
  append(editor.node, heading, field('Center', center), field('Weekday', day), field('From', start), field('Until', end), field('Requested staffing', staff), proposalActions);
  [start, end].forEach(control => control.addEventListener('input', () => end.setCustomValidity('')));
  if (!data.centers.some(item => item.active)) { editor.submit.disabled = true; empty(panel, 'No active centers are available for proposals.'); }
  const rows = data.candidates.map(({ candidate, coverage }) => {
    const actions = el('div', '', 'actions');
    if (candidate.status === 'candidate') {
      actions.append(button('Edit', () => { editing = candidate; markDirty(editor.node); heading.textContent = 'Edit proposal'; editor.submit.textContent = 'Save changes'; cancelEdit.hidden = false; end.setCustomValidity(''); center.value = candidate.centerId; day.value = String(candidate.weekday); start.value = candidate.start; end.value = candidate.end; staff.value = String(candidate.requestedStaffCount); start.focus(); editor.node.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth', block: 'center' }); }, 'quiet'));
      actions.append(button('Withdraw', async () => { if (!confirmAction('Withdraw this unconfirmed proposal?')) {return;} await api.call('center.candidate.update', { candidateId: candidate.id, status: 'cancelled' }, data.dataRevision); await refreshView('candidates', 'Proposal withdrawn.', '.proposal-list-heading'); }, 'quiet danger'));
      if (administrator) {actions.append(button('Confirm', async () => { if (!confirmAction(`Confirm ${data.centers.find(item => item.id === candidate.centerId)?.name ?? 'this center'} on the next ${days[candidate.weekday - 1]} at ${timeRange(candidate.start, candidate.end)}? This creates the next dated session.`)) {return;} await api.call('admin.center.candidate.confirm', { candidateId: candidate.id }, data.dataRevision); await refreshView('candidates', 'Proposal confirmed and its next dated session created.', '.proposal-list-heading'); }));}
    }
    return [data.centers.find(item => item.id === candidate.centerId)?.name ?? 'Center', `${days[candidate.weekday - 1]} · ${timeRange(candidate.start, candidate.end)}`, String(candidate.requestedStaffCount), `${coverage.volunteers.length} available · ${coverage.shortfall} unfilled`, names(coverage.volunteers.map(item => item.id), coverage.volunteers), statusPill(candidate.status), actions];
  });
  panel.append(el('h2', 'Submitted proposals', 'proposal-list-heading'));
  if (rows.length) {panel.append(table(['Center', 'Time', 'Staff requested', 'Advisory coverage', 'Volunteers', 'Status', 'Actions'], rows));} else {empty(panel, 'No proposals.');}
}

function importsView(data: ResultOf<'admin.sync.read'>) {
  const panel = card('Availability sync', 'WhenIsGood availability is checked automatically every 30 minutes. Matched volunteers update automatically.'); content.append(panel);
  const last = el('p', `Last successful sync: ${syncTime(data.status.lastSuccessAt)}.`, 'muted sync-freshness'); panel.append(last);
  panel.append(el('p', `Last attempt: ${syncTime(data.status.lastAttemptAt)} · Last availability or participant change: ${syncTime(data.status.effectiveChangeAt)}`, 'muted'));
  const outcome = data.status.outcome === 'never' ? 'Waiting for the first check.' : data.status.outcome === 'failed' ? 'The latest check failed. Saved availability is preserved.' : `${data.status.participantCount} participants · ${data.status.matchedCount} matched · ${data.status.pendingCount} needing attention`;
  panel.append(el('p', outcome, 'notice'));
  if (data.status.diagnostic) {panel.append(el('p', data.status.diagnostic, 'status error'));}
  if (data.job) {
    const jobMessage = data.job.state === 'queued' ? 'An availability check is queued. Use Reload view to see its result.'
      : data.job.state === 'running' ? 'An availability check is running. Use Reload view to see its result.'
      : data.job.state === 'failed' ? `The latest availability check failed. ${data.job.diagnostic ?? 'Start another check.'}`
      : 'The latest availability check completed.';
    panel.append(el('p', jobMessage, data.job.state === 'failed' ? 'status error' : 'notice'));
  }
  panelToolbar(panel, button('Sync now', async () => {
    const checked = await api.call('admin.sync.now', {}, data.dataRevision);
    await refreshView('imports', checked.job ? 'Availability check queued. Use Reload view to see its result.' : checked.status.outcome === 'failed' ? 'Sync failed. Saved availability is preserved; see the status for details.' : checked.status.outcome === 'unchanged' ? 'Availability is up to date.' : 'Availability synchronized.', '.content button', {});
  }));
  const pending = card('Participants needing attention', 'Link to an existing roster record. New volunteers must complete the usual enrollment process first; a submission does not grant account access.'); content.append(pending);
  const reasons = { new: 'New submission', ambiguous: 'Conflicting or duplicate identity', 'missing-identity': 'Missing email or identity information', 'unstable-identity': 'Stable source identity needed' };
  if (!data.pending.length) {empty(pending, 'All current participants are matched. No links are needed.');}
  else {
    const rows = data.pending.map(participant => {
      const participantCell = el('div');
      append(participantCell, el('p', participant.conflictingSubmissions ? 'Conflicting source entries' : participant.name || 'Unnamed participant'), el('p', `WhenIsGood ID: ${participant.id}`, 'muted'));
      if (participant.conflictingSubmissions) {
        const entries = el('details'); entries.append(el('summary', `Show all ${participant.conflictingSubmissions.length} submissions`));
        for (const submission of participant.conflictingSubmissions) {entries.append(el('p', `${submission.name || 'Unnamed participant'} · ${submission.email || 'No email'} · ${submission.intervals.map(interval => `${days[interval.weekday - 1]} ${timeRange(interval.start, interval.end)}`).join('; ') || 'No weekly availability submitted'}`));}
        participantCell.append(entries);
      }
      const availability = participant.intervals.map(interval => `${days[interval.weekday - 1]} ${timeRange(interval.start, interval.end)}`).join('; ') || 'No weekly availability submitted';
      const action = el('div');
      if (!participant.present) {action.append(el('p', 'No longer in the latest results. Saved roster availability is preserved.', 'muted'));}
      else if (participant.identityStable === false || !participant.resolvable) {action.append(el('p', 'Correct the source identity before linking this submission.', 'muted'));}
      else {
        const picker = select([['', 'Choose a volunteer'], ...sortedRosterOptions(data.volunteers)]); picker.required = true; picker.setAttribute('aria-label', `Roster link for ${participant.name || 'unnamed participant'} (WhenIsGood ID: ${participant.id})`); picker.dataset.focusKey = `mapping-${participant.id}`; picker.dataset.participantId = participant.id;
        const mappingForm = form(action, 'Link participant', async () => {
          await api.call('admin.import.mapping.upsert', { sourceParticipantId: participant.id, volunteerId: picker.value }, data.dataRevision);
          await refreshView('imports', 'Participant linked and the latest saved source availability applied.', '.content button', { consumedParticipantId: participant.id });
        });
        append(mappingForm.node, field(`Roster link for ${participant.name || 'unnamed participant'}`, picker), mappingForm.submit);
      }
      return [participantCell, participant.conflictingSubmissions ? 'See source entries' : participant.email || 'No email', participant.conflictingSubmissions ? 'No availability applied. Inspect each source entry.' : availability, `${reasons[participant.reason]}${participant.present ? '' : ' · absent from latest results'}`, action];
    });
    const region = table(['Participant', 'Email', 'Submitted availability', 'Needs attention', 'Roster link'], rows); region.classList.add('pending-participants'); pending.append(region);
  }
  const history = el('details', '', 'card'); history.append(el('summary', `Import history (${data.imports.length})`)); content.append(history);
  if (data.imports.length) {history.append(table(['Checked', 'Status', 'Participants', 'Matched'], [...data.imports].reverse().map(run => [syncTime(run.startedAt ?? null), statusPill(run.status), String(run.participantCount), String(run.matchedCount ?? 0)])));}
  else {empty(history, 'No import history yet.');}
}

function volunteersView(data: ResultOf<'admin.volunteer.read'>) {
  const panel = card('Volunteers', 'Add a volunteer or correct a name or email. Availability sync matches WhenIsGood submissions by email.'); panel.classList.add('volunteers-panel'); content.append(panel);
  const adder = form(panel, 'Add volunteer', async () => {
    const created = await api.call('admin.volunteer.create', { name: newName.value, email: newEmail.value }, data.dataRevision);
    await refreshView('volunteers', 'Volunteer added.', `[data-focus-key="volunteer-${CSS.escape(created.volunteer.id)}"]`);
  });
  adder.node.setAttribute('aria-label', 'Add volunteer'); adder.node.classList.add('add-volunteer');
  const newName = input('text'); const newEmail = input('email');
  append(adder.node, field('Name', newName), field('Email', newEmail), adder.submit);
  const sorted = [...data.volunteers].sort(compareRoster);
  const rows = sorted.map(volunteer => {
    const nameCell = el('div', volunteer.name); const emailCell = el('div', volunteer.email); const action = el('div', '', 'actions');
    const edit = button('Edit', () => {
      const actions = [...action.childNodes];
      const editor = form(action, 'Save', async () => {
        await api.call('admin.volunteer.update', { volunteerId: volunteer.id, name: name.value, email: email.value }, data.dataRevision);
        await refreshView('volunteers', 'Volunteer details saved.', `[data-focus-key="volunteer-${CSS.escape(volunteer.id)}"]`);
      });
      editor.node.id = `volunteer-editor-${volunteer.id}`;
      const name = input('text', volunteer.name); const email = input('email', volunteer.email);
      for (const [control, label] of [[name, 'Name'], [email, 'Email']] as const) {
        control.setAttribute('form', editor.node.id); control.setAttribute('aria-label', `${label} for ${volunteer.name}`);
        control.addEventListener('input', () => markDirty(editor.node));
      }
      const cancel = button('Cancel', () => { nameCell.replaceChildren(volunteer.name); emailCell.replaceChildren(volunteer.email); action.replaceChildren(...actions); edit.focus(); }, 'quiet');
      append(editor.node, editor.submit, cancel);
      nameCell.replaceChildren(name); emailCell.replaceChildren(email); action.replaceChildren(editor.node); name.focus();
    }, 'quiet');
    edit.dataset.focusKey = `volunteer-${volunteer.id}`; action.append(edit);
    if (volunteer.lifecycleStatus !== 'inactive') {action.append(button('Remove', async () => {
      if (!confirmAction(`Remove ${volunteer.name}? They will be marked inactive and left out of future schedules. Past schedules, availability, and links are kept.`)) {return;}
      await api.call('admin.volunteer.remove', { volunteerId: volunteer.id }, data.dataRevision);
      await refreshView('volunteers', 'Volunteer marked inactive.', `[data-focus-key="volunteer-${CSS.escape(volunteer.id)}"]`);
    }, 'quiet danger'));}
    return [nameCell, emailCell, statusPill(volunteer.lifecycleStatus), action];
  });
  if (rows.length) {panel.append(table(['Name', 'Email', 'Status', 'Action'], rows));} else {empty(panel, 'No volunteers.');}
  const history = el('details', '', 'card volunteer-changes'); const summary = el('summary', 'Change history');
  const intro = el('p', 'Volunteers added, renamed, given a new email, or removed on this tab, newest first. Entries are kept permanently. Changes made elsewhere, such as by availability sync, are not listed.', 'muted');
  const shown = [...data.changes]; let older = data.older;
  const list = el('div'); const more = button('Show older', async () => {
    const page = await api.call('admin.volunteer.history', { before: older! });
    shown.push(...page.changes); older = page.older; renderChanges();
  }, 'quiet');
  const kinds: Record<VolunteerChangeKind, string> = { added: 'Added', updated: 'Updated', removed: 'Removed' };
  const renderChanges = () => {
    list.replaceChildren();
    if (shown.length) {list.append(el('p', `${older ? 'Showing the newest' : 'Showing all'} ${shown.length} ${shown.length === 1 ? 'change' : 'changes'}.`, 'muted'), table(['When', 'Administrator', 'Volunteer', 'Change', 'Details'], shown.map(change => [
      syncTime(change.occurredAt), change.actorEmail, change.volunteerName, kinds[change.kind],
      change.changedFields.map(item => `${item.field}: ${item.before === null ? '(none)' : item.before} → ${item.after}`).join('; '),
    ])));} else {empty(list, 'No changes recorded yet.');}
    more.hidden = !older;
  };
  renderChanges(); append(history, summary, intro, list, more); content.append(history);
}

const plural = (value: number, noun: string) => `${value} ${noun}${value === 1 ? '' : 's'}`;
function sessionImportView() {
  const panel = card('Add sessions from a CSV', 'Add dated center sessions and univ100 classes in bulk. Times are Eastern Time. Center sessions are added locked and classes confirmed, so both are ready to schedule. Rows matching an existing session are skipped.');
  panel.classList.add('session-import-panel'); content.append(panel);
  panelToolbar(panel, button('Download template', () => {
    const link = el('a'); link.href = URL.createObjectURL(new Blob([sessionCsvTemplate], { type: 'text/csv' })); link.download = 'sessions-template.csv';
    link.click(); URL.revokeObjectURL(link.href);
  }, 'quiet'));
  panel.append(el('p', 'Columns: kind (center or univ100), center (blank for univ100), title, date (YYYY-MM-DD), start and end (24-hour HH:MM), staff (0, 1 or 2).', 'muted'));
  const file = input('file'); file.accept = '.csv,text/csv';
  const result = el('div', '', 'session-import-result');
  let selection = 0;
  const picker = form(panel, 'Preview file', async () => {
    const selected = file.files?.[0];
    if (!selected) {return;}
    if (selected.size > maxSessionCsvBytes) {throw new ApiError('INVALID_REQUEST', `The file is larger than ${maxSessionCsvBytes / 1024} KiB. Split it into smaller files.`);}
    const csv = await selected.text();
    const chosen = selection;
    const preview = await api.call('admin.import.sessions.preview', { csv });
    // A file chosen while this one was read replaces its preview, so a late answer is not shown.
    if (chosen !== selection) {return;}
    content.dataset.reviewing = 'true';
    renderPreview(csv, preview);
  });
  append(picker.node, field('CSV file', file), picker.submit);
  file.addEventListener('change', () => { selection++; result.replaceChildren(); delete content.dataset.reviewing; });
  panel.append(result);
  const sessionTable = (sessions: ResultOf<'admin.import.sessions.preview'>['sessions'], centers: ResultOf<'admin.import.sessions.preview'>['centers']) => {
    const region = table(['Row', 'Session', 'Date and time', 'Staff'], sessions.map(row => {
      const session = el('div', '', 'schedule-session');
      append(session, el('span', formatSessionTitle(row, centers), 'session-name'));
      if (row.kind === 'center') {session.append(el('span', row.title, 'session-time'));}
      return [String(row.row), session, `${row.date} · ${timeRange(row.start, row.end)}`, String(row.requiredStaffCount)];
    }));
    region.classList.add('session-import-sessions'); return region;
  };
  function renderPreview(csv: string, preview: ResultOf<'admin.import.sessions.preview'>) {
    result.replaceChildren();
    result.append(el('p', `${plural(preview.sessions.length, 'session')} to add · ${plural(preview.skipped.length, 'row')} already present · ${plural(preview.errors.length, 'error')}`, 'notice'));
    if (preview.errors.length) {
      result.append(el('h3', 'Errors'), el('p', 'Nothing will be added until every listed row is corrected. Fix the file and preview it again.', 'status error'),
        table(['Row', 'Problem'], preview.errors.map(error => [error.row === null ? 'File' : String(error.row), error.message])));
    }
    result.append(el('h3', 'Sessions to add'));
    if (preview.sessions.length) {result.append(sessionTable(preview.sessions, preview.centers));}
    else {empty(result, 'No new sessions in this file.');}
    if (preview.skipped.length) {
      const skipped = el('details', '', 'session-import-skipped');
      append(skipped, el('summary', `Already present (${preview.skipped.length})`), sessionTable(preview.skipped, preview.centers));
      result.append(skipped);
    }
    if (!preview.errors.length && preview.sessions.length) {
      const add = button(`Add ${plural(preview.sessions.length, 'session')}`, async () => {
        const promoted = await api.call('admin.import.sessions.promote', { csv }, preview.dataRevision);
        await refreshView('sessions', `${plural(promoted.sessions.length, 'session')} added. Preview the schedule before publishing.`, '.session-import-panel h2');
      });
      result.append(append(el('div', '', 'actions'), add));
    }
  }
}

const compareText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
type InsightsGridCell = ResultOf<'admin.insights.read'>['grid'][number];
const byWeekdayTime = (a: InsightsGridCell, b: InsightsGridCell) => a.weekday - b.weekday || compareText(a.start, b.start) || compareText(a.end, b.end);
const volunteerKey = (cell: InsightsGridCell) => cell.volunteers.map(volunteer => volunteer.id).sort().join('\0');

function insightsView(data: ResultOf<'admin.insights.read'>) {
  const list = card('Volunteers with time to give', 'Eligible volunteers without a current center assignment.'); content.append(list);
  const sorted = [...data.leftoverVolunteers];
  const order = select([['rank', 'Readiness rank'], ['name', 'Name'], ['email', 'Email']]);
  const rows = el('div'); panelToolbar(list, field('Sort volunteers by', order)); list.append(rows);
  function renderRows() {
    sorted.sort((a, b) => order.value === 'rank' ? (a.readinessRank ?? 99) - (b.readinessRank ?? 99) || a.name.localeCompare(b.name) : order.value === 'email' ? a.email.localeCompare(b.email) : a.name.localeCompare(b.name));
    rows.replaceChildren();
    if (sorted.length) { rows.append(table(['Name', 'Email', 'Readiness rank'], sorted.map(item => [item.name, item.email, item.readinessRank === null ? 'Not ranked' : String(item.readinessRank)]))); }
    else { empty(rows, 'All eligible volunteers have a center assignment.'); }
  }
  order.addEventListener('change', renderRows); renderRows();
  const overlap = card('Available together', 'Select a time interval to see volunteer names. The number in each cell shows the available volunteer count.'); content.append(overlap);
  const grid = el('div', '', 'heatmap'); const details = el('div', '', 'cell-details'); details.setAttribute('aria-live', 'polite');
  const maximum = Math.max(1, ...data.grid.map(cell => cell.count));
  for (let day = 1; day <= 5; day++) {
    const column = el('section', '', 'heatmap-column'); column.append(el('h3', days[day - 1]));
    for (const cell of data.grid.filter(item => item.weekday === day).sort((a, b) => a.start.localeCompare(b.start))) {
      const control = button(`${timeRange(cell.start, cell.end)} · ${cell.count}`, () => { grid.querySelectorAll('.heatmap-cell').forEach(cell => cell.setAttribute('aria-pressed', 'false')); control.setAttribute('aria-pressed', 'true'); details.replaceChildren(el('h3', `${days[day - 1]} · ${timeRange(cell.start, cell.end)}`), el('p', `${cell.count} volunteers available`)); if (cell.volunteers.length) { const namesList = el('ul'); cell.volunteers.forEach(volunteer => namesList.append(el('li', volunteer.name))); details.append(namesList); } else {empty(details, 'No volunteers are available in this interval.');} });
      control.className = 'heatmap-cell'; control.setAttribute('aria-pressed', 'false'); control.style.backgroundColor = `hsl(145 22% ${97 - (cell.count / maximum) * 20}%)`; control.setAttribute('aria-label', `${days[day - 1]} ${timeText(cell.start)} to ${timeText(cell.end)}, ${cell.count} available volunteers`); column.append(control);
    }
    grid.append(column);
  }
  append(overlap, grid, details);
  if (!data.grid.length) {empty(overlap, 'No availability intervals to show.');}

  const overlapTable = card('Availability overlap table', 'Each row shows a merged weekday and time interval with its available volunteers.'); content.append(overlapTable);
  if (data.grid.length) {
    const order = select([['weekday', 'Weekday and time'], ['count', 'Available volunteer count (high to low)']], 'weekday');
    const rows = el('div'); panelToolbar(overlapTable, field('Sort overlap intervals by', order)); overlapTable.append(rows);
    function renderOverlapRows() {
      const sorted = [...data.grid].sort((a, b) => order.value === 'count'
        ? b.count - a.count || byWeekdayTime(a, b) || compareText(volunteerKey(a), volunteerKey(b))
        : byWeekdayTime(a, b) || b.count - a.count || compareText(volunteerKey(a), volunteerKey(b)));
      const rendered = table(['Weekday', 'Time', 'Available volunteers', 'Volunteers'], sorted.map(cell => [
        days[cell.weekday - 1]!, timeRange(cell.start, cell.end), String(cell.count), cell.volunteers.map(volunteer => volunteer.name).join(', ') || '—',
      ]));
      rendered.querySelector('table')?.classList.add('overlap-table');
      rows.replaceChildren(rendered);
    }
    order.addEventListener('change', renderOverlapRows); renderOverlapRows();
    if (data.grid.every(cell => cell.count === 0)) {empty(overlapTable, 'No volunteers are available during the listed intervals.');}
  } else {empty(overlapTable, 'No overlap intervals are available.');}
}
export async function startClient(options: { fetch?: typeof fetch; confirm?: (message: string) => boolean; prompt?: (message: string) => string | null } = {}) {
  pageGeneration++; me = undefined; signingIn = false; activeTab = '';
  clientFetch = options.fetch ?? fetch; api = new ApiClient(clientFetch);
  confirmAction = options.confirm ?? (message => window.confirm(message)); promptAction = options.prompt ?? (message => window.prompt(message));
  app = document.querySelector<HTMLDivElement>('#app')!; shell(); await execute(signInView);
}
