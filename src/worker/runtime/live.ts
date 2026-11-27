import { scheduleReadMode } from '../scheduleRead/configuration';
import type { ScheduleReadBindings } from '../scheduleRead/configuration';
import { Context, Effect } from 'effect';
import { applicationTimeZone } from '../../shared/domain/models';
import { instantMilliseconds } from '../../shared/domain/availability';
import { isISODate } from '../../shared/domain/dates';
import { defaultCutoverDate } from '../../shared/domain/schedule-rules';
import { AuthService, makeGoogleAuth } from '../services/AuthService';
import { Database, makeDatabase } from '../services/Database';
import { AfterResponse, makeAfterResponse } from '../services/AfterResponse';
import { Clock } from '../services/Clock';
import { IdGenerator } from '../services/IdGenerator';
import { EmailService, makeResendEmail } from '../services/EmailService';
import { makeGmailEmail } from '../services/GmailService';
import { WhenIsGoodClient, makeWhenIsGoodClient, fetchWhenIsGoodResults } from '../services/WhenIsGoodClient';
import { whenIsGoodSource } from '../config';
import type { AppConfig } from '../config';
import { makeSynchronizationJobs, SynchronizationJobs } from '../synchronizationJobs';
import type { SyncQueue } from '../repositories/synchronizationJobs';
import { deliverScheduleChangeEmails } from '../scheduleChangeDelivery';

export interface Bindings extends ScheduleReadBindings {
  SCHEDULE_READER?: Fetcher;
  DB: D1Database; ASSETS: Fetcher; SYNC_QUEUE: SyncQueue; SYNC_DEAD_LETTER_QUEUE: string;
  TIME_ZONE: string; DISPLAY_INCREMENT_MINUTES: string; OPERATING_HOURS_START: string; OPERATING_HOURS_END: string;
  OAUTH_CLIENT_ID: string; ADMIN_EMAILS: string; APP_URL: string;
  CALENDAR_TOKEN_KEY?: string;
  SCHEDULE_CUTOVER_DATE?: string;
  EMAIL_API_KEY?: string; EMAIL_FROM: string;
  EMAIL_PROVIDER?: 'resend' | 'gmail';
  GMAIL_CLIENT_ID?: string; GMAIL_CLIENT_SECRET?: string; GMAIL_REFRESH_TOKEN?: string;
}

// Initialize pure timezone machinery during module startup, rather than charging
// its first use to an authenticated request. This reads no clock or external data.
instantMilliseconds('2000-01-01', '12:00', applicationTimeZone);

// Authentication caches only public signing keys. Users/roles always come from D1.
const verifiers = new Map<string, ReturnType<typeof makeGoogleAuth>>();
export function liveServices(env: Bindings, authentication: ReturnType<typeof makeGoogleAuth> | undefined, context: ExecutionContext) {
  let verifier = verifiers.get(env.OAUTH_CLIENT_ID);
  if (!verifier && !authentication) {
    verifier = makeGoogleAuth({ audience: env.OAUTH_CLIENT_ID, fetch, now: () => Date.now() });
    verifiers.set(env.OAUTH_CLIENT_ID, verifier);
  }
  return Context.mergeAll(
    synchronizationServices(env), Context.make(SynchronizationJobs, synchronizationJobs(env)), Context.make(AuthService, authentication ?? verifier!),
    Context.make(EmailService, emailService(env)), Context.make(AfterResponse, makeAfterResponse(context)),
  );
}

function emailService(env: Bindings) {
  return env.EMAIL_PROVIDER === 'gmail'
    ? makeGmailEmail({ clientId: env.GMAIL_CLIENT_ID ?? '', clientSecret: env.GMAIL_CLIENT_SECRET ?? '',
      refreshToken: env.GMAIL_REFRESH_TOKEN ?? '', from: env.EMAIL_FROM, fetch })
    : makeResendEmail({ apiKey: env.EMAIL_API_KEY ?? '', from: env.EMAIL_FROM, fetch });
}

/** A maintenance delivery sends one bounded batch of schedule change emails in its own invocation budget. */
export function deliverScheduleChangeEmailBatch(env: Bindings): Promise<number> {
  return Effect.runPromise(deliverScheduleChangeEmails.pipe(Effect.provide(Context.mergeAll(systemServices,
    Context.make(Database, makeDatabase(env.DB, scheduleReadMode(env) !== 'disabled')), Context.make(EmailService, emailService(env))))));
}

/** These services own no resources, so a request needs no layer acquisition/scope. */
const systemServices = Context.merge(
  Context.make(Clock, { now: Effect.sync(() => new Date()) }),
  Context.make(IdGenerator, { next: Effect.sync(() => crypto.randomUUID()) }),
);

/** The scheduled runtime has no Google authentication or email capability. */
export function synchronizationServices(env: Bindings) {
  return Context.mergeAll(systemServices, Context.make(Database, makeDatabase(env.DB, scheduleReadMode(env) !== 'disabled')),
    Context.make(WhenIsGoodClient, makeWhenIsGoodClient({ endpoint: whenIsGoodSource.endpoint, fetch })));
}

export function appConfig(env: Bindings): AppConfig {
  const scheduleCutoverDate = env.SCHEDULE_CUTOVER_DATE ?? defaultCutoverDate;
  if (!isISODate(scheduleCutoverDate)) {throw new RangeError('SCHEDULE_CUTOVER_DATE must be a YYYY-MM-DD date');}
  return { timeZone: applicationTimeZone, displayIncrementMinutes: Number(env.DISPLAY_INCREMENT_MINUTES),
    operatingHoursStart: env.OPERATING_HOURS_START, operatingHoursEnd: env.OPERATING_HOURS_END,
    oauthClientId: env.OAUTH_CLIENT_ID, adminEmails: env.ADMIN_EMAILS.split(',').map((email) => email.trim()).filter(Boolean),
    appUrl: env.APP_URL,
    calendarTokenKey: env.CALENDAR_TOKEN_KEY, scheduleCutoverDate };
}

/** Synchronization stages receive no authentication or email services. */
export function synchronizationJobs(env: Bindings) {
  return makeSynchronizationJobs({ db: env.DB, queue: env.SYNC_QUEUE, config: appConfig(env),
    fetchSource: () => fetchWhenIsGoodResults({ endpoint: whenIsGoodSource.endpoint, fetch }, whenIsGoodSource.resultId) });
}
