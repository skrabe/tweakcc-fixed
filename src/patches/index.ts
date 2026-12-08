import {
  FFF_BASH_READ_DESCRIPTION,
  FFF_BASH_READ_TITLE,
  FFF_FEATURE_DESCRIPTION,
  FFF_FEATURE_TITLE,
} from '../fffDescription';
import { ensureFffViewerLinks } from '../fffBashSetup';
import { writeFffBashReads } from './fffBashReads';
import chalk from 'chalk';
import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
// Re-exported so the many existing importers keep their path. The values are
// read in `../packageMeta`, which imports nothing but a node builtin:
// `systemPromptDownload` needs the version to address the release tag, and it
// is reached from here through `../systemPromptSync`.
import { TWEAKCC_VERSION, TWEAKCC_SUPPORTED_CC } from '../packageMeta';
export { TWEAKCC_VERSION, TWEAKCC_SUPPORTED_CC };

import {
  CONFIG_DIR,
  NATIVE_BINARY_BACKUP_FILE,
  updateConfigFile,
} from '../config';
import { ClaudeCodeInstallationInfo, TweakccConfig } from '../types';
import { debug, replaceFileBreakingHardLinks } from '../utils';
import {
  extractClaudeJsFromNativeInstallation,
  repackNativeInstallation,
} from '../nativeInstallationLoader';
import { DEFAULT_SETTINGS } from '../defaultSettings';

// Notes to patch-writers:
//
// - Always use [$\w]+ instead of \w+ to match identifiers (variable/function names), because at
//   least in Node.js's regex engine, \w+ does not include $, so ABC$, which is a perfectly valid
//   identifier, would not be matched.  The way cli.js is minified, $ frequently appears in global
//   identifiers.
//
// - When starting a regular expression with an identifier name, for example if you're matching a
//   string of the form "someVarName = ...", make sure to put some kind of word boundary at the
//   beginning, e.g. `,` `;` `}` or `{`.  This can **SIGNIFICANTLY** speed up matching, easily
//   bringing a 1.5s search down to 30ms.  **DO NOT** use `\b`, because it doesn't properly treat
//   `$`, which appears in identifiers often, as a word character, so `\b[$\w]+` will NOT match `,$=`.
//

import { writeShowMoreItemsInSelectMenus } from './showMoreItemsInSelectMenus';
import { writeThemes } from './themes';
import { writeContextLimit } from './contextLimit';
import { writeModelContextTokens } from './modelContextTokens';
import { writeInputBoxBorder } from './inputBorderBox';
import { writeInputChevronColor } from './inputChevronColor';
import { writeThinkerFormat } from './thinkerFormat';
import { writeThinkerSymbolMirrorOption } from './thinkerMirrorOption';
import { writeThinkerSymbolChars } from './thinkerSymbolChars';
import { writeThinkerSymbolSpeed } from './thinkerSymbolSpeed';
import { writeThinkerSymbolWidthLocation } from './thinkerSymbolWidth';
import { writeThinkingVerbs } from './thinkingVerbs';
import { writeUserMessageDisplay } from './userMessageDisplay';
import { writeInputPatternHighlighters } from './inputPatternHighlighters';
import { writeVerboseProperty } from './verboseProperty';
import { writeModelCustomizations } from './modelSelector';
import { writeOpusplan1m } from './opusplan1m';
import { writeThinkingVisibility } from './thinkingVisibility';
import { writeSubagentModels } from './subagentModels';
import { writePatchesAppliedIndication } from './patchesAppliedIndication';
import { applySystemPrompts } from './systemPrompts';
import { applyInlineBlobOverrides } from './inlineBlobOverrides';
import {
  buildPristineSession,
  formatPreflightFinding,
  runPreflightChecks,
} from '../systemPromptPreflight';
import type { PristinePromptAnswers } from '../systemPromptPieceMatcher';
import { writeFixLspSupport } from './fixLspSupport';
import {
  pristineIdentityOf,
  writeNoGlobalCacheScope,
} from './globalCacheScope';
import { writeFixSummarizeFromHere } from './fixSummarizeFromHere';
import { writeFixRewindSummaryHeader } from './fixRewindSummaryHeader';
import { writeToolsets } from './toolsets';
import { writeTableFormat } from './tableFormat';
import { writeConversationTitle } from './conversationTitle';
import { writeHideStartupBanner } from './hideStartupBanner';
import { writeHideCtrlGToEdit } from './hideCtrlGToEdit';
import { writeHideStartupClawd } from './hideStartupClawd';
import { writeDisableAgentSummaries } from './disableAgentSummaries';
import { writeIncreaseFileReadLimit } from './increaseFileReadLimit';
import { writeSuppressLineNumbers } from './suppressLineNumbers';
import { writeSuppressRateLimitOptions } from './suppressRateLimitOptions';
import { writeSuppressRateLimitWarning } from './suppressRateLimitWarning';
import { writeSessionMemory } from './sessionMemory';
import { writeDreamMode } from './dreamMode';
import { writeLeanMemoryTypes } from './leanMemoryTypes';
import { writeRememberSkill } from './rememberSkill';
import { writeThinkingBlockStyling } from './thinkingBlockStyling';
import { writeMcpNonBlocking, writeMcpBatchSize } from './mcpStartup';
import { writeStatuslineUpdateThrottle } from './statuslineUpdateThrottle';
import { writeTokenCountRounding } from './tokenCountRounding';
import { writeAgentsMd } from './agentsMd';
import { writeAutoAcceptPlanMode } from './autoAcceptPlanMode';
import { writeAllowBypassPermsInSudo } from './allowBypassPermsInSudo';
import { writeSuppressNativeInstallerWarning } from './suppressNativeInstallerWarning';
import { writeModelAtEffort } from './modelAtEffort';
import { writeScrollEscapeSequenceFilter } from './scrollEscapeSequenceFilter';
import { writeWorktreeMode } from './worktreeMode';
import { writeResponsiveMode } from './responsiveMode';
import { writeAllowCustomAgentModels } from './allowCustomAgentModels';
import { writeMaxEffortDefault } from './maxEffortDefault';
import { writeCompactionHighEffort } from './compactionHighEffort';
import { writeAutonomousOperationAllModels } from './autonomousOperationAllModels';
import { writeRefusalFallbackModel } from './refusalFallbackModel';
import { writeOutputStyleTurnReminder } from './outputStyleTurnReminder';
import { writeAutoModeClassifierModel } from './autoModeClassifierModel';
import { writeComplexityRouter } from './complexityRouter';
import { TRACE } from '../perfTrace';
import { writeComplexityRouterModels } from './complexityRouterModels';
import { writeFablePlan } from './fablePlan';
import { writeVoiceMode } from './voiceMode';
import { writeChannelsMode } from './channelsMode';
import { writeAttachedBackgroundInteractive } from './attachedBackgroundInteractive';
import { writeProposeGoal } from './proposeGoal';
import { writeClearScreen } from './clearScreen';
import { writeSessionColor } from './sessionColor';
import { writeReadDefaultLines } from './readDefaultLines';
import { writeSwapRipgrepForFff } from './swapRipgrepForFff';
import { writeFffInstructionHygiene } from './fffInstructions';
import { writeEmptyEnvironment } from './emptyEnvironment';
import { writeCompactionTranscriptAnchor } from './compactionTranscriptAnchor';
import { ensureRgFffWrapper } from '../ripgrepFff';
import { writeEverythingGlob } from './everythingGlob';
import { findEsExe, isEverythingRunning } from '../everythingEs';
import {
  EVERYTHING_GLOB_DESCRIPTION,
  EVERYTHING_GLOB_TITLE,
} from '../everythingGlobDescription';
import {
  writeSuppressDeferredTools,
  writeStripEmptySystemReminders,
  writeClaudemdContextOncePerConversation,
} from './systemReminders';
import { applySystemReminderOverrides } from './systemReminderOverrides';
import {
  restoreNativeBinaryFromBackup,
  restoreClijsFromBackup,
} from '../installationBackup';
import { compareVersions } from '../systemPromptSync';
import { writePlanExitCommand } from './planExitCommand';
import { writeKeybindingCustomization } from './keybindingCustomization';
import { writeInputCursorColor } from './inputCursorColor';
import { writeTmuxGraphicsPassthrough } from './tmuxGraphicsPassthrough';
import { writeDisableCtrlZSuspend } from './disableCtrlZSuspend';
import { writeSkipSkillShellValidation } from './skipSkillShellValidation';
import { isShimmerCustomized, writeShimmerStyle } from './shimmerStyle';
import { writeWebFetchUserAgent } from './webFetchUserAgent';

export { showDiff, showPositionalDiff, globalReplace } from './patchDiffing';
export {
  findChalkVar,
  findChalkVarInModule,
  getModuleLoaderFunction,
  getReactModuleNameNonBun,
  getReactModuleFunctionBun,
  getReactVar,
  clearReactVarCache,
  findRequireFunc,
  getRequireFuncName,
  clearRequireFuncNameCache,
  findTextComponent,
  findTextComponentInModule,
  findBoxComponent,
} from './helpers';

export interface LocationResult {
  startIndex: number;
  endIndex: number;
  identifiers?: string[];
}

// =============================================================================
// Patch Group and Result Types
// =============================================================================

export enum PatchGroup {
  SYSTEM_PROMPTS = 'System Prompts',
  ALWAYS_APPLIED = 'Always Applied',
  MISC_CONFIGURABLE = 'Misc Configurable',
  FEATURES = 'Features',
  SYSTEM_REMINDERS = 'System Reminders',
}

export interface PatchResult {
  id: string;
  name: string;
  group: PatchGroup;
  applied: boolean;
  failed?: boolean;
  // Returned a patched file but logged an error on the way: one of its
  // sub-patches did not land. Reported apart from `failed` because the rest of
  // the patch did apply and the repack proceeds.
  partial?: boolean;
  skipped?: boolean;
  details?: string;
  description?: string;
  modelFacing?: boolean;
}

export interface ApplyCustomizationResult {
  config: TweakccConfig;
  results: PatchResult[];
}

// =============================================================================
// Patch Definitions (Single Source of Truth)
// =============================================================================

/**
 * All patch definitions with their metadata.
 * This is the single source of truth for patch IDs, names, groups, and descriptions.
 */
const PATCH_DEFINITIONS = [
  // Always Applied
  {
    id: 'verbose-property',
    name: 'Verbose property',
    group: PatchGroup.ALWAYS_APPLIED,
    description: 'Token counter will show (2s · ↓ 169 tokens · thinking)',
  },
  {
    id: 'read-default-lines',
    name: 'Read default lines (env-gated)',
    group: PatchGroup.ALWAYS_APPLIED,
    description:
      'Read tool default line cap becomes CLAUDE_CODE_READ_DEFAULT_LINES env var (falls back to 2000 if unset)',
  },
  {
    id: 'opusplan1m',
    name: 'Opusplan[1m] support',
    group: PatchGroup.ALWAYS_APPLIED,
    description:
      'Use the "Opus Plan 1M" model: Opus for planning, Sonnet 1M context for building',
  },
  {
    id: 'thinking-block-styling',
    name: 'Thinking block styling',
    group: PatchGroup.ALWAYS_APPLIED,
    description: 'Restore dim/gray + italic styling for thinking blocks',
  },
  {
    id: 'fix-lsp-support',
    name: 'Fix LSP support',
    group: PatchGroup.ALWAYS_APPLIED,
    description: 'Enable/fix nascent LSP support',
  },
  {
    id: 'no-global-cache-scope',
    name: 'Keep a replaced identity line out of the global prompt cache',
    group: PatchGroup.ALWAYS_APPLIED,
    description:
      'When a prompt override replaces one of Claude Code\'s identity lines, turn off the "global" cache scope that the first-party API rejects after a non-stock identity, so the prompt caches at organization scope instead. Does nothing while the identity lines are stock.',
  },
  {
    id: 'empty-environment',
    name: 'Suppress empty environment scaffolding',
    group: PatchGroup.ALWAYS_APPLIED,
    description:
      'Omit the environment prose heading and list when every fragment is blank',
  },
  {
    id: 'compaction-transcript-anchor',
    name: 'Keep the compaction transcript link with a reworded note',
    group: PatchGroup.ALWAYS_APPLIED,
    description:
      'When a prompt override rewords the note that follows a compaction summary, update the second copy Claude Code uses to find the transcript path, so "Earlier messages are saved in <file>" still shows under the compaction marker. Does nothing while the note is stock.',
  },
  {
    id: 'fff-instruction-hygiene',
    name: 'Remove stale fff tool guidance',
    group: PatchGroup.ALWAYS_APPLIED,
    description:
      'Remove stale fff guidance from active prompts and saved tool descriptions without modifying session records',
  },
  {
    id: 'fix-summarize-from-here',
    name: 'Fix "Summarize from here"',
    group: PatchGroup.MISC_CONFIGURABLE,
    description:
      'Make "Summarize from here" summarize only the messages after the rewind point (feed the slice, not the whole conversation)',
    modelFacing: true,
  },
  {
    id: 'fix-rewind-summary-header',
    name: 'Honest rewind summary header',
    group: PatchGroup.MISC_CONFIGURABLE,
    description:
      'Note after a rewind summary that it came from a deliberate rewind, not a context overflow',
    modelFacing: true,
  },
  {
    id: 'statusline-update-throttle',
    name: `Statusline update throttling correction`,
    group: PatchGroup.ALWAYS_APPLIED,
    description: `Statusline updates will be properly throttled instead of queued (or debounced)`,
  },
  {
    id: 'clear-screen',
    name: 'Clear screen command',
    group: PatchGroup.ALWAYS_APPLIED,
    description:
      'Register a /clear-screen command that clears the terminal scrollback and redraws without resetting conversation context',
  },
  {
    id: 'strip-empty-system-reminders',
    name: 'Strip empty <system-reminder> wrappers',
    group: PatchGroup.ALWAYS_APPLIED,
    description:
      'Short-circuits CC\'s universal system-reminder wrapper so empty / "(no content)" inputs produce no reminder. Kills the drift-inducing "<system-reminder>(no content)</system-reminder>" blocks that get appended to roughly every other tool call.',
  },
  {
    id: 'plan-exit-command',
    name: '/plan exit command',
    group: PatchGroup.ALWAYS_APPLIED,
    description:
      'Add /plan exit to open the plan approval dialog without a model turn',
  },
  // Misc Configurable
  {
    id: 'keybinding-customization',
    name: 'Keybinding customization',
    group: PatchGroup.MISC_CONFIGURABLE,
    description:
      'Force-enable custom keybindings when CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1',
  },
  {
    id: 'input-cursor-color',
    name: 'Input cursor color',
    group: PatchGroup.MISC_CONFIGURABLE,
    description:
      'The input cursor uses your color instead of inverse video (not with CLAUDE_CODE_NATIVE_CURSOR=1)',
  },
  {
    id: 'tmux-graphics-passthrough',
    name: 'tmux graphics passthrough',
    group: PatchGroup.MISC_CONFIGURABLE,
    description:
      'Images show inside tmux (needs allow-passthrough on and CLAUDE_CODE_FORCE_TERMINAL_IMAGES=1)',
  },
  {
    id: 'disable-ctrl-z',
    name: 'Disable Ctrl-Z suspend',
    group: PatchGroup.MISC_CONFIGURABLE,
    description: 'Ctrl-Z will no longer suspend Claude Code',
  },
  {
    id: 'skip-skill-shell-validation',
    name: 'Skip skill shell validation',
    group: PatchGroup.MISC_CONFIGURABLE,
    description:
      'Run !`...` commands in your own skills/commands without the permission check (SECURITY: includes project .claude skills; explicit deny rules still apply; plugins unaffected)',
  },
  {
    id: 'shimmer-style',
    name: 'Shimmer style',
    group: PatchGroup.MISC_CONFIGURABLE,
    description: 'Spinner message shimmer will be toggled, sped up, or widened',
  },
  {
    id: 'webfetch-user-agent',
    name: 'WebFetch User-Agent',
    group: PatchGroup.MISC_CONFIGURABLE,
    description:
      'WebFetch sends your User-Agent instead of "Claude-User (...)"',
  },
  {
    id: 'model-customizations',
    name: 'Model customizations',
    group: PatchGroup.MISC_CONFIGURABLE,
    description: 'Access all Claude models with /model, not just latest 3',
  },
  {
    id: 'show-more-items-in-select-menus',
    name: 'Show more items in select menus',
    group: PatchGroup.MISC_CONFIGURABLE,
    description: 'Show 25 items in select menus instead of default 5',
  },
  {
    id: 'context-limit',
    name: 'Context limit',
    group: PatchGroup.MISC_CONFIGURABLE,
    description:
      'Override the 200K context limit via CLAUDE_CODE_CONTEXT_LIMIT env var (set before launching CC)',
  },
  {
    id: 'model-context-tokens',
    name: 'Per-model context windows',
    group: PatchGroup.MISC_CONFIGURABLE,
    description:
      'Give each unrecognized model its own context window via TWEAKCC_MODEL_CONTEXT_TOKENS env var (comma-separated model=tokens pairs, set before launching CC)',
  },
  {
    id: 'patches-applied-indication',
    name: 'Patches applied indication',
    group: PatchGroup.MISC_CONFIGURABLE,
    description: 'Show "tweakcc patches applied" and tweakcc version inside CC',
  },
  {
    id: 'table-format',
    name: 'Table format',
    group: PatchGroup.MISC_CONFIGURABLE,
    description: 'Tables generated by Claude will be rendered more compactly',
  },
  {
    id: 'themes',
    name: 'Themes',
    group: PatchGroup.MISC_CONFIGURABLE,
    description: 'Your custom themes will be available via /theme',
  },
  {
    id: 'thinking-verbs',
    name: 'Thinking verbs',
    group: PatchGroup.MISC_CONFIGURABLE,
    description: 'Your custom list of thinking verbs will be cycled through',
  },
  {
    id: 'thinker-format',
    name: 'Thinker format',
    group: PatchGroup.MISC_CONFIGURABLE,
    description:
      'Your custom format string that thinking verbs are wrapped in will be applied',
  },
  {
    id: 'thinker-symbol-chars',
    name: 'Thinker symbol chars',
    group: PatchGroup.MISC_CONFIGURABLE,
    description: 'Your custom thinking spinner will be rendered',
  },
  {
    id: 'thinker-symbol-speed',
    name: 'Thinker symbol speed',
    group: PatchGroup.MISC_CONFIGURABLE,
    description: 'The thinking spinner will play at a custom FPS',
  },
  {
    id: 'thinker-symbol-width',
    name: 'Thinker symbol width',
    group: PatchGroup.MISC_CONFIGURABLE,
    description: 'The thinking spinner will be in a box of custom width',
  },
  {
    id: 'thinker-symbol-mirror',
    name: 'Thinker symbol mirror',
    group: PatchGroup.MISC_CONFIGURABLE,
    description:
      'The thinking spinner will reverse or restart when it finishes',
  },
  {
    id: 'input-box-border',
    name: 'Input box border',
    group: PatchGroup.MISC_CONFIGURABLE,
    description:
      "Your custom styles to the main input box's border will be applied",
  },
  {
    id: 'input-chevron-color',
    name: 'Input chevron idle color',
    group: PatchGroup.MISC_CONFIGURABLE,
    description:
      'The idle input chevron will use your chosen theme color instead of the default',
  },
  {
    id: 'subagent-models',
    name: 'Subagent models',
    group: PatchGroup.MISC_CONFIGURABLE,
    description: 'Use custom models for Plan, Explore, and General subagents',
  },
  {
    id: 'thinking-visibility',
    name: 'Thinking block visibility',
    group: PatchGroup.MISC_CONFIGURABLE,
    description:
      'Thinking blocks outputted by the model will show without Ctrl+O',
  },
  {
    id: 'hide-startup-banner',
    name: 'Hide startup banner',
    group: PatchGroup.MISC_CONFIGURABLE,
    description:
      'CC\'s startup banner with "Clawd" and release notes will be hidden',
  },
  {
    id: 'hide-ctrl-g-to-edit',
    name: 'Hide Ctrl+G to edit',
    group: PatchGroup.MISC_CONFIGURABLE,
    description: 'Note about using Ctrl+G to edit prompt will be hidden',
  },
  {
    id: 'hide-startup-clawd',
    name: 'Hide startup Clawd',
    group: PatchGroup.MISC_CONFIGURABLE,
    description:
      'The "Clawd" icon on startup will be hidden for a cleaner look',
  },
  {
    id: 'disable-agent-summaries',
    name: 'Disable agent progress summaries',
    group: PatchGroup.MISC_CONFIGURABLE,
    description:
      "Stop the ~30 s Opus request that re-reads each background agent's transcript to label its row; rows show the task description instead",
  },
  {
    id: 'increase-file-read-limit',
    name: 'Increase file read limit',
    group: PatchGroup.MISC_CONFIGURABLE,
    description:
      'Max tokens Claude can read from a file at once will be increased',
  },
  {
    id: 'suppress-line-numbers',
    name: 'Suppress line numbers',
    group: PatchGroup.MISC_CONFIGURABLE,
    description:
      '"1→" "2→" etc. prefixes for each line of Read output will be omitted',
  },
  {
    id: 'suppress-rate-limit-options',
    name: 'Suppress rate limit options',
    group: PatchGroup.MISC_CONFIGURABLE,
    description:
      "/rate-limit-options won't be injected when limits are reached",
  },
  {
    id: 'suppress-rate-limit-warning',
    name: 'Suppress rate limit warning',
    group: PatchGroup.MISC_CONFIGURABLE,
    description: 'Rate limit warning banners in the status bar will be hidden',
  },
  {
    id: 'session-color',
    name: 'Session color from env',
    group: PatchGroup.MISC_CONFIGURABLE,
    description:
      'Session prompt bar color is read from the TWEAKCC_SESSION_COLOR env var at each launch',
  },
  {
    id: 'token-count-rounding',
    name: 'Token count rounding',
    group: PatchGroup.MISC_CONFIGURABLE,
    description:
      'Round displayed token counts to the nearest multiple of chosen value',
  },
  {
    id: 'remember-skill',
    name: 'Remember skill',
    group: PatchGroup.MISC_CONFIGURABLE,
    description:
      'Register the built-in "/remember" skill to review session memories and update CLAUDE.local.md',
  },
  {
    id: 'agents-md',
    name: 'AGENTS.md (and others)',
    group: PatchGroup.MISC_CONFIGURABLE,
    description: 'Support AGENTS.md and others in addition to CLAUDE.md',
  },
  {
    id: 'auto-accept-plan-mode',
    name: 'Auto-accept plan mode',
    group: PatchGroup.MISC_CONFIGURABLE,
    description:
      'Automatically accept plans without the "Ready to code?" confirmation prompt',
  },
  {
    id: 'allow-sudo-bypass-permissions',
    name: 'Allow bypassing permissions with --dangerously-skip-permissions in sudo',
    group: PatchGroup.MISC_CONFIGURABLE,
    description:
      'Allow bypassing permissions with --dangerously-skip-permissions even when running with root/sudo privileges',
  },
  {
    id: 'suppress-native-installer-warning',
    name: 'Suppress native installer warning',
    group: PatchGroup.MISC_CONFIGURABLE,
    description: 'Suppress the native installer warning message at startup',
  },
  {
    id: 'model-at-effort',
    name: '/model name@effort',
    group: PatchGroup.MISC_CONFIGURABLE,
    description:
      '/model opus@high sets the model and then runs /effort high, in one command',
  },
  {
    id: 'filter-scroll-escape-sequences',
    name: 'Filter scroll escape sequences',
    group: PatchGroup.MISC_CONFIGURABLE,
    description:
      'Filter out terminal escape sequences that cause unwanted scrolling',
  },
  {
    id: 'max-effort-default',
    name: 'Default Opus 4.7 to max effort',
    group: PatchGroup.MISC_CONFIGURABLE,
    description:
      'Opus 4.7 sessions default to "max" reasoning effort instead of "xhigh" (override with /effort or CLAUDE_CODE_EFFORT_LEVEL)',
    modelFacing: true,
  },
  {
    id: 'compaction-high-effort',
    name: 'Compact at high effort',
    group: PatchGroup.MISC_CONFIGURABLE,
    description:
      'The compaction summary is written at "high" reasoning effort regardless of the session effort, which keeps more of the state the next context window needs',
    modelFacing: true,
  },
  {
    id: 'autonomous-operation-all-models',
    name: 'Fable/Mythos prompt set (all models)',
    group: PatchGroup.MISC_CONFIGURABLE,
    description:
      'Treats your selected model as Fable/Mythos everywhere CC branches on model family (flips the zQ gate): you get the autonomous-operation prompt (proceed without asking for reversible in-scope work; finish the job before ending the turn), the "# Communicating with the user" comms block in place of "# Text output", /loop dynamic-pacing behavior, and brief-mode comms shaping. Per-model feature-flag routing also follows fable but is inert on a local install',
    modelFacing: true,
  },
  {
    id: 'refusal-fallback-model',
    name: 'Route the refusal fallback, then switch back',
    group: PatchGroup.MISC_CONFIGURABLE,
    description:
      'When safeguards flag a message, Claude Code retries it on a fallback model from its own route table, keyed by the flagged model and the refusal category, and keeps the session on that model. This merges refusalFallbackRoutes from config.json over that table (a category you leave out keeps its stock route, one you route falls back to the stock route when none of your models is usable, and a route is a model id or a chain of them) and switches the session back to its own model once the flagged turn is answered, with a line in the transcript. refusalFallbackMaxReturns in config.json (default 1, null for no limit) caps consecutive returns, so a conversation that keeps being flagged stays on the fallback instead of paying a refusal and a retry every turn',
    modelFacing: false,
  },
  {
    id: 'output-style-turn-reminder',
    name: 'Custom output styles carry their own per-turn reminder',
    group: PatchGroup.MISC_CONFIGURABLE,
    description:
      'Claude Code restates which output style is active once per turn. Since 2.1.238 that reminder fires for custom styles as well as built-in ones, but its text is fixed: every style you write gets the same generic "Remember to follow the specific guidelines for this style." This lets a style supply its own sentence instead. Add `turn-reminder:` to the style\'s markdown frontmatter and that text is what gets restated each turn, the way the built-in styles carry their own. Without this, the key is read by the frontmatter parser and then dropped on the way to the renderer, so it has no effect. On Claude Code before 2.1.238 this also makes the reminder fire for custom styles at all, which stock builds of that era skipped entirely. The per-turn slot is the position Anthropic\'s own Opus 5 guidance points at for tone, where a short reminder late in a long prompt is their measured remedy.',
    modelFacing: true,
  },
  {
    id: 'auto-mode-classifier-model',
    name: 'Auto-mode classifier model',
    group: PatchGroup.MISC_CONFIGURABLE,
    description:
      'Pin auto-mode bash safety classifier to Sonnet 4.6 or Haiku 4.5 instead of the user main-loop model (avoids Opus 4.7 congestion denying tool calls)',
    modelFacing: true,
  },
  // Features
  {
    id: 'complexity-router',
    name: '[EXPERIMENTAL] Complexity effort router',
    group: PatchGroup.FEATURES,
    description:
      'Choose reasoning effort for each user message only while an Effort Router model entry is selected. Uses Haiku, or Jev decisions with asynchronous Haiku conversation summaries, and honors explicit effort overrides. Jev requires a TypeSafe API key and sends the current message and bounded conversation context to TypeSafe. Off by default.',
    modelFacing: true,
  },
  {
    id: 'fable-plan',
    name: 'Fable Plan mode',
    group: PatchGroup.FEATURES,
    description:
      'Adds a "fableplan" entry to /model: Fable while planning, Opus while executing, each at the reasoning effort you set for that model in /model (Claude Code\'s per-model effort). Mirrors the mechanism Claude Code already ships for opusplan, so it is a MODEL YOU SELECT — nothing changes for any other model, your selection stays "fableplan" throughout, and no model is ever switched underneath you mid-session. Also surfaces Claude Code\'s own "Yes, clear context (N% used)" option on the plan-approval dialog, which Claude Code defaults off: clearing hands only the plan to the executing model, where continuing re-sends the entire planning transcript to a different one. Off by default.',
    modelFacing: true,
  },
  {
    id: 'complexity-router-models',
    name: 'Effort Router model entries',
    group: PatchGroup.FEATURES,
    description:
      'Adds opt-in Opus 5.5 and Fable 5.1 + Effort Router entries to /model. Ordinary models keep native effort behavior. Selecting a router entry enables the configured effort provider; switching away stops routing and background summaries.',
    modelFacing: true,
  },
  {
    id: 'allow-custom-agent-models',
    name: 'Allow custom agent models',
    group: PatchGroup.FEATURES,
    description:
      'Allow arbitrary model names in custom agent frontmatter (e.g. gemini-2.5-flash)',
  },
  {
    id: 'unlock-responsive-mode',
    name: 'Unlock responsive mode',
    group: PatchGroup.FEATURES,
    description:
      "Make Claude Code's bundled responsive-mode plugin selectable. Claude Code 2.1.280 ships the whole feature in the binary - a system-reminder telling Claude to answer the message before it thinks or picks up a tool, and a system-prompt section ruling out stock AI phrasing (eager openers, agreement reflexes, corporate vocabulary, wrap-ups) - but gates it behind a server flag that answers no. This drops the flag check and keeps the session-kind guard, so the plugin appears in /plugin. It is registered DISABLED, so nothing changes until you turn it on there. Off by default.",
    modelFacing: true,
  },
  {
    id: 'worktree-mode',
    name: 'Worktree mode',
    group: PatchGroup.FEATURES,
    description:
      'Enable the EnterWorktree tool for isolated git worktree sessions',
  },
  {
    id: 'session-memory',
    name: 'Session memory',
    group: PatchGroup.FEATURES,
    description:
      'Enable session memory (auto-extraction + past session search)',
  },
  {
    id: 'swap-ripgrep-for-fff',
    name: FFF_FEATURE_TITLE,
    group: PatchGroup.FEATURES,
    description: FFF_FEATURE_DESCRIPTION,
    modelFacing: true,
  },
  {
    id: 'fff-bash-reads',
    name: FFF_BASH_READ_TITLE,
    group: PatchGroup.FEATURES,
    description: FFF_BASH_READ_DESCRIPTION,
  },
  {
    id: 'everything-glob',
    name: EVERYTHING_GLOB_TITLE,
    group: PatchGroup.FEATURES,
    description: EVERYTHING_GLOB_DESCRIPTION,
  },
  {
    id: 'dream-mode',
    name: 'Dream mode',
    group: PatchGroup.FEATURES,
    description:
      'Enable dream (/dream + auto-dream background memory consolidation)',
    modelFacing: true,
  },
  {
    id: 'lean-memory-types',
    name: 'Lean memory types',
    group: PatchGroup.FEATURES,
    description:
      'Compact "Types of memory" prompt block + on-demand memory-types skill',
    modelFacing: true,
  },
  {
    id: 'toolsets',
    name: 'Toolsets',
    group: PatchGroup.FEATURES,
    description: 'Custom toolsets will be registered',
  },
  {
    id: 'mcp-non-blocking',
    name: 'MCP non-blocking',
    group: PatchGroup.FEATURES,
    description: 'If you have MCP servers, CC startup will be much faster',
  },
  {
    id: 'mcp-batch-size',
    name: 'MCP batch size',
    group: PatchGroup.FEATURES,
    description: 'Change the number of MCP servers started in parallel',
  },
  {
    id: 'user-message-display',
    name: 'User message display',
    group: PatchGroup.FEATURES,
    description: 'User messages in the chat history will be styled',
  },
  {
    id: 'input-pattern-highlighters',
    name: 'Input pattern highlighters',
    group: PatchGroup.FEATURES,
    description: 'Custom input highlighters will be registered',
  },
  {
    id: 'conversation-title',
    name: 'Conversation title',
    group: PatchGroup.FEATURES,
    description: '/title command will be created & enabled',
  },
  {
    id: 'voice-mode',
    name: 'Voice mode',
    group: PatchGroup.FEATURES,
    description:
      'Enable /voice command for speech-to-text input (hold Space to record)',
  },
  {
    id: 'channels-mode',
    name: 'Channels mode',
    group: PatchGroup.FEATURES,
    description:
      'Enable MCP channel notifications (--channels without allowlist or dev flag)',
  },
  {
    id: 'attached-background-interactive',
    name: 'Attached background sessions are interactive',
    group: PatchGroup.FEATURES,
    description:
      'While a client is attached, a background session offers ProposeGoal, usage-limit auto-resume and the auto mode and workflow prompts',
    modelFacing: true,
  },
  {
    id: 'enable-propose-goal',
    name: 'ProposeGoal',
    group: PatchGroup.FEATURES,
    description:
      'Force the tengu_propose_goal flag on, so the model can propose session goals and /config shows "Claude-proposed goals"',
    modelFacing: true,
  },
  {
    id: 'suppress-deferred-tools',
    name: 'Suppress deferred tools list (DANGEROUS)',
    group: PatchGroup.SYSTEM_REMINDERS,
    description:
      'Kill the "deferred tools are now available via ToolSearch" announcement. WARNING: MCP/Cron/EnterPlanMode/WebFetch/Monitor become invisible to the model unless explicitly named.',
    modelFacing: true,
  },
  {
    id: 'claudemd-context-once-per-conversation',
    name: 'claudeMd context: once per conversation',
    group: PatchGroup.SYSTEM_REMINDERS,
    description:
      'Inject the claudeMd / userEmail / currentDate <system-reminder> only on the first API call per conversation (re-fires after /clear). Default: ON. Toggle OFF for vanilla CC per-turn injection.',
    modelFacing: true,
  },
] as const;

/** Union type of all valid patch IDs */
export type PatchId = (typeof PATCH_DEFINITIONS)[number]['id'];

/** Patch definition interface (derived from PATCH_DEFINITIONS) */
export interface PatchDefinition {
  id: PatchId;
  name: string;
  group: PatchGroup;
  description: string;
  /**
   * True for patches that change how the model behaves (what reaches its
   * context, how it reasons), as opposed to cosmetic output styling or pure
   * correctness fixes. `--apply` surfaces the model-facing patches it applied
   * so they are never activated silently. See printModelFacingNotice.
   */
  modelFacing?: boolean;
}

/**
 * Returns the list of all available patches with their IDs, names, groups, and descriptions.
 * Used by --list-patches flag.
 */
export const getAllPatchDefinitions = (): PatchDefinition[] => {
  return [...PATCH_DEFINITIONS];
};

/** Patch implementation with function and optional condition */
interface PatchImplementation {
  fn: (content: string) => string | null;
  condition?: boolean;
}

// =============================================================================
// Helper Functions
// =============================================================================

export const escapeIdent = (ident: string): string => {
  return ident.replace(/\$/g, '\\$');
};

/**
 * Apply patches to content using the implementations map, tracking results.
 * @param patchFilter - Optional list of patch IDs to apply (if provided, only matching patches are applied)
 */
export const applyPatchImplementations = (
  content: string,
  implementations: Record<PatchId, PatchImplementation>,
  patchFilter?: string[] | null
): { content: string; results: PatchResult[] } => {
  const results: PatchResult[] = [];

  // Process patches in the order defined in PATCH_DEFINITIONS
  for (const def of PATCH_DEFINITIONS) {
    const impl = implementations[def.id];

    // Skip patches not in the filter (if filter is provided). The cache-scope
    // guard is exempt: a filter naming an identity prompt would otherwise apply
    // the override without it, and every first-party request would 400.
    if (
      patchFilter &&
      !patchFilter.includes(def.id) &&
      def.id !== 'no-global-cache-scope' &&
      def.id !== 'fff-instruction-hygiene'
    ) {
      results.push({
        id: def.id,
        name: def.name,
        group: def.group,
        applied: false,
        skipped: true,
        details: 'not in --patches filter',
        description: def.description,
      });
      continue;
    }

    // Skip patches where condition is explicitly false, but record them as skipped
    if (impl.condition === false) {
      results.push({
        id: def.id,
        name: def.name,
        group: def.group,
        applied: false,
        skipped: true,
        details: 'not enabled',
        description: def.description,
      });
      continue;
    }

    debug(`Applying patch: ${def.name}`);
    const errors: string[] = [];
    const consoleError = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
      consoleError(...args);
    };
    let result: string | null;
    try {
      result = impl.fn(content);
    } finally {
      console.error = consoleError;
    }
    const failed = result === null;
    const applied = !failed && result !== content;
    const partial = !failed && errors.length > 0;

    if (result !== null) {
      content = result;
    }
    if (TRACE) {
      TRACE.emit('patch', {
        id: def.id,
        applied,
        failed,
        errors: errors.map(TRACE.clip),
        len: content.length,
        h: TRACE.digest(content),
      });
    }

    results.push({
      id: def.id,
      name: def.name,
      group: def.group,
      applied,
      failed,
      ...(partial && {
        partial,
        details: `partially applied (${errors[0].replace(/^patch: [^:]+: /, '')})`,
      }),
      description: def.description,
      modelFacing: (def as PatchDefinition).modelFacing,
    });
  }

  return { content, results };
};

const assertNativeBinaryStarts = (binaryPath: string) => {
  // A cross-platform repack (TWEAKCC_ALLOW_CROSS_PLATFORM, the darwin
  // checkout repacking a Linux ELF for the pre-publish gate) cannot run the
  // result here; the box that receives it runs its own smoke.
  if (process.env.TWEAKCC_ALLOW_CROSS_PLATFORM === '1') return;
  const result = spawnSync(binaryPath, ['--version'], {
    encoding: 'utf8',
    timeout: 15000,
  });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;

  if (
    result.error ||
    result.status !== 0 ||
    /Expected CommonJS module|Bun v|TypeError/.test(output)
  ) {
    const error = new Error(
      `Patched native binary failed startup sanity check (${binaryPath}).\n` +
        output.trim()
    );
    error.stack = error.message;
    throw error;
  }
};

// =============================================================================
// Main Apply Function
// =============================================================================

const readClaudeJs = async (
  ccInstInfo: ClaudeCodeInstallationInfo
): Promise<{ content: string; clearBytecode: boolean }> => {
  if (ccInstInfo.nativeInstallationPath) {
    // For native installations: restore the binary, then extract to memory
    await restoreNativeBinaryFromBackup(ccInstInfo);

    // Extract from backup if it exists, otherwise from the native installation
    let backupExists = false;
    try {
      await fs.stat(NATIVE_BINARY_BACKUP_FILE);
      backupExists = true;
    } catch {
      // Backup doesn't exist, extract from native installation
    }

    const pathToExtractFrom = backupExists
      ? NATIVE_BINARY_BACKUP_FILE
      : ccInstInfo.nativeInstallationPath;

    debug(
      `Extracting claude.js from ${backupExists ? 'backup' : 'native installation'}: ${pathToExtractFrom}`
    );

    const {
      data: claudeJsBuffer,
      clearBytecode: needsClearBytecode,
      error: extractError,
    } = await extractClaudeJsFromNativeInstallation(
      pathToExtractFrom,
      ccInstInfo.version
    );

    if (!claudeJsBuffer) {
      throw new Error(
        `Failed to extract claude.js from native installation${
          extractError ? `: ${extractError}` : ''
        }`
      );
    }

    const origPath = path.join(CONFIG_DIR, 'native-claudejs-orig.js');
    fsSync.writeFileSync(origPath, claudeJsBuffer);
    debug(`Saved original extracted JS from native to: ${origPath}`);

    return {
      content: claudeJsBuffer.toString('utf8'),
      clearBytecode: needsClearBytecode,
    };
  }
  // For NPM installations: restore cli.js from backup, then read it
  await restoreClijsFromBackup(ccInstInfo);

  if (!ccInstInfo.cliPath) {
    throw new Error('cliPath is required for NPM installations');
  }

  return {
    content: await fs.readFile(ccInstInfo.cliPath, { encoding: 'utf8' }),
    clearBytecode: false,
  };
};

export const applyCustomization = async (
  config: TweakccConfig,
  ccInstInfo: ClaudeCodeInstallationInfo,
  patchFilter?: string[] | null
): Promise<ApplyCustomizationResult> => {
  let content = '';
  const adopt = <T>(result: { content: string; results: T }): T => {
    content = result.content;
    return result.results;
  };
  const clearBytecode = await readClaudeJs(ccInstInfo).then(result =>
    adopt({ content: result.content, results: result.clearBytecode })
  );

  // Collect all patch results
  const allResults: PatchResult[] = [];

  // Snapshot the binary BEFORE any override splicing. A named system prompt
  // whose text lives inside a region an inline-blob/reminder override consumes
  // (e.g. the "# System" bullets array, the "## Types of memory" arrays) is
  // legitimately gone once that override applies — its curated content was
  // intentionally superseded. applySystemPrompts uses this snapshot to tell
  // that case (matched the pristine binary, clobbered by our own earlier
  // splice → silent skip) apart from genuine anchor drift (never matched the
  // pristine binary → warn), so consumed-region prompts don't raise spurious
  // "Could not find" noise.
  let pristineContent: string | null = content;

  // ==========================================================================
  // Preflight — the same checks `--validate-system-prompts` runs, against the
  // pristine binary, BEFORE the first splice. Every finding is printed (the
  // 0-warnings bar makes a red apply line actionable on its own), but only
  // raw-non-ASCII aborts: that one is a failure of the escaping pipeline
  // itself — bytes Bun stores as Latin-1 and the model reads as mojibake — and
  // never a judgement call about authored text. Aborting on the content-level
  // findings would strand an operator mid-bump behind a validator they cannot
  // satisfy without editing overrides, which is how gates end up bypassed.
  // ==========================================================================
  let pristineAnswers: PristinePromptAnswers | null = null;
  if (ccInstInfo.version) {
    // A preflight that cannot run must not take the apply down with it: it is
    // an advisory pass in front of the real work, not a dependency of it.
    const preflight = await buildPristineSession({
      pristine: pristineContent,
      version: ccInstInfo.version,
      patchFilter,
    })
      .then(session => {
        pristineAnswers = session.answers;
        return runPreflightChecks(session);
      })
      .catch(error => {
        debug(`system-prompt preflight skipped: ${error}`);
        if (TRACE) {
          TRACE.emit('preflight-error', { error: TRACE.clip(String(error)) });
        }
        return null;
      });
    if (TRACE) {
      const trace = TRACE;
      trace.emit('preflight', {
        ran: preflight !== null,
        checked: preflight?.promptsChecked ?? null,
        sites: preflight?.sitesChecked ?? null,
        findings: (preflight?.findings ?? []).map(finding => {
          const line = formatPreflightFinding(finding);
          return [trace.clip(line), trace.digest(line)];
        }),
      });
    }
    // Errors surface here; advisories do not. The corpus carries ~48 standing
    // cardinality/ownership findings that no single apply can act on, and a
    // recurring wall of yellow is how a real error gets scrolled past. The full
    // report is one command away via --validate-system-prompts.
    const advisories: string[] = [];
    for (const finding of preflight?.findings ?? []) {
      const line = `preflight: ${formatPreflightFinding(finding)}`;
      if (finding.severity === 'error') console.log(chalk.red(line));
      else {
        advisories.push(line);
        debug(line);
      }
    }
    if (advisories.length > 0) {
      debug(
        `system-prompt preflight: ${advisories.length} advisory finding(s) — ` +
          'run --validate-system-prompts for the full report'
      );
    }
    const blocking = (preflight?.findings ?? []).filter(
      f => f.check === 'raw-non-ascii'
    );
    if (blocking.length > 0) {
      throw new Error(
        `system-prompt preflight found ${blocking.length} span(s) that would ` +
          'introduce raw non-ASCII into the binary; nothing was modified. ' +
          'Re-run with --validate-system-prompts for the full report.'
      );
    }
  }

  // ==========================================================================
  // Apply inline-blob overrides FIRST (prompts not extracted into prompts JSON)
  // Inline-blob overrides replace whole template-literal arrays / template
  // strings. Some named system prompts in prompts-X.Y.Z.json wipe a single
  // <description>...</description> element that lives INSIDE one of those
  // arrays. If the named-prompt wipe ran first, the inline-blob anchor
  // (which uses the original <description> text to disambiguate which of
  // the 4 "## Types of memory" arrays to target) would no longer match.
  // Running inline-blob overrides first means the named-prompt wipes
  // for content already inside an inline-blob target simply no-op.
  // ==========================================================================
  const inlineResults = adopt(await applyInlineBlobOverrides(content));
  if (TRACE) {
    TRACE.emit('phase', {
      name: 'inline-blob',
      len: content.length,
      h: TRACE.digest(content),
    });
  }
  const appliedInline = inlineResults.filter(r => r.applied);
  const failedInline = inlineResults.filter(r => r.failed);
  if (inlineResults.length > 0) {
    debug(
      `inlineBlobOverrides: ${appliedInline.length} applied, ${failedInline.length} failed`
    );
    for (const r of failedInline) {
      console.log(
        `inline-blob: failed "${r.name}" (${r.filename}): ${r.details}`
      );
    }
  }
  for (const r of inlineResults) {
    allResults.push({
      id: `inline-blob:${r.filename}`,
      name: r.name,
      group: PatchGroup.SYSTEM_PROMPTS,
      applied: r.applied,
      failed: r.failed,
      skipped: r.skipped,
      details: r.details,
    });
  }

  // ==========================================================================
  // Apply named system prompt customizations AFTER inline-blob overrides.
  // ==========================================================================
  const reminderResults = adopt(
    await applySystemReminderOverrides(content, ccInstInfo.version ?? '')
  );
  if (TRACE) {
    TRACE.emit('phase', {
      name: 'reminders',
      len: content.length,
      h: TRACE.digest(content),
    });
  }
  for (const r of reminderResults) {
    allResults.push({
      id: `reminder:${r.id}`,
      name: `Reminder: ${r.name} (${r.state})`,
      group: PatchGroup.SYSTEM_REMINDERS,
      applied: r.applied,
      failed: r.failed,
      skipped: r.skipped,
      details: r.details,
      description: r.description,
    });
  }

  // Apply system prompts unconditionally, including native installs — this fork's
  // lobotomization patches the prompts inside the Bun bundle (upstream skips native
  // here; we don't, because native prompt overrides are the whole point).
  const systemPromptResults = await applySystemPrompts(
    content,
    ccInstInfo.version,
    undefined, // escapeNonAscii - auto-detect
    patchFilter,
    pristineContent,
    pristineAnswers
  ).then(result =>
    adopt({ content: result.newContent, results: result.results })
  );
  const pristineIdentity = pristineIdentityOf(pristineContent);
  pristineContent = null;
  pristineAnswers = null;
  if (TRACE) {
    TRACE.emit('phase', {
      name: 'system-prompts',
      len: content.length,
      h: TRACE.digest(content),
    });
  }
  const identityOverrideApplied = systemPromptResults.some(
    r =>
      r.applied &&
      [
        'system-prompt-identity',
        'system-prompt-cli-identity-agent-sdk',
        'system-prompt-claude-agent-identity-sdk',
      ].includes(r.id)
  );

  const sortedSystemPromptResults = [...systemPromptResults].sort((a, b) =>
    a.name.localeCompare(b.name)
  );
  allResults.push(...sortedSystemPromptResults);

  // Legacy items array for patchesAppliedIndication (backward compatibility)
  // Escape ANSI codes so they render properly when injected into cli.js
  const escapeForCliJs = (str: string): string =>
    str.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$/g, '\\$');
  const legacyItems: string[] = sortedSystemPromptResults
    .filter(r => r.applied && r.details)
    .map(r => escapeForCliJs(`${r.name}: ${r.details}`));

  // Extract config values that are used multiple times or need pre-computation
  const tableFormat = config.settings.misc?.tableFormat ?? 'default';
  const showTweakccVersion = config.settings.misc?.showTweakccVersion ?? true;
  const showPatchesApplied = config.settings.misc?.showPatchesApplied ?? true;

  // ==========================================================================
  // Define patch implementations (keyed by PatchId)
  // ==========================================================================
  // Keep model list customization and select-menu size behavior in sync.
  // Disabling model customizations should restore both selectors to vanilla CC behavior.
  const modelCustomizationsEnabled =
    config.settings.misc?.enableModelCustomizations ?? true;

  // fff swap: install the per-platform wrapper BEFORE patching the resolver. If
  // it can't be obtained for this platform, keep ripgrep — never point the
  // resolver at a missing binary (that would silently disable Grep).
  const swapRipgrepEnabled = !!config.settings.misc?.swapRipgrepForFff;
  let rgFffWrapperPath: string | null = null;
  if (swapRipgrepEnabled) {
    rgFffWrapperPath = await ensureRgFffWrapper();
    if (!rgFffWrapperPath) {
      console.log(
        'patch: swapRipgrepForFff: no fff wrapper available for this platform — keeping ripgrep'
      );
    }
  }

  let fffViewerDirectory: string | null = null;
  if (
    rgFffWrapperPath &&
    (config.settings.misc?.fffLearnFromBashReads ?? true)
  ) {
    fffViewerDirectory = await ensureFffViewerLinks(rgFffWrapperPath);
    if (!fffViewerDirectory) {
      console.log(
        'patch: fffBashReads: viewer setup unavailable — keeping original file viewers'
      );
    }
  }

  // The UI keeps these exclusive, but a hand-edited config can enable both.
  // Both take over Glob's ripgrep, so fff (the older feature) wins - but only
  // when it actually applies, since its wrapper often isn't built for Windows.
  let esExePath: string | null = null;
  if (config.settings.misc?.useEverythingForGlob && rgFffWrapperPath) {
    console.log(
      'patch: everythingGlob: skipped because swapRipgrepForFff is enabled - turn one off'
    );
  } else if (
    config.settings.misc?.useEverythingForGlob &&
    process.platform === 'win32'
  ) {
    esExePath = findEsExe();
    if (!esExePath) {
      console.log(
        'patch: everythingGlob: es.exe not found on PATH - keeping ripgrep. Install Everything and its command-line interface (es.exe) from voidtools.com.'
      );
    } else if (!isEverythingRunning(esExePath)) {
      // still apply: each Glob falls back to rg until Everything is started
      console.log(
        'patch: everythingGlob: Everything is not running - Glob uses ripgrep until it is started'
      );
    }
  }

  const patchImplementations: Record<PatchId, PatchImplementation> = {
    // Always Applied
    'verbose-property': {
      fn: c => writeVerboseProperty(c),
      condition: !ccInstInfo.nativeInstallationPath,
    },
    'read-default-lines': {
      fn: c => writeReadDefaultLines(c),
    },
    'context-limit': {
      fn: c => writeContextLimit(c),
      condition: !!config.settings.misc?.enableContextLimitOverride,
    },
    'model-context-tokens': {
      fn: c => writeModelContextTokens(c),
      condition: !!config.settings.misc?.enableModelContextTokens,
    },
    opusplan1m: {
      fn: c => writeOpusplan1m(c),
      condition:
        modelCustomizationsEnabled && !ccInstInfo.nativeInstallationPath,
    },
    'thinking-block-styling': {
      fn: c => writeThinkingBlockStyling(c),
      condition:
        ccInstInfo.version == null ||
        compareVersions(ccInstInfo.version, '2.1.26') < 0,
    },
    'fix-lsp-support': {
      fn: c => writeFixLspSupport(c),
    },
    'no-global-cache-scope': {
      fn: c =>
        writeNoGlobalCacheScope(c, pristineIdentity, identityOverrideApplied),
    },
    'fff-instruction-hygiene': {
      fn: c => writeFffInstructionHygiene(c),
    },
    'compaction-transcript-anchor': {
      fn: c => writeCompactionTranscriptAnchor(c),
    },
    'empty-environment': {
      fn: c => writeEmptyEnvironment(c),
    },
    'fix-summarize-from-here': {
      fn: c => writeFixSummarizeFromHere(c),
      condition: config.settings.misc?.fixSummarizeFromHere !== false,
    },
    'fix-rewind-summary-header': {
      fn: c => writeFixRewindSummaryHeader(c),
      condition: config.settings.misc?.fixSummarizeFromHere !== false,
    },
    'statusline-update-throttle': {
      fn: c =>
        writeStatuslineUpdateThrottle(
          c,
          config.settings.misc?.statuslineThrottleMs ?? 300,
          config.settings.misc?.statuslineUseFixedInterval ?? false
        ),
      condition: config.settings.misc?.statuslineThrottleMs != null,
    },
    'clear-screen': {
      fn: c => writeClearScreen(c),
    },
    'strip-empty-system-reminders': {
      fn: c => writeStripEmptySystemReminders(c),
    },
    'plan-exit-command': {
      fn: c => writePlanExitCommand(c),
    },
    // Misc Configurable
    'patches-applied-indication': {
      fn: c =>
        writePatchesAppliedIndication(
          c,
          TWEAKCC_VERSION,
          legacyItems,
          showTweakccVersion,
          showPatchesApplied
        ),
    },
    'model-customizations': {
      fn: c => writeModelCustomizations(c),
      condition: modelCustomizationsEnabled,
    },
    'show-more-items-in-select-menus': {
      fn: c => writeShowMoreItemsInSelectMenus(c, 25),
      condition: modelCustomizationsEnabled,
    },
    'table-format': {
      fn: c => writeTableFormat(c, tableFormat),
      condition: tableFormat !== 'default',
    },
    themes: {
      fn: c => writeThemes(c, config.settings.themes!),
      condition: !!(
        config.settings.themes &&
        config.settings.themes.length > 0 &&
        JSON.stringify(config.settings.themes) !==
          JSON.stringify(DEFAULT_SETTINGS.themes)
      ),
    },
    'thinking-verbs': {
      fn: c => writeThinkingVerbs(c, config.settings.thinkingVerbs!.verbs),
      condition:
        !!config.settings.thinkingVerbs &&
        JSON.stringify(config.settings.thinkingVerbs.verbs) !==
          JSON.stringify(DEFAULT_SETTINGS.thinkingVerbs.verbs),
    },
    'thinker-format': {
      fn: c => writeThinkerFormat(c, config.settings.thinkingVerbs!.format),
      condition:
        !!config.settings.thinkingVerbs &&
        config.settings.thinkingVerbs.format !==
          DEFAULT_SETTINGS.thinkingVerbs.format,
    },
    'thinker-symbol-chars': {
      fn: c => writeThinkerSymbolChars(c, config.settings.thinkingStyle.phases),
      condition:
        JSON.stringify(config.settings.thinkingStyle.phases) !==
        JSON.stringify(DEFAULT_SETTINGS.thinkingStyle.phases),
    },
    'thinker-symbol-speed': {
      fn: c =>
        writeThinkerSymbolSpeed(
          c,
          config.settings.thinkingStyle.updateInterval
        ),
      condition:
        config.settings.thinkingStyle.updateInterval !==
          DEFAULT_SETTINGS.thinkingStyle.updateInterval &&
        (ccInstInfo.version == null ||
          compareVersions(ccInstInfo.version, '2.1.27') < 0),
    },
    'thinker-symbol-width': {
      fn: c =>
        writeThinkerSymbolWidthLocation(
          c,
          Math.max(...config.settings.thinkingStyle.phases.map(p => p.length)) +
            1
        ),
      condition:
        JSON.stringify(config.settings.thinkingStyle.phases) !==
        JSON.stringify(DEFAULT_SETTINGS.thinkingStyle.phases),
    },
    'thinker-symbol-mirror': {
      fn: c =>
        writeThinkerSymbolMirrorOption(
          c,
          config.settings.thinkingStyle.reverseMirror
        ),
      condition:
        config.settings.thinkingStyle.reverseMirror !==
        DEFAULT_SETTINGS.thinkingStyle.reverseMirror,
    },
    'input-box-border': {
      fn: c => writeInputBoxBorder(c, config.settings.inputBox!.removeBorder),
      condition: !!(
        config.settings.inputBox &&
        config.settings.inputBox.removeBorder !==
          DEFAULT_SETTINGS.inputBox.removeBorder
      ),
    },
    'input-chevron-color': {
      fn: c => {
        const themeColorKey = config.settings.inputBox!.chevronIdleThemeColor!;
        const theme = config.settings.themes?.[0];
        const resolved =
          (theme?.colors as Record<string, string>)?.[themeColorKey] ??
          themeColorKey;
        return writeInputChevronColor(c, resolved);
      },
      condition: !!config.settings.inputBox?.chevronIdleThemeColor,
    },
    'subagent-models': {
      fn: c => writeSubagentModels(c, config.settings.subagentModels!),
      condition:
        !!config.settings.subagentModels &&
        JSON.stringify(config.settings.subagentModels) !==
          JSON.stringify(DEFAULT_SETTINGS.subagentModels),
    },
    'thinking-visibility': {
      fn: c => writeThinkingVisibility(c),
      condition: config.settings.misc?.expandThinkingBlocks ?? true,
    },
    'hide-startup-banner': {
      fn: c => writeHideStartupBanner(c),
      condition: !!config.settings.misc?.hideStartupBanner,
    },
    'hide-ctrl-g-to-edit': {
      fn: c => writeHideCtrlGToEdit(c),
      condition: !!config.settings.misc?.hideCtrlGToEdit,
    },
    'hide-startup-clawd': {
      fn: c => writeHideStartupClawd(c),
      condition: !!config.settings.misc?.hideStartupClawd,
    },
    'disable-agent-summaries': {
      fn: c => writeDisableAgentSummaries(c),
      condition: !!config.settings.misc?.disableAgentSummaries,
    },
    'increase-file-read-limit': {
      fn: c => writeIncreaseFileReadLimit(c),
      condition: !!config.settings.misc?.increaseFileReadLimit,
    },
    'suppress-line-numbers': {
      fn: c => writeSuppressLineNumbers(c),
      condition: !!config.settings.misc?.suppressLineNumbers,
    },
    'suppress-rate-limit-options': {
      fn: c => writeSuppressRateLimitOptions(c),
      condition: !!config.settings.misc?.suppressRateLimitOptions,
    },
    'suppress-rate-limit-warning': {
      fn: c => writeSuppressRateLimitWarning(c),
      condition: !!config.settings.misc?.suppressRateLimitWarning,
    },
    'session-color': {
      fn: c => writeSessionColor(c),
      condition: !!config.settings.misc?.sessionColor,
    },
    'token-count-rounding': {
      fn: c =>
        writeTokenCountRounding(c, config.settings.misc!.tokenCountRounding!),
      condition: !!config.settings.misc?.tokenCountRounding,
    },
    'remember-skill': {
      fn: c => writeRememberSkill(c),
      condition: !!config.settings.misc?.enableRememberSkill,
    },
    'agents-md': {
      fn: c => writeAgentsMd(c, config.settings.claudeMdAltNames!),
      condition: !!(
        config.settings.claudeMdAltNames &&
        config.settings.claudeMdAltNames.length > 0
      ),
    },
    'auto-accept-plan-mode': {
      fn: c => writeAutoAcceptPlanMode(c),
      condition: !!config.settings.misc?.autoAcceptPlanMode,
    },
    'allow-sudo-bypass-permissions': {
      fn: c => writeAllowBypassPermsInSudo(c),
      condition: !!config.settings.misc?.allowBypassPermissionsInSudo,
    },
    'suppress-native-installer-warning': {
      fn: c => writeSuppressNativeInstallerWarning(c),
      condition: !!config.settings.misc?.suppressNativeInstallerWarning,
    },
    'model-at-effort': {
      fn: c => writeModelAtEffort(c),
      condition: config.settings.misc?.modelAtEffort ?? true,
    },
    'filter-scroll-escape-sequences': {
      fn: c => writeScrollEscapeSequenceFilter(c),
      condition: !!config.settings.misc?.filterScrollEscapeSequences,
    },
    'max-effort-default': {
      fn: c => writeMaxEffortDefault(c),
      condition: !!config.settings.misc?.maxEffortDefault,
    },
    'compaction-high-effort': {
      fn: c => writeCompactionHighEffort(c),
      condition: !!config.settings.misc?.compactionHighEffort,
    },
    'autonomous-operation-all-models': {
      fn: c => writeAutonomousOperationAllModels(c),
      condition: !!config.settings.misc?.autonomousOperationAllModels,
    },
    'refusal-fallback-model': {
      fn: c =>
        writeRefusalFallbackModel(
          c,
          config.settings.misc?.refusalFallbackRoutes,
          config.settings.misc?.refusalFallbackMaxReturns
        ),
      condition: !!config.settings.misc?.refusalFallbackModel,
    },
    'output-style-turn-reminder': {
      fn: c => writeOutputStyleTurnReminder(c),
      condition: !!config.settings.misc?.outputStyleTurnReminder,
    },
    'auto-mode-classifier-model': {
      fn: c =>
        writeAutoModeClassifierModel(
          c,
          config.settings.misc?.autoModeClassifierModel ?? 'default'
        ),
      condition:
        (config.settings.misc?.autoModeClassifierModel ?? 'default') !==
        'default',
    },
    'keybinding-customization': {
      fn: c => writeKeybindingCustomization(c),
      condition: !!config.settings.misc?.keybindingCustomization,
    },
    'input-cursor-color': {
      fn: c => {
        const cursorColor = config.settings.inputBox!.cursorColor!;
        const theme = config.settings.themes?.[0];
        const resolved =
          (theme?.colors as Record<string, string>)?.[cursorColor] ??
          cursorColor;
        return writeInputCursorColor(c, resolved);
      },
      condition: !!config.settings.inputBox?.cursorColor,
    },
    'tmux-graphics-passthrough': {
      fn: c => writeTmuxGraphicsPassthrough(c),
      condition: !!config.settings.misc?.tmuxGraphicsPassthrough,
    },
    'disable-ctrl-z': {
      fn: c => writeDisableCtrlZSuspend(c),
      condition: !!config.settings.misc?.disableCtrlZSuspend,
    },
    'skip-skill-shell-validation': {
      fn: c => writeSkipSkillShellValidation(c),
      condition: !!config.settings.misc?.skipSkillShellValidation,
    },
    'shimmer-style': {
      fn: c => writeShimmerStyle(c, config.settings.misc!.shimmer),
      condition: isShimmerCustomized(config.settings.misc?.shimmer),
    },
    'webfetch-user-agent': {
      fn: c =>
        writeWebFetchUserAgent(c, config.settings.misc!.webFetchUserAgent!),
      condition: !!config.settings.misc?.webFetchUserAgent,
    },
    // Features
    'complexity-router': {
      fn: c => writeComplexityRouter(c, config.settings.complexityRouter),
      condition: config.settings.complexityRouter.enabled,
    },
    'fable-plan': {
      fn: c => writeFablePlan(c, config.settings.fablePlan),
      condition: config.settings.fablePlan.enabled,
    },
    'complexity-router-models': {
      fn: c => writeComplexityRouterModels(c),
      condition: config.settings.complexityRouter.enabled,
    },
    'allow-custom-agent-models': {
      fn: c => writeAllowCustomAgentModels(c),
      condition: !!config.settings.misc?.allowCustomAgentModels,
    },
    'unlock-responsive-mode': {
      fn: c => writeResponsiveMode(c),
      condition: !!config.settings.misc?.unlockResponsiveMode,
    },
    'worktree-mode': {
      fn: c => writeWorktreeMode(c),
      condition: !!config.settings.misc?.enableWorktreeMode,
    },
    'session-memory': {
      fn: c => writeSessionMemory(c),
      condition: !!config.settings.misc?.enableSessionMemory,
    },
    'swap-ripgrep-for-fff': {
      // condition gates non-null, so the assertion is honest (vs `as string`,
      // which would also silently accept null).
      fn: c => writeSwapRipgrepForFff(c, rgFffWrapperPath!),
      condition: swapRipgrepEnabled && !!rgFffWrapperPath,
    },
    'fff-bash-reads': {
      fn: c => writeFffBashReads(c, fffViewerDirectory!, rgFffWrapperPath!),
      condition: swapRipgrepEnabled && !!fffViewerDirectory,
    },
    'everything-glob': {
      fn: c => writeEverythingGlob(c, esExePath!),
      condition: !!esExePath,
    },
    'dream-mode': {
      fn: c => writeDreamMode(c),
      condition: !!config.settings.misc?.enableDreamMode,
    },
    'lean-memory-types': {
      fn: c => writeLeanMemoryTypes(c),
      condition: !!config.settings.misc?.enableLeanMemoryTypes,
    },
    toolsets: {
      fn: c =>
        writeToolsets(
          c,
          config.settings.toolsets!,
          config.settings.defaultToolset,
          config.settings.acceptEditsToolset,
          config.settings.planModeToolset
        ),
      condition: !!(
        config.settings.toolsets && config.settings.toolsets.length > 0
      ),
    },
    'mcp-non-blocking': {
      fn: c => writeMcpNonBlocking(c),
      condition:
        !!config.settings.misc?.mcpConnectionNonBlocking &&
        (ccInstInfo.version == null ||
          compareVersions(ccInstInfo.version, '2.1.85') < 0),
    },
    'mcp-batch-size': {
      fn: c => writeMcpBatchSize(c, config.settings.misc!.mcpServerBatchSize!),
      condition: !!config.settings.misc?.mcpServerBatchSize,
    },
    'user-message-display': {
      fn: c => writeUserMessageDisplay(c, config.settings.userMessageDisplay!),
      // Runs on native installs too: the memoized-child pattern matches the
      // Bun-bundled cli.js (verified on CC 2.1.165 darwin-arm64), and the
      // replacement is a self-contained, balanced createElement expression, so
      // it survives native repack. (Was NPM-only — that gate silently disabled
      // the border when the install moved nvm/NPM → mise/native.)
      condition: !!(
        config.settings.userMessageDisplay &&
        JSON.stringify(config.settings.userMessageDisplay) !==
          JSON.stringify(DEFAULT_SETTINGS.userMessageDisplay)
      ),
    },
    'input-pattern-highlighters': {
      fn: c =>
        writeInputPatternHighlighters(
          c,
          config.settings.inputPatternHighlighters!
        ),
      condition: !!(
        config.settings.inputPatternHighlighters &&
        config.settings.inputPatternHighlighters.length > 0
      ),
    },
    'conversation-title': {
      fn: c => writeConversationTitle(c),
      condition:
        (config.settings.misc?.enableConversationTitle ?? true) &&
        !ccInstInfo.nativeInstallationPath,
    },
    'voice-mode': {
      fn: c =>
        writeVoiceMode(
          c,
          config.settings.misc?.enableVoiceConciseOutput ?? true
        ),
      condition: !!config.settings.misc?.enableVoiceMode,
    },
    'channels-mode': {
      fn: c => writeChannelsMode(c),
      condition: !!config.settings.misc?.enableChannelsMode,
    },
    'attached-background-interactive': {
      fn: c => writeAttachedBackgroundInteractive(c),
      condition: !!config.settings.misc?.attachedBackgroundInteractive,
    },
    'enable-propose-goal': {
      fn: c => writeProposeGoal(c),
      condition: !!config.settings.misc?.enableProposeGoal,
    },
    'suppress-deferred-tools': {
      fn: c => writeSuppressDeferredTools(c),
      condition: !!config.settings.misc?.suppressDeferredTools,
    },
    'claudemd-context-once-per-conversation': {
      fn: c => writeClaudemdContextOncePerConversation(c),
      condition:
        config.settings.misc?.claudemdContextOncePerConversation ?? false,
    },
  };

  // ==========================================================================
  // Apply all patches
  // ==========================================================================
  const patchResults = adopt(
    applyPatchImplementations(content, patchImplementations, patchFilter)
  );
  allResults.push(...patchResults);

  const failedBinaryPatches = patchResults.filter(r => r.failed);
  if (ccInstInfo.nativeInstallationPath && failedBinaryPatches.length > 0) {
    const error = new Error(
      `Refusing to repack the native binary: ${failedBinaryPatches.length} ` +
        `binary patch(es) failed (${failedBinaryPatches
          .map(r => r.id)
          .join(', ')}) on Claude Code ${ccInstInfo.version}. The binary was ` +
        'left unchanged — your Claude Code still works. Each failure’s cause ' +
        'is in the "patch: … failed to …" line(s) above; this usually means ' +
        `Anthropic changed the code shape in CC ${ccInstInfo.version}, so a ` +
        'patch’s pattern no longer matches. Update tweakcc-fixed, or disable ' +
        'the failing optional patch(es) in ~/.tweakcc/config.json, then ' +
        're-run --apply.'
    );
    error.stack = error.message;
    throw error;
  }

  // ==========================================================================
  // Write the modified content back
  // ==========================================================================
  if (ccInstInfo.nativeInstallationPath) {
    // For native installations: repack the modified claude.js back into the binary
    debug(
      `Repacking modified claude.js into native installation: ${ccInstInfo.nativeInstallationPath}`
    );

    const modifiedBuffer = Buffer.from(content, 'utf8');
    content = '';

    // Save patched JS for debugging
    const patchedPath = path.join(CONFIG_DIR, 'native-claudejs-patched.js');
    fsSync.writeFileSync(patchedPath, modifiedBuffer);
    debug(`Saved patched JS from native to: ${patchedPath}`);

    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tweakcc-native-'));
    const tempBinaryPath = path.join(
      tempDir,
      path.basename(ccInstInfo.nativeInstallationPath)
    );

    try {
      await fs.copyFile(ccInstInfo.nativeInstallationPath, tempBinaryPath);
      await fs.chmod(
        tempBinaryPath,
        fsSync.statSync(ccInstInfo.nativeInstallationPath).mode
      );
      await repackNativeInstallation(
        tempBinaryPath,
        modifiedBuffer,
        tempBinaryPath,
        clearBytecode
      );
      assertNativeBinaryStarts(tempBinaryPath);
      // Land the repacked binary via an atomic same-directory rename so the live
      // path gets a NEW inode. An in-place copyFile reuses the target's inode,
      // which leaves macOS's cached code-signature for that vnode stale -> the
      // next `claude` exec dies with a silent SIGKILL (Code Signature Invalid).
      // A rename is also the safe way to swap a binary that may be executing.
      const finalPath = ccInstInfo.nativeInstallationPath;
      const stagedPath = path.join(
        path.dirname(finalPath),
        `.${path.basename(finalPath)}.tweakcc-${process.pid}`
      );
      try {
        await fs.copyFile(tempBinaryPath, stagedPath);
        await fs.chmod(stagedPath, fsSync.statSync(finalPath).mode);
        await fs.rename(stagedPath, finalPath);
      } catch (e) {
        await fs.rm(stagedPath, { force: true });
        throw e;
      }
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  } else {
    // For NPM installations: replace the cli.js file
    if (!ccInstInfo.cliPath) {
      throw new Error('cliPath is required for NPM installations');
    }

    // Unlike native (which refuses to repack on any failure above), the npm
    // path writes a partially-patched cli.js. Recap which patches were skipped
    // so the agent/user isn't left guessing why a feature didn't take.
    if (failedBinaryPatches.length > 0) {
      console.warn(
        `tweakcc: ${failedBinaryPatches.length} patch(es) did not apply on ` +
          `Claude Code ${ccInstInfo.version}: ${failedBinaryPatches
            .map(r => r.id)
            .join(', ')}. Those feature(s) are skipped; everything else was ` +
          'applied. Each cause is in the "patch: … failed to …" line(s) ' +
          'above — usually a CC version whose code shape a patch does not ' +
          'match yet. Update tweakcc-fixed, or disable the failing optional ' +
          'patch(es) in ~/.tweakcc/config.json.'
      );
    }

    await replaceFileBreakingHardLinks(ccInstInfo.cliPath, content, 'patch');
  }

  const updatedConfig = await updateConfigFile(cfg => {
    cfg.changesApplied = true;
  });

  return {
    config: updatedConfig,
    results: allResults,
  };
};
