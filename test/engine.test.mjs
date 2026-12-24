import test from 'node:test';
import assert from 'node:assert/strict';
import { Failure, RecoveryError, recover } from '../src/engine.mjs';
import { askClaude } from '../src/claude.mjs';

const httpError = (status, headers = {}) => Object.assign(new Error(`HTTP ${status}`), { status, headers: new Headers(headers) });
const script = (...results) => {
  const seen = [];
  return { seen, run: async (a) => { seen.push(a); const r = results[seen.length - 1]; if (r instanceof Error) throw r; return r; } };
};
const failed = async (options) => {
  try { await recover({ step: 's', ...options }); } catch (e) { assert.ok(e instanceof RecoveryError, e.stack); return e.receipt; }
  assert.fail('expected the step to fail');
};

test('each failure changes the thing that failed', async (t) => {
  const cases = [
    ['overloaded model -> next model', httpError(529), 'model', 'm2', 't1'],
    ['rate limit -> next model', httpError(429), 'model', 'm2', 't1'],
    ['refusal -> next model, never reworded', new Failure('refused', 'no'), 'model', 'm2', 't1'],
    ['broken tool -> next tool', new Failure('tool_error', '503'), 'tool', 'm1', 't2'],
    ['tool rate limit -> next tool', new Failure('rate_limited', '429', { source: 'tool' }), 'tool', 'm1', 't2'],
  ];
  for (const [name, error, what, model, tool] of cases) {
    await t.test(name, async () => {
      const s = script(error, 'ok');
      const { output, receipt } = await recover({ step: 's', input: 'p', models: ['m1', 'm2'], tools: ['t1', 't2'], run: s.run });
      assert.equal(output, 'ok');
      assert.equal(receipt.outcome, 'rescued');
      assert.equal(receipt.attempts[0].change.what, what);
      assert.deepEqual([s.seen[1].model, s.seen[1].tool, s.seen[1].input], [model, tool, 'p']);
    });
  }
});

test('a bad answer gets a corrected prompt first, then another model', async () => {
  const s = script('bad', 'bad', 'good');
  const { receipt } = await recover({ step: 's', input: 'p', models: ['m1', 'm2'], run: s.run, check: (o) => (o === 'bad' ? 'not JSON' : undefined) });
  assert.match(s.seen[1].input, /^p\n\n.*not JSON/);
  assert.equal(s.seen[1].model, 'm1');
  assert.equal(s.seen[2].model, 'm2');
  assert.deepEqual(receipt.attempts.map((a) => a.change?.what), ['input', 'model', undefined]);
});

test('with nowhere to go, a rate limit waits as long as the server asked', async () => {
  const s = script(httpError(429, { 'retry-after': '0.05' }), 'ok');
  const { receipt } = await recover({ step: 's', models: ['m1'], run: s.run });
  assert.deepEqual(receipt.attempts[0].change, { what: 'wait', ms: 50 });
});

test('stops at once on failures it cannot fix', async () => {
  for (const error of [httpError(401), httpError(400), new TypeError('bug')]) {
    const s = script(error, 'ok');
    const receipt = await failed({ models: ['m1', 'm2'], run: s.run });
    assert.equal(s.seen.length, 1);
    assert.equal(receipt.outcome, 'failed');
  }
});

test('never repeats a side effect that may have happened', async () => {
  let charges = 0;
  const receipt = await failed({
    tools: ['pay1', 'pay2'], attemptTimeoutMs: 20,
    run: async ({ commit }) => { commit(); charges += 1; await new Promise(() => {}); },
  });
  assert.equal(charges, 1);
  assert.match(receipt.stopped, /may already have happened/);
});

test('a bad result after a side effect does not repeat it either', async () => {
  let sent = 0;
  await failed({ tools: ['a', 'b'], check: () => 'wrong', run: async ({ commit }) => { commit(); sent += 1; } });
  assert.equal(sent, 1);
});

test('reroutes a side effect that definitely did not happen', async () => {
  const { output } = await recover({
    step: 's', tools: ['pay1', 'pay2'],
    run: async ({ tool, commit }) => { commit(); if (tool === 'pay1') throw new Failure('tool_error', 'declined', { notApplied: true }); return tool; },
  });
  assert.equal(output, 'pay2');
});

test('an abandoned attempt cannot act after another has taken over', async () => {
  const acted = [];
  let late;
  await recover({
    step: 's', tools: ['slow', 'fast'], attemptTimeoutMs: 20,
    run: ({ tool, commit }) => {
      const work = (async () => { if (tool === 'slow') await new Promise((r) => { setTimeout(r, 60); }); commit(); acted.push(tool); })();
      if (tool === 'slow') late = work;
      return work;
    },
  });
  await assert.rejects(late, /abandoned/);
  assert.deepEqual(acted, ['fast']);
});

test('respects the attempt limit and the deadline', async () => {
  const always = async () => { throw httpError(503); };
  assert.equal((await failed({ run: always, maxAttempts: 3, backoffMs: 1 })).attempts.length, 3);
  const receipt = await failed({ run: () => new Promise(() => {}), deadlineMs: 40, backoffMs: 1000 });
  assert.ok(receipt.ms < 500, `took ${receipt.ms} ms`);
});

test('a Claude reply that arrives with HTTP 200 can still be a failure', async () => {
  const kinds = { refusal: 'refused', max_tokens: 'truncated', schema_enforcement_failed: 'bad_output' };
  for (const [stop_reason, kind] of Object.entries(kinds)) {
    let sent;
    const client = { messages: { create: async (body, options) => { sent = { body, options }; return { stop_reason, content: [] }; } } };
    await assert.rejects(askClaude(client, { model: 'm1' }, { max_tokens: 10, messages: [] }), (e) => e.kind === kind);
    assert.equal(sent.body.model, 'm1');
    assert.equal(sent.options.maxRetries, 0);
  }
});
