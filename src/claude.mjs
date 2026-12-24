// Calls Claude for a recover() step, turning every way a reply can fail into a Failure.
// Takes your own @anthropic-ai/sdk client, so the engine itself has no dependencies.
import { Failure } from './engine.mjs';

const BY_STOP = {
  refusal: ['refused', 'the model declined the request'],
  max_tokens: ['truncated', 'the answer hit max_tokens'],
  model_context_window_exceeded: ['too_long', 'the conversation filled the context window'],
  schema_enforcement_failed: ['bad_output', 'the answer never matched the schema'],
};

/**
 * @param client an Anthropic client
 * @param attempt what recover() passed to `run`
 * @param params Messages API params without `model`. They go to every model on the route, so leave out settings that
 *   only some models accept (sampling, disabled thinking, forced tool_choice).
 */
export async function askClaude(client, attempt, params) {
  let message;
  try {
    // The SDK's own retries are off: they would repeat the same request and hide the first failure from the receipt.
    message = await client.messages.create({ ...params, model: attempt.model }, { signal: attempt.signal, maxRetries: 0 });
  } catch (e) {
    // The SDK's connection errors are the only API errors with no status and no type.
    if (client.constructor.APIConnectionError && e instanceof client.constructor.APIConnectionError) {
      throw new Failure('unavailable', e.message, { source: 'model', cause: e });
    }
    throw e;
  }
  const stop = BY_STOP[message.stop_reason];
  if (stop) throw new Failure(stop[0], stop[1], { source: 'model' });
  return message;
}

export const textOf = (message) => message.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
