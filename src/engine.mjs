// The Retry engine: run one agent step, work out why it failed, change the right thing, and keep a receipt.
import { randomUUID } from 'node:crypto';

/**
 * What to change for each kind of failure, tried left to right.
 *   route   go to the next model or tool, whichever one failed
 *   revise  send a corrected input, once per kind of failure
 *   wait    same request again, after a pause
 * An empty list stops the run: nothing Retry can change would help.
 */
export const PLAYBOOK = {
  rate_limited: ['route', 'wait'],
  unavailable: ['route', 'wait'],
  timeout: ['route', 'wait'],
  not_found: ['route'],
  tool_error: ['route'],
  bad_input: ['revise', 'route'],
  bad_output: ['revise', 'route'],
  truncated: ['revise', 'route'],
  too_long: ['revise', 'route'],
  refused: ['route'], // never reworded: another model may answer, but Retry doesn't argue with a refusal
  access: [],
  bad_request: [],
  unknown: [],
};

/** Throw this from a step to say exactly what went wrong. */
export class Failure extends Error {
  /** @param {{ source?: 'model' | 'tool', retryAfterMs?: number, notApplied?: boolean, cause?: unknown }} [details]
   *  notApplied: a side effect was attempted and definitely didn't happen, so another route is safe. */
  constructor(kind, message, details = {}) {
    super(message, { cause: details.cause });
    if (!(kind in PLAYBOOK)) throw new TypeError(`unknown failure kind: ${kind}`);
    this.name = 'Failure';
    this.kind = kind;
    this.source = details.source;
    this.retryAfterMs = details.retryAfterMs;
    this.notApplied = details.notApplied ?? false;
  }
}

/** The step could not be completed. `receipt` says what was tried. */
export class RecoveryError extends Error {
  constructor(receipt, cause) {
    super(`${receipt.step}: ${receipt.stopped}`, { cause });
    this.name = 'RecoveryError';
    this.receipt = receipt;
  }
}

const BY_STATUS = {
  400: 'bad_request', 401: 'access', 402: 'access', 403: 'access', 404: 'not_found', 408: 'timeout', 413: 'too_long',
  422: 'bad_request', 429: 'rate_limited',
};
// Errors that arrive inside a stream carry a type and no useful status.
const BY_TYPE = { rate_limit_error: 'rate_limited', overloaded_error: 'unavailable', api_error: 'unavailable' };
const NETWORK = new Set(['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'ETIMEDOUT', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT']);

/** Turn any thrown error into a Failure, from its status, type or code. Messages are never matched. */
export function classify(error) {
  if (error instanceof Failure) return error;
  const message = String(error?.message ?? error);
  const code = error?.code ?? error?.cause?.code;
  const kind = BY_TYPE[error?.type] ?? BY_STATUS[error?.status] ?? (error?.status >= 500 ? 'unavailable'
    : NETWORK.has(code) ? 'unavailable'
      : error?.name === 'TimeoutError' ? 'timeout' : 'unknown');
  const seconds = Number(error?.headers?.get?.('retry-after') ?? NaN);
  return new Failure(kind, message, { cause: error, retryAfterMs: Number.isFinite(seconds) ? seconds * 1000 : undefined });
}

/** The default correction for a text prompt: the same prompt plus what was wrong with the last answer. */
function reviseText(input, failure) {
  if (typeof input !== 'string' || failure.kind === 'too_long') return undefined;
  const problem = failure.kind === 'truncated' ? 'Your last answer was cut off. Give a complete, shorter answer.'
    : `Your last answer was rejected: ${failure.message}\nFix that and answer again.`;
  return `${input}\n\n${problem}`;
}

const sleep = (ms) => new Promise((done) => { setTimeout(done, ms); });

/**
 * Run one step until it works or there is nothing useful left to change.
 *
 * `run` gets { input, model, tool, signal, stepId, commit }. Pass `signal` to whatever it calls. Call `commit()`
 * right before anything that can't safely happen twice: after it, Retry stops rather than repeat the step.
 * `stepId` is the same for every attempt, so it works as an idempotency key.
 *
 * @returns {Promise<{ output: any, receipt: object }>} or throws RecoveryError
 */
export async function recover({
  step, run, input, models = [], tools = [], check, revise = reviseText, onReceipt,
  maxAttempts = 4, attemptTimeoutMs = 60_000, deadlineMs = 180_000, backoffMs = 500,
}) {
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  const stepId = randomUUID();
  const at = { model: 0, tool: 0 };
  const lists = { model: models, tool: tools };
  const revised = new Set();
  const attempts = [];
  let original = input;
  let lastError;

  const finish = (outcome, stopped) => {
    const receipt = { id: stepId, at: new Date().toISOString(), step, outcome, ms: elapsed(), attempts, ...(stopped && { stopped }) };
    // The step's result matters more than its log, so a broken sink can't fail the step.
    try { onReceipt?.(receipt); } catch (e) { console.error(`retry: onReceipt failed: ${e.message}`); }
    return receipt;
  };

  for (;;) {
    let committed = false;
    const abort = new AbortController();
    const begun = elapsed();
    const limit = Math.max(1, Math.min(attemptTimeoutMs, deadlineMs - begun));
    const record = { model: models[at.model], tool: tools[at.tool], ms: 0 };
    attempts.push(record);
    let timer;
    let failure;
    try {
      const timedOut = new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new Failure('timeout', `no answer after ${limit} ms`));
          abort.abort();
        }, limit);
      });
      const commit = () => {
        // An attempt Retry has given up on may still be running. It must not act once another has taken over.
        if (abort.signal.aborted) throw new Error('this attempt was abandoned; do not act');
        committed = true;
      };
      const output = await Promise.race([
        (async () => run({ input, model: record.model, tool: record.tool, signal: abort.signal, stepId, commit }))(),
        timedOut,
      ]);
      const problem = await check?.(output);
      if (problem) throw new Failure('bad_output', problem);
      record.ms = elapsed() - begun;
      return { output, receipt: finish(attempts.length === 1 ? 'first_try' : 'rescued') };
    } catch (e) {
      lastError = e;
      failure = classify(e);
      abort.abort(); // from here on a late commit() is refused
    } finally {
      clearTimeout(timer);
    }

    record.ms = elapsed() - begun;
    record.failure = { kind: failure.kind, message: failure.message.slice(0, 300) };
    const stop = (why) => new RecoveryError(finish('failed', why), lastError);

    if (committed && !failure.notApplied) {
      throw stop(['timeout', 'unavailable', 'unknown'].includes(failure.kind) ? 'the action may already have happened, so it was not repeated'
        : 'it answered with a failure after acting, and is not safe to repeat');
    }
    if (!PLAYBOOK[failure.kind].length) throw stop(`${failure.kind}: nothing Retry can change would fix this`);
    if (attempts.length >= maxAttempts) throw stop(`reached the limit of ${maxAttempts} attempts`);
    if (elapsed() >= deadlineMs) throw stop(`ran out of time after ${deadlineMs} ms`);

    const source = failure.source
      ?? (tools.length && (!models.length || failure.kind === 'tool_error' || failure.kind === 'bad_input') ? 'tool' : 'model');

    let change;
    for (const move of PLAYBOOK[failure.kind]) {
      if (move === 'route' && at[source] + 1 < lists[source].length) {
        at[source] += 1;
        change = { what: source, to: lists[source][at[source]] };
      } else if (move === 'revise' && !revised.has(failure.kind)) {
        // Corrections build on the original input, so they don't pile up.
        const next = await revise(original, failure);
        if (next !== undefined) {
          revised.add(failure.kind);
          input = next;
          if (failure.kind === 'too_long') original = next;
          change = { what: 'input' };
        }
      } else if (move === 'wait') {
        const ms = Math.round(failure.retryAfterMs ?? backoffMs * 2 ** (attempts.length - 1) * (0.5 + Math.random() / 2));
        if (elapsed() + ms < deadlineMs) {
          change = { what: 'wait', ms };
          await sleep(ms);
        }
      }
      if (change) break;
    }
    if (!change) throw stop(`${failure.kind}: no other route left`);
    record.change = change;
  }
}

const describe = (c) => ({ model: `switched model to ${c.to}`, tool: `switched tool to ${c.to}`, input: 'corrected the input', wait: `waited ${c.ms} ms` })[c.what];

/** A receipt as a few lines of plain text. */
export function formatReceipt(receipt) {
  const lines = [`${receipt.step}: ${receipt.outcome.replace('_', ' ')} in ${receipt.ms} ms`];
  receipt.attempts.forEach((a, i) => {
    const on = [a.model, a.tool].filter(Boolean).join(' + ');
    lines.push(`  ${i + 1}. ${on ? `${on}: ` : ''}${a.failure ? `${a.failure.kind} (${a.failure.message})` : 'ok'}${a.change ? ` -> ${describe(a.change)}` : ''}`);
  });
  if (receipt.stopped) lines.push(`  stopped: ${receipt.stopped}`);
  return lines.join('\n');
}
