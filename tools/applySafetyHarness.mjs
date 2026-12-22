#!/usr/bin/env node
// Apply-safety ground-truth harness.
//
// Reproduces the REAL `node dist/index.mjs --apply` code path (same
// applySystemPrompts + Unicode-escaping detection + syncPrompt) WITHOUT touching
// the live native binary, and FULLY ISOLATED so it is parallel-safe:
//   - a temp HOME with a COPY of ~/.tweakcc/system-prompts (override set) so
//     syncPrompt's stub creation never races a sibling run or mutates the real
//     override dir;
//   - npm-install mode pointed at a COPY of the pristine cli.js, so the apply
//     patches that copy (no binary repack, no clobber of the user's CC).
//
// Checks (the bar a correct apply-safety fix must hit):
//   - 0 "Could not find" warnings
//   - 0 "cannot apply safely" warnings
//   - 0 INTRODUCED minified `${var}` interpolations (vs pristine) — catches the
//     K9-class mis-bind that ReferenceErrors at boot
//   - 0 INTRODUCED raw non-ASCII codepoints (vs pristine) — every injection
//     surface escapes to \uXXXX; raw bytes there mojibake under Bun's Latin-1
//     module storage
//   - the patched cli.js still parses
//
// Usage:  node tools/applySafetyHarness.mjs [pristineCliJs]
// Requires a built dist (run `pnpm build` first). Exit 0 = clean.

import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const {
  parseOverrideArgs,
  resolveOverrideSets,
  appliedPromptsDir,
  resolveConfigDir,
  printAuditedSets,
} = require('./lib/overrideSets.cjs');
const {
  isAotNativeBinarySync,
  loadAotInventory,
} = require('./lib/aotInventory.cjs');

import {
  findEditsThatDidNotLand,
  isSetByConfig,
  readEdits,
  readEmbeddedProxy,
  readReminders,
  readRemovedSections,
} from './lib/editsLand.mjs';

import { findLayoutProblems, readLayout } from './lib/layout.mjs';

const readReminderOriginals = () =>
  new Map(
    JSON.parse(
      execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import { listReminderOriginals } from ${JSON.stringify(path.join(REPO, 'dist', 'lib', 'index.mjs'))};
           console.log(JSON.stringify(listReminderOriginals()));`,
        ],
        { encoding: 'utf8' }
      )
    ).map(({ id, body }) => [id, body])
  );

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// minified `${var}` tokens: 1-4 alnum/$ chars, not an ALL_CAPS tweakcc name.
// Is short ident `v` BOUND anywhere in `window` — arrow/function params (incl.
// destructured), let/const/var declarations? `(?<!\$)` keeps a `${v}` interpolation
// (opener `{` preceded by `$`) from counting as an object-destructure binding.
const bindsInWindow = (window, v) => {
  const re = new RegExp(
    `(?:\\b(?:let|const|var|function)\\s+|(?<!\\$)[([,{]\\s*)${v.replace(/[$]/g, '\\$&')}(?=\\s*(?:[)\\]},=:]|=>))`
  );
  return re.test(window);
};

// How far back a short-var binding can sit from its `${v}` use. Minified function
// params and module consts (`function f(e,r,t){…${e}…}`, `var CIu=…;…${CIu}…`)
// bind arbitrarily far above the interpolation, so a small window false-flags them
// (2.1.218: 300 flagged bound `e`/`CIu`, 3000 swept in unrelated bindings; 1500
// clears fable-5 to zero while a name bound NOWHERE within reach — a real leak —
// still flags). Backstop only: the driver leak-guard + parse + smoke are primary.
const BIND_WINDOW_BACK = 1500;

// "Dangerous" `${v}` slots in `s`: short-ident interpolations whose `v` is NOT
// bound in the slot's OWN enclosing window (arrow/params before the template body,
// or a `let v=` just before its `${v}`). A slot bound in its own window is a plain
// local in emitted code — it parses and never ReferenceErrors, so it is never
// dangerous, in pristine OR patched.
// Second-chance lookback. Minified module consts are emitted as one long
// comma-declarator chain inside a `var X=T(()=>{…})` IIFE, so a use and its
// declaration can sit tens of KB apart in the SAME statement. An override that
// legitimately expands a neighbouring const in that chain pushes the declaration
// past BIND_WINDOW_BACK, and the slot then reads as newly dangerous although the
// name is still declared in scope and the file still parses — 2.1.232 flagged
// `${xJh}`/`${RJh}` in all four sets exactly this way. So when the narrow window
// misses, look much further back for a DECLARATION of that specific name. A name
// declared nowhere within reach — the real leak this gate exists to find — still
// flags, because this only ever searches for that one identifier.
const DECL_WINDOW_BACK = 200_000;
const declaredFurtherBack = (s, idx, v) => {
  const from = Math.max(0, idx - DECL_WINDOW_BACK);
  const window = s.slice(from, idx);
  const esc = v.replace(/[$]/g, '\\$&');
  return new RegExp(
    `(?:\\b(?:let|const|var|function)\\s+|(?<!\\$)[([,{;]\\s*)${esc}\\s*(?:=[^=>]|[)\\]},:]|=>)`
  ).test(window);
};

const dangerousSlots = s => {
  const out = new Map();
  out.positions = new Map();
  for (const m of s.matchAll(/\$\{([A-Za-z$][\w$]{0,3})\}/g)) {
    const v = m[1];
    if (v === v.toUpperCase() && /[A-Z]/.test(v) && v.length > 2) continue; // ALLCAPS = override placeholder, checked elsewhere
    const idx = m.index;
    const window = s.slice(Math.max(0, idx - BIND_WINDOW_BACK), idx + 60);
    if (bindsInWindow(window, v)) continue; // bound local — safe
    if (declaredFurtherBack(s, idx, v)) continue; // module const further up the same chain
    out.set(v, (out.get(v) || 0) + 1);
    out.positions.set(v, [...(out.positions.get(v) || []), idx]);
  }
  return out;
};

// K9-class UNRESOLVED binary idents the PATCH introduced. The bind-discount MUST be
// scoped to each slot's own enclosing template literal, not counted file-wide: `q`,
// `e`, `t` are common minified names, so a whole-file binding delta nets out and
// either hides a real leak or (2.1.218) cries wolf on a legitimately-bound `${q}`
// like `Object.entries(t).map(([q,K])=>`# ${q}\n${K}`)`. We instead net-count the
// DANGEROUS (unbound-in-window) slots per var: a var is introduced-unresolved only
// where patched has MORE unbound `${v}` slots than pristine did. Net-counting keeps
// this robust to the byte shifts minification/override edits cause everywhere.
// Net-counting is still not enough on its own. An override splice upstream of an
// UNTOUCHED site shifts that site's bytes, and a shift can push a legitimate
// binding out of BIND_WINDOW_BACK — the site then reads as "newly dangerous"
// though its emitted text is unchanged (2.1.224: `${w}` in the artifact-comments
// header, whose `w=mr(e.threads,T)` sits 3,040 chars back). So a dangerous slot in
// patched is only INTRODUCED when its surrounding text is text the patch actually
// wrote: if the same context appears verbatim in the pristine, the patch did not
// author it, whatever its offset became.
const CONTEXT_BACK = 120;
const CONTEXT_FWD = 120;
const contextKeys = (s, positions) =>
  positions.map(i => s.slice(Math.max(0, i - CONTEXT_BACK), i + CONTEXT_FWD));

export const introducedUnresolvedSlots = (orig, patched) => {
  const o = dangerousSlots(orig);
  const p = dangerousSlots(patched);
  const out = new Map();
  for (const [v, n] of p) {
    const delta = n - (o.get(v) || 0);
    if (delta <= 0) continue;
    // Keep only the slots whose own context is absent from the pristine.
    const authored = contextKeys(patched, p.positions.get(v) || []).filter(
      ctx => !orig.includes(ctx)
    ).length;
    const real = Math.min(delta, authored);
    if (real > 0) out.set(v, real);
  }
  return out;
};

// Human-shaped placeholder names (UPPER_SNAKE, or a bare all-caps word of 4+)
// used as identifiers INSIDE `${…}` expressions. dangerousSlots skips these on
// purpose ("checked elsewhere"), and the apply-time check used to read only
// the token directly after `${` — so `${e!==null?OUTPUT_STYLE_AGENT_INTRO_FN():…}`
// passed every gate on CC 2.1.257 and ReferenceError'd every interactive turn.
// Counted per name and compared against the pristine, because the pristine
// legitimately carries a few (`${CLAUDE_PLUGIN_ROOT}` docs text inside plain
// strings, env-var names in embedded workflow scripts); only growth is ours.
//
// Deliberately NOT a parser. A balanced-brace walk over 32 MB of minified JS
// desyncs on the first stray backtick inside a quoted string and then swallows
// megabytes, which is how the Artifact-description survivors on 2.1.257 went
// unreported. The scan is local instead: a name counts when it sits within
// 300 characters after an unescaped `${` with no `}` in between — enough for
// any ternary an override writes, and impossible to desync.
const humanNameSlots = s => {
  const out = new Map();
  const re = /(?<!\\)\$\{[^}]{0,300}/g;
  for (const m of s.matchAll(re)) {
    for (const t of m[0].matchAll(
      /(?<![\w$.])([A-Z][A-Z0-9_]{3,})(?![\w$])/g
    )) {
      const name = t[1];
      if (JS_GLOBALS.has(name)) continue;
      out.set(name, (out.get(name) || 0) + 1);
    }
  }
  return out;
};
const JS_GLOBALS = new Set(['JSON', 'MATH', 'NULL', 'TRUE', 'FALSE']);

// `knownNames` is the catalogue's placeholder vocabulary (every identifierMap
// value of the version being applied). Restricting to it is what makes this
// specific: the pristine bundle carries thousands of ALL_CAPS tokens inside
// `${…}` — env-var names, embedded workflow-script source, docs text — and a
// text-level scan cannot tell a template literal from a plain string; but a
// catalogue name is never the binary's own, so any growth is an override's
// unresolved placeholder.
export const introducedHumanNames = (orig, patched, knownNames) => {
  const o = humanNameSlots(orig);
  const p = humanNameSlots(patched);
  const out = [];
  for (const [name, n] of p) {
    if (knownNames && !knownNames.has(name)) continue;
    const delta = n - (o.get(name) || 0);
    if (delta > 0) out.push(`${name}(+${delta})`);
  }
  return out;
};

// The catalogue's names alone are not enough: a prompt that LOST its
// interpolations between versions (tool-description-artifact-update-and-list-
// guidance went from 6 slots to none on 2.1.257) drops its names from the
// catalogue while the override still authors them — and those are exactly
// the survivors this backstop exists to see. So the vocabulary is the
// catalogue's names plus every name the override set writes inside `${…}`.
export const placeholderVocabulary = (promptsJsonPath, setDirs = []) => {
  const names = new Set();
  try {
    const data = JSON.parse(fs.readFileSync(promptsJsonPath, 'utf8'));
    for (const prompt of data.prompts || [])
      for (const v of Object.values(prompt.identifierMap || {}))
        if (v) names.add(v);
  } catch {
    /* absent catalogue: the override set still supplies its vocabulary */
  }
  for (const dir of setDirs) {
    let files = [];
    try {
      files = fs.readdirSync(dir).filter(f => f.endsWith('.md'));
    } catch {
      continue;
    }
    for (const f of files) {
      const md = fs.readFileSync(path.join(dir, f), 'utf8');
      for (const [name] of humanNameSlots(md)) names.add(name);
    }
  }
  return names.size ? names : null;
};

// Raw (unescaped) non-ASCII the patch INTRODUCED. Compared per codepoint against
// the pristine rather than absolute-counted: the pristine binary carries plenty
// of its own non-ASCII, so only a codepoint whose count GREW can have come from
// an injection surface that failed to escape to \uXXXX.
export const introducedRawNonAscii = (pristine, patched) => {
  const census = s => {
    const out = new Map();
    for (const ch of s) {
      const cp = ch.codePointAt(0);
      if (cp < 0x80) continue;
      out.set(cp, (out.get(cp) || 0) + 1);
    }
    return out;
  };
  const o = census(pristine);
  const p = census(patched);
  const out = [];
  for (const [cp, n] of p) {
    const delta = n - (o.get(cp) || 0);
    if (delta > 0) {
      out.push(
        `U+${cp.toString(16).toUpperCase().padStart(4, '0')}(+${delta})`
      );
    }
  }
  return out.sort();
};

// A "cannot apply safely" warning means an override was NOT spliced — the
// operator's content is missing from the binary. Counting it without gating on
// it reported PASS for a half-applied set, so it is a failure like the rest.
//
// `applyOk` gates on the apply having actually RUN. Every other signal here is
// derived from the patched file, and a crashed apply leaves that file identical
// to pristine — which satisfies all of them trivially. That is a false PASS, and
// it happened: a fable-5 override with an over-escaped template-literal delimiter
// killed `applyIdentifierMapping` with `unbalanced ${...} interpolation`, nothing
// was written, and the harness reported PASS for a set that applied NOTHING.
// A run that could not complete must be as loud as one that completed wrong.
export const harnessVerdict = ({
  applyOk,
  cnf,
  cannotApply,
  introduced,
  humanNames = [],
  rawNonAscii,
  parses,
  wfScriptErrors,
}) =>
  applyOk !== false &&
  cnf === 0 &&
  cannotApply === 0 &&
  introduced.length === 0 &&
  humanNames.length === 0 &&
  rawNonAscii.length === 0 &&
  parses &&
  wfScriptErrors.length === 0;

// A failed apply has to show why. The one-line summary below only catches lines
// containing "Error" or "unbalanced", so a crash that prints anything else left
// the run with `apply ran: false (exit 1)` and nothing to go on.
export const applyFailureTail = (log, lines = 40) => {
  const all = String(log ?? '')
    .replace(/\s+$/, '')
    .split('\n');
  if (all.length === 1 && all[0] === '') return [];
  return all.slice(-lines);
};

// The "Could not find" block: a count of the apply-log lines that say it,
// each line, then the count again as an end marker. tagPlatforms reads the
// names between the two counts and treats a block without its end marker, or
// with a different number of lines, as output cut short. Counting lines (not
// occurrences) keeps the counts honest when one line says it twice, as a
// prompt that itself contains "Could not find" does.
export const couldNotFindBlock = log => {
  const lines = String(log ?? '')
    .split('\n')
    .filter(l => /Could not find/.test(l))
    .map(l => `  ${l.trim()}`);
  return [
    `Could not find:    ${lines.length}`,
    ...lines,
    `Could not find (listed): ${lines.length}`,
  ];
};

const stageTweakccConfig = (
  tmpHome,
  overrideSet,
  { symlinkPrompts = false } = {}
) => {
  // Isolated ~/.tweakcc with a copy of the real override set + config.
  const realTweakcc = resolveConfigDir();
  const tc = path.join(tmpHome, '.tweakcc');
  fs.mkdirSync(tc, { recursive: true });
  for (const name of ['system-prompts', 'system-reminders']) {
    // `system-prompts` may be redirected to an explicit per-model set so we can
    // verify fable-5 / opus-4-7 without disturbing the live symlink. Reminders are
    // a single shared folder, always taken from the live location.
    const src =
      name === 'system-prompts' ? overrideSet : path.join(realTweakcc, name);
    if (fs.existsSync(src)) {
      const target = path.join(tc, name);
      if (symlinkPrompts) {
        fs.symlinkSync(fs.realpathSync(src), target);
      } else {
        fs.cpSync(fs.realpathSync(src), target, {
          recursive: true,
        });
      }
    }
  }
  // systemPromptOriginalHashes.json is the baseline index syncPrompt reads to tell
  // "user edited this override" from "pristine moved under it". Omitting it does not
  // merely change the conflict REPORT — it changes what gets spliced, so the harness
  // grades a binary a real apply never produces. On 2.1.227 that was the whole of the
  // long-standing fable-5 `introduced ${n}: 1`: with the baseline the same set is
  // clean, without it the apply emits a 28KB-different bundle carrying an `${n}` in
  // override text. A ground-truth harness has to reproduce the real code path, and
  // the driver's own sandboxedApply already copies both files for this reason.
  for (const f of ['config.json', 'systemPromptOriginalHashes.json']) {
    const src = path.join(realTweakcc, f);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(tc, f));
  }
  return tc;
};

const runSandboxedApply = (tmpHome, tc, targetPath, extraEnv = {}) => {
  try {
    const childEnv = {
      ...process.env,
      ...extraEnv,
      HOME: tmpHome,
      TWEAKCC_CC_INSTALLATION_PATH: targetPath,
      TWEAKCC_CONFIG_DIR: tc,
    };
    delete childEnv.XDG_CONFIG_HOME;
    const log = execFileSync(
      process.execPath,
      [path.join(REPO, 'dist', 'index.mjs'), '--apply'],
      {
        env: childEnv,
        encoding: 'utf8',
        maxBuffer: 256 * 1024 * 1024,
      }
    );
    return { log, applyExit: 0 };
  } catch (e) {
    let log = (e.stdout || '') + (e.stderr || '');
    if (!log && e.message) log = e.message;
    // A kill by signal (the OOM killer's SIGKILL) has no status; name it,
    // or the failure reads as an ordinary exit 1.
    const applyExit = e.status ?? (e.signal ? `signal ${e.signal}` : 1);
    return { log, applyExit };
  }
};

const newestMtimeMs = dir => {
  let max = 0;
  const walk = cur => {
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      const p = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        walk(p);
      } else if (
        ent.isFile() &&
        /\.(ts|tsx|mjs|js)$/.test(ent.name) &&
        !ent.name.endsWith('.test.ts') &&
        !ent.name.endsWith('.test.tsx')
      ) {
        const mt = fs.statSync(p).mtimeMs;
        if (mt > max) max = mt;
      }
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return max;
};

const assertDistFresh = () => {
  const distPath = path.join(REPO, 'dist', 'index.mjs');
  if (!fs.existsSync(distPath)) {
    throw new Error(
      `dist/index.mjs not found at ${distPath} — run \`pnpm build\` first`
    );
  }
  const distMtime = fs.statSync(distPath).mtimeMs;
  const srcMtime = newestMtimeMs(path.join(REPO, 'src'));
  if (srcMtime > distMtime + 1000) {
    throw new Error(
      `dist/index.mjs is older than src/ — run \`pnpm build\` before running applySafetyHarness`
    );
  }
};

const stripPromptFrontmatter = raw => {
  const norm = String(raw).replace(/\r\n/g, '\n');
  if (!norm.startsWith('<!--')) return norm.trim();
  const end = norm.indexOf('\n-->');
  if (end === -1) return norm.trim();
  const after = end + 4;
  return norm.slice(norm[after] === '\n' ? after + 1 : after).trim();
};

const collectOverlayExpectedSnippets = overlayDirs => {
  const snippets = [];
  for (const dir of overlayDirs || []) {
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.md')) continue;
      const body = stripPromptFrontmatter(
        fs.readFileSync(path.join(dir, f), 'utf8')
      );
      if (body.length < 24 || body.includes('${')) continue;
      const line = body
        .split('\n')
        .map(l => l.trim())
        .find(l => l.length >= 24);
      if (line)
        snippets.push({ id: f.slice(0, -3), needle: line.slice(0, 80) });
    }
  }
  return snippets;
};

export const runAotSafetyHarness = (
  pristine,
  overrideSet,
  {
    stageConfig = stageTweakccConfig,
    runApply = runSandboxedApply,
    inspectBinary = loadAotInventory,
    onTmpHome = null,
    overlayDirs = [],
    checkDistFresh = false,
  } = {}
) => {
  if (checkDistFresh) assertDistFresh();
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'applysafe-aot-'));
  if (onTmpHome) onTmpHome(tmpHome);
  try {
    const tc = stageConfig(tmpHome, overrideSet, { symlinkPrompts: true });
    const binCopy = path.join(tmpHome, 'claude');
    try {
      fs.copyFileSync(pristine, binCopy, fs.constants.COPYFILE_FICLONE);
    } catch {
      fs.copyFileSync(pristine, binCopy);
    }
    fs.chmodSync(binCopy, 0o755);

    const extraEnv = {
      TWEAKCC_SKIP_SYNC: '1',
      TWEAKCC_PRISTINE_SOURCE: pristine,
      ...(overlayDirs.length > 0
        ? { TWEAKCC_OVERLAY_DIRS: overlayDirs.join(path.delimiter) }
        : {}),
      ...(process.env.TWEAKCC_TARGET_PLATFORM &&
      process.env.TWEAKCC_TARGET_PLATFORM !== process.platform
        ? { TWEAKCC_ALLOW_CROSS_PLATFORM: '1' }
        : {}),
    };
    const { log, applyExit } = runApply(tmpHome, tc, binCopy, extraEnv);
    const applyOk =
      applyExit === 0 && /Customizations applied successfully!/.test(log);
    const cnfBlock = couldNotFindBlock(log);
    const cnf = cnfBlock.length - 2;
    const cannotApply = (log.match(/cannot apply safely/g) || []).length;
    const failedLines = log
      .split('\n')
      .filter(l => /✗|✘|repackAotBinary failed|partially applied \(/.test(l));
    const appliedPromptLines = (
      log.match(/✓ .+: \d+ (?:fewer|more) chars/g) || []
    ).length;

    let parses = false;
    let overlayVerified = true;
    let landing = null;
    let layoutProblems = [];
    const missingOverlayNeedles = [];
    try {
      const inv = inspectBinary(binCopy);
      parses = inv.patched === true && inv.entries.length > 0;
      const expectedOverlays = collectOverlayExpectedSnippets(overlayDirs);
      if (parses && expectedOverlays.length > 0) {
        const allTexts = [
          ...inv.entries.map(e => e.text),
          ...(inv.assets || []).map(a => a.text),
        ];
        for (const item of expectedOverlays) {
          const hit = allTexts.some(t => t.includes(item.needle));
          if (!hit) {
            overlayVerified = false;
            missingOverlayNeedles.push(item.id);
          }
        }
      }
      const { bodies, baselines } = readEdits([overrideSet, ...overlayDirs]);
      if (isAotNativeBinarySync(pristine)) {
        layoutProblems = findLayoutProblems(
          readLayout(fs.readFileSync(pristine)),
          readLayout(fs.readFileSync(binCopy))
        );
      }
      if (parses && baselines) {
        landing = findEditsThatDidNotLand({
          bodies,
          reminders: readReminders([
            path.join(tc, 'system-reminders'),
            ...overlayDirs.map(dir => path.join(dir, 'system-reminders')),
          ]),
          reminderOriginals: readReminderOriginals(),
          removedSections: readRemovedSections(fs.readFileSync(binCopy)),
          baselines,
          pristine: inspectBinary(pristine),
          patched: inv,
          proxy: readEmbeddedProxy(fs.readFileSync(binCopy)),
          platform: process.env.TWEAKCC_TARGET_PLATFORM || process.platform,
        });
      }
    } catch (err) {
      parses = false;
      console.log(
        `inspection failed: ${err instanceof Error ? err.message : err}`
      );
    }
    console.log(`apply ran:         ${applyOk} (exit ${applyExit})`);
    for (const line of cnfBlock) console.log(line);
    console.log(`cannot apply safely: ${cannotApply}`);
    console.log(`applied prompts:   ${appliedPromptLines}`);
    if (overlayDirs.length > 0) {
      console.log(
        `overlay verified:  ${overlayVerified}${missingOverlayNeedles.length ? ` (missing: ${missingOverlayNeedles.join(', ')})` : ''}`
      );
    }
    const settings = fs.existsSync(path.join(tc, 'config.json'))
      ? JSON.stringify(
          JSON.parse(fs.readFileSync(path.join(tc, 'config.json'), 'utf8'))
        )
      : '';
    const unexplained = (landing?.unexplained ?? []).filter(
      ({ now }) => now === undefined || !isSetByConfig(now, settings)
    );
    if (landing) {
      console.log(
        `edits in effect:   ${landing.checked - landing.problems.length} of ${landing.checked}`
      );
      for (const { id, problem } of landing.problems) {
        console.log(`  ${id}: ${problem}`);
      }
      console.log(`changed for no known reason: ${unexplained.length}`);
      for (const { before, now } of unexplained) {
        console.log(
          `  ${JSON.stringify(before.slice(0, 60))} -> ${JSON.stringify(now?.slice(0, 60))}`
        );
      }
    }
    for (const problem of layoutProblems) console.log(`broken layout:     ${problem}`);
    console.log(`patched parses:    ${parses}`);
    const ok =
      applyOk &&
      cnf === 0 &&
      cannotApply === 0 &&
      failedLines.length === 0 &&
      !/did NOT take effect/.test(log) &&
      parses &&
      overlayVerified &&
      unexplained.length === 0 &&
      layoutProblems.length === 0 &&
      (landing === null
        ? !fs.existsSync(path.join(overrideSet, 'baselines.json'))
        : landing.problems.length === 0);
    if (!ok) {
      console.log('--- apply output (tail) ---');
      for (const l of applyFailureTail(log, 30)) console.log(l);
      console.log('--- end apply output ---');
    }
    console.log(`RESULT: ${ok ? 'PASS' : 'FAIL'}`);
    return ok ? 0 : 1;
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
};

const runHarness = () => {
  const rawArgs = process.argv.slice(2);
  const noBuildCheck = rawArgs.includes('--no-build-check');
  const overlayDirs = [];
  const filteredArgs = [];
  for (let i = 0; i < rawArgs.length; i++) {
    if (rawArgs[i] === '--no-build-check') continue;
    if (rawArgs[i] === '--overlay-dir' && rawArgs[i + 1]) {
      overlayDirs.push(path.resolve(rawArgs[++i]));
      continue;
    }
    if (rawArgs[i].startsWith('--overlay-dir=')) {
      overlayDirs.push(path.resolve(rawArgs[i].slice('--overlay-dir='.length)));
      continue;
    }
    filteredArgs.push(rawArgs[i]);
  }
  const parsed = parseOverrideArgs(filteredArgs);
  // Verify a specific per-model override set WITHOUT moving the live
  // `~/.tweakcc/system-prompts` symlink: `--set=<dir>` (or TWEAKCC_OVERRIDE_SET)
  // names the override dir to copy into the temp HOME. Defaults to the live symlink
  // target. This removes the "symlink left on fable-5" trap — the caller never has
  // to point the live symlink at a non-active set and restore it.
  let sets;
  if (parsed.specified) {
    sets = resolveOverrideSets(parsed, { fallback: 'none' });
  } else if (process.env.TWEAKCC_OVERRIDE_SET) {
    sets = resolveOverrideSets(
      {
        explicit: [process.env.TWEAKCC_OVERRIDE_SET],
        lcc: [],
        requireSets: true,
        rest: parsed.rest,
        specified: true,
      },
      { fallback: 'none' }
    );
  } else {
    const applied = appliedPromptsDir();
    if (!fs.existsSync(applied)) {
      console.error(`no override folder at ${applied}, nothing to audit`);
      process.exit(2);
    }
    const dir = fs.realpathSync(applied);
    sets = [{ dir, name: path.basename(dir) }];
  }
  if (sets.length !== 1) {
    console.error(
      `applySafetyHarness: exactly one override set required, got ${sets.length}`
    );
    process.exit(2);
  }
  const OVERRIDE_SET = sets[0].dir;
  printAuditedSets(sets);
  const PRISTINE = parsed.rest[0] || '/tmp/cli-2.1.179.js';
  // Version drives which prompts-X.Y.Z.json the apply loads — derive it from the
  // pristine filename (cli-X.Y.Z.js) so the harness tracks the binary under test
  // across version bumps instead of pinning a stale version.
  const VERSION = (PRISTINE.match(/cli-(\d+\.\d+\.\d+)\.js$/) || [
    ,
    '2.1.179',
  ])[1];
  if (!fs.existsSync(PRISTINE)) {
    console.error(`harness: pristine cli.js not found: ${PRISTINE}`);
    process.exit(2);
  }
  if (isAotNativeBinarySync(PRISTINE)) {
    return runAotSafetyHarness(PRISTINE, OVERRIDE_SET, {
      overlayDirs,
      checkDistFresh: !noBuildCheck,
    });
  }
  if (!noBuildCheck) assertDistFresh();
  const orig = fs.readFileSync(PRISTINE, 'utf8');
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'applysafe-home-'));
  try {
    const tc = stageTweakccConfig(tmpHome, OVERRIDE_SET);

    // npm-install copy of the pristine cli.js.
    const pkgDir = path.join(
      tmpHome,
      'cc',
      'node_modules',
      '@anthropic-ai',
      'claude-code'
    );
    fs.mkdirSync(pkgDir, { recursive: true });
    const cliCopy = path.join(pkgDir, 'cli.js');
    fs.copyFileSync(PRISTINE, cliCopy);
    fs.writeFileSync(
      path.join(pkgDir, 'package.json'),
      JSON.stringify({ name: '@anthropic-ai/claude-code', version: VERSION })
    );

    const { log, applyExit } = runSandboxedApply(tmpHome, tc, cliCopy);
    // Positive marker + exit code: absence of error lines is not evidence the
    // apply ran. See the note on harnessVerdict.
    const applyOk = applyExit === 0 && /Customizations applied/.test(log);

    const patched = fs.readFileSync(cliCopy, 'utf8');
    const cnfBlock = couldNotFindBlock(log);
    const cnf = cnfBlock.length - 2;
    const cannotApply = (log.match(/cannot apply safely/gi) || []).length;

    const introduced = [];
    for (const [v, n] of introducedUnresolvedSlots(orig, patched)) {
      introduced.push(`${v}(+${n})`);
    }

    const humanNames = introducedHumanNames(
      orig,
      patched,
      placeholderVocabulary(
        path.join(REPO, 'data', 'prompts', `prompts-${VERSION}.json`),
        [
          path.join(tmpHome, '.tweakcc', 'system-prompts'),
          path.join(tmpHome, '.tweakcc', 'system-reminders'),
        ]
      )
    );
    const rawNonAscii = introducedRawNonAscii(orig, patched);

    // Syntax check. The check must use a parser capable of the language features
    // the pristine binary ALREADY uses — Bun compiled this cli.js and it contains
    // `using`/`await using` (TC39 explicit resource management). Older node
    // (<=22.x) rejects `using` outright, so `node --check` would report the
    // pristine itself as not-parsing — a node-version gap, not a defect in the
    // patcher's output. So: enumerate candidate checkers (the harness's own node
    // plain and with the explicit-resource-management flag, plus any discoverable
    // newer node from mise/nvm and process.execPath siblings), pick the first one
    // that parses the PRISTINE baseline, and use it for the PATCHED file. If no
    // checker can parse the pristine, fall back to parse-equivalence: the patched
    // file is acceptable iff it fails (or succeeds) at the exact same point as the
    // pristine — i.e. our splicing introduced no new syntax break.
    const firstSyntaxError = (file, bin, flags) => {
      try {
        execFileSync(bin, [...flags, '--check', file], { stdio: 'pipe' });
        return null; // parsed clean
      } catch (e) {
        const out = (e.stdout?.toString() || '') + (e.stderr?.toString() || '');
        const m = out.match(/SyntaxError:.*/);
        // Normalize away the file path / line:col so only the error kind compares.
        return m ? m[0] : `EXIT_${e.status ?? 'ERR'}`;
      }
    };

    const candidateNodes = [];
    const seen = new Set();
    const addNode = bin => {
      if (bin && !seen.has(bin) && fs.existsSync(bin)) {
        seen.add(bin);
        candidateNodes.push(bin);
      }
    };
    addNode(process.execPath);
    addNode('node');
    // Discover newer node installs (mise / nvm / fnm) — sorted so highest wins.
    const versionDirs = [];
    for (const root of [
      path.join(os.homedir(), '.local', 'share', 'mise', 'installs', 'node'),
      path.join(os.homedir(), '.nvm', 'versions', 'node'),
      path.join(os.homedir(), '.local', 'share', 'fnm', 'node-versions'),
    ]) {
      try {
        for (const d of fs.readdirSync(root)) {
          versionDirs.push(path.join(root, d));
        }
      } catch {
        /* root absent */
      }
    }
    versionDirs.sort().reverse();
    for (const d of versionDirs) {
      addNode(path.join(d, 'bin', 'node'));
      addNode(path.join(d, 'installation', 'bin', 'node')); // fnm layout
    }

    // Each candidate checker is (bin, flags). Flag variant handles node 22.x,
    // which can parse `using` only behind --js-explicit-resource-management.
    const checkers = [];
    for (const bin of candidateNodes) {
      checkers.push({ bin, flags: [] });
      checkers.push({ bin, flags: ['--js-explicit-resource-management'] });
    }

    // Pick the first checker that parses the pristine clean.
    let parses;
    let parseMode = 'none';
    const capable = checkers.find(
      c => firstSyntaxError(PRISTINE, c.bin, c.flags) === null
    );
    if (capable) {
      parses = firstSyntaxError(cliCopy, capable.bin, capable.flags) === null;
      parseMode = `${capable.bin}${capable.flags.length ? ' ' + capable.flags.join(' ') : ''}`;
    } else {
      // No checker can parse the pristine (pure node-version gap). Fall back to
      // parse-equivalence with the harness's own node: patched is OK iff it
      // breaks at exactly the same place as the pristine (no new corruption).
      const base = firstSyntaxError(PRISTINE, process.execPath, []);
      const got = firstSyntaxError(cliCopy, process.execPath, []);
      parses = base === got;
      parseMode = `equivalence(node): pristine=${base} patched=${got}`;
    }

    // Workflow-script override JS check. A workflow-script-*.md override is
    // EXECUTABLE JS spliced into cli.js as a template-literal string, so "patched
    // parses" only proves cli.js parses — NOT that the embedded script is itself
    // valid (a duplicate `const`, etc. ships silently; smoke never runs the
    // workflow). Resolve the body the way it lives at runtime (interpolations ->
    // placeholder, one backslash layer collapsed, export dropped), wrap so
    // top-level await/return are legal, and node --check it (plain modern JS, no
    // `using`, so the harness node suffices).
    const wfScriptErrors = [];
    const spDir = path.join(tc, 'system-prompts');
    let wfFiles = [];
    try {
      wfFiles = fs
        .readdirSync(spDir)
        .filter(f => /^workflow-script-.*\.md$/.test(f));
    } catch {
      /* no override dir */
    }
    for (const f of wfFiles) {
      const body = fs
        .readFileSync(path.join(spDir, f), 'utf8')
        .replace(/^<!--[\s\S]*?-->\n?/, '');
      if (!body.trim()) continue; // empty body = no override
      const js = body
        .replace(/\$\{[^{}]*\}/g, '(null)')
        .replace(/\\\\/g, '\\')
        .replace(/^export /m, '');
      const wrapped = path.join(tmpHome, `wfcheck-${f}.js`);
      fs.writeFileSync(wrapped, `async function __f(){\n${js}\n}`);
      const err = firstSyntaxError(wrapped, process.execPath, []);
      if (err) wfScriptErrors.push(`${f}: ${err}`);
    }

    console.log('=== apply-safety harness ===');
    console.log(`pristine:          ${PRISTINE}`);
    console.log(
      `apply ran:         ${applyOk}${applyOk ? '' : `  (exit ${applyExit}${/unbalanced|Error/.test(log) ? ', ' + (log.match(/^.*(?:Error|unbalanced).*$/m) || [''])[0].slice(0, 120) : ''})`}`
    );
    if (!applyOk) {
      const tail = applyFailureTail(log);
      console.log(
        tail.length
          ? `--- apply output (last ${tail.length} lines) ---`
          : '--- apply produced no output ---'
      );
      for (const line of tail) console.log(`  ${line}`);
      if (tail.length) console.log('--- end apply output ---');
    }
    // Naming them is the whole point when this runs as the cross-platform gate:
    // a bare count tells you a one-platform prompt exists but not which one, and
    // the bundle it failed against is a temp file that is gone by the time you
    // think to look.
    for (const line of cnfBlock) console.log(line);
    console.log(`cannot apply safely (warns): ${cannotApply}`);
    console.log(
      `introduced minified \${var}: ${introduced.length}  ${introduced.slice(0, 12).join(' ')}`
    );
    console.log(
      `introduced unresolved \${NAME}: ${humanNames.length}  ${humanNames.slice(0, 12).join(' ')}`
    );
    console.log(
      `introduced raw non-ASCII: ${rawNonAscii.length}  ${rawNonAscii.slice(0, 12).join(' ')}`
    );
    console.log(`patched parses:    ${parses}  [${parseMode}]`);
    console.log(
      `workflow-script JS: ${wfScriptErrors.length === 0 ? 'ok' : wfScriptErrors.join(' | ')}`
    );
    const ok = harnessVerdict({
      applyOk,
      cnf,
      cannotApply,
      introduced,
      humanNames,
      rawNonAscii,
      parses,
      wfScriptErrors,
    });
    console.log(ok ? 'RESULT: PASS' : 'RESULT: FAIL');
    return ok ? 0 : 1;
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
};

// Run unless we were imported (the unit tests import the two pure helpers).
// Resolved through realpath on both sides: a mismatch here would make the
// harness exit 0 having checked nothing — a false PASS, the exact failure mode
// this file exists to catch.
const realpath = p => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};
const invokedDirectly =
  !!process.argv[1] &&
  realpath(process.argv[1]) === realpath(fileURLToPath(import.meta.url));
if (invokedDirectly) process.exit(runHarness());
