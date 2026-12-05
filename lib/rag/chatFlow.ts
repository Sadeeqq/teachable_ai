import type { SupabaseClient } from '@supabase/supabase-js';
import {
  buildExternalOfferMessage,
  buildGeneralKnowledgeOfferMessage,
  buildWebSearchRetryMessage,
  EXTERNAL_OFFER_PREFIX,
  GENERAL_KNOWLEDGE_OFFER_PREFIX,
  WEB_SEARCH_RETRY_PREFIX,
  NEED_EXTERNAL_MARKER,
  generateAnswer,
  isAffirmativeReply,
  parseExternalChoice,
  type ChatMode,
  type ChatTurn,
  type KnowledgeMode,
} from './chat';
import type { RetrievedChunk } from './retrieve';
import { geminiExternalSearch, type WebResult, type YoutubeResult } from './external';
import { tryConsumeLimit } from './rateLimit';

export interface ChatCitation {
  kind: 'web' | 'youtube';
  title: string;
  url: string;
  channel?: string;
  timestamp_s?: number | null;
}

interface ExternalSources {
  web: WebResult[];
  youtube: YoutubeResult[];
}

async function searchExternalSources(
  supabase: SupabaseClient,
  userId: string,
  question: string,
): Promise<{ allowed: boolean; failed: boolean; sources: ExternalSources }> {
  const { allowed } = await tryConsumeLimit(supabase, userId, 'external_search');
  if (!allowed) return { allowed: false, failed: false, sources: { web: [], youtube: [] } };

  try {
    return { allowed: true, failed: false, sources: await geminiExternalSearch(question, 6) };
  } catch (error) {
    console.error('[web-search] Gemini Google Search grounding failed:', error);
    return { allowed: true, failed: true, sources: { web: [], youtube: [] } };
  }
}

function buildExternalCitations({ web, youtube }: ExternalSources): ChatCitation[] {
  return [
    ...web.map((result) => ({ kind: 'web' as const, title: result.title, url: result.url })),
    ...youtube.map((result) => ({
      kind: 'youtube' as const,
      title: result.title,
      url: result.url,
      channel: result.channel,
      timestamp_s: result.timestamp_s,
    })),
  ];
}

export async function resolveChatAnswer({
  supabase,
  userId,
  subjectName,
  mode,
  knowledgeMode,
  question,
  history,
  chunks,
  hasDocs,
  weakTopics,
}: {
  supabase: SupabaseClient;
  userId: string;
  subjectName: string;
  mode: ChatMode;
  knowledgeMode: KnowledgeMode;
  question: string;
  history: ChatTurn[];
  chunks: RetrievedChunk[];
  hasDocs: boolean;
  weakTopics: { topic: string; strength: number; attempts: number }[];
}): Promise<{
  answer: string;
  sourceType: string;
  externalCitations: ChatCitation[];
}> {
  const canUseExternal = hasDocs && (mode === 'tutor' || mode === 'practice') && knowledgeMode !== 'materials_only';
  let effectiveQuestion = question;
  let sourceType = hasDocs ? 'material' : 'none';
  let externalCitations: ChatCitation[] = [];
  let answer: string;

  const lastAssistant = [...history].reverse().find((turn) => turn.role === 'assistant');
  const awaitingExternalChoice = !!lastAssistant && (
    lastAssistant.content.startsWith(EXTERNAL_OFFER_PREFIX)
    || lastAssistant.content.startsWith(GENERAL_KNOWLEDGE_OFFER_PREFIX)
    || lastAssistant.content.startsWith(WEB_SEARCH_RETRY_PREFIX)
  );
  const isFollowUp = canUseExternal && knowledgeMode === 'ask_before_external' &&
    awaitingExternalChoice && isAffirmativeReply(question);

  if (isFollowUp) {
    const lastAssistantIndex = lastAssistant ? history.lastIndexOf(lastAssistant) : -1;
    // A second confirmation (for example, choosing general knowledge after a
    // search returned nothing) must still refer to the original question,
    // rather than to the literal reply "Search the web" or "yes".
    let originalQuestion: string | undefined;
    for (let index = lastAssistantIndex - 1; index >= 0; index -= 1) {
      const turn = history[index];
      if (turn.role !== 'assistant') continue;
      const isExternalOffer = turn.content.startsWith(EXTERNAL_OFFER_PREFIX)
        || turn.content.startsWith(GENERAL_KNOWLEDGE_OFFER_PREFIX)
        || turn.content.startsWith(WEB_SEARCH_RETRY_PREFIX);
      if (isExternalOffer && history[index - 1]?.role === 'user') {
        originalQuestion = history[index - 1].content;
        break;
      }
    }
    effectiveQuestion = originalQuestion ?? history[lastAssistantIndex - 1]?.content ?? question;

    const acceptedGeneralKnowledge = lastAssistant?.content.startsWith(GENERAL_KNOWLEDGE_OFFER_PREFIX)
      && /^(yes|yeah|yep|sure|ok(?:ay)?|please|general\b|use general knowledge\b)/i.test(question.trim());
    const choice = acceptedGeneralKnowledge ? 'general_knowledge' : parseExternalChoice(question);
    let external: { web?: WebResult[]; youtube?: YoutubeResult[]; generalKnowledgeOnly?: boolean };
    if (choice === 'general_knowledge') {
      external = { generalKnowledgeOnly: true };
      sourceType = 'general_knowledge';
    } else {
      const search = await searchExternalSources(supabase, userId, effectiveQuestion);
      if (!search.allowed) {
        return {
          answer: `${GENERAL_KNOWLEDGE_OFFER_PREFIX}. You've reached today's web search limit, so I can't retry it right now. I haven't answered from general knowledge. Would you like me to do that instead? Reply **yes** or **general knowledge**.`,
          sourceType: 'none',
          externalCitations,
        };
      } else if (search.failed) {
        return { answer: buildWebSearchRetryMessage(), sourceType: 'none', externalCitations };
      } else if (!search.sources.web.length && !search.sources.youtube.length) {
        return { answer: buildGeneralKnowledgeOfferMessage(), sourceType: 'none', externalCitations };
      } else {
        external = search.sources;
        sourceType = 'external_web';
        externalCitations = buildExternalCitations(search.sources);
      }
    }

    const generated = await generateAnswer({
      subjectName, mode, knowledgeMode, question: effectiveQuestion, chunks, history, hasDocs, external, weakTopics,
    });
    answer = generated.answer;
    return { answer, sourceType, externalCitations };
  }

  const initial = await generateAnswer({
    subjectName, mode, knowledgeMode, question: effectiveQuestion, chunks, history, hasDocs, weakTopics,
  });
  const triggered = canUseExternal && initial.answer.trim().startsWith(NEED_EXTERNAL_MARKER);
  if (!triggered) return { answer: initial.answer, sourceType, externalCitations };

  if (knowledgeMode === 'ask_before_external') {
    return {
      answer: buildExternalOfferMessage(subjectName),
      sourceType: 'none',
      externalCitations,
    };
  }

  const search = await searchExternalSources(supabase, userId, effectiveQuestion);
  if (!search.allowed) {
    return {
      answer: `I don't see this covered in your uploaded materials for **${subjectName}**, and you've hit today's web search limit — try again tomorrow, or ask me something else about your materials.`,
      sourceType: 'none',
      externalCitations,
    };
  }
  if (search.failed) {
    return {
      answer: `I couldn't complete the web search just now. Please try again in a moment.`,
      sourceType: 'none',
      externalCitations,
    };
  }
  if (!search.sources.web.length && !search.sources.youtube.length) {
    return {
      answer: `I don't see this covered in your uploaded materials for **${subjectName}**, and a web search didn't turn up anything useful either.`,
      sourceType: 'none',
      externalCitations,
    };
  }

  externalCitations = buildExternalCitations(search.sources);
  const generated = await generateAnswer({
    subjectName,
    mode,
    knowledgeMode,
    question: effectiveQuestion,
    chunks,
    history,
    hasDocs,
    external: search.sources,
    weakTopics,
  });
  return { answer: generated.answer, sourceType: 'external_web', externalCitations };
}
