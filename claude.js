// Claude provider: used when ANTHROPIC_API_KEY is set and no XAI_API_KEY is.
// Same contract as callGrok in server.js: returns the parsed JSON object, throws on failure
// (the caller falls back to demo data).

import Anthropic from '@anthropic-ai/sdk';

// Haiku for quick picks and written recipes (fast, cheap); Sonnet when searching the web
// (the current web search tool supports Sonnet 5.5, not Haiku).
export const CLAUDE_MODEL = process.env.CLAUDE_MODEL?.trim() || 'claude-haiku-5-5';
export const CLAUDE_WEB_MODEL = process.env.CLAUDE_WEB_MODEL?.trim() || 'claude-sonnet-5-5';
const apiKey = process.env.ANTHROPIC_API_KEY?.trim();
const client = apiKey ? new Anthropic({ apiKey, maxRetries: 1 }) : null; // trimmed: stray spaces in .env break auth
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

  const model = webSearch ? CLAUDE_WEB_MODEL : CLAUDE_MODEL;
  const params = {
    model,
    max_tokens: 16000,
    system,
    messages: [{ role: 'user', content: user }],
    // Quick picks don't need deep thought; web research gets a bit more.
    output_config: { effort: webSearch ? 'medium' : 'low' },
  };
  // If a request is declined by a safety classifier, the API reruns it on a fallback model.
  // (Haiku has no server-side fallback, so only Sonnet/Opus get it.)
  if (!model.startsWith('claude-haiku')) {
    params.betas = ['server-side-fallback-2026-07-01'];
    params.fallbacks = 'default';
  }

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
