import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  NATIVE_BINARY_BACKUP_FILE,
  SYSTEM_PROMPTS_DIR,
  updateConfigFile,
} from '../config';
import { DEFAULT_SETTINGS } from '../defaultSettings';
import { TWEAKCC_VERSION } from '../packageMeta';
import { readLayeredPromptFile, resolveOverlayDirs } from '../promptLayers';
import { replaceAppliedHashes } from '../systemPromptHashIndex';
import {
  FFF_BASH_GUIDANCE,
  FFF_OWNED_PROJECT_GUIDANCE,
  FFF_OWNED_TOOL_GUIDANCE_SUFFIXES,
} from '../patches/fffInstructionSuffixes';
import { fffViewerSetup } from '../patches/fffBashReads';
import {
  PATCH_DEFINITIONS,
  PatchGroup,
  type ApplyCustomizationResult,
  type PatchId,
  type PatchResult,
} from '../patches/index';
import { ensureRgFffWrapper } from '../ripgrepFff';
import { ensureFffViewerLinks } from '../fffBashSetup';
import type { ClaudeCodeInstallationInfo, TweakccConfig } from '../types';
import {
  debug,
  doesFileExist,
  replaceFileFromSourceBreakingHardLinks,
} from '../utils';
import {
  computeAotElfTargetAddress,
  readAotBunSectionFromBuffer,
  repackAotBinary,
} from './binaryPack';
import {
  buildAotSectionChunksFromGraph,
  isGraphPatchedByTweakcc,
  parseAotGraphFromSection,
} from './bunGraph';
import {
  buildAnthropicProxyRedirectPatch,
  buildSummarizeFromHerePatch,
} from './codePatches';
import {
  findSafeLiteralStringConstant,
  hasStringConstantContaining,
  hasStringConstantExact,
  patchAotCompactionTranscriptAnchor,
  patchAotMaxEffortDefault,
  patchAotSpinnerChars,
  patchAotSuppressLineNumbersPrompt,
  patchAotSuppressNativeInstallerWarning,
  patchAotTableFormat,
  patchAotThemes,
  patchAotThinkingVerbs,
  patchAotVersionIndication,
  type DataTablePatchResult,
} from './dataTable';
import {
  AOT_ARCHITECTURE,
  AOT_IMAGE_FLAG,
  AOT_IMAGE_FORM,
  AotImageView,
  rebuildAotImageChunks,
} from './image';
import {
  extractVersionFromAotImage,
  loadVerifiedAotBackupAsync,
  resolveAotTargetPlatform,
  type LoadedAotBinary,
} from './inspect';
import {
  generateAotPreloadSource,
  type AotPreloadRuntimeConfig,
  type GrowthBookFlagValue,
} from './preloadRuntime';
import { applyAotSystemPromptsAndReminders } from './prompts';

interface SpawnRunResult {
  stdout: string;
  stderr: string;
  status: number | null;
  signal: NodeJS.Signals | null;
  error?: Error;
}

const spawnBinaryWithTimeout = (
  binaryPath: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number
): Promise<SpawnRunResult> =>
  new Promise(resolve => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;

    const child = spawn(binaryPath, args, {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        void 0;
      }
    }, timeoutMs);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });

    const finish = (res: SpawnRunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };

    child.on('error', err => {
      finish({ stdout, stderr, status: null, signal: null, error: err });
    });
    child.on('close', (code, signal) => {
      finish({
        stdout,
        stderr,
        status: code,
        signal,
        ...(timedOut ? { error: new Error('ETIMEDOUT') } : {}),
      });
    });
  });

const assertAotBinaryStarts = async (
  binaryPath: string,
  expectPreload: boolean,
  expectProxy: boolean,
  expectVersionMarker = false,
  expectedVersion: string | null = null
): Promise<void> => {
  if (process.env.TWEAKCC_ALLOW_CROSS_PLATFORM === '1') return;

  const verEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...(expectPreload ? { TWEAKCC_PRELOAD_SELFTEST: '1' } : {}),
  };

  const [ver, help] = await Promise.all([
    spawnBinaryWithTimeout(binaryPath, ['--version'], verEnv, 15000),
    spawnBinaryWithTimeout(binaryPath, ['--help'], process.env, 15000),
  ]);

  const verOut = `${ver.stdout}${ver.stderr}`;
  if (
    ver.error ||
    ver.status !== 0 ||
    ver.signal !== null ||
    /Expected CommonJS module|TypeError|SyntaxError/.test(verOut)
  ) {
    throw new Error(
      `Patched AOT binary failed --version smoke check (${binaryPath}): status=${ver.status} signal=${ver.signal}\n${verOut.trim()}`
    );
  }
  if (expectedVersion && !verOut.includes(`${expectedVersion} (Claude Code)`)) {
    throw new Error(
      `Patched AOT binary --version output does not match expected version ${expectedVersion} (${binaryPath}).\n${verOut.trim()}`
    );
  }
  if (
    expectVersionMarker &&
    !verOut.includes(`${TWEAKCC_VERSION} (tweakcc-fixed)`)
  ) {
    throw new Error(
      `Patched AOT binary --version output is missing ${TWEAKCC_VERSION} (tweakcc-fixed) marker (${binaryPath}).\n${verOut.trim()}`
    );
  }
  if (expectPreload) {
    if (!verOut.includes('[tweakcc-aot-preload-ok]')) {
      throw new Error(
        `Patched AOT binary started, but embedded preload selftest did not fire (${binaryPath}).\n${verOut.trim()}`
      );
    }
    if (expectProxy && !verOut.includes('proxy=true')) {
      throw new Error(
        `Patched AOT binary preload ran, but authenticated loopback proxy failed to bind (${binaryPath}).\n${verOut.trim()}`
      );
    }
  }

  if (help.error || help.status !== 0 || help.signal !== null) {
    const helpOut = `${help.stdout}${help.stderr}`;
    throw new Error(
      `Patched AOT binary failed --help smoke check (${binaryPath}): status=${help.status} signal=${help.signal}\n${helpOut.trim()}`
    );
  }
};

const copyFileWithClone = async (src: string, dst: string): Promise<void> => {
  try {
    await fs.copyFile(src, dst, fs.constants.COPYFILE_FICLONE);
  } catch {
    await fs.copyFile(src, dst);
  }
};

const ensurePristineAotSource = async (
  ccInstInfo: ClaudeCodeInstallationInfo
): Promise<{ pristinePath: string; loaded: LoadedAotBinary }> => {
  const livePath = ccInstInfo.nativeInstallationPath;
  if (!livePath) {
    throw new Error('AOT apply requires nativeInstallationPath');
  }

  const externalPristine = process.env.TWEAKCC_PRISTINE_SOURCE?.trim();
  if (externalPristine && (await doesFileExist(externalPristine))) {
    const loaded = await loadVerifiedAotBackupAsync(
      externalPristine,
      livePath,
      ccInstInfo.version || undefined
    );
    return { pristinePath: externalPristine, loaded };
  }

  const backupExists = await doesFileExist(NATIVE_BINARY_BACKUP_FILE);
  if (backupExists) {
    const loaded = await loadVerifiedAotBackupAsync(
      NATIVE_BINARY_BACKUP_FILE,
      livePath,
      ccInstInfo.version || undefined
    );
    return { pristinePath: NATIVE_BINARY_BACKUP_FILE, loaded };
  }

  const rawBinaryBuffer = await fs.readFile(livePath);
  const { location, sectionData } = readAotBunSectionFromBuffer(
    rawBinaryBuffer,
    livePath
  );
  const graph = parseAotGraphFromSection(sectionData);
  if (isGraphPatchedByTweakcc(graph)) {
    throw new Error(
      `No pristine backup exists at ${NATIVE_BINARY_BACKUP_FILE}, and the live binary at ${livePath} is already patched by tweakcc. Reinstall Claude Code to obtain a pristine binary.`
    );
  }

  await fs.mkdir(path.dirname(NATIVE_BINARY_BACKUP_FILE), { recursive: true });
  const stagedBackup = `${NATIVE_BINARY_BACKUP_FILE}.tmp-${process.pid}`;
  try {
    await copyFileWithClone(livePath, stagedBackup);
    await fs.chmod(stagedBackup, (await fs.stat(livePath)).mode);
    await fs.rename(stagedBackup, NATIVE_BINARY_BACKUP_FILE);
  } catch (err) {
    await fs.rm(stagedBackup, { force: true }).catch(() => {});
    throw err;
  }
  const view = new AotImageView(graph.compiledProgram.imageBytes);
  return {
    pristinePath: NATIVE_BINARY_BACKUP_FILE,
    loaded: {
      location,
      graph,
      view,
      rawBinaryBuffer,
      identity: {
        format: location.format,
        architecture: view.header.architecture,
        imageForm: view.header.imageForm,
        version: extractVersionFromAotImage(view),
        functionCount: view.header.functionCount,
        numberOfStringCells: view.numberOfStringCells,
        patched: false,
        stamp: view.header.stamp,
        identity: view.header.identity,
      },
    },
  };
};

const isFilteredOut = (id: PatchId, patchFilter?: string[] | null): boolean => {
  if (!patchFilter) return false;
  if (id === 'no-global-cache-scope' || id === 'fff-instruction-hygiene') {
    return false;
  }
  return !patchFilter.includes(id);
};

const extractFirstLineNeedle = (body: string): string | null => {
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length < 32 || line.includes('${')) continue;
    return line.slice(0, 120);
  }
  return null;
};

const readPromptFirstLineNeedle = async (
  promptId: string,
  overlayDirs: string[],
  appliedPromptTexts: Map<string, string>
): Promise<string | null> => {
  const appliedText = appliedPromptTexts.get(promptId);
  if (appliedText !== undefined) {
    return extractFirstLineNeedle(appliedText);
  }
  try {
    const found = await readLayeredPromptFile(
      SYSTEM_PROMPTS_DIR,
      `${promptId}.md`,
      overlayDirs
    );
    if (!found) return null;
    const body = found.content.replace(/^<!--[\s\S]*?-->\s*/, '');
    return extractFirstLineNeedle(body);
  } catch {
    return null;
  }
};

export const applyAotCustomization = async (
  config: TweakccConfig,
  ccInstInfo: ClaudeCodeInstallationInfo,
  patchFilter?: string[] | null
): Promise<ApplyCustomizationResult> => {
  const livePath = ccInstInfo.nativeInstallationPath;
  if (!livePath) {
    throw new Error('AOT apply requires nativeInstallationPath');
  }

  const { pristinePath, loaded } = await ensurePristineAotSource(ccInstInfo);
  debug(`applyAotCustomization: reading pristine AOT binary ${pristinePath}`);

  const { location, graph, view } = loaded;

  const stringConstantReplacements = new Map<number, string>();
  const programTablesPatches: Array<{ offset: number; data: Buffer }> = [];
  const codePatches: Array<{ offset: number; data: Buffer }> = [];
  const allResults: PatchResult[] = [];

  const resolvedVersion =
    ccInstInfo.version || extractVersionFromAotImage(view) || '';
  const targetPlatform = resolveAotTargetPlatform(location.format);
  const overlayDirs = resolveOverlayDirs(config.settings.overlayDirs);

  const promptOutcome = await applyAotSystemPromptsAndReminders({
    view,
    graph,
    ccVersion: resolvedVersion,
    targetPlatform,
    overlayDirs,
    patchFilter,
  });
  if (promptOutcome.baselinesLoadError) {
    throw new Error(
      `Refusing to repack Bun AOT binary: failed to load baselines.json (${promptOutcome.baselinesLoadError}). The live binary was left unchanged.`
    );
  }
  for (const [cid, val] of promptOutcome.stringConstantReplacements.entries()) {
    stringConstantReplacements.set(cid, val);
  }
  for (const p of promptOutcome.programTablesPatches) {
    programTablesPatches.push(p);
  }

  const misc = config.settings.misc;
  const swapRipgrepEnabled = !!misc?.swapRipgrepForFff;
  let rgFffWrapperPath: string | null = null;
  if (swapRipgrepEnabled) {
    rgFffWrapperPath = await ensureRgFffWrapper();
  }
  let fffViewerDirectory: string | null = null;
  if (rgFffWrapperPath && (misc?.fffLearnFromBashReads ?? true)) {
    fffViewerDirectory = await ensureFffViewerLinks(rgFffWrapperPath);
  }

  const growthBookFlags: Record<string, GrowthBookFlagValue> = {};
  const modelCapabilities: string[] = [];
  const enabledPatches = new Map<
    PatchId,
    {
      enabled: boolean;
      status: 'applied' | 'unsupported' | 'failed' | 'partial';
      details?: string;
    }
  >();

  const recordPatch = (
    id: PatchId,
    enabled: boolean,
    status: 'applied' | 'unsupported' | 'failed' | 'partial',
    details?: string
  ) => {
    enabledPatches.set(id, { enabled, status, details });
  };

  const want = (id: PatchId, enabled: boolean): boolean => {
    if (!enabled || isFilteredOut(id, patchFilter)) {
      recordPatch(id, false, 'applied');
      return false;
    }
    return true;
  };

  const mergeDataTableResult = (res: DataTablePatchResult) => {
    for (const p of res.programTablesPatches) programTablesPatches.push(p);
    for (const [cid, v] of res.stringConstantReplacements.entries()) {
      stringConstantReplacements.set(cid, v);
    }
  };

  const sessionMemoryFlags: Record<string, GrowthBookFlagValue> = {};
  for (const key of [
    'tengu_passport_quail',
    'tengu_slate_thimble',
    'tengu_session_memory',
    'tengu_coral_fern',
  ]) {
    if (hasStringConstantExact(view, key)) {
      sessionMemoryFlags[key] = true;
    }
  }

  const voiceFlags: Record<string, GrowthBookFlagValue> = {};
  if (hasStringConstantExact(view, 'tengu_amber_quartz')) {
    voiceFlags.tengu_amber_quartz = true;
  }
  if (hasStringConstantExact(view, 'tengu_amber_quartz_disabled')) {
    voiceFlags.tengu_amber_quartz_disabled = false;
  }
  if (
    (misc?.enableVoiceConciseOutput ?? true) &&
    hasStringConstantExact(view, 'tengu_sotto_voce')
  ) {
    voiceFlags.tengu_sotto_voce = true;
  }

  const growthBookPatchSpecs: Array<{
    id: PatchId;
    enabled: boolean;
    flags: Record<string, GrowthBookFlagValue>;
    emptyNoopLabel?: string;
  }> = [
    {
      id: 'unlock-responsive-mode',
      enabled: !!misc?.unlockResponsiveMode,
      flags: { tengu_quiet_ember: true },
    },
    {
      id: 'session-memory',
      enabled: !!misc?.enableSessionMemory,
      flags: sessionMemoryFlags,
      emptyNoopLabel: 'session memory flags absent in this CC build — no-op',
    },
    {
      id: 'dream-mode',
      enabled: !!misc?.enableDreamMode,
      flags: { tengu_onyx_plover: { enabled: true, available: true } },
    },
    {
      id: 'voice-mode',
      enabled: !!misc?.enableVoiceMode,
      flags: voiceFlags,
      emptyNoopLabel:
        'voice mode feature gates removed in this CC build — no-op',
    },
    {
      id: 'channels-mode',
      enabled: !!misc?.enableChannelsMode,
      flags: { tengu_harbor: true, tengu_harbor_permissions: true },
    },
    {
      id: 'enable-propose-goal',
      enabled: !!misc?.enableProposeGoal,
      flags: { tengu_propose_goal: true },
    },
    {
      id: 'attached-background-interactive',
      enabled: !!misc?.attachedBackgroundInteractive,
      flags: { tengu_marble_heron: true, tengu_propose_goal: true },
    },
  ];

  for (const spec of growthBookPatchSpecs) {
    if (!want(spec.id, spec.enabled)) continue;
    const keys = Object.keys(spec.flags);
    if (keys.length === 0 && spec.emptyNoopLabel) {
      recordPatch(spec.id, true, 'applied', spec.emptyNoopLabel);
      continue;
    }
    Object.assign(growthBookFlags, spec.flags);
    const label =
      keys.length > 1
        ? 'GrowthBook flags via preload'
        : 'GrowthBook flag via preload';
    recordPatch(spec.id, true, 'applied', label);
  }

  if (want('compaction-transcript-anchor', true)) {
    const res = patchAotCompactionTranscriptAnchor(
      view,
      stringConstantReplacements
    );
    mergeDataTableResult(res);
    recordPatch(
      'compaction-transcript-anchor',
      true,
      res.applied ? 'applied' : 'unsupported',
      res.details
    );
  }

  if (
    want(
      'autonomous-operation-all-models',
      !!misc?.autonomousOperationAllModels
    )
  ) {
    if (hasStringConstantExact(view, 'CLAUDE_CODE_MODEL_CAPABILITIES')) {
      modelCapabilities.push('fable_5_mitigations', 'finishing_work_guidance');
      recordPatch(
        'autonomous-operation-all-models',
        true,
        'applied',
        'CLAUDE_CODE_MODEL_CAPABILITIES via preload'
      );
    } else {
      recordPatch(
        'autonomous-operation-all-models',
        true,
        'unsupported',
        'CLAUDE_CODE_MODEL_CAPABILITIES not present in this AOT binary'
      );
    }
  }

  const themesEnabled = !!(
    config.settings.themes &&
    config.settings.themes.length > 0 &&
    JSON.stringify(config.settings.themes) !==
      JSON.stringify(DEFAULT_SETTINGS.themes)
  );
  if (want('themes', themesEnabled)) {
    const res = patchAotThemes(view, config.settings.themes!);
    mergeDataTableResult(res);
    recordPatch(
      'themes',
      true,
      res.partial ? 'partial' : res.applied ? 'applied' : 'unsupported',
      res.details
    );
  }

  const verbsEnabled =
    !!config.settings.thinkingVerbs &&
    JSON.stringify(config.settings.thinkingVerbs.verbs) !==
      JSON.stringify(DEFAULT_SETTINGS.thinkingVerbs.verbs);
  if (want('thinking-verbs', verbsEnabled)) {
    const res = patchAotThinkingVerbs(
      view,
      config.settings.thinkingVerbs!.verbs
    );
    mergeDataTableResult(res);
    recordPatch(
      'thinking-verbs',
      true,
      res.applied ? 'applied' : 'unsupported',
      res.details
    );
  }

  const spinnerEnabled =
    JSON.stringify(config.settings.thinkingStyle.phases) !==
    JSON.stringify(DEFAULT_SETTINGS.thinkingStyle.phases);
  if (want('thinker-symbol-chars', spinnerEnabled)) {
    const res = patchAotSpinnerChars(
      view,
      config.settings.thinkingStyle.phases
    );
    mergeDataTableResult(res);
    recordPatch(
      'thinker-symbol-chars',
      true,
      res.applied ? 'applied' : 'unsupported',
      res.details
    );
  }

  const tableFormatEnabled = (misc?.tableFormat ?? 'default') !== 'default';
  if (want('table-format', tableFormatEnabled)) {
    const res = patchAotTableFormat(view, misc!.tableFormat!);
    mergeDataTableResult(res);
    recordPatch(
      'table-format',
      true,
      res.partial ? 'partial' : res.applied ? 'applied' : 'unsupported',
      res.details
    );
  }

  if (want('hide-ctrl-g-to-edit', !!misc?.hideCtrlGToEdit)) {
    const cid = findSafeLiteralStringConstant(view, 'ctrl-g to edit in ');
    if (cid !== null) {
      stringConstantReplacements.set(cid, '');
      recordPatch('hide-ctrl-g-to-edit', true, 'applied', 'AOT StringConstant');
    } else {
      recordPatch(
        'hide-ctrl-g-to-edit',
        true,
        'unsupported',
        'prompt hint string not uniquely isolated in AOT'
      );
    }
  }

  if (
    want(
      'suppress-native-installer-warning',
      !!misc?.suppressNativeInstallerWarning
    )
  ) {
    const res = patchAotSuppressNativeInstallerWarning(view);
    mergeDataTableResult(res);
    recordPatch(
      'suppress-native-installer-warning',
      true,
      res.applied ? 'applied' : 'unsupported',
      res.details
    );
  }

  const suppressLineNumbersRequested = want(
    'suppress-line-numbers',
    !!misc?.suppressLineNumbers
  );
  if (suppressLineNumbersRequested) {
    mergeDataTableResult(patchAotSuppressLineNumbersPrompt(view));
  }

  let versionMarkerApplied = false;
  if (want('patches-applied-indication', true)) {
    const res = patchAotVersionIndication(
      view,
      TWEAKCC_VERSION,
      ccInstInfo.version
    );
    mergeDataTableResult(res);
    if (res.applied) {
      versionMarkerApplied = true;
      recordPatch('patches-applied-indication', true, 'applied', res.details);
    } else {
      recordPatch('patches-applied-indication', true, 'failed', res.details);
    }
  }

  const maxEffortRequested = want(
    'max-effort-default',
    !!misc?.maxEffortDefault
  );
  let maxEffortAppliedInDataTable = false;
  if (maxEffortRequested) {
    const res = patchAotMaxEffortDefault(view);
    if (res.applied) {
      maxEffortAppliedInDataTable = true;
      mergeDataTableResult(res);
      recordPatch('max-effort-default', true, 'applied', res.details);
    }
  }

  if (want('fix-summarize-from-here', misc?.fixSummarizeFromHere !== false)) {
    const arch = view.header.architecture;
    if (arch !== AOT_ARCHITECTURE.ARM64 && arch !== AOT_ARCHITECTURE.X86_64) {
      recordPatch(
        'fix-summarize-from-here',
        true,
        'unsupported',
        `unsupported AOT architecture (${arch})`
      );
    } else {
      try {
        const patch = buildSummarizeFromHerePatch(view);
        for (const cp of patch.codePatches) codePatches.push(cp);
        recordPatch(
          'fix-summarize-from-here',
          true,
          'applied',
          `AOT branch patch (func#${patch.functionIndex})`
        );
      } catch (err) {
        recordPatch(
          'fix-summarize-from-here',
          true,
          'failed',
          err instanceof Error ? err.message : String(err)
        );
      }
    }
  }

  const fixRewindSummaryHeaderWanted = want(
    'fix-rewind-summary-header',
    misc?.fixSummarizeFromHere !== false
  );
  let fixRewindSummaryHeaderEnabled = false;
  if (fixRewindSummaryHeaderWanted) {
    if (
      hasStringConstantContaining(
        view,
        'This session is being continued from a previous conversation that ran out of context'
      )
    ) {
      fixRewindSummaryHeaderEnabled = true;
    } else {
      recordPatch(
        'fix-rewind-summary-header',
        true,
        'failed',
        'compaction header phrase not found in AOT image'
      );
    }
  }

  const apiTransformRequested = {
    noGlobalCacheScope: want(
      'no-global-cache-scope',
      promptOutcome.identityOverrideApplied
    ),
    stripEmptySystemReminders: want('strip-empty-system-reminders', true),
    emptyEnvironment: want('empty-environment', true),
    fffInstructionHygiene: want('fff-instruction-hygiene', true),
    claudemdContextOncePerConversation: want(
      'claudemd-context-once-per-conversation',
      misc?.claudemdContextOncePerConversation ?? false
    ),
    suppressDeferredTools: want(
      'suppress-deferred-tools',
      !!misc?.suppressDeferredTools
    ),
    suppressLineNumbers: suppressLineNumbersRequested,
    outputStyleTurnReminder: want(
      'output-style-turn-reminder',
      !!misc?.outputStyleTurnReminder
    ),
    compactionHighEffort: want(
      'compaction-high-effort',
      !!misc?.compactionHighEffort
    ),
    fixRewindSummaryHeader: fixRewindSummaryHeaderEnabled,
    maxEffortDefault: maxEffortRequested && !maxEffortAppliedInDataTable,
    disableAgentSummaries: want(
      'disable-agent-summaries',
      !!misc?.disableAgentSummaries
    ),
    autoModeClassifierModel: want(
      'auto-mode-classifier-model',
      (misc?.autoModeClassifierModel ?? 'default') !== 'default'
    )
      ? (misc?.autoModeClassifierModel ?? null)
      : null,
    subagentModels: want(
      'subagent-models',
      !!config.settings.subagentModels &&
        JSON.stringify(config.settings.subagentModels) !==
          JSON.stringify(DEFAULT_SETTINGS.subagentModels)
    )
      ? config.settings.subagentModels!
      : null,
    refusalFallback: want(
      'refusal-fallback-model',
      !!misc?.refusalFallbackModel
    ),
  };

  const needsProxy =
    Object.values(apiTransformRequested).some(v => v !== false && v !== null) ||
    promptOutcome.proxyReminderRules.length > 0 ||
    promptOutcome.proxyPromptRules.length > 0;

  let proxyEnvKey: string | null = null;
  let proxyActivated = false;
  let proxyError: string | null = null;

  if (needsProxy) {
    try {
      const redirect = buildAnthropicProxyRedirectPatch(view);
      for (const cp of redirect.codePatches) codePatches.push(cp);
      proxyEnvKey = redirect.proxyEnvKey;
      proxyActivated = true;
      debug(
        `applyAotCustomization: patched new Anthropic() func#${redirect.functionIndex} to read ${proxyEnvKey}`
      );
    } catch (err) {
      proxyError = err instanceof Error ? err.message : String(err);
      debug(`applyAotCustomization: proxy redirect failed: ${proxyError}`);
    }
  }

  const adjustedPromptResults = promptOutcome.results.map(r => {
    if (
      !proxyActivated &&
      r.applied &&
      ((r.group === PatchGroup.SYSTEM_REMINDERS &&
        r.details === 'applied via authenticated proxy') ||
        (r.group === PatchGroup.SYSTEM_PROMPTS &&
          r.details?.includes('(via proxy)')))
    ) {
      if (r.group === PatchGroup.SYSTEM_PROMPTS) {
        delete promptOutcome.appliedHashUpdates[r.id];
        promptOutcome.appliedPromptTexts.delete(r.id);
      }
      return {
        ...r,
        applied: false,
        skipped: true,
        details: `proxy redirect unavailable: ${proxyError ?? 'unknown error'}`,
      };
    }
    return r;
  });
  const sortedPromptResults = [...adjustedPromptResults].sort((a, b) =>
    a.name.localeCompare(b.name)
  );
  allResults.push(...sortedPromptResults);

  const recordProxyPatch = (id: PatchId, active: boolean, label: string) => {
    if (!active) return;
    if (proxyActivated) {
      recordPatch(
        id,
        true,
        'applied',
        `${label} (authenticated in-process proxy)`
      );
    } else {
      recordPatch(
        id,
        true,
        'failed',
        `proxy redirect unavailable: ${proxyError ?? 'unknown error'}`
      );
    }
  };

  recordProxyPatch(
    'no-global-cache-scope',
    apiTransformRequested.noGlobalCacheScope,
    'strip global cache scope'
  );
  recordProxyPatch(
    'strip-empty-system-reminders',
    apiTransformRequested.stripEmptySystemReminders,
    'strip empty reminders'
  );
  recordProxyPatch(
    'empty-environment',
    apiTransformRequested.emptyEnvironment,
    'suppress empty # Environment'
  );
  recordProxyPatch(
    'fff-instruction-hygiene',
    apiTransformRequested.fffInstructionHygiene,
    swapRipgrepEnabled
      ? 'Bash fff guidance & stale-suffix strip'
      : 'strip stale fff suffixes'
  );
  recordProxyPatch(
    'claudemd-context-once-per-conversation',
    apiTransformRequested.claudemdContextOncePerConversation,
    'deduplicate claudeMd reminder'
  );
  recordProxyPatch(
    'suppress-deferred-tools',
    apiTransformRequested.suppressDeferredTools,
    'suppress deferred tools reminder'
  );
  recordProxyPatch(
    'suppress-line-numbers',
    apiTransformRequested.suppressLineNumbers,
    'strip Read line numbers & update prompt'
  );
  recordProxyPatch(
    'compaction-high-effort',
    apiTransformRequested.compactionHighEffort,
    'high effort on compaction'
  );
  recordProxyPatch(
    'fix-rewind-summary-header',
    apiTransformRequested.fixRewindSummaryHeader,
    'direction-aware rewind summary note'
  );
  recordProxyPatch(
    'max-effort-default',
    apiTransformRequested.maxEffortDefault,
    'default effort max'
  );
  recordProxyPatch(
    'disable-agent-summaries',
    apiTransformRequested.disableAgentSummaries,
    'short-circuit agent summaries'
  );
  recordProxyPatch(
    'auto-mode-classifier-model',
    apiTransformRequested.autoModeClassifierModel !== null,
    `classifier model ${apiTransformRequested.autoModeClassifierModel}`
  );
  recordProxyPatch(
    'subagent-models',
    apiTransformRequested.subagentModels !== null,
    'subagent model override'
  );
  recordProxyPatch(
    'refusal-fallback-model',
    apiTransformRequested.refusalFallback,
    'pre-first-delta SSE refusal fallback'
  );

  recordProxyPatch(
    'output-style-turn-reminder',
    apiTransformRequested.outputStyleTurnReminder,
    'custom output-style turn-reminder threading'
  );

  const webFetchUa = want('webfetch-user-agent', !!misc?.webFetchUserAgent)
    ? misc!.webFetchUserAgent!
    : null;
  if (webFetchUa) {
    recordPatch(
      'webfetch-user-agent',
      true,
      'applied',
      'globalThis.fetch hook via preload'
    );
  }

  if (want('swap-ripgrep-for-fff', swapRipgrepEnabled && !!rgFffWrapperPath)) {
    recordPatch(
      'swap-ripgrep-for-fff',
      true,
      'applied',
      'Bun.spawn/child_process hook via preload'
    );
  }
  if (want('fff-bash-reads', swapRipgrepEnabled && !!fffViewerDirectory)) {
    recordPatch(
      'fff-bash-reads',
      true,
      'applied',
      'Bash shell viewer hook via preload'
    );
  }
  const altNames = want(
    'agents-md',
    !!(
      config.settings.claudeMdAltNames &&
      config.settings.claudeMdAltNames.length > 0
    )
  )
    ? config.settings.claudeMdAltNames!
    : [];
  if (altNames.length > 0) {
    recordPatch(
      'agents-md',
      true,
      'applied',
      `fs fallback (${altNames.join(', ')}) via preload`
    );
  }
  if (want('tmux-graphics-passthrough', !!misc?.tmuxGraphicsPassthrough)) {
    recordPatch(
      'tmux-graphics-passthrough',
      true,
      'applied',
      'stdout hook via preload'
    );
  }
  if (
    want('filter-scroll-escape-sequences', !!misc?.filterScrollEscapeSequences)
  ) {
    recordPatch(
      'filter-scroll-escape-sequences',
      true,
      'applied',
      'stdin hook via preload'
    );
  }
  if (want('disable-ctrl-z', !!misc?.disableCtrlZSuspend)) {
    recordPatch(
      'disable-ctrl-z',
      true,
      'applied',
      'SIGTSTP handler via preload'
    );
  }

  const isPatchEnabledInConfig = (id: PatchId): boolean => {
    switch (id) {
      case 'verbose-property':
        return false;
      case 'thinker-format':
        return (
          !!config.settings.thinkingVerbs &&
          config.settings.thinkingVerbs.format !==
            DEFAULT_SETTINGS.thinkingVerbs.format
        );
      case 'thinker-symbol-mirror':
        return (
          config.settings.thinkingStyle.reverseMirror !==
          DEFAULT_SETTINGS.thinkingStyle.reverseMirror
        );
      case 'input-box-border':
        return !!(
          config.settings.inputBox &&
          config.settings.inputBox.removeBorder !==
            DEFAULT_SETTINGS.inputBox.removeBorder
        );
      case 'input-chevron-color':
        return !!config.settings.inputBox?.chevronIdleThemeColor;
      case 'input-cursor-color':
        return !!config.settings.inputBox?.cursorColor;
      case 'hide-startup-banner':
        return !!misc?.hideStartupBanner;
      case 'hide-startup-clawd':
        return !!misc?.hideStartupClawd;
      case 'increase-file-read-limit':
        return !!misc?.increaseFileReadLimit;
      case 'suppress-rate-limit-options':
        return !!misc?.suppressRateLimitOptions;
      case 'suppress-rate-limit-warning':
        return !!misc?.suppressRateLimitWarning;
      case 'session-color':
        return !!misc?.sessionColor;
      case 'token-count-rounding':
        return !!misc?.tokenCountRounding;
      case 'remember-skill':
        return !!misc?.enableRememberSkill;
      case 'auto-accept-plan-mode':
        return !!misc?.autoAcceptPlanMode;
      case 'allow-sudo-bypass-permissions':
        return !!misc?.allowBypassPermissionsInSudo;
      case 'keybinding-customization':
        return !!misc?.keybindingCustomization;
      case 'skip-skill-shell-validation':
        return !!misc?.skipSkillShellValidation;
      case 'shimmer-style':
        return !!(
          misc?.shimmer &&
          (misc.shimmer.enabled === false ||
            misc.shimmer.stepMs != null ||
            misc.shimmer.width != null)
        );
      case 'everything-glob':
        return !!misc?.useEverythingForGlob && process.platform === 'win32';
      case 'toolsets':
        return !!(
          config.settings.toolsets && config.settings.toolsets.length > 0
        );
      case 'mcp-batch-size':
        return !!misc?.mcpServerBatchSize;
      case 'input-pattern-highlighters':
        return !!(
          config.settings.inputPatternHighlighters &&
          config.settings.inputPatternHighlighters.length > 0
        );
      case 'context-limit':
        return !!misc?.enableContextLimitOverride;
      case 'statusline-update-throttle':
        return misc?.statuslineThrottleMs != null;
      default:
        return false;
    }
  };

  for (const def of PATCH_DEFINITIONS) {
    const existing = enabledPatches.get(def.id);
    if (existing) {
      if (!existing.enabled) {
        allResults.push({
          id: def.id,
          name: def.name,
          group: def.group,
          applied: false,
          skipped: true,
          details: isFilteredOut(def.id, patchFilter)
            ? 'not in --patches filter'
            : 'not enabled',
          description: def.description,
        });
      } else {
        allResults.push({
          id: def.id,
          name: def.name,
          group: def.group,
          applied:
            existing.status === 'applied' || existing.status === 'partial',
          failed: existing.status === 'failed',
          partial: existing.status === 'partial',
          unsupported: existing.status === 'unsupported',
          skipped: existing.status === 'unsupported',
          details: existing.details,
          description: def.description,
          modelFacing: 'modelFacing' in def ? def.modelFacing : undefined,
        });
      }
      continue;
    }

    const enabled = isPatchEnabledInConfig(def.id);
    if (!enabled || isFilteredOut(def.id, patchFilter)) {
      allResults.push({
        id: def.id,
        name: def.name,
        group: def.group,
        applied: false,
        skipped: true,
        details: !enabled ? 'not enabled' : 'not in --patches filter',
        description: def.description,
      });
    } else {
      allResults.push({
        id: def.id,
        name: def.name,
        group: def.group,
        applied: false,
        skipped: true,
        unsupported: true,
        details: 'not yet supported on Bun AOT compiled binaries',
        description: def.description,
      });
    }
  }

  const failedBinaryPatches = allResults.filter(
    r => r.failed && r.group !== PatchGroup.SYSTEM_PROMPTS
  );
  if (failedBinaryPatches.length > 0) {
    throw new Error(
      `Refusing to repack Bun AOT binary: ${failedBinaryPatches.length} patch(es) failed (${failedBinaryPatches.map(r => r.id).join(', ')}). The live binary was left unchanged.\n${failedBinaryPatches.map(r => `  ${r.id}: ${r.details ?? 'no details'}`).join('\n')}`
    );
  }

  const [
    convSummaryNeedle,
    recentSummaryNeedle,
    partialCompactNeedle,
    convSummarizerNeedle,
  ] =
    apiTransformRequested.compactionHighEffort ||
    apiTransformRequested.fixRewindSummaryHeader
      ? await Promise.all([
          readPromptFirstLineNeedle(
            'agent-prompt-conversation-summarization',
            overlayDirs,
            promptOutcome.appliedPromptTexts
          ),
          readPromptFirstLineNeedle(
            'agent-prompt-recent-message-summarization',
            overlayDirs,
            promptOutcome.appliedPromptTexts
          ),
          readPromptFirstLineNeedle(
            'system-prompt-partial-compaction-instructions',
            overlayDirs,
            promptOutcome.appliedPromptTexts
          ),
          readPromptFirstLineNeedle(
            'system-prompt-conversation-summarizer',
            overlayDirs,
            promptOutcome.appliedPromptTexts
          ),
        ])
      : [null, null, null, null];

  const compactionNeedles = apiTransformRequested.compactionHighEffort
    ? [
        convSummaryNeedle,
        recentSummaryNeedle,
        partialCompactNeedle,
        convSummarizerNeedle,
      ].filter((n): n is string => n !== null)
    : [];

  const fixRewindSummaryHeaderConfig = {
    enabled: apiTransformRequested.fixRewindSummaryHeader,
    fromNeedles: recentSummaryNeedle ? [recentSummaryNeedle] : [],
    upToNeedles: partialCompactNeedle ? [partialCompactNeedle] : [],
    fullCompactionNeedles: convSummaryNeedle ? [convSummaryNeedle] : [],
  };

  let subagentNeedles: {
    planNeedles?: string[];
    exploreNeedles?: string[];
    generalPurposeNeedles?: string[];
  } = {};
  if (apiTransformRequested.subagentModels) {
    const [planN, exploreN, gpN] = await Promise.all([
      readPromptFirstLineNeedle(
        'agent-prompt-plan-mode-enhanced',
        overlayDirs,
        promptOutcome.appliedPromptTexts
      ),
      readPromptFirstLineNeedle(
        'agent-prompt-explore',
        overlayDirs,
        promptOutcome.appliedPromptTexts
      ),
      readPromptFirstLineNeedle(
        'agent-prompt-general-purpose',
        overlayDirs,
        promptOutcome.appliedPromptTexts
      ),
    ]);
    subagentNeedles = {
      ...(planN ? { planNeedles: [planN] } : {}),
      ...(exploreN ? { exploreNeedles: [exploreN] } : {}),
      ...(gpN ? { generalPurposeNeedles: [gpN] } : {}),
    };
  }

  const preloadConfig: AotPreloadRuntimeConfig = {
    tweakccVersion: TWEAKCC_VERSION,
    proxyEnabled: proxyActivated,
    proxyEnvKey,
    growthBookFlags,
    modelCapabilities,
    apiTransforms: {
      noGlobalCacheScope: apiTransformRequested.noGlobalCacheScope,
      stripEmptySystemReminders:
        apiTransformRequested.stripEmptySystemReminders,
      emptyEnvironment: apiTransformRequested.emptyEnvironment,
      claudemdContextOncePerConversation:
        apiTransformRequested.claudemdContextOncePerConversation,
      suppressDeferredTools: apiTransformRequested.suppressDeferredTools,
      suppressLineNumbers: apiTransformRequested.suppressLineNumbers,
      outputStyleTurnReminder: apiTransformRequested.outputStyleTurnReminder,
      compactionHighEffort: apiTransformRequested.compactionHighEffort,
      compactionNeedles,
      fixRewindSummaryHeader: fixRewindSummaryHeaderConfig,
      maxEffortDefault: apiTransformRequested.maxEffortDefault,
      disableAgentSummaries: apiTransformRequested.disableAgentSummaries,
      autoModeClassifierModel: apiTransformRequested.autoModeClassifierModel,
      subagentModels: apiTransformRequested.subagentModels
        ? {
            plan: apiTransformRequested.subagentModels.plan ?? null,
            explore: apiTransformRequested.subagentModels.explore ?? null,
            generalPurpose:
              apiTransformRequested.subagentModels.generalPurpose ?? null,
            ...subagentNeedles,
          }
        : null,
      refusalFallback: {
        enabled: apiTransformRequested.refusalFallback,
        routes: Object.fromEntries(
          Object.entries(misc?.refusalFallbackRoutes ?? {}).map(([k, v]) => [
            k,
            Array.isArray(v) ? v : [v],
          ])
        ),
      },
      fffInstructionHygiene: apiTransformRequested.fffInstructionHygiene
        ? {
            bashGuidance: FFF_BASH_GUIDANCE,
            ownedToolSuffixes: FFF_OWNED_TOOL_GUIDANCE_SUFFIXES,
            ownedProjectGuidance: FFF_OWNED_PROJECT_GUIDANCE,
            injectBashGuidance: swapRipgrepEnabled,
          }
        : null,
      proxyReminderRules: proxyActivated
        ? promptOutcome.proxyReminderRules
        : [],
      proxyPromptRules: proxyActivated ? promptOutcome.proxyPromptRules : [],
    },
    webFetchUserAgent: webFetchUa,
    processHooks: {
      rgFffWrapperPath,
      fffViewerDirectory,
      fffViewerSetupSnippet:
        rgFffWrapperPath && fffViewerDirectory
          ? fffViewerSetup(fffViewerDirectory, rgFffWrapperPath)
          : null,
      claudeMdAltNames: altNames,
    },
    ttyHooks: {
      tmuxGraphicsPassthrough: !!misc?.tmuxGraphicsPassthrough,
      filterScrollEscapeSequences: !!misc?.filterScrollEscapeSequences,
      disableCtrlZ: !!misc?.disableCtrlZSuspend,
    },
  };

  const preloadSource = generateAotPreloadSource(preloadConfig);

  const targetAddress =
    view.header.imageForm === AOT_IMAGE_FORM.Absolute &&
    location.format === 'ELF'
      ? computeAotElfTargetAddress(location)
      : view.header.address;

  const newImageChunks = rebuildAotImageChunks(
    view,
    {
      stringConstantReplacements,
      programTablesPatches,
      codePatches,
      setFlags: AOT_IMAGE_FLAG.LoadsCodeOutsideImage,
      targetAddress,
    },
    location.pageAlign
  );

  const newSectionChunks = buildAotSectionChunksFromGraph(graph, {
    newImageChunks,
    assetReplacements: promptOutcome.assetReplacements,
    preloadSource,
    allowCodeFromDisk: true,
    pageAlign: location.pageAlign,
  });

  const liveDir = path.dirname(livePath);
  const siblingTempPath = path.join(
    liveDir,
    `.${path.basename(livePath)}.tweakcc-aot-${process.pid}-${Date.now()}`
  );
  let fallbackTempDir: string | null = null;
  let tempBinaryPath = siblingTempPath;
  let stagedInLiveDir = true;
  try {
    await fs.access(liveDir, fs.constants.W_OK);
  } catch {
    fallbackTempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tweakcc-aot-'));
    tempBinaryPath = path.join(fallbackTempDir, path.basename(livePath));
    stagedInLiveDir = false;
  }

  try {
    repackAotBinary({
      inputPath: pristinePath,
      format: location.format,
      newSectionChunks,
      preloadedInput: loaded.rawBinaryBuffer,
      aotOffsetInSection: newSectionChunks.aotOffsetInSection,
      aotCodeOffset: newImageChunks.codeOffset,
      aotExecutableSize: newImageChunks.executableSize,
      outputPath: tempBinaryPath,
    });

    await assertAotBinaryStarts(
      tempBinaryPath,
      true,
      proxyActivated,
      versionMarkerApplied,
      resolvedVersion || null
    );

    if (stagedInLiveDir) {
      const targetMode = (await fs.stat(livePath)).mode;
      await fs.chmod(tempBinaryPath, targetMode);
      await fs.rename(tempBinaryPath, livePath);
    } else {
      await replaceFileFromSourceBreakingHardLinks(
        livePath,
        tempBinaryPath,
        'aot-apply'
      );
    }
  } finally {
    if (stagedInLiveDir) {
      await fs.rm(tempBinaryPath, { force: true }).catch(() => {});
    } else if (fallbackTempDir) {
      await fs
        .rm(fallbackTempDir, { recursive: true, force: true })
        .catch(() => {});
    }
  }

  await replaceAppliedHashes(promptOutcome.appliedHashUpdates, {
    partialFilter: Boolean(patchFilter && patchFilter.length > 0),
  });

  const updatedConfig = await updateConfigFile(cfg => {
    cfg.changesApplied = true;
    cfg.ccVersion = ccInstInfo.version;
  });

  return {
    config: updatedConfig,
    results: allResults,
  };
};
