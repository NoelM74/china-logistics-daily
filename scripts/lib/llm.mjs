/**
 * Model providers.
 *
 * The pipeline does not care who writes the briefing, only that it gets back
 * one JSON object it can validate. This file is the whole difference between
 * providers, so generate-briefing.mjs deals in plain turns and never in
 * vendor-specific message shapes.
 *
 * Three providers:
 *
 *   anthropic  Claude via the official SDK. Forces JSON with an assistant
 *              prefill, which is the most reliable trick available and the
 *              reason this pipeline has never had a parse failure.
 *
 *   nvidia     The free build.nvidia.com catalogue, OpenAI-compatible, over
 *              plain fetch. No prefill exists there, so JSON is forced with
 *              response_format instead. Several of that catalogue's strongest
 *              models are reasoning models that narrate their working before
 *              answering, so that is stripped before the JSON is extracted.
 *
 *   openrouter Free models on openrouter.ai, same wire format as nvidia. Its
 *              openrouter/free id picks any free model that is up, so the list
 *              cannot go completely dead the way NVIDIA's did in November 2026.
 *
 * BRIEFING_PROVIDER picks one. BRIEFING_FALLBACK lists others, tried in order
 * when the first cannot produce anything usable: a free tier with no SLA is a
 * fine way to write a newspaper and a poor way to guarantee one.
 */
import Anthropic from '@anthropic-ai/sdk';
import { Agent, fetch as undiciFetch } from 'undici';

/*
 * Node's built-in fetch drops any response whose headers take more than 300
 * seconds. NVIDIA's free tier sends no headers while a request is queued or a
 * model is still reasoning, so Nemotron 3 Ultra was cut off at exactly 300s,
 * twice, even with streaming on. This agent has no headers or body timeout;
 * the AbortSignal on each call is the only clock.
 */
const patientAgent = new Agent({ headersTimeout: 0, bodyTimeout: 0, connectTimeout: 30_000 });

const NVIDIA_BASE = process.env.NVIDIA_BASE_URL?.trim() || 'https://integrate.api.nvidia.com/v1';

/** Default model per provider, overridable with BRIEFING_MODEL. */
export const DEFAULT_MODELS = {
  anthropic: 'claude-sonnet-4-5-20250929',
  // Kimi K3 won the 30 September bake-off and was withdrawn from NVIDIA in
  // October. Nemotron 3 Ultra was the other free model to reach a publishable
  // briefing then (attempt 3, no invented sources), and as NVIDIA's own model
  // it is the least likely to be pulled from NVIDIA's catalogue. Super is the
  // smaller sibling. Re-tested 16 October with reasoning off: Ultra 504s at
  // NVIDIA's gateway, Super invented sources. Gemma 4 passed on attempt 2
  // with no slop and no invented sources; DeepSeek V4.1 Flash writes but long.
  // Both left in November. Tested 27 December: Qwen 4 passes on attempt 1 in 48s;
  // GLM 5.3 Flash, Kimi K3.1 Pro and MiniMax M3.1 Flash all 504. On OpenRouter,
  // Particle 1 passed on attempt 1 (5 min) and Nemotron VL on attempt 2 (12 min).
  // BRIEFING_MODEL overrides this list.
  nvidia: 'qwen/qwen4-35b-a3b',
  openrouter: 'particle-ai/particle-1:free,nvidia/nemotron-3.5-super-vl:free,google/gemma-4-31b-it:free,openrouter/free',
};

/**
 * Reasoning models narrate their thinking first. Some return it in a separate
 * field, some inline it in tags. Either way it is not the answer, and leaving
 * it in front of the JSON is the quickest route to a parse failure.
 */
function stripReasoning(text) {
  return text
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<thinking>[\s\S]*?<\/thinking>/gi, '')
    .replace(/<reasoning>[\s\S]*?<\/reasoning>/gi, '')
    // An unclosed block means the model ran out of room mid-thought. Drop the
    // rest: there is no answer after it anyway.
    .replace(/<think(?:ing)?>[\s\S]*$/i, '')
    .trim();
}

/** Strip a fenced code block if the model wrapped its object in one. */
function stripFence(text) {
  const m = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  return m ? m[1].trim() : text;
}

class AnthropicProvider {
  constructor({ apiKey, model, maxTokens, workspaceId }) {
    this.name = 'anthropic';
    this.model = model;
    this.maxTokens = maxTokens;
    this.client = new Anthropic({
      apiKey,
      ...(workspaceId ? { defaultHeaders: { 'anthropic-workspace-id': workspaceId } } : {}),
    });
  }

  async complete({ system, turns }) {
    const res = await this.client.messages.create({
      model: this.model,
      max_tokens: this.maxTokens,
      system,
      // The prefill forces the response to open as JSON, which removes the
      // single most common failure mode: a chatty preamble before the object.
      messages: [...turns, { role: 'assistant', content: '{' }],
    });

    const body = res.content
      .filter((c) => c.type === 'text')
      .map((c) => c.text)
      .join('');

    return {
      // Hand back a whole object, so the caller never has to know that a brace
      // was borrowed to start it.
      text: body.trimStart().startsWith('{') ? body : `{${body}`,
      usage: {
        input_tokens: res.usage?.input_tokens ?? 0,
        output_tokens: res.usage?.output_tokens ?? 0,
      },
      stopReason: res.stop_reason === 'max_tokens' ? 'length' : res.stop_reason,
    };
  }
}

/** NVIDIA and OpenRouter: both speak the OpenAI chat format. */
class OpenAICompatibleProvider {
  constructor({ name, label, baseUrl, noReasoning, apiKey, model, maxTokens, temperature }) {
    this.name = name;
    this.label = label;
    this.baseUrl = baseUrl;
    this.noReasoning = noReasoning;
    this.model = model;
    this.maxTokens = maxTokens;
    this.temperature = temperature;
    this.apiKey = apiKey;
  }

  /*
   * Streamed, and that is not optional. Node's fetch gives up on any response
   * whose headers take longer than 300 seconds, and a reasoning model that
   * thinks before it answers sends nothing at all until it has finished. GLM
   * 5.3, DeepSeek V4.1 Flash and GLM 5.3 Flash all died at exactly 300s in the
   * first bake-off for that reason, long before our own timeout. Streaming
   * returns headers at once and then keeps bytes moving, reasoning included.
   */
  async complete({ system, turns }, tries = 3) {
    const res = await undiciFetch(`${this.baseUrl}/chat/completions`, {
      dispatcher: patientAgent,
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify({
        model: this.model,
        messages: [{ role: 'system', content: system }, ...turns],
        max_tokens: this.maxTokens,
        temperature: this.temperature,
        // No prefill exists here, so this is what keeps the preamble out.
        // Models that ignore it still get caught by the brace extraction in
        // parseModelJson.
        response_format: { type: 'json_object' },
        stream: true,
        stream_options: { include_usage: true },
        // Reasoning off unless NVIDIA_THINKING=on. A briefing is writing to a
        // spec, not a puzzle, and reasoning is what broke every NVIDIA model
        // in October: Nemotron 3 Super spent 32,000 tokens thinking on each
        // of three attempts and wrote nothing. Both spellings are sent
        // because the templates disagree; a template ignores keys it does
        // not use.
        ...(process.env.NVIDIA_THINKING?.trim() === 'on'
          ? {}
          : this.noReasoning),
      }),
      // A reasoning model on a busy free tier is slow. Generous on purpose: a
      // late briefing beats no briefing.
      signal: AbortSignal.timeout(Number(process.env.NVIDIA_TIMEOUT_MS) || 1_200_000),
    });

    // Free models are often busy for a few seconds. Wait and ask again.
    if (res.status === 429 && tries > 1) {
      await res.text().catch(() => '');
      await new Promise((r) => setTimeout(r, 30_000));
      return this.complete({ system, turns }, tries - 1);
    }

    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 400);
      throw new Error(`${this.label} ${res.status} ${res.statusText}: ${detail}`);
    }

    let content = '';
    let reasoningChars = 0;
    let finish = 'stop';
    let usage = {};

    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of res.body) {
      buffer += decoder.decode(chunk, { stream: true });
      let nl;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') continue;

        let evt;
        try {
          evt = JSON.parse(data);
        } catch {
          continue; // a keep-alive or a split line; the next one will parse
        }
        // OpenRouter reports an upstream failure inside a 200 stream.
        if (evt.error) throw new Error(`${this.label} ${evt.error.code ?? ''}: ${evt.error.message ?? 'stream error'}`);
        const choice = evt.choices?.[0];
        // delta.reasoning_content is the model thinking aloud. It is never
        // part of the answer, so it is read past rather than collected.
        if (typeof choice?.delta?.content === 'string') content += choice.delta.content;
        if (typeof choice?.delta?.reasoning_content === 'string') reasoningChars += choice.delta.reasoning_content.length;
        if (typeof choice?.delta?.reasoning === 'string') reasoningChars += choice.delta.reasoning.length; // OpenRouter's name for it
        if (choice?.finish_reason) finish = choice.finish_reason;
        if (evt.usage) usage = evt.usage;
      }
    }

    return {
      text: stripFence(stripReasoning(content)),
      usage: {
        input_tokens: usage.prompt_tokens ?? 0,
        output_tokens: usage.completion_tokens ?? 0,
      },
      stopReason: finish,
      // So a failed attempt says whether the model wrote nothing or only thought.
      diagnostics: { answerChars: content.length, reasoningChars },
    };
  }
}

/** Build one provider by name. Throws if its key is missing. */
export function createProvider(name, { model, maxTokens = 8000, temperature = 0.7 } = {}) {
  if (name === 'anthropic') {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) throw new Error('ANTHROPIC_API_KEY is not set');
    return new AnthropicProvider({
      apiKey,
      model: model ?? DEFAULT_MODELS.anthropic,
      maxTokens,
      workspaceId: process.env.ANTHROPIC_WORKSPACE_ID,
    });
  }

  if (name === 'nvidia') {
    const apiKey = process.env.NVIDIA_API_KEY;
    if (!apiKey) throw new Error('NVIDIA_API_KEY is not set');
    return new OpenAICompatibleProvider({
      name,
      label: 'NVIDIA',
      baseUrl: NVIDIA_BASE,
      noReasoning: { chat_template_kwargs: { enable_thinking: false, thinking: false } },
      apiKey,
      model: model ?? DEFAULT_MODELS.nvidia,
      maxTokens,
      temperature,
    });
  }

  if (name === 'openrouter') {
    const apiKey = process.env.OPENROUTER_API_KEY;
    if (!apiKey) throw new Error('OPENROUTER_API_KEY is not set');
    return new OpenAICompatibleProvider({
      name,
      label: 'OpenRouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      // Low, not off: GLM 5.3 answers 400 when reasoning is disabled.
      noReasoning: { reasoning: { effort: 'low' } },
      apiKey,
      model: model ?? DEFAULT_MODELS.openrouter.split(',')[0],
      maxTokens,
      temperature,
    });
  }

  throw new Error(`unknown provider "${name}". Use "anthropic", "nvidia" or "openrouter".`);
}

/** Make the common auth and access failures self-explanatory in the log. */
export function explainApiError(err) {
  const msg = String(err?.message ?? err);

  if (msg.includes('anthropic-workspace-id')) {
    return (
      'The Anthropic key is identity-linked, so it needs a workspace id. Either add an ' +
      'ANTHROPIC_WORKSPACE_ID repo secret (Console > Settings > Workspaces, copy the id), ' +
      'or replace the key with a workspace-scoped one, which needs no extra header.'
    );
  }
  if (/NVIDIA 404/.test(msg)) {
    return (
      'NVIDIA returned 404 for that model. Either the id is wrong (check ' +
      'https://integrate.api.nvidia.com/v1/models for the exact string) or the model needs ' +
      '"Public API Endpoints" enabled on your NVIDIA organisation, which is requested on the ' +
      'developer forum. Newer models frequently need it.'
    );
  }
  if (/NVIDIA 401|NVIDIA 403/.test(msg)) {
    return 'NVIDIA_API_KEY was rejected. Generate a fresh key at build.nvidia.com.';
  }
  if (/NVIDIA 429/.test(msg)) {
    return 'NVIDIA rate limited the request. The free tier allows roughly 40 requests a minute.';
  }
  if (/OpenRouter 40[13]/.test(msg)) return 'OPENROUTER_API_KEY was rejected. Make a new key at openrouter.ai/keys.';
  if (/OpenRouter 429/.test(msg)) return `OpenRouter 429, busy model or daily cap: ${msg.slice(0, 400)}`;
  if (/OpenRouter/.test(msg)) return null;
  if (/timed out|TimeoutError/i.test(msg)) {
    return 'The model did not answer in time. Free-tier reasoning models queue under load; NVIDIA_TIMEOUT_MS raises the ceiling.';
  }
  if (msg.includes('401') || /authentication/i.test(msg)) {
    return 'ANTHROPIC_API_KEY was rejected. Check the repo secret is set and has not been revoked.';
  }
  if (msg.includes('429')) return 'Rate limited by the API. The next scheduled run will retry.';
  if (msg.includes('credit') || msg.includes('billing')) {
    return 'The Anthropic account is out of credit. Top up at console.anthropic.com.';
  }
  return null;
}
