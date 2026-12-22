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

export const REMOVABLE_SECTIONS: Readonly<Record<string, string>> = {
  'agent-listing': 'Available agent types for the Agent tool:',
  'mcp-instructions': '# MCP Server Instructions',
  'skills-listing': 'available for use with the Skill tool',
};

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
];

export const REWIND_LEAD_SOURCE = `const rewindLeadOf = (raw) => {
  if (!raw.includes('<summary>')) return null;
  const trimmed = raw.trim();
  const extraIdx = trimmed.search(/\\n\\s*(?:additional instructions|user instructions)\\s*:/i);
  return (extraIdx >= 0 ? trimmed.slice(0, extraIdx) : trimmed).slice(0, 2400);
};`;

const rewindLeadOf = new Function(
  `${REWIND_LEAD_SOURCE}\nreturn rewindLeadOf;`
)() as (raw: string) => string | null;

interface RequestTrigger {
  text: string;
  promptId?: string;
}

interface RequestTriggers {
  triggers: readonly RequestTrigger[];
  sameKind?: boolean;
  visiblePart?: (prompt: string) => string | null;
}

const COMPACTION_TRIGGERS: readonly RequestTrigger[] = [
  { text: COMPACTION_TEXT, promptId: COMPACTION_PROMPT },
  { text: PARTIAL_COMPACTION_TEXT, promptId: RECENT_COMPACTION_PROMPT },
  { text: EARLIER_COMPACTION_TEXT, promptId: EARLIER_COMPACTION_PROMPT },
];

const REQUEST_TRIGGERS: Partial<Record<PatchId, RequestTriggers>> = {
  'suppress-deferred-tools': { triggers: [{ text: DEFERRED_TOOLS_TEXT }] },
  'output-style-turn-reminder': { triggers: [{ text: OUTPUT_STYLE_TEXT }] },
  'disable-agent-summaries': { triggers: [{ text: AGENT_SUMMARY_TEXT }] },
  'auto-mode-classifier-model': {
    triggers: [{ text: CLASSIFIER_TEXT, promptId: CLASSIFIER_PROMPT }],
  },
  'subagent-models': {
    triggers: [
      { text: EXPLORE_AGENT_TEXT, promptId: EXPLORE_PROMPT },
      { text: PLAN_AGENT_TEXT, promptId: PLAN_PROMPT },
      { text: SUBAGENT_MARKER },
      { text: GENERAL_AGENT_TEXT },
    ],
  },
  'compaction-high-effort': {
    triggers: COMPACTION_TRIGGERS,
    sameKind: true,
  },
  'fix-rewind-summary-header': {
    triggers: [{ text: CONTINUED_SESSION_TEXT }, ...COMPACTION_TRIGGERS],
    visiblePart: prompt => rewindLeadOf(prompt)?.slice(0, 1200) ?? null,
  },
};

const MIN_MARKER_LENGTH = 32;
const MAX_MARKER_LENGTH = 120;

interface SentTexts {
  view: Pick<AotImageView, 'getStringConstantLookup'>;
  replacements: ReadonlyMap<number, string>;
  editedPrompts: ReadonlyMap<string, string>;
  editedCids: ReadonlyMap<string, ReadonlySet<number>>;
  proxyRules: ReadonlyArray<Pick<AotProxyPromptRule, 'id' | 'outChunks'>>;
}

interface SentText {
  text: string;
  stock: string | null;
  cid: number | null;
  ruleId: string | null;
}

export const createRequestMatcher = (sent: SentTexts) => {
  const { view, replacements, editedPrompts, editedCids, proxyRules } = sent;
  let cached: SentText[] | null = null;

  const everythingSent = (): SentText[] => {
    if (cached) return cached;
    cached = proxyRules.flatMap(rule =>
      rule.outChunks.map(text => ({
        text,
        stock: null,
        cid: null,
        ruleId: rule.id,
      }))
    );
    for (const [stock, entry] of view.getStringConstantLookup()) {
      for (const cid of typeof entry === 'number' ? [entry] : entry) {
        const text = replacements.get(cid) ?? stock;
        cached.push({ text, stock, cid, ruleId: null });
      }
    }
    return cached;
  };

  const isOnlyIn = (
    line: string,
    owners: ReadonlyArray<{ promptId: string; text: string }>
  ): boolean => {
    let found = false;
    for (const { text, stock, cid, ruleId } of everythingSent()) {
      if (!text.includes(line)) continue;
      const isOwn = owners.some(
        owner =>
          ruleId === owner.promptId ||
          (cid !== null && editedCids.get(owner.promptId)?.has(cid)) ||
          stock?.includes(owner.text)
      );
      if (!isOwn) return false;
      found = true;
    }
    return found;
  };

  const ownersFor = (id: PatchId, promptId: string) => {
    const { triggers = [], sameKind } = REQUEST_TRIGGERS[id] ?? {};
    return triggers.flatMap(t =>
      t.promptId !== undefined && (sameKind || t.promptId === promptId)
        ? [{ promptId: t.promptId, text: t.text }]
        : []
    );
  };

  const markerOf = (id: PatchId, promptId: string): string | null => {
    const edited = editedPrompts.get(promptId);
    if (edited === undefined) return null;
    const { triggers = [], visiblePart } = REQUEST_TRIGGERS[id] ?? {};
    const visible = visiblePart ? visiblePart(edited) : edited;
    if (visible === null) return null;
    const stockText = triggers.find(t => t.promptId === promptId)?.text;
    const lines = visible
      .split('\n')
      .map(line => line.trim().slice(0, MAX_MARKER_LENGTH))
      .filter(line => line.length >= MIN_MARKER_LENGTH && !line.includes('${'));
    if (stockText && visible.includes(stockText)) lines.unshift(stockText);
    const owners = ownersFor(id, promptId);
    return lines.find(line => isOnlyIn(line, owners)) ?? null;
  };

  const problemOf = (id: PatchId): string | null => {
    for (const { text, promptId } of REQUEST_TRIGGERS[id]?.triggers ?? []) {
      if (promptId !== undefined && editedPrompts.has(promptId)) {
        if (markerOf(id, promptId) !== null) continue;
        return `requests with the edited ${promptId} can't be recognised: it needs a line that no other prompt has${
          REQUEST_TRIGGERS[id]?.visiblePart
            ? ', near its start, and the <summary> tag'
            : ''
        }`;
      }
      const isSent = everythingSent().some(
        s => s.stock?.includes(text) && s.text.includes(text)
      );
      if (!isSent) {
        return `Claude Code no longer sends the text this patch looks for: "${text.trim()}"`;
      }
      if (promptId !== undefined && !isOnlyIn(text, ownersFor(id, promptId))) {
        return `another edited prompt contains "${text}", so requests can't be told apart`;
      }
    }
    return null;
  };

  return { markerOf, problemOf };
};
