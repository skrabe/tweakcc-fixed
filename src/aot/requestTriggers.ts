import type { PatchId } from '../patches';
import type { AotImageView } from './image';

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
}

export const REQUEST_TRIGGERS: Partial<
  Record<PatchId, readonly RequestTrigger[]>
> = {
  'suppress-deferred-tools': [{ text: DEFERRED_TOOLS_TEXT }],
  'output-style-turn-reminder': [{ text: OUTPUT_STYLE_TEXT }],
  'disable-agent-summaries': [{ text: AGENT_SUMMARY_TEXT }],
  'auto-mode-classifier-model': [
    {
      text: CLASSIFIER_TEXT,
      promptId: 'agent-prompt-security-monitor-for-autonomous-agent-actions',
    },
  ],
  'subagent-models': [
    { text: EXPLORE_AGENT_TEXT, promptId: 'agent-prompt-explore' },
    { text: PLAN_AGENT_TEXT, promptId: 'agent-prompt-plan-mode-enhanced' },
    { text: SUBAGENT_MARKER },
    { text: GENERAL_AGENT_TEXT },
  ],
  'compaction-high-effort': [
    {
      text: COMPACTION_TEXT,
      promptId: 'agent-prompt-conversation-summarization',
    },
    {
      text: PARTIAL_COMPACTION_TEXT,
      promptId: 'agent-prompt-recent-message-summarization',
    },
    {
      text: EARLIER_COMPACTION_TEXT,
      promptId: 'system-prompt-partial-compaction-instructions',
    },
  ],
  'fix-rewind-summary-header': [
    { text: CONTINUED_SESSION_TEXT },
    {
      text: PARTIAL_COMPACTION_TEXT,
      promptId: 'agent-prompt-recent-message-summarization',
    },
    {
      text: EARLIER_COMPACTION_TEXT,
      promptId: 'system-prompt-partial-compaction-instructions',
    },
  ],
};

export const findMissingTrigger = (params: {
  id: PatchId;
  view: AotImageView;
  sentText: (cid: number, stock: string) => string;
  editedLineOf: (promptId: string) => string | null;
  rewrittenOnTheWire: readonly string[];
}): string | null => {
  const { id, view, sentText, editedLineOf, rewrittenOnTheWire } = params;
  for (const { text, promptId } of REQUEST_TRIGGERS[id] ?? []) {
    const edited = promptId === undefined ? null : editedLineOf(promptId);
    if (edited && rewrittenOnTheWire.some(t => t.includes(edited))) continue;
    let found = false;
    for (const [stock, entry] of view.getStringConstantLookup()) {
      if (!stock.includes(text)) continue;
      found = (typeof entry === 'number' ? [entry] : entry).some(cid => {
        const sent = sentText(cid, stock);
        return sent.includes(text) || (edited && sent.includes(edited));
      });
      if (found) break;
    }
    if (!found) return text;
  }
  return null;
};
