// Structural regression gate: run EVERY registered patch's write function
// against a real pristine cli.js, ignoring its config toggle, and require that
// it either applies (and emits parseable JS) or legitimately no-ops.
//
// This exists because two whole bug classes were invisible to the per-patch
// unit tests: (a) a default-off patch (context-limit) returned null for a full
// CC version and nothing exercised it; (b) a patch (swapRipgrepForFff) spliced
// a SyntaxError because its fixtures were synthetic/pre-flattened rather than
// the real bundle. Both stayed green under `pnpm test`.
//
// Gated behind TWEAKCC_PRISTINE_PATCHES=1 (see `pnpm test:pristine`) because it
// needs a ~21 MB pristine cli.js on disk and spawns Bun to parse each output.
//
// The result belongs to the CC version of that bundle. A patch can no-op on one
// release and apply on the next (unlock-responsive-mode finds nothing in 2.1.278
// and applies from 2.1.280), so run it against the current release before
// adding an entry to EXPECTED_NOOP, or the entry hides a dead anchor there.

import { describe, it, expect, beforeAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';

import { getAllPatchDefinitions, PatchId } from './index';
import { REMINDER_REGISTRY } from './systemReminderOverrides';
import { substitutePlaceholders } from '../systemReminderSync';
import { DEFAULT_SETTINGS } from '../defaultSettings';

import { writeVerboseProperty } from './verboseProperty';
import { writeReadDefaultLines } from './readDefaultLines';
import { writeContextLimit } from './contextLimit';
import { writeModelContextTokens } from './modelContextTokens';
import { writeOpusplan1m } from './opusplan1m';
import { writeThinkingBlockStyling } from './thinkingBlockStyling';
import { writeFixLspSupport } from './fixLspSupport';
import { writeNoGlobalCacheScope } from './globalCacheScope';
import { writeFffInstructionHygiene } from './fffInstructions';
import { writeEmptyEnvironment } from './emptyEnvironment';
import { writeCompactionTranscriptAnchor } from './compactionTranscriptAnchor';
import { writeFixSummarizeFromHere } from './fixSummarizeFromHere';
import { writeFixRewindSummaryHeader } from './fixRewindSummaryHeader';
import { writeStatuslineUpdateThrottle } from './statuslineUpdateThrottle';
import { writeClearScreen } from './clearScreen';
import { writeInputChevronColor } from './inputChevronColor';
import { writeSessionColor } from './sessionColor';
import { writePatchesAppliedIndication } from './patchesAppliedIndication';
import { writeModelCustomizations } from './modelSelector';
import { writeShowMoreItemsInSelectMenus } from './showMoreItemsInSelectMenus';
import { writeTableFormat } from './tableFormat';
import { writeThemes } from './themes';
import { writeThinkingVerbs } from './thinkingVerbs';
import { writeThinkerFormat } from './thinkerFormat';
import { writeThinkerSymbolChars } from './thinkerSymbolChars';
import { writeThinkerSymbolSpeed } from './thinkerSymbolSpeed';
import { writeThinkerSymbolWidthLocation } from './thinkerSymbolWidth';
import { writeThinkerSymbolMirrorOption } from './thinkerMirrorOption';
import { writeInputBoxBorder } from './inputBorderBox';
import { writeSubagentModels } from './subagentModels';
import { writeThinkingVisibility } from './thinkingVisibility';
import { writeHideStartupBanner } from './hideStartupBanner';
import { writeHideCtrlGToEdit } from './hideCtrlGToEdit';
import { writePlanExitCommand } from './planExitCommand';
import { writeKeybindingCustomization } from './keybindingCustomization';
import { writeInputCursorColor } from './inputCursorColor';
import { writeTmuxGraphicsPassthrough } from './tmuxGraphicsPassthrough';
import { writeDisableCtrlZSuspend } from './disableCtrlZSuspend';
import { writeSkipSkillShellValidation } from './skipSkillShellValidation';
import { writeShimmerStyle } from './shimmerStyle';
import { writeWebFetchUserAgent } from './webFetchUserAgent';
import { writeHideStartupClawd } from './hideStartupClawd';
import { writeIncreaseFileReadLimit } from './increaseFileReadLimit';
import { writeSuppressLineNumbers } from './suppressLineNumbers';
import { writeSuppressRateLimitOptions } from './suppressRateLimitOptions';
import { writeSuppressRateLimitWarning } from './suppressRateLimitWarning';
import { writeTokenCountRounding } from './tokenCountRounding';
import { writeRememberSkill } from './rememberSkill';
import { writeAgentsMd } from './agentsMd';
import { writeAutoAcceptPlanMode } from './autoAcceptPlanMode';
import { writeAllowBypassPermsInSudo } from './allowBypassPermsInSudo';
import { writeSuppressNativeInstallerWarning } from './suppressNativeInstallerWarning';
import { writeModelAtEffort } from './modelAtEffort';
import { writeScrollEscapeSequenceFilter } from './scrollEscapeSequenceFilter';
import { writeMaxEffortDefault } from './maxEffortDefault';
import { writeCompactionHighEffort } from './compactionHighEffort';
import { writeAutonomousOperationAllModels } from './autonomousOperationAllModels';
import { writeRefusalFallbackModel } from './refusalFallbackModel';
import { writeOutputStyleTurnReminder } from './outputStyleTurnReminder';
import { writeAutoModeClassifierModel } from './autoModeClassifierModel';
import { writeComplexityRouter } from './complexityRouter';
import { writeComplexityRouterModels } from './complexityRouterModels';
import { writeFablePlan } from './fablePlan';
import { writeAllowCustomAgentModels } from './allowCustomAgentModels';
import { writeWorktreeMode } from './worktreeMode';
import { writeResponsiveMode } from './responsiveMode';
import { writeSessionMemory } from './sessionMemory';
import { writeSwapRipgrepForFff } from './swapRipgrepForFff';
import { writeFffBashReads } from './fffBashReads';
import { writeEverythingGlob } from './everythingGlob';
import { writeDreamMode } from './dreamMode';
import { writeLeanMemoryTypes } from './leanMemoryTypes';
import { writeToolsets } from './toolsets';
import { writeMcpNonBlocking, writeMcpBatchSize } from './mcpStartup';
import { writeUserMessageDisplay } from './userMessageDisplay';
import { writeInputPatternHighlighters } from './inputPatternHighlighters';
import { writeConversationTitle } from './conversationTitle';
import { writeVoiceMode } from './voiceMode';
import { writeChannelsMode } from './channelsMode';
import { writeAttachedBackgroundInteractive } from './attachedBackgroundInteractive';
import { writeProposeGoal } from './proposeGoal';
import { writeDisableAgentSummaries } from './disableAgentSummaries';
import {
  writeSuppressDeferredTools,
  writeStripEmptySystemReminders,
  writeClaudemdContextOncePerConversation,
} from './systemReminders';
import {
  findPristineCliJs,
  NOT_ENABLED,
  NO_PRISTINE_CLI_JS,
} from './pristineCliJs';

const ENABLED = process.env.TWEAKCC_PRISTINE_PATCHES === '1';

// ---------------------------------------------------------------------------
// Parse oracle
// ---------------------------------------------------------------------------
//
// `new Function(src)` is NOT a usable oracle: it throws on the pristine bundle
// itself. Bun's transpiler is the same parser that actually loads cli.js at
// runtime, so it is the authoritative answer to "would CC boot?", and it chews
// through 21 MB in ~350 ms. The suite runs under node, so shell out to bun.

const findBun = (): string | null => {
  const candidates = [
    process.env.TWEAKCC_BUN_PATH,
    path.join(os.homedir(), '.bun', 'bin', 'bun'),
  ].filter((c): c is string => !!c);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  try {
    const resolved = execFileSync('command', ['-v', 'bun'], {
      encoding: 'utf8',
      shell: '/bin/sh',
    }).trim();
    return resolved || null;
  } catch {
    return null;
  }
};

// CC 2.1.246 code-split the bundle, so what the patch layer now sees is a
// VIRTUAL bundle: every JS module concatenated behind a
// `/*@@TWEAKCC_MODULE:index:name@@*/` sentinel. That concatenation is NOT a
// valid single program — 1,412 ESM modules redeclare each other's top-level
// names — so transpiling it whole is not just wrong, it wedges: the first run
// against 2.1.246 sat for 32 minutes at 0% CPU. Parse each module on its own,
// which is also what actually ships, since Bun loads them individually.
const MODULE_MARK = '/*@@TWEAKCC_MODULE:';
const MODULE_END = '@@*/';

interface ModuleSpan {
  name: string;
  bodyStart: number;
  bodyEnd: number;
}

const splitModuleSpans = (src: string): ModuleSpan[] => {
  const mods: ModuleSpan[] = [];
  let i = src.indexOf(MODULE_MARK);
  while (i !== -1) {
    const close = src.indexOf(MODULE_END, i);
    const name = src.slice(i + MODULE_MARK.length, close);
    const bodyStart = close + MODULE_END.length;
    const next = src.indexOf(MODULE_MARK, close);
    mods.push({
      name,
      bodyStart,
      bodyEnd: next === -1 ? src.length : next,
    });
    i = next;
  }
  return mods;
};

const collectChangedBodies = (
  original: string,
  origSpans: ModuleSpan[],
  source: string
): string => {
  const srcSpans = splitModuleSpans(source);
  const origByName = new Map(origSpans.map(s => [s.name, s]));
  const chunks: string[] = [];
  for (const span of srcSpans) {
    const orig = origByName.get(span.name);
    // Compare CONTENT, not length. A same-length substitution — which is a
    // perfectly ordinary patch shape — is invisible to a length test, so the
    // oracle would silently skip the one module the patch actually touched
    // and report a pass having parsed nothing.
    const body = source.slice(span.bodyStart, span.bodyEnd);
    const origBody = orig ? original.slice(orig.bodyStart, orig.bodyEnd) : null;
    if (origBody !== body) {
      chunks.push(`${MODULE_MARK}${span.name}${MODULE_END}\n` + body);
    }
  }
  return chunks.join('');
};

const ORACLE_SCRIPT = `
const fs = require('fs');
const src = fs.readFileSync(process.argv[2], 'utf8');
const t = new Bun.Transpiler({ loader: 'js' });
const MARK = '/*@@TWEAKCC_MODULE:';
const END = '@@*' + '/';
if (src.indexOf(MARK) === -1) {
  t.transformSync(src);
} else {
  const bounds = [];
  let i = src.indexOf(MARK);
  while (i !== -1) {
    const close = src.indexOf(END, i);
    bounds.push({
      start: i,
      bodyStart: close + END.length,
      name: src.slice(i + MARK.length, close),
    });
    i = src.indexOf(MARK, close);
  }
  for (let k = 0; k < bounds.length; k++) {
    const from = bounds[k].bodyStart;
    const to = k + 1 < bounds.length ? bounds[k + 1].start : src.length;
    try {
      t.transformSync(src.slice(from, to));
    } catch (err) {
      throw new Error('module ' + bounds[k].name + ': ' + err.message);
    }
  }
}
`;

interface ParseOracle {
  /** Returns null when the source parses, or the parse error text. */
  check(source: string, label: string): string | null;
}

const makeOracle = (
  bun: string,
  scratch: string,
  original: string
): ParseOracle => {
  const scriptPath = path.join(scratch, 'parse-oracle.js');
  fs.writeFileSync(scriptPath, ORACLE_SCRIPT, 'utf8');
  const origSpans = splitModuleSpans(original);
  return {
    check(source, label) {
      const srcPath = path.join(scratch, `${label}.js`);
      let toWrite = source;
      if (source !== original && source.includes(MODULE_MARK)) {
        toWrite = collectChangedBodies(original, origSpans, source);
        if (toWrite.length === 0) {
          toWrite = source;
        }
      }
      fs.writeFileSync(srcPath, toWrite, 'utf8');
      try {
        execFileSync(bun, [scriptPath, srcPath], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          maxBuffer: 8 * 1024 * 1024,
        });
        return null;
      } catch (error) {
        const e = error as { stderr?: string; message?: string };
        return (e.stderr || e.message || 'unknown parse failure')
          .split('\n')
          .slice(0, 12)
          .join('\n');
      } finally {
        fs.rmSync(srcPath, { force: true });
      }
    },
  };
};

// ---------------------------------------------------------------------------
// Fixtures — realistic, non-default config so every patch has real work to do
// ---------------------------------------------------------------------------

const FFF_WRAPPER_PATH = path.join(os.homedir(), '.tweakcc', 'fff', 'rg-fff');
const TEST_TOOLSETS = [
  { name: 'minimal', allowedTools: ['Read', 'Bash', 'Grep'] },
  { name: 'everything', allowedTools: '*' as const },
];
const TEST_HIGHLIGHTERS = [
  {
    name: 'At-mentions',
    regex: '@[\\w./-]+',
    regexFlags: 'g',
    format: '{MATCH}',
    styling: ['bold'],
    foregroundColor: 'rgb(177,185,249)',
    backgroundColor: null,
    enabled: true,
  },
];

/**
 * Every patch id → an invocation with realistic arguments. Typed as a total
 * Record<PatchId, …>, so adding a patch to PATCH_DEFINITIONS without wiring it
 * here is a `tsc --noEmit` failure — the coverage is enforced, not aspirational.
 */
const INVOCATIONS: Record<PatchId, (src: string) => string | null> = {
  'output-style-turn-reminder': c => writeOutputStyleTurnReminder(c),
  'verbose-property': c => writeVerboseProperty(c),
  'read-default-lines': c => writeReadDefaultLines(c),
  opusplan1m: c => writeOpusplan1m(c),
  'thinking-block-styling': c => writeThinkingBlockStyling(c),
  'fix-lsp-support': c => writeFixLspSupport(c),
  'fff-instruction-hygiene': c => writeFffInstructionHygiene(c),
  'empty-environment': c => writeEmptyEnvironment(c),
  'compaction-transcript-anchor': c => {
    const overridden = c.replace(
      'If you need specific details from before compaction (like exact code snippets, error messages, or content you generated), read the full transcript at: `',
      'Overridden transcript note.\nThe transcript is at: `'
    );
    const out = writeCompactionTranscriptAnchor(overridden);
    return out === overridden ? c : out;
  },
  // The patch acts only once an identity line differs from stock, so one is
  // replaced here to exercise both of its anchors against the real bundle.
  'no-global-cache-scope': c =>
    writeNoGlobalCacheScope(
      c.replace(
        `"You are a Claude agent, built on Anthropic's Claude Agent SDK."`,
        '"You are an overridden identity."'
      ),
      c
    ),
  'fix-summarize-from-here': c => writeFixSummarizeFromHere(c),
  'fix-rewind-summary-header': c => writeFixRewindSummaryHeader(c),
  'statusline-update-throttle': c =>
    writeStatuslineUpdateThrottle(c, 300, false),
  'clear-screen': c => writeClearScreen(c),
  'plan-exit-command': c => writePlanExitCommand(c),
  'keybinding-customization': c => writeKeybindingCustomization(c),
  'input-cursor-color': c => writeInputCursorColor(c, 'rgb(255,0,135)'),
  'tmux-graphics-passthrough': c => writeTmuxGraphicsPassthrough(c),
  'disable-ctrl-z': c => writeDisableCtrlZSuspend(c),
  'skip-skill-shell-validation': c => writeSkipSkillShellValidation(c),
  'shimmer-style': c =>
    writeShimmerStyle(c, { enabled: false, stepMs: 100, width: 5 }),
  'webfetch-user-agent': c => writeWebFetchUserAgent(c, 'tweakcc-test/1.0'),
  'input-chevron-color': c => writeInputChevronColor(c, 'green'),
  'session-color': c => writeSessionColor(c),
  'strip-empty-system-reminders': c => writeStripEmptySystemReminders(c),
  'model-customizations': c => writeModelCustomizations(c),
  'show-more-items-in-select-menus': c =>
    writeShowMoreItemsInSelectMenus(c, 25),
  'context-limit': c => writeContextLimit(c),
  'model-context-tokens': c => writeModelContextTokens(c),
  'patches-applied-indication': c =>
    writePatchesAppliedIndication(
      c,
      '0.0.0-test',
      ['test: applied'],
      true,
      true
    ),
  'table-format': c => writeTableFormat(c, 'clean'),
  themes: c => writeThemes(c, DEFAULT_SETTINGS.themes),
  'thinking-verbs': c =>
    writeThinkingVerbs(c, ['Ruminating', 'Percolating', 'Noodling']),
  'thinker-format': c => writeThinkerFormat(c, '[{}] '),
  'thinker-symbol-chars': c =>
    writeThinkerSymbolChars(c, DEFAULT_SETTINGS.thinkingStyle.phases),
  'thinker-symbol-speed': c => writeThinkerSymbolSpeed(c, 60),
  'thinker-symbol-width': c =>
    writeThinkerSymbolWidthLocation(
      c,
      // Native spinner cell is width:2. Passing 2 is a same-length no-op that
      // the sweep would score as "applied, 0 bytes" even if the rewrite is a
      // no-op of the native default — use a value that must mutate.
      Math.max(
        4,
        Math.max(...DEFAULT_SETTINGS.thinkingStyle.phases.map(p => p.length)) +
          1
      )
    ),
  'thinker-symbol-mirror': c => writeThinkerSymbolMirrorOption(c, false),
  'input-box-border': c => writeInputBoxBorder(c, true),
  'subagent-models': c =>
    writeSubagentModels(c, {
      plan: 'claude-opus-4-5-20251101',
      explore: 'claude-haiku-4-5-20251001',
      generalPurpose: 'claude-sonnet-4-5-20250929',
    }),
  'thinking-visibility': c => writeThinkingVisibility(c),
  'hide-startup-banner': c => writeHideStartupBanner(c),
  'hide-ctrl-g-to-edit': c => writeHideCtrlGToEdit(c),
  'hide-startup-clawd': c => writeHideStartupClawd(c),
  'disable-agent-summaries': c => writeDisableAgentSummaries(c),
  'increase-file-read-limit': c => writeIncreaseFileReadLimit(c),
  'suppress-line-numbers': c => writeSuppressLineNumbers(c),
  'suppress-rate-limit-options': c => writeSuppressRateLimitOptions(c),
  'suppress-rate-limit-warning': c => writeSuppressRateLimitWarning(c),
  'token-count-rounding': c => writeTokenCountRounding(c, 100),
  'remember-skill': c => writeRememberSkill(c),
  'agents-md': c => writeAgentsMd(c, DEFAULT_SETTINGS.claudeMdAltNames ?? []),
  'auto-accept-plan-mode': c => writeAutoAcceptPlanMode(c),
  'allow-sudo-bypass-permissions': c => writeAllowBypassPermsInSudo(c),
  'suppress-native-installer-warning': c =>
    writeSuppressNativeInstallerWarning(c),
  'model-at-effort': c => writeModelAtEffort(c),
  'filter-scroll-escape-sequences': c => writeScrollEscapeSequenceFilter(c),
  'max-effort-default': c => writeMaxEffortDefault(c),
  'compaction-high-effort': c => writeCompactionHighEffort(c),
  'autonomous-operation-all-models': c => writeAutonomousOperationAllModels(c),
  'refusal-fallback-model': c =>
    writeRefusalFallbackModel(c, {
      bio: ['claude-opus-5', 'claude-opus-4-8'],
      cyber: ['claude-opus-5', 'claude-opus-4-8'],
    }),
  'auto-mode-classifier-model': c => writeAutoModeClassifierModel(c, 'sonnet'),
  'complexity-router': c =>
    writeComplexityRouter(c, {
      ...DEFAULT_SETTINGS.complexityRouter,
      enabled: true,
    }),
  'complexity-router-models': writeComplexityRouterModels,
  'fable-plan': c =>
    writeFablePlan(c, { ...DEFAULT_SETTINGS.fablePlan, enabled: true }),
  'unlock-responsive-mode': c => writeResponsiveMode(c),
  'allow-custom-agent-models': c => writeAllowCustomAgentModels(c),
  'worktree-mode': c => writeWorktreeMode(c),
  'session-memory': c => writeSessionMemory(c),
  'swap-ripgrep-for-fff': c => writeSwapRipgrepForFff(c, FFF_WRAPPER_PATH),
  'everything-glob': c => writeEverythingGlob(c, 'C:\\tools\\es.exe'),
  'fff-bash-reads': c => {
    const search = writeSwapRipgrepForFff(c, FFF_WRAPPER_PATH);
    return search === null
      ? null
      : writeFffBashReads(
          search,
          path.join(path.dirname(FFF_WRAPPER_PATH), 'viewers'),
          FFF_WRAPPER_PATH
        );
  },
  'dream-mode': c => writeDreamMode(c),
  'lean-memory-types': c => writeLeanMemoryTypes(c),
  // All three bindings, each distinct: the selection expression emits a branch
  // per permission mode, and passing only some leaves the others referencing the
  // default, so an unparseable plan or accept-edits branch would slip the sweep.
  toolsets: c =>
    writeToolsets(c, TEST_TOOLSETS, 'minimal', 'everything', 'minimal'),
  'mcp-non-blocking': c => writeMcpNonBlocking(c),
  // Native default is 3; passing 3 is a same-token no-op the sweep would
  // score as applied/unchanged. Use a value that must rewrite the digit.
  'mcp-batch-size': c => writeMcpBatchSize(c, 5),
  'user-message-display': c =>
    writeUserMessageDisplay(c, {
      format: ' > {} ',
      styling: [],
      foregroundColor: 'default',
      backgroundColor: 'rgb(28,32,48)',
      borderStyle: 'topBottomBold',
      borderColor: 'rgb(255,32,134)',
      paddingX: 1,
      paddingY: 0,
      fitBoxToContent: false,
    }),
  'input-pattern-highlighters': c =>
    writeInputPatternHighlighters(c, TEST_HIGHLIGHTERS),
  'conversation-title': c => writeConversationTitle(c),
  'voice-mode': c => writeVoiceMode(c, true),
  'channels-mode': c => writeChannelsMode(c),
  'attached-background-interactive': c => writeAttachedBackgroundInteractive(c),
  'enable-propose-goal': c => writeProposeGoal(c),
  'suppress-deferred-tools': c => writeSuppressDeferredTools(c),
  'claudemd-context-once-per-conversation': c =>
    writeClaudemdContextOncePerConversation(c),
};

/**
 * Patches that legitimately return null on a current CC build, with the reason.
 * These are version-gated in `applyCustomization` (their `condition` is false
 * for any modern CC), so the anchor they hunt for genuinely no longer exists —
 * a null here is correct behavior, not drift. Kept as explicit expectations
 * rather than a silent allow-list: if one of these starts matching again, the
 * test flags it so the gate can be revisited.
 */
const EXPECTED_NULL: Partial<Record<PatchId, string>> = {
  'thinking-block-styling':
    'gated to CC < 2.1.26 (CC restyled thinking blocks natively)',
  'thinker-symbol-speed': 'gated to CC < 2.1.27 (spinner interval moved)',
};

/**
 * Patches that legitimately return the file unchanged on a current CC build.
 * A no-op is only acceptable for an id listed here — an undeclared no-op is
 * the silent-dead-anchor class (userMessageDisplay used to return oldFile on
 * match failure, and the sweep scored it "applied, 0 bytes").
 */
const EXPECTED_NOOP: Partial<Record<PatchId, string>> = {
  opusplan1m: 'CC >= 2.1.87 ships "opusplan[1m]" natively',
  'fix-lsp-support':
    'CC ships textDocument/didOpen natively; unimplemented throws are gone',
  'worktree-mode':
    'CC ships EnterWorktree natively; tengu_worktree_mode gate is gone',
  'allow-custom-agent-models':
    'CC >= 2.1.83 accepts any agent model string (no enum/includes gate)',
  'conversation-title':
    'CC ships /rename natively (name:"rename",aliases:["name"])',
  'lean-memory-types':
    'CC >= 2.1.319 removed the tengu_ochre_finch compact memory-types list ' +
    'and its skill; only the verbose <types> prompt remains',
};

// Patches that apply but log an error on the pristine bundle, which the
// harness reports as "partially applied". Each needs a reason and a backlog fix.
const EXPECTED_PARTIAL: Partial<Record<PatchId, string>> = {};

type Outcome = 'applied' | 'no-op' | 'null';

interface PatchOutcome {
  id: PatchId;
  outcome: Outcome;
  bytesDelta: number;
  parseError: string | null;
  partialError: string | null;
}

// ---------------------------------------------------------------------------

const pristine = ENABLED ? findPristineCliJs() : null;
const bun = ENABLED ? findBun() : null;

const skipReason = !ENABLED
  ? NOT_ENABLED
  : !pristine
    ? NO_PRISTINE_CLI_JS
    : !bun
      ? 'bun not found (needed as the JS parse oracle) — install bun, or set ' +
        'TWEAKCC_BUN_PATH to its binary'
      : null;

describe.runIf(ENABLED && skipReason !== null)(
  'pristine gate prerequisites',
  () => {
    it('has everything the gate needs', () => {
      expect.fail(skipReason ?? '');
    });
  }
);

describe.skipIf(skipReason !== null)('every patch vs. pristine cli.js', () => {
  const outcomes = new Map<PatchId, PatchOutcome>();
  let scratch = '';
  let oracle: ParseOracle;

  beforeAll(async () => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tweakcc-pristine-'));
    oracle = makeOracle(bun!, scratch, pristine!.source);

    const source = pristine!.source;
    for (const def of getAllPatchDefinitions()) {
      const id = def.id;
      let result: string | null;
      // Mirror applyCustomizations: an error logged by a patch that still
      // returns a file is reported as "partially applied" and fails check.
      const errors: string[] = [];
      const consoleError = console.error;
      console.error = (...args: unknown[]) => {
        errors.push(args.map(String).join(' '));
        if (!EXPECTED_NULL[id]) consoleError(...args);
      };
      try {
        result = INVOCATIONS[id](source);
      } catch (error) {
        result = null;
        outcomes.set(id, {
          id,
          outcome: 'null',
          bytesDelta: 0,
          parseError: `threw: ${(error as Error).message}`,
          partialError: null,
        });
        continue;
      } finally {
        console.error = consoleError;
      }
      const outcome: Outcome =
        result === null ? 'null' : result === source ? 'no-op' : 'applied';
      outcomes.set(id, {
        id,
        outcome,
        bytesDelta: result === null ? 0 : result.length - source.length,
        parseError:
          outcome === 'applied' ? oracle.check(result!, `patched-${id}`) : null,
        partialError: result !== null && errors.length > 0 ? errors[0] : null,
      });
      await new Promise<void>(resolve => setImmediate(resolve));
    }

    const pad = (s: string, n: number) => s.padEnd(n);
    const rows = [...outcomes.values()]
      .map(
        o =>
          `  ${pad(o.id, 42)} ${pad(o.outcome, 8)} ${
            o.outcome === 'applied'
              ? `${o.bytesDelta >= 0 ? '+' : ''}${o.bytesDelta} bytes` +
                (o.parseError ? '  PARSE FAILED' : '')
              : o.outcome === 'null'
                ? EXPECTED_NULL[o.id]
                  ? '(expected: ' + EXPECTED_NULL[o.id] + ')'
                  : 'FAILED TO FIND'
                : o.outcome === 'no-op'
                  ? EXPECTED_NOOP[o.id]
                    ? '(expected: ' + EXPECTED_NOOP[o.id] + ')'
                    : 'UNDECLARED NO-OP'
                  : ''
          }`
      )
      .join('\n');
    console.log(
      `\npristine: ${pristine!.path}\noracle:   ${bun!} (Bun.Transpiler)\n${rows}\n`
    );
  }, 1200000);

  it('the parse oracle rejects broken JS', () => {
    expect(
      oracle.check('var a = `unterminated', 'oracle-negative')
    ).not.toBeNull();
  });

  it('the pristine bundle itself parses (oracle control)', () => {
    expect(oracle.check(pristine!.source, 'oracle-control')).toBeNull();
  });

  it('every registered patch has an invocation', () => {
    const registered = getAllPatchDefinitions().map(d => d.id);
    expect([...registered].sort()).toEqual(
      (Object.keys(INVOCATIONS) as PatchId[]).sort()
    );
  });

  it.each(getAllPatchDefinitions().map(d => d.id))(
    '%s finds its anchor and emits parseable JS',
    id => {
      const outcome = outcomes.get(id)!;
      const expectedNull = EXPECTED_NULL[id];
      const expectedNoop = EXPECTED_NOOP[id];

      if (expectedNull) {
        expect(
          outcome.outcome,
          `${id} is recorded in EXPECTED_NULL (${expectedNull}) but now ` +
            'matches again — drop the entry and re-check its version gate'
        ).toBe('null');
        return;
      }

      if (expectedNoop) {
        expect(
          outcome.outcome,
          `${id} is recorded in EXPECTED_NOOP (${expectedNoop}) but now ` +
            'applies or returns null — drop the entry if the feature is ' +
            'gated again, or fix the patch if it should apply'
        ).toBe('no-op');
        return;
      }

      expect(
        outcome.outcome,
        `${id} returned null against the pristine bundle: its regex anchor no ` +
          'longer matches this Claude Code build. Either add a match method ' +
          'for the new shape, or make it a documented no-op if the feature ' +
          'was promoted (see CLAUDE.md, "failed to find")'
      ).not.toBe('null');

      expect(
        outcome.outcome,
        `${id} returned the file unchanged against the pristine bundle, but ` +
          'is not in EXPECTED_NOOP. That is a silent dead-anchor: either ' +
          're-anchor it, or declare the no-op with a reason.'
      ).not.toBe('no-op');

      if (EXPECTED_PARTIAL[id]) {
        expect(
          outcome.partialError,
          `${id} is recorded in EXPECTED_PARTIAL (${EXPECTED_PARTIAL[id]}) ` +
            'but now applies cleanly — drop the entry'
        ).not.toBeNull();
      } else
        expect(
          outcome.partialError,
          `${id} applied only partially against the pristine bundle (the ` +
            'harness reports "partially applied" and the health check fails): ' +
            `${outcome.partialError}`
        ).toBeNull();

      expect(
        outcome.parseError,
        `${id} spliced JS that Bun cannot parse — this would brick Claude ` +
          `Code on --apply:\n${outcome.parseError}`
      ).toBeNull();
    },
    600000
  );

  it('user-message-display also applies the round+bold sweep fixture', () => {
    const result = writeUserMessageDisplay(pristine!.source, {
      ...DEFAULT_SETTINGS.userMessageDisplay,
      borderStyle: 'round',
      styling: ['bold'],
    });
    expect(result).not.toBeNull();
    expect(result).not.toBe(pristine!.source);
    expect(
      oracle.check(result!, 'patched-user-message-display-sweep')
    ).toBeNull();
  });

  it('agents-md rewrites both memory-walk sites', () => {
    const source = pristine!.source;
    const result = writeAgentsMd(
      source,
      DEFAULT_SETTINGS.claudeMdAltNames ?? []
    );
    expect(result).not.toBeNull();
    const walkReroutes = /if\(found\.length\)return found/g;
    expect(
      (result!.match(walkReroutes) ?? []).length -
        (source.match(walkReroutes) ?? []).length
    ).toBe(2);
  });
});

// The 35-entry system-reminder registry is a SECOND patch surface that
// `getAllPatchDefinitions()` does not enumerate, so the sweep above never
// touched it. CC 2.1.234 routed every reminder filename through a new escaper
// and reworded two bodies, breaking six of these at once — and the first report
// came from a user (skrabe/lobotomized-claude-code#25), because `--apply` only
// runs a reminder whose `.md` exists locally and nothing else exercised them.
// An unedited body (the entry's own defaultBody) leaves pristine untouched, so
// it no longer reaches the anchor. Each entry is therefore driven three ways:
// its stock body (must be a no-op), an edited body (the stock body plus a
// probe line, which must change the file, carry the probe into it and splice
// parseable JS), and
// suppressed (the empty-body path, also parse-checked).
describe.skipIf(skipReason !== null)(
  'every system-reminder injection vs. pristine cli.js',
  () => {
    const PROBE_TEXT = 'Probe line from the pristine gate.';
    const PROBE = `\n${PROBE_TEXT}`;
    // Reminders whose feature this build does not ship: an edited body has
    // nothing to splice, so returning the file unchanged is correct.
    const EXPECTED_REMINDER_NOOP: Record<string, string> = {
      'thinking-reminder': 'no thinking_reminder handler in this build',
      'verify-plan-reminder': 'CC >= 2.1.187 removed the verify-plan case body',
    };
    type Status = 'NULL' | 'no-op' | 'applied';
    const results = new Map<
      string,
      {
        stock: Status;
        edited: Status;
        suppressed: Status;
        editedHasProbe: boolean;
        editedParse: string | null;
        suppressedParse: string | null;
      }
    >();

    beforeAll(() => {
      const scratch = fs.mkdtempSync(
        path.join(os.tmpdir(), 'tweakcc-pristine-reminders-')
      );
      const oracle = makeOracle(bun!, scratch, pristine!.source);
      const source = pristine!.source;
      const run = (
        id: string,
        label: string,
        f: () => string | null
      ): string | null => {
        try {
          return f();
        } catch (error) {
          console.error(
            `reminder ${id} threw (${label}): ${(error as Error).message}`
          );
          return null;
        }
      };
      const parse = (r: string | null, label: string): string | null =>
        r === null || r === source ? null : oracle.check(r, label);
      for (const entry of REMINDER_REGISTRY) {
        const { result: body } = substitutePlaceholders(
          entry.defaultBody,
          entry.placeholders
        );
        const stock = run(entry.id, 'stock', () =>
          entry.apply(source, body, false)
        );
        const edited = run(entry.id, 'edited', () =>
          entry.apply(source, body + PROBE, false)
        );
        const suppressed = run(entry.id, 'suppressed', () =>
          entry.apply(source, body, true)
        );
        const status = (v: string | null): Status =>
          v === null ? 'NULL' : v === source ? 'no-op' : 'applied';
        results.set(entry.id, {
          stock: status(stock),
          edited: status(edited),
          suppressed: status(suppressed),
          editedHasProbe: edited !== null && edited.includes(PROBE_TEXT),
          editedParse: parse(edited, `reminder-${entry.id}-edited`),
          suppressedParse: parse(suppressed, `reminder-${entry.id}-suppressed`),
        });
      }
      const rows = REMINDER_REGISTRY.map(e => {
        const r = results.get(e.id)!;
        return (
          `  ${e.id.padEnd(40)} stock=${r.stock.padEnd(8)} ` +
          `edited=${r.edited.padEnd(8)} suppressed=${r.suppressed.padEnd(8)}` +
          (r.editedParse || r.suppressedParse ? ' PARSE-ERROR' : '')
        );
      }).join('\n');
      console.log(
        `reminder registry (${REMINDER_REGISTRY.length} entries) vs ${pristine!.path}:\n${rows}`
      );
    }, 1200000);

    it.each(REMINDER_REGISTRY.map(e => e.id))(
      '%s finds its anchor for an edited body and when suppressed, and splices parseable JS',
      id => {
        const r = results.get(id)!;
        expect(
          r.edited,
          `reminder ${id} returned null against the pristine bundle for an ` +
            'edited body: its anchor no longer matches this Claude Code ' +
            'build. Re-derive the registry entry from cli.js — and prefer ' +
            'anchoring on the registry KEY and code shape over the English ' +
            'prose, which Anthropic rewords freely.'
        ).not.toBe('NULL');
        expect(
          r.suppressed,
          `reminder ${id} returned null on the SUPPRESS path (empty body) ` +
            'while the edited path matched — the two take different branches ' +
            'and both must find the site.'
        ).not.toBe('NULL');
        expect(
          r.editedParse,
          `reminder ${id} spliced unparseable JS`
        ).toBeNull();
        if (!(id in EXPECTED_REMINDER_NOOP)) {
          // Non-null and parseable is not enough: a drifted anchor plus a
          // broad idempotency check returns the file unchanged and passes.
          expect(
            r.edited === 'applied',
            `reminder ${id} returned the file unchanged for an edited body ` +
              'but is not in EXPECTED_REMINDER_NOOP: a silent dead anchor.'
          ).toBe(true);
          if (!REMINDER_REGISTRY.find(e => e.id === id)!.bodyIsMarker)
            expect(
              r.editedHasProbe,
              `reminder ${id} spliced, but the edited body's probe line is ` +
                'not in the output'
            ).toBe(true);
        }
        expect(
          r.suppressedParse,
          `reminder ${id} spliced unparseable JS when suppressed`
        ).toBeNull();
      },
      600000
    );

    it.each(REMINDER_REGISTRY.filter(e => !e.bodyIsMarker).map(e => e.id))(
      '%s leaves pristine untouched for its stock body',
      id => {
        expect(results.get(id)!.stock).toBe('no-op');
      }
    );
  }
);
