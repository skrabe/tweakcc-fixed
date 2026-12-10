export interface Theme {
  name: string;
  id: string;
  colors: {
    autoAccept: string;
    bashBorder: string;
    claude: string;
    claudeShimmer: string;
    claudeBlue_FOR_SYSTEM_SPINNER: string;
    claudeBlueShimmer_FOR_SYSTEM_SPINNER: string;
    permission: string;
    permissionShimmer: string;
    planMode: string;
    ide: string;
    promptBorder: string;
    promptBorderShimmer: string;
    text: string;
    inverseText: string;
    inactive: string;
    subtle: string;
    suggestion: string;
    remember: string;
    background: string;
    success: string;
    error: string;
    warning: string;
    warningShimmer: string;
    diffAdded: string;
    diffRemoved: string;
    diffAddedDimmed: string;
    diffRemovedDimmed: string;
    diffAddedWord: string;
    diffRemovedWord: string;
    diffAddedWordDimmed: string;
    diffRemovedWordDimmed: string;
    red_FOR_SUBAGENTS_ONLY: string;
    blue_FOR_SUBAGENTS_ONLY: string;
    green_FOR_SUBAGENTS_ONLY: string;
    yellow_FOR_SUBAGENTS_ONLY: string;
    purple_FOR_SUBAGENTS_ONLY: string;
    orange_FOR_SUBAGENTS_ONLY: string;
    pink_FOR_SUBAGENTS_ONLY: string;
    cyan_FOR_SUBAGENTS_ONLY: string;
    professionalBlue: string;
    rainbow_red: string;
    rainbow_orange: string;
    rainbow_yellow: string;
    rainbow_green: string;
    rainbow_blue: string;
    rainbow_indigo: string;
    rainbow_violet: string;
    rainbow_red_shimmer: string;
    rainbow_orange_shimmer: string;
    rainbow_yellow_shimmer: string;
    rainbow_green_shimmer: string;
    rainbow_blue_shimmer: string;
    rainbow_indigo_shimmer: string;
    rainbow_violet_shimmer: string;
    clawd_body: string;
    clawd_background: string;
    userMessageBackground: string;
    bashMessageBackgroundColor: string;
    memoryBackgroundColor: string;
    rate_limit_fill: string;
    rate_limit_empty: string;
  };
}

export interface ThinkingVerbsConfig {
  format: string;
  verbs: string[];
}

export interface ThinkingStyleConfig {
  reverseMirror: boolean;
  updateInterval: number;
  phases: string[];
}

export interface InputBoxConfig {
  removeBorder: boolean;
  // Theme color key applied to the idle input chevron (null = leave default).
  chevronIdleThemeColor: string | null;
  // Theme color key or rgb(r,g,b) for the input cursor (null = inverse video).
  cursorColor: string | null;
}

export interface ShimmerConfig {
  enabled: boolean;
  stepMs: number | null; // null = CC default (50ms requesting, 200ms otherwise)
  width: number | null; // null = CC default (3 cells)
}

export type TableFormat = 'default' | 'ascii' | 'clean' | 'clean-top-bottom';

export type AutoModeClassifierModel = 'default' | 'sonnet' | 'haiku';

/**
 * Where a refusal-flagged message is retried, keyed by refusal category.
 *
 * A value is a model id or a chain walked until one is usable. Claude Code
 * ships a table per flagged model, and this is merged over whichever of those
 * applies, so a category named here is redirected and one left out keeps the
 * route it shipped with. A named category still falls back to its shipped
 * route when none of the models listed here is usable.
 */
export type RefusalFallbackRoutes = Record<string, string | string[]>;

export interface MiscConfig {
  showTweakccVersion: boolean;
  showPatchesApplied: boolean;
  hideStartupBanner: boolean;
  hideCtrlGToEdit: boolean;
  hideStartupClawd: boolean;
  disableAgentSummaries: boolean;
  increaseFileReadLimit: boolean;
  suppressLineNumbers: boolean;
  suppressRateLimitOptions: boolean;
  suppressRateLimitWarning: boolean;
  sessionColor: boolean;
  mcpServerBatchSize: number | null;
  statuslineThrottleMs: number | null;
  statuslineUseFixedInterval: boolean;
  tableFormat: TableFormat;
  enableSessionMemory: boolean;
  enableDreamMode: boolean;
  /** Both rewind patches: summarize-from-here slicing and the rewind header. */
  fixSummarizeFromHere: boolean;
  enableRememberSkill: boolean;
  tokenCountRounding: number | null;
  autoAcceptPlanMode: boolean;
  allowBypassPermissionsInSudo: boolean | null;
  suppressNativeInstallerWarning: boolean;
  filterScrollEscapeSequences: boolean;
  unlockResponsiveMode: boolean;
  swapRipgrepForFff: boolean;
  fffLearnFromBashReads: boolean;
  useEverythingForGlob: boolean;
  enableContextLimitOverride: boolean;
  enableVoiceMode: boolean;
  enableVoiceConciseOutput: boolean;
  enableChannelsMode: boolean;
  attachedBackgroundInteractive: boolean;
  enableProposeGoal: boolean;
  maxEffortDefault: boolean;
  compactionHighEffort: boolean;
  autonomousOperationAllModels: boolean;
  refusalFallbackModel: boolean;
  refusalFallbackRoutes: RefusalFallbackRoutes;
  /**
   * Consecutive returns to the session's own model before the fallback is left
   * latched. `null` never stops returning. Each attempt on a model that keeps
   * being flagged spends that model's rate limit and returns no answer, so the
   * budget trades staying on the chosen model against that waste.
   */
  refusalFallbackMaxReturns: number | null;
  outputStyleTurnReminder: boolean;
  autoModeClassifierModel: AutoModeClassifierModel;
  suppressDeferredTools: boolean;
  claudemdContextOncePerConversation: boolean;
  keybindingCustomization: boolean;
  tmuxGraphicsPassthrough: boolean;
  disableCtrlZSuspend: boolean;
  skipSkillShellValidation: boolean;
  shimmer: ShimmerConfig;
  webFetchUserAgent: string | null;
}

export interface InputPatternHighlighter {
  name: string; // User-friendly name
  regex: string; // Regex pattern (stored as string)
  regexFlags: string; // Flags for the regex, must include 'g' for matchAll
  format: string; // Format string, use {MATCH} as placeholder
  styling: string[]; // ['bold', 'italic', 'underline', 'strikethrough', 'inverse']
  foregroundColor: string | null; // null = don't specify, otherwise rgb(r,g,b)
  backgroundColor: string | null; // null = don't specify, otherwise rgb(r,g,b)
  enabled: boolean; // Temporarily disable this pattern
}

export interface Toolset {
  name: string;
  allowedTools: string[] | '*';
}

export interface SubagentModelsConfig {
  plan: string | null;
  explore: string | null;
  generalPurpose: string | null;
}

export interface Settings {
  themes: Theme[];
  thinkingVerbs: ThinkingVerbsConfig;
  thinkingStyle: ThinkingStyleConfig;
  inputBox: InputBoxConfig;
  misc: MiscConfig;
  toolsets: Toolset[];
  defaultToolset: string | null;
  acceptEditsToolset: string | null;
  planModeToolset: string | null;
  subagentModels: SubagentModelsConfig;
  inputPatternHighlighters: InputPatternHighlighter[];
  inputPatternHighlightersTestText: string; // Global test text for previewing highlighters
  claudeMdAltNames: string[] | null;
  overlayDirs?: string[];
}

export interface RemoteConfig {
  sourceUrl: string;
  dateFetched: string;
  settings: Partial<Settings>;
}

export interface TweakccConfig {
  ccVersion: string;
  ccInstallationDir?: string | null; // Deprecated: only used for migration from old configs
  ccInstallationPath?: string | null;
  lastModified: string;
  changesApplied: boolean;
  settings: Settings;
  hidePiebaldAnnouncement?: boolean;
  remoteConfig?: RemoteConfig; // Cached remote config from last --config-url usage
}

export type InstallationKind = 'npm-based' | 'native-binary';

export type InstallationSource =
  | 'env-var' // TWEAKCC_CC_INSTALLATION_PATH
  | 'config' // ccInstallationPath in config.json
  | 'path' // `claude` found via PATH
  | 'search-paths'; // Found via hardcoded search paths

export interface InstallationCandidate {
  path: string;
  kind: InstallationKind;
  version: string;
}

export interface FindInstallationOptions {
  interactive: boolean; // false for --apply, true for TTY UI
}

export interface ClaudeCodeInstallationInfo {
  cliPath?: string; // Only set for NPM installs; undefined for native installs
  version: string;
  nativeInstallationPath?: string; // Path to native installation binary
  isAot?: boolean;
  source: InstallationSource; // How the installation was found
}

export interface StartupCheckInfo {
  wasUpdated: boolean;
  oldVersion: string | null;
  newVersion: string | null;
  ccInstInfo: ClaudeCodeInstallationInfo;
}

export enum MainMenuItem {
  THEMES = 'Themes',
  THINKING_VERBS = 'Thinking verbs',
  THINKING_STYLE = 'Thinking style',
  INPUT_PATTERN_HIGHLIGHTERS = 'Input pattern highlighters',
  MISC = 'Misc',
  TOOLSETS = 'Toolsets',
  SUBAGENT_MODELS = 'Subagent models',
  CLAUDE_MD_ALT_NAMES = 'CLAUDE.md alternative names',
  SYSTEM_REMINDERS = 'System reminders (injection lobotomy)',
  SKILLS = 'Skills (per-skill on/name-only/user-invocable/off)',
  BROWSER_BRIDGE = 'Better Claude in Chrome',
  VIEW_SYSTEM_PROMPTS = 'View system prompts',
  RESTORE_ORIGINAL = 'Restore original Claude Code (preserves config.json)',
  OPEN_CONFIG = 'Open config.json',
  OPEN_CLI = "Open Claude Code's cli.js",
  EXIT = 'Exit',
}
