import type { applicationTimeZone } from '../shared/domain/models';

// The scheduler imports from the society's single WhenIsGood results page.
export const whenIsGoodSource = { endpoint: 'https://whenisgood.net/d7y3d5c/results/{resultId}', resultId: 'mx8t23j' };

export interface AppConfig {
  timeZone: typeof applicationTimeZone;
  displayIncrementMinutes: number;
  operatingHoursStart: string;
  operatingHoursEnd: string;
  oauthClientId: string;
  adminEmails: Array<string>;
  /** Public application origin, used for links in volunteer email. */
  appUrl: string;
  calendarTokenKey?: string;
  /** New York date from which sessions follow the scheduler's hard rules and objective (`SCHEDULE_CUTOVER_DATE`). */
  scheduleCutoverDate: string;
}
