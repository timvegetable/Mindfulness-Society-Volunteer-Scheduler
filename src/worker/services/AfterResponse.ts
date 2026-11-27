import { Context, Effect } from 'effect';

/** Work that must finish but must not delay the response: the runtime keeps the invocation alive for it. */
export class AfterResponse extends Context.Service<AfterResponse, {
  readonly run: (work: Effect.Effect<void>) => Effect.Effect<void>;
}>()('AfterResponse') {}

/** Hands the work to the runtime's `waitUntil`, so the response can be sent first. */
export const makeAfterResponse = (context: { waitUntil: (promise: Promise<unknown>) => void }) =>
  AfterResponse.of({ run: work => Effect.sync(() => { context.waitUntil(Effect.runPromise(work)); }) });
