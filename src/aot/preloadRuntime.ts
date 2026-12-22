export interface AotProxyReminderRule {
  id: string;
  chunks: string[];
  slots: string[];
  state: 'override' | 'suppressed';
  replacement: string;
}

export interface AotProxyPromptRule {
  id: string;
  chunks: string[];
  anchorIndex: number;
  outChunks: string[];
  outSlotIndices: number[];
  trimBulletOnEmpty: boolean;
}

export interface AotFffInstructionHygieneConfig {
  bashGuidance: string;
  ownedToolSuffixes: {
    Bash: readonly string[];
    Grep: readonly string[];
  };
  ownedProjectGuidance: readonly string[];
  injectBashGuidance: boolean;
}

export type GrowthBookFlagValue =
  | boolean
  | string
  | number
  | null
  | Record<string, unknown>;

export interface AotPreloadRuntimeConfig {
  tweakccVersion: string;
  proxyEnabled: boolean;
  proxyEnvKey: string | null;
  growthBookFlags: Record<string, GrowthBookFlagValue>;
  modelCapabilities: string[];
  apiTransforms: {
    noGlobalCacheScope: boolean;
    stripEmptySystemReminders: boolean;
    emptyEnvironment: boolean;
    claudemdContextOncePerConversation: boolean;
    suppressDeferredTools: boolean;
    suppressLineNumbers: boolean;
    outputStyleTurnReminder: boolean;
    compactionHighEffort: boolean;
    compactionNeedles: string[];
    fixRewindSummaryHeader?: {
      enabled: boolean;
      fromNeedles: string[];
      upToNeedles: string[];
      fullCompactionNeedles?: string[];
    };
    maxEffortDefault: boolean;
    disableAgentSummaries: boolean;
    autoModeClassifierModel: string | null;
    subagentModels: {
      plan: string | null;
      explore: string | null;
      generalPurpose: string | null;
      planNeedles?: string[];
      exploreNeedles?: string[];
      generalPurposeNeedles?: string[];
    } | null;
    refusalFallback: {
      enabled: boolean;
      routes: Record<string, string[]>;
    };
    fffInstructionHygiene: AotFffInstructionHygieneConfig | null;
    proxyReminderRules: AotProxyReminderRule[];
    proxyPromptRules?: AotProxyPromptRule[];
  };
  webFetchUserAgent: string | null;
  processHooks: {
    rgFffWrapperPath: string | null;
    fffViewerDirectory: string | null;
    fffViewerSetupSnippet: string | null;
    claudeMdAltNames: string[];
  };
  ttyHooks: {
    tmuxGraphicsPassthrough: boolean;
    filterScrollEscapeSequences: boolean;
    disableCtrlZ: boolean;
  };
}

const LINEAR_PROMPT_RULE_SOURCE = `const MAX_PROMPT_SLOT_LEN = 4096;

const applyLinearPromptRule = (text, rule) => {
  if (typeof text !== 'string' || text.length === 0) return text;
  const chunks = rule.chunks;
  const anchorIdx = rule.anchorIndex;
  const anchor = chunks[anchorIdx];
  if (!anchor || !text.includes(anchor)) return text;

  let out = text;
  let searchFrom = 0;
  let changed = false;
  let guard = 0;
  while (guard++ < 16) {
    const anchorPos = out.indexOf(anchor, searchFrom);
    if (anchorPos === -1) break;

    const starts = new Array(chunks.length);
    starts[anchorIdx] = anchorPos;
    let ok = true;

    for (let i = anchorIdx - 1; i >= 0; i--) {
      const c = chunks[i];
      const limitEnd = starts[i + 1];
      const maxStart = limitEnd - c.length;
      if (maxStart < 0) {
        ok = false;
        break;
      }
      const limitStart = Math.max(0, maxStart - MAX_PROMPT_SLOT_LEN);
      const found = out.lastIndexOf(c, maxStart);
      if (found === -1 || found < limitStart || found > maxStart) {
        ok = false;
        break;
      }
      starts[i] = found;
    }

    if (ok) {
      for (let i = anchorIdx + 1; i < chunks.length; i++) {
        const c = chunks[i];
        const prevEnd = starts[i - 1] + chunks[i - 1].length;
        const limitEnd = Math.min(out.length, prevEnd + MAX_PROMPT_SLOT_LEN + c.length);
        const found = out.indexOf(c, prevEnd);
        if (found === -1 || found + c.length > limitEnd) {
          ok = false;
          break;
        }
        starts[i] = found;
      }
    }

    if (ok && chunks.length > 1) {
      const spanStartCheck = starts[0];
      const spanEndCheck = starts[chunks.length - 1] + chunks[chunks.length - 1].length;
      for (let i = 0; i < chunks.length - 1; i++) {
        const slotText = out.slice(starts[i] + chunks[i].length, starts[i + 1]);
        if (
          (chunks[i].length >= 8 && slotText.includes(chunks[i])) ||
          (chunks[i + 1].length >= 8 && slotText.includes(chunks[i + 1]))
        ) {
          ok = false;
          break;
        }
      }
      if (
        ok &&
        chunks[0].length >= 8 &&
        out.indexOf(chunks[0], spanStartCheck + 1) !== -1 &&
        out.indexOf(chunks[0], spanStartCheck + 1) < spanEndCheck
      ) {
        ok = false;
      }
    }

    if (!ok) {
      searchFrom = anchorPos + 1;
      continue;
    }

    const slotCount = chunks.length - 1;
    const captured = new Array(slotCount);
    for (let i = 0; i < slotCount; i++) {
      captured[i] = out.slice(starts[i] + chunks[i].length, starts[i + 1]);
    }

    let rep = '';
    for (let i = 0; i < rule.outChunks.length; i++) {
      rep += rule.outChunks[i];
      if (i < rule.outSlotIndices.length) {
        rep += captured[rule.outSlotIndices[i]] || '';
      }
    }

    let spanStart = starts[0];
    let spanEnd = starts[chunks.length - 1] + chunks[chunks.length - 1].length;
    if (rule.trimBulletOnEmpty && rep.length === 0) {
      const lineStart = out.lastIndexOf('\\n', spanStart - 1) + 1;
      const linePrefix = out.slice(lineStart, spanStart);
      const afterChar = spanEnd < out.length ? out[spanEnd] : '';
      if (/^[ \\t]*-[ \\t]+$/.test(linePrefix) && (afterChar === '\\n' || afterChar === '')) {
        if (lineStart > 0 && afterChar === '\\n') {
          spanStart = lineStart - 1;
        } else if (afterChar === '\\n') {
          spanStart = lineStart;
          spanEnd = spanEnd + 1;
        } else if (lineStart > 0) {
          spanStart = lineStart - 1;
        } else {
          spanStart = lineStart;
        }
      }
    }

    let before = out.slice(0, spanStart);
    let after = out.slice(spanEnd);
    if (rule.trimBulletOnEmpty && rep.length === 0) {
      let trailingNl = 0;
      while (trailingNl < before.length && before[before.length - 1 - trailingNl] === '\\n') {
        trailingNl++;
      }
      let leadingNl = 0;
      while (leadingNl < after.length && after[leadingNl] === '\\n') {
        leadingNl++;
      }
      if (trailingNl + leadingNl > 2) {
        const drop = trailingNl + leadingNl - 2;
        const dropAfter = Math.min(leadingNl, drop);
        const dropBefore = drop - dropAfter;
        if (dropAfter > 0) after = after.slice(dropAfter);
        if (dropBefore > 0) before = before.slice(0, before.length - dropBefore);
      }
    }

    out = before + rep + after;
    searchFrom = before.length + rep.length;
  }

  return out;
};
`;

export const applyProxyPromptRule = new Function(
  `${LINEAR_PROMPT_RULE_SOURCE}\nreturn applyLinearPromptRule;`
)() as (text: string, rule: AotProxyPromptRule) => string;

export const generateAotPreloadSource = (
  config: AotPreloadRuntimeConfig
): string => {
  const serialized = JSON.stringify(config).replace(
    /[^\x20-\x7e]/g,
    ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0')
  );
  return `import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import childProcess from 'node:child_process';

const CFG = ${serialized};
const NATIVE_FETCH = typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null;
const ORIG_ANTHROPIC_BASE_URL = process.env.ANTHROPIC_BASE_URL;
const ORIG_PROXY_ENV_VAL = CFG.proxyEnvKey ? process.env[CFG.proxyEnvKey] : undefined;
const ORIG_MODEL_CAPABILITIES = process.env.CLAUDE_CODE_MODEL_CAPABILITIES;
const CLAUDE_JSON_PATH = path.join(os.homedir(), '.claude.json');
const ORIG_PROCESS_ENV = process.env;
let boundProxyUrl = null;
let boundProxyPort = 0;
let activeUpstreamBase = undefined;
let invalidUpstreamBase = null;
let injectedModelCapsValue = null;

const isValidHttpUpstreamUrl = (candidate) => {
  if (!candidate) return false;
  try {
    const parsed = new URL(candidate);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      Boolean(parsed.hostname)
    );
  } catch {
    return false;
  }
};

const isSelfProxyUrl = (candidate) => {
  if (!candidate || !boundProxyUrl) return false;
  if (candidate === boundProxyUrl) return true;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const effectivePort =
      parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
    if (!boundProxyPort || effectivePort !== String(boundProxyPort)) {
      return false;
    }
    const host = parsed.hostname.toLowerCase().replace(/\\.+$/, '');
    return (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host === '0.0.0.0' ||
      host.startsWith('127.') ||
      host === '[::1]' ||
      host === '::1' ||
      host === '[::]' ||
      /^\\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\\]$/.test(host)
    );
  } catch {
    return false;
  }
};

if (
  typeof ORIG_ANTHROPIC_BASE_URL === 'string' &&
  ORIG_ANTHROPIC_BASE_URL.trim().length > 0
) {
  const trimmedOrig = ORIG_ANTHROPIC_BASE_URL.trim();
  if (isValidHttpUpstreamUrl(trimmedOrig)) {
    activeUpstreamBase = trimmedOrig;
  } else {
    invalidUpstreamBase = trimmedOrig;
  }
}

const hasConfiguredUpstream = () =>
  activeUpstreamBase !== undefined || invalidUpstreamBase !== null;

const applyBaseUrlWrite = (val) => {
  if (val === undefined || val === null || String(val).trim() === '') {
    activeUpstreamBase = undefined;
    invalidUpstreamBase = null;
    delete ORIG_PROCESS_ENV.ANTHROPIC_BASE_URL;
    return true;
  }
  const trimmed = String(val).trim();
  if (isSelfProxyUrl(trimmed)) {
    if (boundProxyUrl && hasConfiguredUpstream()) {
      ORIG_PROCESS_ENV.ANTHROPIC_BASE_URL = boundProxyUrl;
    } else {
      delete ORIG_PROCESS_ENV.ANTHROPIC_BASE_URL;
    }
    return true;
  }
  if (!isValidHttpUpstreamUrl(trimmed)) {
    activeUpstreamBase = undefined;
    invalidUpstreamBase = trimmed;
    if (boundProxyUrl) {
      ORIG_PROCESS_ENV.ANTHROPIC_BASE_URL = boundProxyUrl;
    }
    return true;
  }
  activeUpstreamBase = trimmed;
  invalidUpstreamBase = null;
  if (boundProxyUrl) {
    ORIG_PROCESS_ENV.ANTHROPIC_BASE_URL = boundProxyUrl;
  }
  return true;
};

const syncDirectEnvWrite = () => {
  if (!boundProxyUrl) return;
  const raw = ORIG_PROCESS_ENV.ANTHROPIC_BASE_URL;
  if (typeof raw === 'string' && raw !== boundProxyUrl) {
    applyBaseUrlWrite(raw);
  } else if (raw === undefined && hasConfiguredUpstream()) {
    activeUpstreamBase = undefined;
    invalidUpstreamBase = null;
  }
};

const resolveUpstreamTarget = () => {
  syncDirectEnvWrite();
  if (invalidUpstreamBase !== null) {
    return { error: 'Invalid ANTHROPIC_BASE_URL: ' + invalidUpstreamBase };
  }
  if (activeUpstreamBase !== undefined) {
    if (isSelfProxyUrl(activeUpstreamBase)) {
      return { error: 'ANTHROPIC_BASE_URL points to tweakcc loopback proxy' };
    }
    return { base: activeUpstreamBase.replace(/\\/+$/, '') };
  }
  return { base: 'https://api.anthropic.com' };
};

const installAnthropicBaseUrlHook = (proxyUrl) => {
  if (hasConfiguredUpstream()) {
    ORIG_PROCESS_ENV.ANTHROPIC_BASE_URL = proxyUrl;
  } else if (ORIG_ANTHROPIC_BASE_URL !== undefined) {
    delete ORIG_PROCESS_ENV.ANTHROPIC_BASE_URL;
  }
  try {
    const envProxy = new Proxy(ORIG_PROCESS_ENV, {
      get(target, prop) {
        if (prop === 'ANTHROPIC_BASE_URL') {
          syncDirectEnvWrite();
          return hasConfiguredUpstream() ? proxyUrl : undefined;
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
      set(target, prop, value) {
        if (prop === 'ANTHROPIC_BASE_URL') {
          return applyBaseUrlWrite(value);
        }
        target[prop] = value;
        return true;
      },
      defineProperty(target, prop, descriptor) {
        if (prop === 'ANTHROPIC_BASE_URL' && descriptor && 'value' in descriptor) {
          return applyBaseUrlWrite(descriptor.value);
        }
        return Reflect.defineProperty(target, prop, descriptor);
      },
      deleteProperty(target, prop) {
        if (prop === 'ANTHROPIC_BASE_URL') {
          activeUpstreamBase = undefined;
          invalidUpstreamBase = null;
        }
        return delete target[prop];
      },
      has(target, prop) {
        if (prop === 'ANTHROPIC_BASE_URL') {
          syncDirectEnvWrite();
          return hasConfiguredUpstream();
        }
        return prop in target;
      },
      getOwnPropertyDescriptor(target, prop) {
        if (prop === 'ANTHROPIC_BASE_URL') {
          syncDirectEnvWrite();
          if (!hasConfiguredUpstream()) return undefined;
          return {
            configurable: true,
            enumerable: true,
            writable: true,
            value: proxyUrl,
          };
        }
        return Object.getOwnPropertyDescriptor(target, prop);
      },
    });
    Object.defineProperty(process, 'env', {
      configurable: true,
      enumerable: true,
      writable: true,
      value: envProxy,
    });
    if (typeof Bun !== 'undefined') {
      try {
        Object.defineProperty(Bun, 'env', {
          configurable: true,
          enumerable: true,
          writable: true,
          value: envProxy,
        });
      } catch {}
    }
    return true;
  } catch {
    return false;
  }
};

const applyModelCapabilitiesEnv = () => {
  const caps = CFG.modelCapabilities || [];
  if (caps.length === 0) return;
  const existing = (ORIG_MODEL_CAPABILITIES || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const existingSet = new Set(existing);
  const next = [...existing];
  for (const cap of caps) {
    if (!existingSet.has(cap) && !existingSet.has('-' + cap)) {
      next.push(cap);
    }
  }
  if (next.length > 0) {
    const joined = next.join(',');
    if (joined !== ORIG_MODEL_CAPABILITIES) {
      process.env.CLAUDE_CODE_MODEL_CAPABILITIES = joined;
      injectedModelCapsValue = joined;
    }
  }
};

const scrubbedEnv = (env) => {
  const inherited = !env || typeof env !== 'object';
  const src = inherited ? { ...process.env } : { ...env };
  if (boundProxyUrl && CFG.proxyEnvKey) {
    if (inherited || src[CFG.proxyEnvKey] === boundProxyUrl) {
      if (ORIG_PROXY_ENV_VAL === undefined) delete src[CFG.proxyEnvKey];
      else src[CFG.proxyEnvKey] = ORIG_PROXY_ENV_VAL;
    }
  }
  syncDirectEnvWrite();
  if (boundProxyUrl && src.ANTHROPIC_BASE_URL === boundProxyUrl) {
    const restored =
      activeUpstreamBase !== undefined
        ? activeUpstreamBase
        : invalidUpstreamBase !== null
          ? invalidUpstreamBase
          : undefined;
    if (restored === undefined) delete src.ANTHROPIC_BASE_URL;
    else src.ANTHROPIC_BASE_URL = restored;
  }
  if (injectedModelCapsValue !== null) {
    if (inherited || src.CLAUDE_CODE_MODEL_CAPABILITIES === injectedModelCapsValue) {
      if (ORIG_MODEL_CAPABILITIES === undefined) delete src.CLAUDE_CODE_MODEL_CAPABILITIES;
      else src.CLAUDE_CODE_MODEL_CAPABILITIES = ORIG_MODEL_CAPABILITIES;
    }
  }
  return src;
};

const quotePosix = (val) => "'" + String(val).replaceAll("'", "'\\\\''") + "'";

const buildFffBashInject = () => {
  const wrapper = CFG.processHooks.rgFffWrapperPath;
  if (!wrapper) return null;
  const q = quotePosix(wrapper);
  const shellSetup =
    'if [ -x ' + q + ' ]; then export RG_FFF_SESSION=' + process.pid +
    '; unalias fff 2>/dev/null || true; fff() { ' + q + ' "$@"; }; ' +
    q + ' --warmup "$PWD" >/dev/null 2>&1 || true; fi';
  const viewerSetup = CFG.processHooks.fffViewerSetupSnippet;
  return viewerSetup ? shellSetup + ' && ' + viewerSetup : shellSetup;
};

const FFF_BASH_INJECT = buildFffBashInject();

const POSIX_SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh']);

const FFF_EVAL_MARKERS = [
  { token: ' && { eval ', joiner: ' && ' },
  { token: ' && eval ', joiner: ' && ' },
  { token: '; { eval ', joiner: '; ' },
  { token: '; eval ', joiner: '; ' },
  { token: '\\n{ eval ', joiner: '\\n' },
  { token: '\\neval ', joiner: '\\n' },
];

const injectFffIntoBashScript = (script) => {
  if (!FFF_BASH_INJECT || typeof script !== 'string') return script;
  if (!script.includes('pwd -P >|') || script.includes('RG_FFF_SESSION=')) return script;
  let best = null;
  for (const m of FFF_EVAL_MARKERS) {
    const idx = script.indexOf(m.token);
    if (idx >= 0 && (best === null || idx < best.idx)) {
      best = { idx, joiner: m.joiner };
    }
  }
  if (best !== null) {
    return script.slice(0, best.idx) + best.joiner + FFF_BASH_INJECT + script.slice(best.idx);
  }
  if (script.startsWith('{ eval ') || script.startsWith('eval ')) {
    return FFF_BASH_INJECT + ' && ' + script;
  }
  return script;
};

const rewriteSpawnArgv = (argv) => {
  if (!Array.isArray(argv) || argv.length === 0) return argv;
  const first = rewriteCommand(argv[0]);
  const out = [first, ...argv.slice(1)];
  if (!FFF_BASH_INJECT || typeof first !== 'string') return out;
  const base = path.basename(first);
  if (!POSIX_SHELLS.has(base)) return out;
  for (let i = 1; i + 1 < out.length; i++) {
    const flag = out[i];
    if (typeof flag === 'string' && /^-[a-zA-Z]*c$/.test(flag)) {
      out[i + 1] = injectFffIntoBashScript(out[i + 1]);
      break;
    }
  }
  return out;
};

const isRipgrepBinary = (cmd) => {
  if (typeof cmd !== 'string') return false;
  const base = path.basename(cmd);
  return base === 'rg' || base === 'rg.exe';
};

const rewriteCommand = (cmd) => {
  if (CFG.processHooks.rgFffWrapperPath && isRipgrepBinary(cmd)) {
    return CFG.processHooks.rgFffWrapperPath;
  }
  return cmd;
};

const wrapBunSpawnArgs = (cmd, opts) => {
  if (Array.isArray(cmd) && cmd.length > 0) {
    return [rewriteSpawnArgv(cmd), { ...(opts || {}), env: scrubbedEnv(opts && opts.env) }];
  }
  if (cmd && typeof cmd === 'object' && Array.isArray(cmd.cmd)) {
    return [
      { ...cmd, cmd: rewriteSpawnArgv(cmd.cmd), env: scrubbedEnv(cmd.env) },
      opts,
    ];
  }
  return [cmd, opts];
};

const patchSpawnApis = () => {
  if (typeof Bun !== 'undefined' && typeof Bun.spawn === 'function') {
    const origSpawn = Bun.spawn.bind(Bun);
    try {
      Bun.spawn = function tweakccBunSpawn(cmd, opts) {
        const [nextCmd, nextOpts] = wrapBunSpawnArgs(cmd, opts);
        return origSpawn(nextCmd, nextOpts);
      };
    } catch {}
  }

  if (typeof Bun !== 'undefined' && typeof Bun.spawnSync === 'function') {
    const origSpawnSync = Bun.spawnSync.bind(Bun);
    try {
      Bun.spawnSync = function tweakccBunSpawnSync(cmd, opts) {
        const [nextCmd, nextOpts] = wrapBunSpawnArgs(cmd, opts);
        return origSpawnSync(nextCmd, nextOpts);
      };
    } catch {}
  }

  for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync']) {
    const orig = childProcess[name];
    if (typeof orig !== 'function') continue;
    try {
      childProcess[name] = function tweakccCpWrapped(file, args, options, cb) {
        if (Array.isArray(args)) {
          const rewritten = rewriteSpawnArgv([file, ...args]);
          const nextFile = rewritten[0];
          const nextArgs = rewritten.slice(1);
          if (typeof options === 'function') {
            return orig.call(this, nextFile, nextArgs, { env: scrubbedEnv(undefined) }, options);
          }
          const nextOpts = { ...(options || {}), env: scrubbedEnv(options && options.env) };
          return cb !== undefined
            ? orig.call(this, nextFile, nextArgs, nextOpts, cb)
            : orig.call(this, nextFile, nextArgs, nextOpts);
        }
        const nextFile = rewriteCommand(file);
        if (typeof args === 'function') {
          return orig.call(this, nextFile, { env: scrubbedEnv(undefined) }, args);
        }
        const nextOpts = { ...(args || {}), env: scrubbedEnv(args && args.env) };
        return options !== undefined
          ? orig.call(this, nextFile, nextOpts, options)
          : orig.call(this, nextFile, nextOpts);
      };
    } catch {}
  }

  for (const name of ['exec', 'execSync']) {
    const orig = childProcess[name];
    if (typeof orig !== 'function') continue;
    try {
      childProcess[name] = function tweakccExecWrapped(command, options, cb) {
        if (typeof options === 'function') {
          return orig.call(this, command, { env: scrubbedEnv(undefined) }, options);
        }
        const nextOpts = { ...(options || {}), env: scrubbedEnv(options && options.env) };
        return cb !== undefined
          ? orig.call(this, command, nextOpts, cb)
          : orig.call(this, command, nextOpts);
      };
    } catch {}
  }
};

const patchGrowthBookJson = (text) => {
  try {
    const data = JSON.parse(text);
    if (!data || typeof data !== 'object') return text;
    if (!data.cachedGrowthBookFeatures || typeof data.cachedGrowthBookFeatures !== 'object') {
      data.cachedGrowthBookFeatures = {};
    }
    let changed = false;
    for (const [k, v] of Object.entries(CFG.growthBookFlags)) {
      const prev = data.cachedGrowthBookFeatures[k];
      const same =
        v !== null && typeof v === 'object'
          ? JSON.stringify(prev) === JSON.stringify(v)
          : prev === v;
      if (!same) {
        data.cachedGrowthBookFeatures[k] = v;
        changed = true;
      }
    }
    return changed ? JSON.stringify(data) : text;
  } catch {
    return text;
  }
};

const patchFsApis = () => {
  const hasFlags = Object.keys(CFG.growthBookFlags).length > 0;
  const altNames = CFG.processHooks.claudeMdAltNames || [];
  if (!hasFlags && altNames.length === 0) return;

  const isClaudeJson = (p) => {
    if (typeof p !== 'string') return false;
    return path.resolve(p) === CLAUDE_JSON_PATH;
  };

  const resolveAltClaudeMd = (p) => {
    if (altNames.length === 0 || typeof p !== 'string') return null;
    if (path.basename(p) !== 'CLAUDE.md') return null;
    const dir = path.dirname(p);
    for (const alt of altNames) {
      const candidate = path.join(dir, alt);
      try {
        if (fs.existsSync(candidate)) return candidate;
      } catch {}
    }
    return null;
  };

  const maybePatchReadResult = (p, res) => {
    if (!hasFlags || !isClaudeJson(p)) return res;
    if (typeof res === 'string') return patchGrowthBookJson(res);
    if (Buffer.isBuffer(res)) {
      return Buffer.from(patchGrowthBookJson(res.toString('utf8')), 'utf8');
    }
    return res;
  };

  const origReadFileSync = fs.readFileSync.bind(fs);
  fs.readFileSync = function tweakccReadFileSync(p, opts) {
    try {
      return maybePatchReadResult(p, origReadFileSync(p, opts));
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        const alt = resolveAltClaudeMd(p);
        if (alt) return origReadFileSync(alt, opts);
      }
      throw err;
    }
  };

  const origPromisesReadFile = fs.promises.readFile.bind(fs.promises);
  fs.promises.readFile = async function tweakccPromisesReadFile(p, opts) {
    try {
      return maybePatchReadResult(p, await origPromisesReadFile(p, opts));
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        const alt = resolveAltClaudeMd(p);
        if (alt) return origPromisesReadFile(alt, opts);
      }
      throw err;
    }
  };
};

const patchGlobalFetch = () => {
  if (typeof globalThis.fetch !== 'function') return;
  const origFetch = globalThis.fetch.bind(globalThis);
  const hasFlags = Object.keys(CFG.growthBookFlags).length > 0;
  const customUa = CFG.webFetchUserAgent;
  if (!hasFlags && !customUa) return;

  globalThis.fetch = async function tweakccFetch(input, init) {
    const urlStr = typeof input === 'string' ? input : input && input.url ? input.url : '';
    let nextInit = init;
    if (customUa && urlStr && !urlStr.startsWith('http://127.0.0.1:') && !urlStr.includes('api.anthropic.com')) {
      const headers = new Headers(init && init.headers ? init.headers : (input instanceof Request ? input.headers : undefined));
      if (!headers.has('user-agent') || /claude/i.test(headers.get('user-agent') || '')) {
        headers.set('user-agent', customUa);
      }
      nextInit = { ...(init || {}), headers };
    }
    const resp = await origFetch(input, nextInit);
    if (hasFlags && urlStr.includes('/api/eval/sdk-')) {
      try {
        const clone = resp.clone();
        const json = await clone.json();
        if (json && typeof json === 'object' && json.features && typeof json.features === 'object') {
          for (const [k, v] of Object.entries(CFG.growthBookFlags)) {
            json.features[k] = { defaultValue: v };
          }
          const headers = new Headers(resp.headers);
          headers.delete('content-length');
          headers.delete('content-encoding');
          return new Response(JSON.stringify(json), {
            status: resp.status,
            statusText: resp.statusText,
            headers,
          });
        }
      } catch {}
    }
    return resp;
  };
};

const patchTtyApis = () => {
  if (CFG.ttyHooks.disableCtrlZ) {
    try {
      process.on('SIGTSTP', () => {});
    } catch {}
  }

  const origStdoutWrite = process.stdout.write.bind(process.stdout);
  if (CFG.ttyHooks.tmuxGraphicsPassthrough && process.env.TMUX) {
    process.stdout.write = function tweakccStdoutWrite(chunk, encoding, cb) {
      if (typeof chunk === 'string' && (chunk.includes('\\x1b_G') || chunk.includes('\\x1b]1337;'))) {
        const wrapped = '\\x1bPtmux;' + chunk.replace(/\\x1b/g, '\\x1b\\x1b') + '\\x1b\\\\';
        return origStdoutWrite(wrapped, encoding, cb);
      }
      return origStdoutWrite(chunk, encoding, cb);
    };
  }

  if (CFG.ttyHooks.filterScrollEscapeSequences && process.stdin) {
    const origEmit = process.stdin.emit.bind(process.stdin);
    process.stdin.emit = function tweakccStdinEmit(event, ...args) {
      if (event === 'data' && args.length > 0) {
        const str = Buffer.isBuffer(args[0]) ? args[0].toString('utf8') : String(args[0]);
        const filtered = str.replace(/\\x1b\\[<\\d+;\\d+;\\d+[Mm]/g, '');
        if (filtered.length === 0) return false;
        if (filtered !== str) {
          args[0] = Buffer.isBuffer(args[0]) ? Buffer.from(filtered, 'utf8') : filtered;
        }
      }
      return origEmit(event, ...args);
    };
  }
};

const isStandaloneSystemReminderBlock = (text) => {
  if (typeof text !== 'string') return false;
  const trimmed = text.trim();
  return (
    trimmed.startsWith('<system-reminder>') &&
    trimmed.endsWith('</system-reminder>') &&
    trimmed.indexOf('</system-reminder>') === trimmed.length - '</system-reminder>'.length
  );
};

const matchReminderTemplate = (inner, rule) => {
  const chunks = rule.chunks || [];
  const slots = rule.slots || [];
  if (chunks.length === 0) return null;
  const trimmed = inner.trim();
  if (slots.length === 0) {
    return trimmed === chunks[0].trim() ? {} : null;
  }
  const first = chunks[0];
  if (first.length > 0 && !trimmed.startsWith(first)) return null;
  let cursor = first.length;
  const captured = {};
  for (let i = 0; i < slots.length; i++) {
    const nextChunk = chunks[i + 1] || '';
    if (nextChunk.length === 0) {
      if (i === slots.length - 1) {
        captured[slots[i]] = trimmed.slice(cursor);
        cursor = trimmed.length;
      } else {
        captured[slots[i]] = '';
      }
      continue;
    }
    const foundAt =
      i === slots.length - 1
        ? trimmed.lastIndexOf(nextChunk)
        : trimmed.indexOf(nextChunk, cursor);
    if (foundAt < cursor) return null;
    captured[slots[i]] = trimmed.slice(cursor, foundAt);
    cursor = foundAt + nextChunk.length;
  }
  if (cursor !== trimmed.length) return null;
  return captured;
};

const renderReminderOverride = (template, captured) =>
  template.replace(/\\{\\{([a-zA-Z0-9_]+)\\}\\}/g, (_, key) =>
    Object.prototype.hasOwnProperty.call(captured, key) ? captured[key] : ''
  );

${LINEAR_PROMPT_RULE_SOURCE}
const applyProxyPromptRulesToText = (text) => {
  if (typeof text !== 'string' || text.length === 0) return text;
  const rules = CFG.apiTransforms.proxyPromptRules || [];
  if (rules.length === 0) return text;
  let out = text;
  for (let i = 0; i < rules.length; i++) {
    out = applyLinearPromptRule(out, rules[i]);
  }
  return out;
};

const SCHEMA_MAP_KEYS = ['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas'];
const SCHEMA_OBJ_KEYS = ['additionalProperties', 'items', 'additionalItems', 'not', 'if', 'then', 'else'];
const SCHEMA_ARR_KEYS = ['prefixItems', 'anyOf', 'oneOf', 'allOf'];

const applyProxyPromptRulesToSchema = (node, depth = 0) => {
  if (!node || typeof node !== 'object' || Array.isArray(node) || depth > 16) return;
  if (typeof node.description === 'string') {
    node.description = applyProxyPromptRulesToText(node.description);
  }
  for (let i = 0; i < SCHEMA_MAP_KEYS.length; i++) {
    const mapVal = node[SCHEMA_MAP_KEYS[i]];
    if (mapVal && typeof mapVal === 'object' && !Array.isArray(mapVal)) {
      for (const propKey of Object.keys(mapVal)) {
        applyProxyPromptRulesToSchema(mapVal[propKey], depth + 1);
      }
    }
  }
  for (let i = 0; i < SCHEMA_OBJ_KEYS.length; i++) {
    const sub = node[SCHEMA_OBJ_KEYS[i]];
    if (sub && typeof sub === 'object') {
      if (Array.isArray(sub)) {
        for (let j = 0; j < sub.length; j++) {
          applyProxyPromptRulesToSchema(sub[j], depth + 1);
        }
      } else {
        applyProxyPromptRulesToSchema(sub, depth + 1);
      }
    }
  }
  for (let i = 0; i < SCHEMA_ARR_KEYS.length; i++) {
    const arr = node[SCHEMA_ARR_KEYS[i]];
    if (Array.isArray(arr)) {
      for (let j = 0; j < arr.length; j++) {
        applyProxyPromptRulesToSchema(arr[j], depth + 1);
      }
    }
  }
};

let cachedCustomOutputStyles = null;

const loadCustomOutputStyleReminders = () => {
  if (cachedCustomOutputStyles !== null) return cachedCustomOutputStyles;
  const map = new Map();
  const dirs = [
    path.join(os.homedir(), '.claude', 'output-styles'),
    path.join(process.cwd(), '.claude', 'output-styles'),
  ];
  for (const dir of dirs) {
    let entries;
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const file of entries) {
      if (!file.endsWith('.md')) continue;
      let raw;
      try {
        raw = fs.readFileSync(path.join(dir, file), 'utf8');
      } catch {
        continue;
      }
      const fmMatch = raw.match(/^---\\r?\\n([\\s\\S]*?)\\r?\\n---/);
      const stem = file.slice(0, -3);
      let name = stem;
      let turnReminder = null;
      if (fmMatch) {
        const lines = fmMatch[1].split(/\\r?\\n/);
        for (let i = 0; i < lines.length; i++) {
          const kv = lines[i].match(/^\\s*([a-zA-Z0-9_-]+)\\s*:\\s*(.*?)\\s*$/);
          if (!kv) continue;
          const k = kv[1].toLowerCase();
          let val = kv[2].trim();
          if ((k === 'turn-reminder' || k === 'turnreminder') && (val === '>' || val === '|-' || val === '>-' || val === '|')) {
            const blockLines = [];
            while (i + 1 < lines.length && /^[ \\t]+/.test(lines[i + 1])) {
              i++;
              blockLines.push(lines[i].trim());
            }
            val = blockLines.join(val.startsWith('|') ? '\\n' : ' ').trim();
          } else {
            val = val.replace(/^["']|["']$/g, '').trim();
          }
          if (k === 'name' && val) name = val;
          if ((k === 'turn-reminder' || k === 'turnreminder') && val) {
            turnReminder = val;
          }
        }
      }
      map.set(name.toLowerCase(), turnReminder);
      map.set(stem.toLowerCase(), turnReminder);
    }
  }
  cachedCustomOutputStyles = map;
  return map;
};

const transformSystemReminderBlock = (text, seenClaudeMd, hasBashTool) => {
  const trimmed = text.trim();
  let inner = trimmed.slice('<system-reminder>'.length, -'</system-reminder>'.length);
  const t = CFG.apiTransforms;

  if (t.stripEmptySystemReminders && inner.trim().length === 0) {
    return null;
  }
  if (t.suppressDeferredTools && inner.includes('The following deferred tools are now available')) {
    return null;
  }
  if (
    t.claudemdContextOncePerConversation &&
    inner.includes('As you answer the user\\'s questions, you can use the following context:')
  ) {
    const sig = crypto.createHash('md5').update(inner).digest('hex');
    if (seenClaudeMd.has(sig)) return null;
    seenClaudeMd.add(sig);
  }
  if (t.outputStyleTurnReminder) {
    const osMatch = inner
      .trim()
      .match(/^(.+?) output style is active\\.\\s+([\\s\\S]+)$/);
    if (osMatch) {
      const styleName = osMatch[1];
      const styles = loadCustomOutputStyleReminders();
      const custom = styles.get(styleName.toLowerCase());
      if (custom) {
        return '<system-reminder>\\n' + styleName + ' output style is active. ' + custom + '\\n</system-reminder>';
      }
    }
  }
  if (
    t.fffInstructionHygiene &&
    t.fffInstructionHygiene.injectBashGuidance &&
    hasBashTool &&
    inner.includes('search with grep and find')
  ) {
    inner = inner.replace('search with grep and find', 'search following the Bash tool description');
    return '<system-reminder>' + inner + '</system-reminder>';
  }
  for (const rule of t.proxyReminderRules || []) {
    const matched = matchReminderTemplate(inner, rule);
    if (matched !== null) {
      if (rule.state === 'suppressed') return null;
      const rendered = renderReminderOverride(rule.replacement, matched).trim();
      if (rendered.length === 0) return null;
      return '<system-reminder>\\n' + rendered + '\\n</system-reminder>';
    }
  }
  return text;
};

const transformRoleSystemText = (text) => {
  if (typeof text !== 'string' || text.length === 0) return text;
  const t = CFG.apiTransforms;
  let out = applyProxyPromptRulesToText(text);

  if (t.emptyEnvironment) {
    out = out.replace(/^# Environment[ \\t]*(?:\\n[ \\t]*-[ \\t]*)*\\n*(?=\\n\\n|$)/, '');
    out = out.replace(/\\n\\n# Environment[ \\t]*(?:\\n[ \\t]*-[ \\t]*)*(?=\\n\\n|$)/g, '');
  }

  if (t.suppressDeferredTools) {
    out = out.replace(
      /(?:^|\\n\\n)The following deferred tools are now available[\\s\\S]*?(?=\\n\\n(?:Available agent types|# MCP Server Instructions|The following skills|# )|$)/g,
      ''
    );
  }

  for (const rule of t.proxyReminderRules || []) {
    if (rule.id === 'agent-listing') {
      if (rule.state === 'suppressed') {
        out = out.replace(
          /(?:^|\\n\\n)Available agent types for the Agent tool:[\\s\\S]*?(?=\\n\\n(?:# MCP Server Instructions|The following skills|# )|$)/g,
          ''
        );
        out = out.replace(
          /(?:^|\\n\\n)When you launch multiple agents for independent work[^\\n]*/g,
          ''
        );
      } else if (!rule.replacement.includes('{{concurrency_note}}')) {
        out = out.replace(
          /(?:^|\\n\\n)When you launch multiple agents for independent work[^\\n]*/g,
          ''
        );
      }
    } else if (rule.id === 'mcp-instructions' && rule.state === 'suppressed') {
      out = out.replace(
        /(?:^|\\n\\n)# MCP Server Instructions[\\s\\S]*?(?=\\n\\n(?:The following skills|# (?!#))|$)/g,
        ''
      );
    } else if (rule.id === 'skills-listing' && rule.state === 'suppressed') {
      out = out.replace(
        /(?:^|\\n\\n)The following skills are available for use with the Skill tool:[\\s\\S]*?(?=\\n\\n# |$)/g,
        ''
      );
    }
  }

  if (t.outputStyleTurnReminder && out.includes(' output style is active.')) {
    out = out.replace(/^([^\\n]+?) output style is active\\.\\s+([^\\n]+)$/gm, (full, styleName) => {
      const styles = loadCustomOutputStyleReminders();
      const custom = styles.get(styleName.trim().toLowerCase());
      return custom ? styleName.trim() + ' output style is active. ' + custom : full;
    });
  }

  out = out.replace(/\\n{3,}/g, '\\n\\n').trim();
  return out;
};

const BUILT_IN_COMPACTION_NEEDLES = [
  'your task is to create a detailed summary of the conversation',
  'your task is to create a detailed summary of the recent portion',
  'this summary will be placed at the start of a continuing session',
  'summarize the earlier part of this conversation.',
  'the conversation is provided inside <conversation> tags',
  'helpful ai assistant tasked with summarizing conversations',
  'this conversation is being compacted. your summary replaces everything above:',
  'you are summarizing after a deliberate rewind, not a context overflow:',
  'your summary must be formatted using <analysis> and <summary> xml tags',
  'for this reply only: write what the instructions above ask for, with the summary inside <summary>',
];

const REWIND_NOTE_MARKER = 'This summary comes from a rewind';
const REWIND_FROM_NOTE =
  'This summary comes from a rewind at your request, not a context overflow: it captures the later work you chose to carry forward, and the messages above are intact.';
const REWIND_UP_TO_NOTE =
  'This summary comes from a rewind at your request, not a context overflow: it covers the earlier portion up to your selected point, and the recent messages are kept intact.';
const BUILT_IN_FULL_COMPACTION_NEEDLES = [
  'your task is to create a detailed summary of the conversation so far',
  'this conversation is being compacted. your summary replaces everything above:',
];
const BUILT_IN_REWIND_FROM_NEEDLES = [
  'your task is to create a detailed summary of the recent portion of the conversation',
  'you are summarizing after a deliberate rewind, not a context overflow:',
];
const BUILT_IN_REWIND_UP_TO_NEEDLES = [
  'this summary will be placed at the start of a continuing session',
  'summarize the earlier part of this conversation. your summary replaces it at the start of a continuing session',
];

const stripReadToolLineNumbers = (text) => {
  if (typeof text !== 'string' || text.length === 0) return text;
  return text.replace(/(^|\\n) *\\d+[\\u2192\\t]/g, '$1');
};

const transformApiRequestPayload = (body) => {
  if (!body || typeof body !== 'object') {
    return { body, shortCircuit: null, shortCircuitStream: false, rewindDirection: null };
  }
  const t = CFG.apiTransforms;

  if (t.noGlobalCacheScope && Array.isArray(body.system)) {
    for (const block of body.system) {
      if (block && typeof block === 'object' && block.cache_control && block.cache_control.scope === 'global') {
        delete block.cache_control.scope;
      }
    }
  }

  if (Array.isArray(t.proxyPromptRules) && t.proxyPromptRules.length > 0) {
    if (typeof body.system === 'string') {
      body.system = applyProxyPromptRulesToText(body.system);
    } else if (Array.isArray(body.system)) {
      for (const block of body.system) {
        if (block && typeof block === 'object' && typeof block.text === 'string') {
          block.text = applyProxyPromptRulesToText(block.text);
        }
      }
    }
    if (Array.isArray(body.tools)) {
      for (const tool of body.tools) {
        if (!tool || typeof tool !== 'object') continue;
        if (typeof tool.description === 'string') {
          tool.description = applyProxyPromptRulesToText(tool.description);
        }
        if (tool.input_schema && typeof tool.input_schema === 'object') {
          applyProxyPromptRulesToSchema(tool.input_schema, 0);
        }
      }
    }
  }

  if (t.emptyEnvironment && Array.isArray(body.system)) {
    for (const block of body.system) {
      if (block && typeof block === 'object' && typeof block.text === 'string') {
        if (block.text.includes('<env>')) {
          block.text = block.text.replace(/<env>\\s*<\\/env>/g, '');
        }
        if (block.text.includes('# Environment')) {
          block.text = block.text.replace(
            /(?:^|\\n\\n)# Environment[ \\t]*(?:\\n[ \\t]*-[ \\t]*)*(?=\\n\\n|$)/g,
            ''
          );
        }
      }
    }
  }

  const hasBashTool =
    Array.isArray(body.tools) &&
    body.tools.some((tool) => tool && typeof tool === 'object' && tool.name === 'Bash');

  if (t.fffInstructionHygiene) {
    const fff = t.fffInstructionHygiene;
    if (Array.isArray(body.system)) {
      for (const block of body.system) {
        if (block && typeof block === 'object' && typeof block.text === 'string') {
          for (const owned of fff.ownedProjectGuidance || []) {
            if (owned && block.text.includes(owned)) {
              block.text = block.text.replaceAll(owned, '');
            }
          }
        }
      }
    }
    if (Array.isArray(body.tools)) {
      for (const tool of body.tools) {
        if (!tool || typeof tool !== 'object' || typeof tool.description !== 'string') continue;
        const suffixes = fff.ownedToolSuffixes && fff.ownedToolSuffixes[tool.name];
        if (Array.isArray(suffixes)) {
          let desc = tool.description;
          for (const ending of suffixes) {
            if (ending) desc = desc.replaceAll(ending, '');
          }
          tool.description = desc;
        }
        if (tool.name === 'Bash' && fff.injectBashGuidance && fff.bashGuidance) {
          const suffix = '\\n\\n' + fff.bashGuidance;
          tool.description = tool.description.replaceAll(suffix, '') + suffix;
        }
      }
    }
  }

  const seenClaudeMd = new Set();

  const readToolUseIds = new Set();
  if (t.suppressLineNumbers && Array.isArray(body.messages)) {
    for (const msg of body.messages) {
      if (!msg || msg.role !== 'assistant' || !Array.isArray(msg.content)) continue;
      for (const item of msg.content) {
        if (item && item.type === 'tool_use' && item.name === 'Read' && typeof item.id === 'string') {
          readToolUseIds.add(item.id);
        }
      }
    }
  }

  if (Array.isArray(body.messages)) {
    const nextMessages = [];
    for (const msg of body.messages) {
      if (!msg) {
        nextMessages.push(msg);
        continue;
      }
      if (msg.role === 'system') {
        if (typeof msg.content === 'string') {
          const updated = transformRoleSystemText(msg.content);
          if (updated.length > 0) nextMessages.push({ ...msg, content: updated });
        } else if (Array.isArray(msg.content)) {
          const keptSys = [];
          for (const item of msg.content) {
            if (item && item.type === 'text' && typeof item.text === 'string') {
              const updated = transformRoleSystemText(item.text);
              if (updated.length > 0) keptSys.push({ ...item, text: updated });
            } else {
              keptSys.push(item);
            }
          }
          if (keptSys.length > 0) nextMessages.push({ ...msg, content: keptSys });
        } else {
          nextMessages.push(msg);
        }
        continue;
      }
      if (msg.role === 'user' && Array.isArray(msg.content)) {
        let hasNonReminderContent = false;
        let lastTextIndex = -1;
        for (let idx = 0; idx < msg.content.length; idx++) {
          const item = msg.content[idx];
          if (item && item.type === 'text') {
            lastTextIndex = idx;
            if (!isStandaloneSystemReminderBlock(item.text)) {
              hasNonReminderContent = true;
            }
          } else {
            hasNonReminderContent = true;
          }
        }
        const protectedUserIdx = !hasNonReminderContent ? lastTextIndex : -1;
        const kept = [];
        for (let idx = 0; idx < msg.content.length; idx++) {
          const item = msg.content[idx];
          if (
            t.suppressLineNumbers &&
            item &&
            item.type === 'tool_result' &&
            typeof item.tool_use_id === 'string' &&
            readToolUseIds.has(item.tool_use_id)
          ) {
            if (typeof item.content === 'string') {
              kept.push({ ...item, content: stripReadToolLineNumbers(item.content) });
            } else if (Array.isArray(item.content)) {
              kept.push({
                ...item,
                content: item.content.map((part) =>
                  part && part.type === 'text' && typeof part.text === 'string'
                    ? { ...part, text: stripReadToolLineNumbers(part.text) }
                    : part
                ),
              });
            } else {
              kept.push(item);
            }
            continue;
          }
          if (
            idx !== protectedUserIdx &&
            item &&
            item.type === 'text' &&
            isStandaloneSystemReminderBlock(item.text)
          ) {
            const next = transformSystemReminderBlock(item.text, seenClaudeMd, hasBashTool);
            if (next !== null) kept.push({ ...item, text: next });
          } else {
            kept.push(item);
          }
        }
        msg.content = kept;
      }
      nextMessages.push(msg);
    }
    body.messages = nextMessages;
  }

  const sysText = Array.isArray(body.system)
    ? body.system.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('\\n')
    : typeof body.system === 'string'
      ? body.system
      : '';

  const extractMsgText = (msg) => {
    if (!msg) return '';
    if (typeof msg.content === 'string') return msg.content;
    if (Array.isArray(msg.content)) {
      return msg.content
        .map((item) => (item && item.type === 'text' && typeof item.text === 'string' ? item.text : ''))
        .join('\\n');
    }
    return '';
  };

  let lastUserMsg = null;
  let lastUserText = '';
  if (Array.isArray(body.messages)) {
    for (let i = body.messages.length - 1; i >= 0; i--) {
      if (body.messages[i] && body.messages[i].role === 'user') {
        lastUserMsg = body.messages[i];
        lastUserText = extractMsgText(lastUserMsg);
        break;
      }
    }
  }

  const isForkedAgentProgressSummary =
    lastUserText.includes('most recent action in 3-5 words using present tense (-ing)');
  const isHaikuProgressSummary =
    typeof body.model === 'string' &&
    /haiku/i.test(body.model) &&
    /progress summary|tool.?use summary/i.test(sysText) &&
    body.stream !== true;

  if (t.disableAgentSummaries && (isForkedAgentProgressSummary || isHaikuProgressSummary)) {
    return {
      body,
      shortCircuit: {
        id: 'msg_tweakcc_suppressed',
        type: 'message',
        role: 'assistant',
        model: body.model || 'claude-opus-5-5',
        content: [{ type: 'text', text: '' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
      shortCircuitStream: body.stream === true,
      rewindDirection: null,
    };
  }

  const lastUserLower = lastUserText.toLowerCase();
  const sysLower = sysText.toLowerCase();
  const isCompactionCall =
    t.compactionHighEffort &&
    (BUILT_IN_COMPACTION_NEEDLES.some(
      (needle) => needle && (lastUserLower.includes(needle) || sysLower.includes(needle))
    ) ||
      (t.compactionNeedles || []).some(
        (needle) => needle && (lastUserText.includes(needle) || sysText.includes(needle))
      ));

  const extractRewindInstructionCandidates = () => {
    const out = [];
    const stripTail = (raw) => {
      const trimmed = raw.trim();
      const extraIdx = trimmed.search(/\\n\\s*(?:additional instructions|user instructions)\\s*:/i);
      const active = extraIdx >= 0 ? trimmed.slice(0, extraIdx) : trimmed;
      return active.slice(0, 1200);
    };
    if (lastUserMsg) {
      if (typeof lastUserMsg.content === 'string') {
        if (!isStandaloneSystemReminderBlock(lastUserMsg.content)) {
          out.push(lastUserMsg.content);
        }
      } else if (Array.isArray(lastUserMsg.content)) {
        for (let i = lastUserMsg.content.length - 1; i >= 0; i--) {
          const item = lastUserMsg.content[i];
          if (
            item &&
            item.type === 'text' &&
            typeof item.text === 'string' &&
            !isStandaloneSystemReminderBlock(item.text)
          ) {
            out.push(item.text);
            break;
          }
        }
      }
    }
    if (sysText.includes('<summary>')) {
      out.push(sysText);
    }
    return out
      .filter((raw) => raw.includes('<summary>'))
      .map((raw) => {
        const lead = stripTail(raw);
        return { lead, lower: lead.toLowerCase() };
      });
  };

  let rewindDirection = null;
  const rwCfg = t.fixRewindSummaryHeader;
  if (rwCfg && rwCfg.enabled) {
    const candidates = extractRewindInstructionCandidates();
    const matchesNeedles = (cand, customNeedles, builtInNeedles) =>
      (Array.isArray(customNeedles) && customNeedles.some((n) => n && cand.lead.includes(n))) ||
      builtInNeedles.some((n) => n && cand.lower.includes(n));
    for (const cand of candidates) {
      if (matchesNeedles(cand, rwCfg.fullCompactionNeedles, BUILT_IN_FULL_COMPACTION_NEEDLES)) {
        rewindDirection = null;
        break;
      }
      if (matchesNeedles(cand, rwCfg.fromNeedles, BUILT_IN_REWIND_FROM_NEEDLES)) {
        rewindDirection = 'from';
        break;
      }
      if (matchesNeedles(cand, rwCfg.upToNeedles, BUILT_IN_REWIND_UP_TO_NEEDLES)) {
        rewindDirection = 'up_to';
        break;
      }
    }
  }

  if (isCompactionCall) {
    if (!body.output_config || typeof body.output_config !== 'object') {
      body.output_config = {};
    }
    body.output_config.effort = 'high';
  } else if (t.maxEffortDefault) {
    if (!body.output_config || typeof body.output_config !== 'object') {
      body.output_config = {};
    }
    if (!body.output_config.effort) {
      body.output_config.effort = 'max';
    }
  }

  if (t.autoModeClassifierModel && /classify|safety classifier|permission classifier/i.test(sysText)) {
    body.model = t.autoModeClassifierModel;
  }

  if (t.subagentModels) {
    const matchesAny = (needles, fallbackRe) =>
      (Array.isArray(needles) && needles.some((n) => n && sysText.includes(n))) ||
      fallbackRe.test(sysText);
    if (
      t.subagentModels.explore &&
      matchesAny(t.subagentModels.exploreNeedles, /fast agent specialized for exploring codebases|file search specialist/i)
    ) {
      body.model = t.subagentModels.explore;
    } else if (
      t.subagentModels.plan &&
      matchesAny(t.subagentModels.planNeedles, /software architect agent for designing implementation plans/i)
    ) {
      body.model = t.subagentModels.plan;
    } else if (
      t.subagentModels.generalPurpose &&
      matchesAny(t.subagentModels.generalPurposeNeedles, /general-purpose agent for researching complex questions/i)
    ) {
      body.model = t.subagentModels.generalPurpose;
    }
  }

  return { body, shortCircuit: null, shortCircuitStream: false, rewindDirection };
};

const findActiveSummaryOpen = (prefix) => {
  const lastOpenAnalysis = prefix.lastIndexOf('<analysis>');
  const lastCloseAnalysis = prefix.lastIndexOf('</analysis>');
  if (lastOpenAnalysis > lastCloseAnalysis) return -1;
  const summarySearchStart = lastCloseAnalysis >= 0 ? lastCloseAnalysis : 0;
  const lastOpenSummary = prefix.lastIndexOf('<summary>');
  if (lastOpenSummary < summarySearchStart) return -1;
  const lastCloseSummary = prefix.lastIndexOf('</summary>');
  if (lastCloseSummary > lastOpenSummary) return -1;
  return lastOpenSummary;
};

const applyRewindNoteToJsonBody = (jsonText, note) => {
  try {
    const data = JSON.parse(jsonText);
    if (!data || !Array.isArray(data.content)) return jsonText;
    for (let i = 0; i < data.content.length; i++) {
      const block = data.content[i];
      if (!block || block.type !== 'text' || typeof block.text !== 'string') continue;
      let searchFrom = 0;
      while (true) {
        const pos = block.text.indexOf('</summary>', searchFrom);
        if (pos < 0) break;
        const openPos = findActiveSummaryOpen(block.text.slice(0, pos));
        if (openPos >= 0) {
          if (block.text.slice(openPos, pos).includes(REWIND_NOTE_MARKER)) {
            return jsonText;
          }
          block.text = block.text.slice(0, pos) + '\\n\\n' + note + block.text.slice(pos);
          return JSON.stringify(data);
        }
        searchFrom = pos + '</summary>'.length;
      }
    }
    return jsonText;
  } catch {
    return jsonText;
  }
};

const trailingPrefixLen = (str, target) => {
  const max = Math.min(str.length, target.length - 1);
  for (let len = max; len >= 1; len--) {
    if (str.endsWith(target.slice(0, len))) return len;
  }
  return 0;
};

const wrapSseStreamWithRewindNote = (sourceStream, note) => {
  const CLOSE_TAG = '</summary>';
  const reader = sourceStream.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let sseBuf = '';
  let injected = false;
  let activeTextIndex = -1;
  let fullBlockText = '';
  let pending = '';

  const formatSseEvent = (eventName, evObj, sep) =>
    'event: ' + eventName + '\\ndata: ' + JSON.stringify(evObj) + sep;

  const flushPending = (controller, sep) => {
    if (!pending) return;
    const idx = activeTextIndex >= 0 ? activeTextIndex : 0;
    const ev = {
      type: 'content_block_delta',
      index: idx,
      delta: { type: 'text_delta', text: pending },
    };
    pending = '';
    controller.enqueue(encoder.encode(formatSseEvent('content_block_delta', ev, sep)));
  };

  const handleFrame = (frame, sep, controller) => {
    const ev = inspectSseFrame(frame);
    if (!ev || typeof ev !== 'object') {
      controller.enqueue(encoder.encode(frame + sep));
      return;
    }
    if (ev.type === 'content_block_start' && ev.content_block && ev.content_block.type === 'text') {
      flushPending(controller, sep);
      activeTextIndex = typeof ev.index === 'number' ? ev.index : 0;
      fullBlockText = typeof ev.content_block.text === 'string' ? ev.content_block.text : '';
      if (!injected && fullBlockText.length > 0) {
        let searchFrom = 0;
        while (true) {
          const idx = fullBlockText.indexOf(CLOSE_TAG, searchFrom);
          if (idx < 0) break;
          const openPos = findActiveSummaryOpen(fullBlockText.slice(0, idx));
          if (openPos >= 0) {
            injected = true;
            if (!fullBlockText.slice(openPos, idx).includes(REWIND_NOTE_MARKER)) {
              const updated = fullBlockText.slice(0, idx) + '\\n\\n' + note + fullBlockText.slice(idx);
              fullBlockText = updated;
              const nextEv = { ...ev, content_block: { ...ev.content_block, text: updated } };
              controller.enqueue(encoder.encode(formatSseEvent('content_block_start', nextEv, sep)));
              return;
            }
            break;
          }
          searchFrom = idx + CLOSE_TAG.length;
        }
        if (!injected) {
          const hold = trailingPrefixLen(fullBlockText, CLOSE_TAG);
          if (hold > 0) {
            pending = fullBlockText.slice(fullBlockText.length - hold);
            const emitText = fullBlockText.slice(0, fullBlockText.length - hold);
            const nextEv = { ...ev, content_block: { ...ev.content_block, text: emitText } };
            controller.enqueue(encoder.encode(formatSseEvent('content_block_start', nextEv, sep)));
            return;
          }
        }
      }
      controller.enqueue(encoder.encode(frame + sep));
      return;
    }
    if (
      !injected &&
      ev.type === 'content_block_delta' &&
      ev.delta &&
      ev.delta.type === 'text_delta' &&
      typeof ev.delta.text === 'string' &&
      (activeTextIndex === -1 || ev.index === activeTextIndex)
    ) {
      if (activeTextIndex === -1 && typeof ev.index === 'number') {
        activeTextIndex = ev.index;
      }
      const chunkStartInFull = fullBlockText.length - pending.length;
      fullBlockText += ev.delta.text;
      const combined = pending + ev.delta.text;
      let searchFrom = 0;
      while (true) {
        const idx = combined.indexOf(CLOSE_TAG, searchFrom);
        if (idx < 0) break;
        const absPos = chunkStartInFull + idx;
        const openPos = findActiveSummaryOpen(fullBlockText.slice(0, absPos));
        if (openPos >= 0) {
          const alreadyNoted = fullBlockText.slice(openPos, absPos).includes(REWIND_NOTE_MARKER);
          const emitText = alreadyNoted
            ? combined
            : combined.slice(0, idx) + '\\n\\n' + note + combined.slice(idx);
          injected = true;
          pending = '';
          const nextEv = { ...ev, delta: { ...ev.delta, text: emitText } };
          controller.enqueue(encoder.encode(formatSseEvent('content_block_delta', nextEv, sep)));
          return;
        }
        searchFrom = idx + CLOSE_TAG.length;
      }
      const hold = trailingPrefixLen(combined, CLOSE_TAG);
      pending = hold > 0 ? combined.slice(combined.length - hold) : '';
      const emitText = hold > 0 ? combined.slice(0, combined.length - hold) : combined;
      if (emitText.length === 0) return;
      if (emitText === ev.delta.text) {
        controller.enqueue(encoder.encode(frame + sep));
      } else {
        const nextEv = { ...ev, delta: { ...ev.delta, text: emitText } };
        controller.enqueue(encoder.encode(formatSseEvent('content_block_delta', nextEv, sep)));
      }
      return;
    }
    if (
      (ev.type === 'content_block_stop' && (activeTextIndex === -1 || ev.index === activeTextIndex)) ||
      ev.type === 'message_stop'
    ) {
      flushPending(controller, sep);
      activeTextIndex = -1;
      fullBlockText = '';
      controller.enqueue(encoder.encode(frame + sep));
      return;
    }
    controller.enqueue(encoder.encode(frame + sep));
  };

  return new ReadableStream({
    async start(controller) {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            sseBuf += decoder.decode();
            if (sseBuf.length > 0) {
              handleFrame(sseBuf, '\\n\\n', controller);
              sseBuf = '';
            }
            flushPending(controller, '\\n\\n');
            break;
          }
          sseBuf += decoder.decode(value, { stream: true });
          while (true) {
            const sepMatch = sseBuf.match(/\\r?\\n\\r?\\n/);
            if (!sepMatch || sepMatch.index === undefined) break;
            const frame = sseBuf.slice(0, sepMatch.index);
            const sep = sepMatch[0];
            sseBuf = sseBuf.slice(sepMatch.index + sep.length);
            handleFrame(frame, sep, controller);
          }
        }
        controller.close();
      } catch (err) {
        try {
          controller.error(err);
        } catch {}
      }
    },
    cancel() {
      return reader.cancel();
    },
  });
};

const pickRefusalFallbackModel = (currentModel) => {
  const routes = CFG.apiTransforms.refusalFallback.routes || {};
  for (const [key, chain] of Object.entries(routes)) {
    if (Array.isArray(chain) && chain.length > 0 && currentModel.includes(key)) {
      const next = chain.find((m) => m !== currentModel);
      if (next) return next;
    }
  }
  return null;
};

const inspectSseFrame = (frame) => {
  const dataLines = [];
  for (const rawLine of frame.split(/\\r?\\n/)) {
    if (!rawLine || rawLine.startsWith(':')) continue;
    if (rawLine.startsWith('data:')) {
      const rest = rawLine.slice(5);
      dataLines.push(rest.startsWith(' ') ? rest.slice(1) : rest);
    }
  }
  if (dataLines.length === 0) return null;
  const payload = dataLines.join('\\n').trim();
  if (!payload || payload === '[DONE]') return null;
  try {
    return JSON.parse(payload);
  } catch {
    return null;
  }
};

const classifySseEvent = (ev) => {
  if (!ev || typeof ev !== 'object') return 'continue';
  if (ev.type === 'content_block_delta') return 'visible';
  if (ev.type === 'content_block_start' && ev.content_block && typeof ev.content_block === 'object') {
    const cb = ev.content_block;
    if (cb.type === 'tool_use') return 'visible';
    if (cb.type === 'text' && typeof cb.text === 'string' && cb.text.length > 0) return 'visible';
  }
  if (ev.type === 'message_delta' && ev.delta && typeof ev.delta === 'object' && ev.delta.stop_reason === 'refusal') {
    return 'refusal';
  }
  if (ev.type === 'message_stop') return 'visible';
  return 'continue';
};

const startAuthenticatedLoopbackProxy = () => {
  if (!CFG.proxyEnabled || !CFG.proxyEnvKey || typeof Bun === 'undefined' || typeof Bun.serve !== 'function') {
    return null;
  }
  const token = crypto.randomBytes(32).toString('hex');
  const tokenPrefix = '/' + token;
  const rawFetch = NATIVE_FETCH;
  if (!rawFetch) return null;

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: 255,
    async fetch(req) {
      const url = new URL(req.url);
      if (!url.pathname.startsWith(tokenPrefix + '/')) {
        return new Response('Forbidden', { status: 403 });
      }
      const upstreamPath = url.pathname.slice(tokenPrefix.length) + url.search;
      const resolvedUpstream = resolveUpstreamTarget();
      if (resolvedUpstream.error) {
        return new Response(
          JSON.stringify({
            type: 'error',
            error: {
              type: 'invalid_request_error',
              message: resolvedUpstream.error,
            },
          }),
          {
            status: 502,
            headers: { 'content-type': 'application/json' },
          }
        );
      }
      const targetUrl = resolvedUpstream.base + upstreamPath;

      const fwdHeaders = new Headers(req.headers);
      fwdHeaders.delete('host');
      fwdHeaders.delete('content-length');

      let reqBodyBuf = null;
      let parsedBody = null;
      let rewindNote = null;
      const isMessages =
        req.method === 'POST' &&
        (upstreamPath.startsWith('/v1/messages') || upstreamPath.startsWith('/v1/complete'));

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        reqBodyBuf = await req.arrayBuffer();
        if (isMessages && reqBodyBuf.byteLength > 0) {
          try {
            parsedBody = JSON.parse(Buffer.from(reqBodyBuf).toString('utf8'));
            const transformed = transformApiRequestPayload(parsedBody);
            if (transformed.shortCircuit) {
              if (transformed.shortCircuitStream) {
                const msg = transformed.shortCircuit;
                const sse =
                  'event: message_start\\ndata: ' +
                  JSON.stringify({ type: 'message_start', message: { ...msg, content: [], stop_reason: null } }) +
                  '\\n\\nevent: content_block_start\\ndata: ' +
                  JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }) +
                  '\\n\\nevent: content_block_stop\\ndata: ' +
                  JSON.stringify({ type: 'content_block_stop', index: 0 }) +
                  '\\n\\nevent: message_delta\\ndata: ' +
                  JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 0 } }) +
                  '\\n\\nevent: message_stop\\ndata: {"type":"message_stop"}\\n\\n';
                return new Response(sse, {
                  status: 200,
                  headers: { 'content-type': 'text/event-stream' },
                });
              }
              return new Response(JSON.stringify(transformed.shortCircuit), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            }
            if (transformed.rewindDirection === 'from') {
              rewindNote = REWIND_FROM_NOTE;
            } else if (transformed.rewindDirection === 'up_to') {
              rewindNote = REWIND_UP_TO_NOTE;
            }
            parsedBody = transformed.body;
            reqBodyBuf = Buffer.from(JSON.stringify(parsedBody), 'utf8');
          } catch {}
        }
      }

      const sendUpstream = (bodyBytes) =>
        rawFetch(targetUrl, {
          method: req.method,
          headers: fwdHeaders,
          body: bodyBytes,
          signal: req.signal,
        });

      const forwardResponse = async (resp, body = resp.body) => {
        const headers = new Headers(resp.headers);
        headers.delete('content-encoding');
        headers.delete('content-length');
        if (rewindNote && resp.status >= 200 && resp.status < 300) {
          const ct = headers.get('content-type') || '';
          if (ct.includes('text/event-stream') && body) {
            return new Response(wrapSseStreamWithRewindNote(body, rewindNote), {
              status: resp.status,
              statusText: resp.statusText,
              headers,
            });
          }
          if (ct.includes('application/json')) {
            const rawText = await resp.text();
            return new Response(applyRewindNoteToJsonBody(rawText, rewindNote), {
              status: resp.status,
              statusText: resp.statusText,
              headers,
            });
          }
        }
        return new Response(body, {
          status: resp.status,
          statusText: resp.statusText,
          headers,
        });
      };

      const upstreamResp = await sendUpstream(reqBodyBuf);
      const isSse = (upstreamResp.headers.get('content-type') || '').includes('text/event-stream');
      if (
        !isSse ||
        !CFG.apiTransforms.refusalFallback.enabled ||
        !parsedBody ||
        typeof parsedBody.model !== 'string' ||
        !upstreamResp.body
      ) {
        return forwardResponse(upstreamResp);
      }

      const fallbackModel = pickRefusalFallbackModel(parsedBody.model);
      if (!fallbackModel) {
        return forwardResponse(upstreamResp);
      }

      const reader = upstreamResp.body.getReader();
      const decoder = new TextDecoder();
      const pendingChunks = [];
      let bufferedBytes = 0;
      let sentAnyVisibleDelta = false;
      let refusedBeforeVisible = false;
      let sseBuf = '';
      const MAX_SSE_PROBE_BYTES = 262144;

      const processFrame = (frame) => {
        const verdict = classifySseEvent(inspectSseFrame(frame));
        if (verdict === 'visible') {
          sentAnyVisibleDelta = true;
          return true;
        }
        if (verdict === 'refusal') {
          refusedBeforeVisible = true;
          return true;
        }
        return false;
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          sseBuf += decoder.decode();
          if (sseBuf.trim().length > 0) processFrame(sseBuf);
          break;
        }
        pendingChunks.push(value);
        bufferedBytes += value.byteLength;
        sseBuf += decoder.decode(value, { stream: true });
        let stopped = false;
        while (true) {
          const sepMatch = sseBuf.match(/\\r?\\n\\r?\\n/);
          if (!sepMatch || sepMatch.index === undefined) break;
          const frame = sseBuf.slice(0, sepMatch.index);
          sseBuf = sseBuf.slice(sepMatch.index + sepMatch[0].length);
          if (processFrame(frame)) {
            stopped = true;
            break;
          }
        }
        if (stopped) break;
        if (bufferedBytes > MAX_SSE_PROBE_BYTES) {
          sentAnyVisibleDelta = true;
          break;
        }
      }

      if (refusedBeforeVisible && !sentAnyVisibleDelta) {
        try {
          await reader.cancel();
        } catch {}
        const retryPayload = { ...parsedBody, model: fallbackModel };
        const retryResp = await sendUpstream(Buffer.from(JSON.stringify(retryPayload), 'utf8'));
        return forwardResponse(retryResp);
      }

      const stream = new ReadableStream({
        async start(controller) {
          for (const chunk of pendingChunks) controller.enqueue(chunk);
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              controller.enqueue(value);
            }
          } finally {
            controller.close();
          }
        },
        cancel() {
          return reader.cancel();
        },
      });

      return forwardResponse(upstreamResp, stream);
    },
  });

  if (typeof server.unref === 'function') server.unref();
  boundProxyPort = server.port;
  const proxyUrl = 'http://127.0.0.1:' + server.port + tokenPrefix;
  boundProxyUrl = proxyUrl;
  process.env[CFG.proxyEnvKey] = proxyUrl;
  installAnthropicBaseUrlHook(proxyUrl);
  return proxyUrl;
};

applyModelCapabilitiesEnv();
patchSpawnApis();
patchFsApis();
patchGlobalFetch();
patchTtyApis();
startAuthenticatedLoopbackProxy();

if (process.env.TWEAKCC_PRELOAD_SELFTEST === '1') {
  console.error(
    '[tweakcc-aot-preload-ok] version=' +
      CFG.tweakccVersion +
      ' proxy=' +
      Boolean(boundProxyUrl) +
      ' flags=' +
      Object.keys(CFG.growthBookFlags).length +
      ' caps=' +
      (CFG.modelCapabilities || []).length
  );
}
`;
};
