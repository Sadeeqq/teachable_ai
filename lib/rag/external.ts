// Web search via Gemini's Google Search grounding. Gemini returns both the
// grounded answer and URL citation annotations; we pass those cited excerpts
// into the existing tutor response flow so its persona and citation UI remain
// consistent with the rest of the app.

import { GoogleGenAI } from '@google/genai';

export interface WebResult { title: string; url: string; snippet: string; }
export interface YoutubeResult { title: string; channel: string; url: string; videoId: string; timestamp_s: number | null; }

let geminiClient: GoogleGenAI | null = null;

function getGeminiClient(): GoogleGenAI {
  if (!geminiClient) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) throw new Error('GEMINI_API_KEY is required for web search.');
    geminiClient = new GoogleGenAI({ apiKey });
  }
  return geminiClient;
}

function extractYoutubeId(url: string): string | null {
  const m = url.match(/(?:youtube\.com\/watch\?v=|youtu\.be\/)([\w-]{6,})/);
  return m ? m[1] : null;
}

function parseTimestamp(value: string | null): number | null {
  if (!value) return null;
  if (/^\d+$/.test(value)) return Number(value);
  const match = value.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i);
  if (!match || !match[0]) return null;
  return Number(match[1] || 0) * 3600 + Number(match[2] || 0) * 60 + Number(match[3] || 0);
}

function extractYoutubeTimestamp(url: string): number | null {
  try {
    const parsed = new URL(url);
    const hashTimestamp = parsed.hash.match(/(?:^#|&)t=([^&]+)/)?.[1] ?? null;
    return parseTimestamp(parsed.searchParams.get('t') ?? parsed.searchParams.get('start') ?? hashTimestamp);
  } catch {
    return null;
  }
}

function byteRange(text: string, start?: number, end?: number): string {
  if (start === undefined || end === undefined || start < 0 || end <= start) return '';
  return Buffer.from(text, 'utf8').subarray(start, end).toString('utf8').trim();
}

export async function geminiExternalSearch(
  query: string,
  count = 6,
): Promise<{ web: WebResult[]; youtube: YoutubeResult[] }> {
  const model = process.env.GEMINI_SEARCH_MODEL || 'gemini-3.8-flash';
  const interaction = await getGeminiClient().interactions.create({
    model,
    input: `Search the web for reliable, relevant sources that answer this question: ${query}. Use Google Search and base the answer on the search results.`,
    tools: [{ type: 'google_search' }],
  });

  const web: WebResult[] = [];
  const youtube: YoutubeResult[] = [];
  const seen = new Set<string>();
  for (const step of interaction.steps ?? []) {
    if (step.type !== 'model_output') continue;
    for (const block of step.content ?? []) {
      if (block.type !== 'text') continue;
      for (const annotation of block.annotations ?? []) {
        if (annotation.type !== 'url_citation' || !annotation.url || seen.has(annotation.url)) continue;
        const url = annotation.url;
        seen.add(url);
        const videoId = extractYoutubeId(url);
        if (videoId) {
          youtube.push({
            title: annotation.title || 'YouTube video',
            channel: 'YouTube',
            url,
            videoId,
            timestamp_s: extractYoutubeTimestamp(url),
          });
          continue;
        }
        let fallbackTitle = 'Web source';
        try { fallbackTitle = new URL(url).hostname; } catch { /* keep safe fallback */ }
        web.push({
          title: annotation.title || fallbackTitle,
          url,
          snippet: byteRange(block.text, annotation.start_index, annotation.end_index) || block.text.trim(),
        });
      }
    }
  }

  return { web: web.slice(0, count), youtube: youtube.slice(0, count) };
}
