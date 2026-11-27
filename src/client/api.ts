import { Schema } from 'effect';
import { ErrorEnvelopeSchema, IdentityProofSchema, payloadSchemas, resultSchemas } from '../shared/api/schemas';
import type { PayloadOf, ResultOf } from '../shared/api/schemas';
import { isMutation } from '../shared/api/operations';
import type { Operation } from '../shared/api/operations';
export class ApiError extends Error {
  constructor(readonly code: string, message: string, readonly details?: unknown) { super(message); this.name = 'ApiError'; }
}
/** A failed transport keeps the same intent key; successful mutations consume it. */
export class ApiClient {
  private credential = '';
  private generation = 0;
  private scheduleProtocol = false;
  private readSessionProtocol = false;
  private signInProtocol = false;
  private readTicket?: { credential: string; expiresAt: number };
  private exchange?: Promise<unknown>;
  private readonly pending = new Map<string, string>();
  constructor(private readonly fetcher: typeof fetch = fetch) {}
  signIn(credential: string) { this.signOut(); this.credential = credential; }
  signOut() { this.generation++; this.credential = ''; this.readTicket = undefined; this.scheduleProtocol = false; this.readSessionProtocol = false; this.signInProtocol = false; this.exchange = undefined; this.pending.clear(); }
  call<O extends Operation>(operation: O, payload: PayloadOf<O>, revision?: number): Promise<ResultOf<O>> {
    return this.perform(operation, payload, revision, false);
  }
  private async perform<O extends Operation>(operation: O, payload: PayloadOf<O>, revision: number | undefined, renewed: boolean): Promise<ResultOf<O>> {
    if (!this.credential) {throw new ApiError('UNAUTHORIZED', 'Please sign in to continue.');}
    const generation = this.generation;
    const schedule = operation === 'admin.schedule.read' && this.scheduleProtocol;
    const readSession = this.readSessionProtocol && !isMutation(operation) && operation !== 'session.me';
    if ((schedule || readSession) && (!this.readTicket || this.readTicket.expiresAt <= Date.now())) {
      const exchange = this.exchange ??= this.call('session.me', {});
      try { await exchange; } finally { if (this.exchange === exchange) {this.exchange = undefined;} }
      if (generation !== this.generation) {throw new ApiError('UNAUTHORIZED', 'Please sign in again.');}
    }
    const normalized = Schema.decodeUnknownSync(payloadSchemas[operation])(payload);
    const identityProof = operation === 'session.me' && this.signInProtocol ? await this.proveIdentity(generation) : undefined;
    if (generation !== this.generation) {throw new ApiError('UNAUTHORIZED', 'Please sign in again.');}
    const body: Record<string, unknown> = { operation, payload: normalized, credential: identityProof ?? (schedule || readSession ? this.readTicket?.credential : this.credential) };
    const intent = JSON.stringify([operation, normalized, revision]);
    if (isMutation(operation)) {
      if (revision === undefined) {throw new ApiError('INVALID_REQUEST', 'Reload this view before saving.');}
      body.expectedRevision = revision;
      let key = this.pending.get(intent);
      if (!key) { key = crypto.randomUUID(); this.pending.set(intent, key); }
      body.idempotencyKey = key;
    }
    let response: Response;
    // Native browser fetch rejects an unrelated object as its receiver.
    const fetcher = this.fetcher;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (operation === 'admin.sync.read') {headers['X-Sync-Read-Protocol'] = '2';}
    try { response = await fetcher(schedule ? '/api/schedule' : '/api', { method: 'POST', headers, body: JSON.stringify(body) }); }
    catch { throw new ApiError('NETWORK_ERROR', 'Could not reach the server. Your changes have not been confirmed. You can retry.'); }
    let envelope: unknown;
    try { envelope = await response.json(); } catch { throw new ApiError('INVALID_RESPONSE', 'The server returned an unreadable response. Please try again.'); }
    if (generation !== this.generation) {throw new ApiError('UNAUTHORIZED', 'Please sign in again.');}
    if (typeof envelope === 'object' && envelope !== null && 'ok' in envelope && envelope.ok === false) {
      const failure = Schema.decodeUnknownSync(ErrorEnvelopeSchema)(envelope);
      const details = failure.error.details;
      if (operation === 'session.me' && !renewed && failure.error.code === 'INVALID_REQUEST'
        && typeof details === 'object' && details !== null && 'signInProtocol' in details && details.signInProtocol === 3) {
        this.signInProtocol = true;
        return this.perform(operation, payload, revision, true);
      }
      if (!isMutation(operation) && operation !== 'session.me' && !renewed && failure.error.code === 'INVALID_REQUEST'
        && typeof details === 'object' && details !== null && 'readSessionProtocol' in details && details.readSessionProtocol === 2) {
        this.readSessionProtocol = true; this.scheduleProtocol = true; this.readTicket = undefined;
        return this.perform(operation, payload, revision, true);
      }
      if (operation === 'admin.schedule.read' && !schedule && !renewed && failure.error.code === 'INVALID_REQUEST'
        && typeof details === 'object' && details !== null && 'scheduleReadProtocol' in details && details.scheduleReadProtocol === 1) {
        this.scheduleProtocol = true; this.readTicket = undefined;
        return this.perform(operation, payload, revision, true);
      }
      if ((schedule || readSession) && failure.error.code === 'UNAUTHORIZED' && !renewed) {
        this.readTicket = undefined;
        return this.perform(operation, payload, revision, true);
      }
      throw new ApiError(failure.error.code, failure.error.message, details);
    }
    if (!response.ok || typeof envelope !== 'object' || envelope === null || !('ok' in envelope) || envelope.ok !== true || !('data' in envelope)) {throw new ApiError('INVALID_RESPONSE', 'The server returned an unexpected response. Please reload.');}
    const data = Schema.decodeUnknownSync(resultSchemas[operation])(envelope.data) as ResultOf<O>;
    if (operation === 'session.me') {
      const session = data as ResultOf<'session.me'>;
      const ticket = session.readSession ?? session.scheduleRead;
      if (this.readSessionProtocol && !session.readSession) {throw new ApiError('UNAUTHORIZED', 'Please reload and sign in again.');}
      this.readSessionProtocol = !!session.readSession;
      if (ticket) { this.scheduleProtocol = true; this.readTicket = ticket; }
      else if (this.scheduleProtocol) {throw new ApiError('UNAUTHORIZED', 'Please reload and sign in again.');}
    }
    this.pending.delete(intent);
    return data;
  }
  private async proveIdentity(generation: number): Promise<string> {
    const fetcher = this.fetcher;
    let response: Response;
    try { response = await fetcher('/api/identity', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ credential: this.credential }) }); }
    catch { throw new ApiError('NETWORK_ERROR', 'Could not reach the server. Please retry signing in.'); }
    let envelope: unknown;
    try { envelope = await response.json(); }
    catch { throw new ApiError('INVALID_RESPONSE', 'The server returned an unreadable response. Please try again.'); }
    if (generation !== this.generation) {throw new ApiError('UNAUTHORIZED', 'Please sign in again.');}
    if (typeof envelope === 'object' && envelope !== null && 'ok' in envelope && envelope.ok === false) {
      const failure = Schema.decodeUnknownSync(ErrorEnvelopeSchema)(envelope);
      throw new ApiError(failure.error.code, failure.error.message);
    }
    if (!response.ok || typeof envelope !== 'object' || envelope === null || !('ok' in envelope) || envelope.ok !== true || !('data' in envelope)) {throw new ApiError('INVALID_RESPONSE', 'The server returned an unexpected response. Please reload.');}
    const proof = Schema.decodeUnknownSync(IdentityProofSchema)(envelope.data);
    if (!proof.credential.startsWith('g1.') || proof.credential.length > 8192) {throw new ApiError('INVALID_RESPONSE', 'The server returned an invalid sign-in proof.');}
    return proof.credential;
  }

}
