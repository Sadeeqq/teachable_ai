// ═══════════════════════════════════════════════════════════════════════════
// llm.ts — unified chat-completion call with an automatic fallback provider.
// Groq is primary; Gemini is an optional fallback for generation calls.
// ═══════════════════════════════════════════════════════════════════════════

import { GoogleGenAI } from '@google/genai';
import { getGroqClient, GROQ_MODEL } from './groq';

let geminiClient: GoogleGenAI | null | undefined; // undefined = unchecked; null = not configured

function getGeminiClient(): GoogleGenAI | null {
  if (geminiClient !== undefined) return geminiClient;
  const apiKey = process.env.GEMINI_API_KEY;
  geminiClient = apiKey ? new GoogleGenAI({ apiKey }) : null;
  return geminiClient;
}

const GEMINI_FALLBACK_MODEL = process.env.GEMINI_FALLBACK_MODEL || 'gemini-3.8-flash';

export interface LlmMessage { role: 'system' | 'user' | 'assistant'; content: string; }

export async function chatComplete(params: {
  messages: LlmMessage[];
  temperature?: number;
  maxTokens?: number;
  jsonMode?: boolean;
}): Promise<{ text: string; provider: 'groq' | 'gemini' }> {
  const { messages, temperature = 0.4, maxTokens = 1500, jsonMode } = params;
  const jsonParam = jsonMode ? { response_format: { type: 'json_object' as const } } : {};

  // 1. Groq, with JSON mode if requested.
  try {
    const client = getGroqClient();
    const completion = await client.chat.completions.create({
      model: GROQ_MODEL, messages: messages as any, temperature, max_tokens: maxTokens, ...jsonParam,
    });
    const text = completion.choices[0]?.message?.content;
    if (text) return { text, provider: 'groq' };
  } catch (err: any) {
    console.error('[llm] Groq call failed:', err.message);
  }

  // 2. Retry Groq without JSON mode for models that reject response_format.
  if (jsonMode) {
    try {
      const client = getGroqClient();
      const completion = await client.chat.completions.create({
        model: GROQ_MODEL, messages: messages as any, temperature, max_tokens: maxTokens,
      });
      const text = completion.choices[0]?.message?.content;
      if (text) return { text, provider: 'groq' };
    } catch (err: any) {
      console.error('[llm] Groq retry (no json mode) also failed:', err.message);
    }
  }

  // 3. Gemini fallback, only if configured.
  const gemini = getGeminiClient();
  if (gemini) {
    try {
      const systemInstruction = messages
        .filter((message) => message.role === 'system')
        .map((message) => message.content)
        .join('\n\n');
      const contents = messages
        .filter((message) => message.role !== 'system')
        .map((message) => ({
          role: message.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: message.content }],
        }));
      const response = await gemini.models.generateContent({
        model: GEMINI_FALLBACK_MODEL,
        contents,
        config: {
          systemInstruction,
          temperature,
          maxOutputTokens: maxTokens,
          ...(jsonMode ? { responseMimeType: 'application/json' } : {}),
        },
      });
      const text = response.text;
      if (text) return { text, provider: 'gemini' };
    } catch (err: any) {
      console.error('[llm] Gemini fallback failed:', err.message);
    }
  }

  throw new Error(gemini
    ? 'Both Groq and the Gemini fallback failed to generate a response. Check the server logs for the specific errors.'
    : 'Groq failed to generate a response, and no fallback is configured. Set GEMINI_API_KEY to enable one.');
}
