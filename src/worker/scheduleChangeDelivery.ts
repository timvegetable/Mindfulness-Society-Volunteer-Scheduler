import { Effect } from 'effect';
import { Clock } from './services/Clock';
import { Database } from './services/Database';
import { EmailService } from './services/EmailService';

/**
 * Send one bounded batch of pending schedule change emails. A failed send is recorded for
 * retry and never fails the batch; storage errors propagate to the caller.
 */
export const deliverScheduleChangeEmails = Effect.gen(function* () {
  const database = yield* Database;
  const email = yield* EmailService;
  const now = yield* (yield* Clock).now;
  const claimed = yield* database.claimScheduleChangeEmails(now.toISOString());
  for (const row of claimed) {
    const sent = yield* email.send({ to: [row.recipient], subject: row.subject, text: row.body })
      .pipe(Effect.as(true), Effect.catchCause(() => Effect.succeed(false)));
    yield* database.recordScheduleChangeEmail(row, sent);
  }
  return claimed.length;
});
