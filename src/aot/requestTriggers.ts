import type { PatchId } from '../patches';
import type { AotImageView } from './image';
import type { AotProxyPromptRule } from './preloadRuntime';

export const DEFERRED_TOOLS_TEXT =
  'The following deferred tools are now available';
export const OUTPUT_STYLE_TEXT = ' output style is active.';
export const AGENT_SUMMARY_TEXT =
  'most recent action in 3-5 words using present tense (-ing)';
export const EXPLORE_AGENT_TEXT =
  'You are a file search specialist for Claude Code';
export const PLAN_AGENT_TEXT =
  'You are a software architect and planning specialist for Claude Code';
export const SUBAGENT_MARKER = ' cc_is_subagent=true;';
export const GENERAL_AGENT_TEXT = '# Working as a subagent';
export const CLASSIFIER_TEXT =
  'You are a security monitor for autonomous AI coding agents';
export const COMPACTION_TEXT =
  'Your task is to create a detailed summary of the conversation so far';
export const PARTIAL_COMPACTION_TEXT =
  'Your task is to create a detailed summary of the RECENT portion of the conversation';
export const EARLIER_COMPACTION_TEXT =
  'This summary will be placed at the start of a continuing session';
export const CONTINUED_SESSION_TEXT =
  'This session is being continued from a previous conversation that ran out of context';

interface RequestTrigger {
  text: string;
  promptId?: string;
  within?: number;
}

export const EXPLORE_PROMPT = 'agent-prompt-explore';
export const PLAN_PROMPT = 'agent-prompt-plan-mode-enhanced';
export const CLASSIFIER_PROMPT =
  'agent-prompt-security-monitor-for-autonomous-agent-actions';
export const COMPACTION_PROMPT = 'agent-prompt-conversation-summarization';
export const RECENT_COMPACTION_PROMPT =
  'agent-prompt-recent-message-summarization';
export const EARLIER_COMPACTION_PROMPT =
  'system-prompt-partial-compaction-instructions';
export const COMPACTION_PROMPTS: readonly string[] = [
  COMPACTION_PROMPT,
  RECENT_COMPACTION_PROMPT,
  EARLIER_COMPACTION_PROMPT,
  'system-prompt-conversation-summarizer',
];

const REWIND_LEAD_LENGTH = 1000;

const REQUEST_TRIGGERS: Partial<Record<PatchId, readonly RequestTrigger[]>> = {
  'suppress-deferred-tools': [{ text: DEFERRED_TOOLS_TEXT }],
  'output-style-turn-reminder': [{ text: OUTPUT_STYLE_TEXT }],
  'disable-agent-summaries': [{ text: AGENT_SUMMARY_TEXT }],
  'auto-mode-classifier-model': [
    { text: CLASSIFIER_TEXT, promptId: CLASSIFIER_PROMPT },
  ],
  'subagent-models': [
    { text: EXPLORE_AGENT_TEXT, promptId: EXPLORE_PROMPT },
    { text: PLAN_AGENT_TEXT, promptId: PLAN_PROMPT },
    { text: SUBAGENT_MARKER },
    { text: GENERAL_AGENT_TEXT },
  ],
  'compaction-high-effort': [
    { text: COMPACTION_TEXT, promptId: COMPACTION_PROMPT },
    { text: PARTIAL_COMPACTION_TEXT, promptId: RECENT_COMPACTION_PROMPT },
    { text: EARLIER_COMPACTION_TEXT, promptId: EARLIER_COMPACTION_PROMPT },
  ],
  'fix-rewind-summary-header': [
    { text: CONTINUED_SESSION_TEXT },
    {
      text: COMPACTION_TEXT,
      promptId: COMPACTION_PROMPT,
      within: REWIND_LEAD_LENGTH,
    },
    {
      text: PARTIAL_COMPACTION_TEXT,
      promptId: RECENT_COMPACTION_PROMPT,
      within: REWIND_LEAD_LENGTH,
    },
    {
      text: EARLIER_COMPACTION_TEXT,
      promptId: EARLIER_COMPACTION_PROMPT,
      within: REWIND_LEAD_LENGTH,
    },
  ],
};

const SAME_KIND: Partial<Record<PatchId, readonly string[]>> = {
  'compaction-high-effort': COMPACTION_PROMPTS,
};

interface MarkerOptions {
  within?: number;
  sameKind?: readonly string[];
}

const MIN_MARKER_LENGTH = 32;
const MAX_MARKER_LENGTH = 120;

interface SentTexts {
  view: Pick<AotImageView, 'getStringConstantLookup'>;
  replacements: ReadonlyMap<number, string>;
  editedPrompts: ReadonlyMap<string, string>;
  proxyRules: ReadonlyArray<
    Pick<AotProxyPromptRule, 'id' | 'chunks' | 'outChunks'>
  >;
}

export const createRequestMatcher = (sent: SentTexts) => {
  const { view, replacements, editedPrompts, proxyRules } = sent;
  let cachedSentStrings: Set<string> | null = null;

  const sentStrings = (): Set<string> => {
    if (cachedSentStrings) return cachedSentStrings;
    const out = new Set<string>();
    for (const [stock, entry] of view.getStringConstantLookup()) {
      for (const cid of typeof entry === 'number' ? [entry] : entry) {
        out.add(replacements.get(cid) ?? stock);
      }
    }
    for (const rule of proxyRules) {
      for (const chunk of rule.outChunks) out.add(chunk);
    }
    cachedSentStrings = out;
    return out;
  };

  const appearsOutside = (
    line: string,
    isOwn: (text: string) => boolean
  ): boolean => {
    for (const text of sentStrings()) {
      if (text.includes(line) && !isOwn(text)) return true;
    }
    return false;
  };

  const markerOf = (
    promptId: string,
    { within = Infinity, sameKind = [] }: MarkerOptions = {}
  ): string | null => {
    const edited = editedPrompts.get(promptId);
    if (edited === undefined) return null;
    const ids = [promptId, ...sameKind];
    const own = [
      ...ids.map(id => editedPrompts.get(id) ?? ''),
      ...proxyRules
        .filter(rule => ids.includes(rule.id))
        .flatMap(rule => [...rule.chunks, ...rule.outChunks]),
    ];
    const others = [...editedPrompts]
      .filter(([id]) => !ids.includes(id))
      .map(([, text]) => text);
    let offset = 0;
    for (const raw of edited.split('\n')) {
      const line = raw.trim().slice(0, MAX_MARKER_LENGTH);
      const end = offset + raw.indexOf(line) + line.length;
      offset += raw.length + 1;
      if (line.length < MIN_MARKER_LENGTH || line.includes('${')) continue;
      if (end > within) return null;
      const isOwn = (text: string) => own.some(o => o.includes(text.trim()));
      if (others.some(text => text.includes(line))) continue;
      if (!appearsOutside(line, isOwn)) return line;
    }
    return null;
  };

  const problemOf = (id: PatchId): string | null => {
    for (const { text, promptId, within } of REQUEST_TRIGGERS[id] ?? []) {
      if (promptId !== undefined && editedPrompts.has(promptId)) {
        if (markerOf(promptId, { within, sameKind: SAME_KIND[id] }) === null) {
          return `the edited ${promptId} has no line that only it contains, so its requests can't be told apart`;
        }
        continue;
      }
      const stock = new Set(
        [...view.getStringConstantLookup().keys()].filter(s => s.includes(text))
      );
      if (![...stock].some(s => sentStrings().has(s))) {
        return `Claude Code no longer sends the text this patch looks for: "${text.trim()}"`;
      }
      if (promptId !== undefined && appearsOutside(text, s => stock.has(s))) {
        return `another edited prompt contains "${text}", so requests can't be told apart`;
      }
    }
    return null;
  };

  return { markerOf, problemOf };
};
