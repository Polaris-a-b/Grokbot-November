// Claude provider: used when ANTHROPIC_API_KEY is set and no XAI_API_KEY is.
// Same contract as callGrok in server.js: returns the parsed JSON object, throws on failure
// (the caller falls back to demo data).

import Anthropic from '@anthropic-ai/sdk';

export const CLAUDE_MODEL = process.env.CLAUDE_MODEL?.trim() || 'claude-opus-5-5';
const client = process.env.ANTHROPIC_API_KEY?.trim() ? new Anthropic({ maxRetries: 1 }) : null;
export const hasClaude = Boolean(client);

const jsonFromText = (text) => {
  const t = text.trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('Claude response had no JSON object');
  return JSON.parse(t.slice(start, end + 1));
};

export async function callClaude({ system, user, schema, webSearch = false, signal, timeoutMs = 30_000 }) {
  if (!client) throw new Error('ANTHROPIC_API_KEY not set');

  const params = {
    model: CLAUDE_MODEL,
    max_tokens: 16000,
    system,
    messages: [{ role: 'user', content: user }],
    // Quick picks don't need deep thought; web research gets a bit more.
    output_config: { effort: webSearch ? 'medium' : 'low' },
    // If a request is declined by a safety classifier, the API reruns it on a fallback model.
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
  };

  if (webSearch) {
    // Web search answers carry citations, so ask for JSON in the prompt and parse it out.
    params.tools = [{ type: 'web_search_20260209', name: 'web_search', max_uses: 3 }];
    params.messages[0].content = `${user}\n\nReply with ONLY a JSON object (no prose, no code fences) matching this JSON Schema:\n${JSON.stringify(schema)}`;
  } else {
    params.output_config.format = { type: 'json_schema', schema };
  }

  const res = await client.beta.messages.create(params, { signal, timeout: timeoutMs });

  if (res.stop_reason === 'refusal') throw new Error(`Claude declined (${res.stop_details?.category ?? 'no category'})`);
  if (res.stop_reason === 'max_tokens') throw new Error('Claude hit max_tokens');
  if (res.stop_reason === 'pause_turn') throw new Error('Claude web search paused before finishing');

  const text = res.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  if (!text.trim()) throw new Error('Claude response had no text');
  return webSearch ? jsonFromText(text) : JSON.parse(text);
}
