/** A Worker execution context for calling `fetch` directly: work given to `waitUntil` simply runs. */
export function executionContext(): ExecutionContext {
  return { waitUntil: promise => { void promise; }, passThroughOnException: () => undefined, props: {} } as ExecutionContext;
}
