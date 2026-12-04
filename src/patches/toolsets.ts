// Please see the note about writing patches in ./index

import {
  showDiff,
  findChalkVar,
  findTextComponent,
  findBoxComponent,
  getReactVar,
} from './index';
import {
  findSlashCommandListEndPosition,
  writeSlashCommandDefinition as writeSlashCommandDefinitionToArray,
} from './slashCommands';
import { Toolset } from '../types';

// ============================================================================
// UTILITY FUNCTIONS - Minified-JS scanning
// ============================================================================

const REGEX_ALLOWED_BEFORE = new Set([
  '(',
  ',',
  '=',
  ':',
  '[',
  '!',
  '&',
  '|',
  '?',
  '{',
  '}',
  ';',
  '+',
  '-',
  '*',
  '%',
  '~',
  '^',
  '<',
  '>',
]);

const REGEX_ALLOWED_KEYWORDS = [
  'return',
  'typeof',
  'instanceof',
  'in',
  'of',
  'new',
  'delete',
  'void',
  'case',
  'do',
  'else',
  'yield',
  'await',
];

// A '/' starts a regex literal only where an expression may begin. Look back at
// the previous significant character: an operator/punctuator means regex, an
// identifier/number/closing bracket means division.
const isRegexStart = (file: string, index: number): boolean => {
  let i = index - 1;
  while (i >= 0 && /\s/.test(file[i])) i--;
  if (i < 0) return true;
  const c = file[i];
  if (REGEX_ALLOWED_BEFORE.has(c)) return true;
  if (!/[$\w]/.test(c)) return false;
  let start = i;
  while (start >= 0 && /[$\w]/.test(file[start])) start--;
  return REGEX_ALLOWED_KEYWORDS.includes(file.slice(start + 1, i + 1));
};

const skipQuoted = (file: string, index: number): number => {
  const quote = file[index];
  let i = index + 1;
  while (i < file.length) {
    const c = file[i];
    if (c === '\\') {
      i += 2;
      continue;
    }
    if (c === quote) return i + 1;
    i++;
  }
  return -1;
};

const skipRegexLiteral = (file: string, index: number): number => {
  let i = index + 1;
  let inClass = false;
  while (i < file.length) {
    const c = file[i];
    if (c === '\\') {
      i += 2;
      continue;
    }
    if (c === '\n') return -1;
    if (c === '[') inClass = true;
    else if (c === ']') inClass = false;
    else if (c === '/' && !inClass) {
      i++;
      while (i < file.length && /[a-z]/.test(file[i])) i++;
      return i;
    }
    i++;
  }
  return -1;
};

const skipTemplate = (file: string, index: number): number => {
  let i = index + 1;
  while (i < file.length) {
    const c = file[i];
    if (c === '\\') {
      i += 2;
      continue;
    }
    if (c === '`') return i + 1;
    if (c === '$' && file[i + 1] === '{') {
      const end = matchDelimiter(file, i + 1);
      if (end === null) return -1;
      i = end + 1;
      continue;
    }
    i++;
  }
  return -1;
};

/**
 * Find the index of the delimiter matching the '{' or '(' at openIndex,
 * skipping over strings, template literals, comments and regex literals so
 * braces that only appear inside a string cannot throw the count off.
 */
export const matchDelimiter = (
  file: string,
  openIndex: number
): number | null => {
  const open = file[openIndex];
  const close = open === '{' ? '}' : open === '(' ? ')' : '';
  if (!close) return null;

  let depth = 0;
  let i = openIndex;
  while (i < file.length) {
    const c = file[i];
    if (c === '/' && file[i + 1] === '/') {
      const nl = file.indexOf('\n', i);
      if (nl === -1) return null;
      i = nl + 1;
      continue;
    }
    if (c === '/' && file[i + 1] === '*') {
      const end = file.indexOf('*/', i + 2);
      if (end === -1) return null;
      i = end + 2;
      continue;
    }
    if (c === '"' || c === "'") {
      const next = skipQuoted(file, i);
      if (next < 0) return null;
      i = next;
      continue;
    }
    if (c === '`') {
      const next = skipTemplate(file, i);
      if (next < 0) return null;
      i = next;
      continue;
    }
    if (c === '/' && isRegexStart(file, i)) {
      const next = skipRegexLiteral(file, i);
      if (next < 0) return null;
      i = next;
      continue;
    }
    if (c === open) depth++;
    else if (c === close) {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return null;
};

// ============================================================================
// UTILITY FUNCTIONS - Variable Discovery
// ============================================================================

/**
 * Find Select component using function signature pattern
 */
export const findSelectComponentName = (
  fileContents: string
): string | null => {
  // Method 0 (CC >= 2.1.246): imported jsx helper, not `.jsx(`:
  //   e(Me,{confirmLabel:"Yes, use recommended settings",...})
  const importedJsxPattern =
    /[^$\w][$\w]+\(([$\w]+),\{[\s\S]{0,100}"Yes, use recommended settings"/;
  const importedJsxMatch = fileContents.match(importedJsxPattern);
  if (importedJsxMatch) {
    return importedJsxMatch[1];
  }

  // Method 1 (CC >=2.1.186): the jsx runtime replaced createElement, and the
  // children/props moved into the object literal:
  //   Mb.jsx(ya,{confirmLabel:"Yes, use recommended settings",...})
  const jsxPattern =
    /\.jsxs?\(([$\w]+),\{[\s\S]{0,100}"Yes, use recommended settings"/;
  const jsxMatch = fileContents.match(jsxPattern);
  if (jsxMatch) {
    return jsxMatch[1];
  }

  // Method 2 (CC <2.1.186): classic createElement call.
  const selectPattern =
    /\.createElement\(([$\w]+),.{0,100}"Yes, use recommended settings"/;
  const match = fileContents.match(selectPattern);
  if (!match) {
    console.error(
      'patch: findSelectComponentName: failed to find selectPattern'
    );
    return null;
  }

  return match[1];
};

export const getToolsetFallbackExpression = (
  stateExpression: string,
  defaultToolset: string | null,
  acceptEditsToolset?: string | null,
  planModeToolset?: string | null
): string => {
  // Each mode binding can be forced at CC start via runtime environment
  // variables (read by the patched cli.js, so no re-apply is needed). They
  // override the bindings configured in the tweakcc menu (#569).
  const defaultValue = `(process.env.TWEAKCC_TOOLSET_DEFAULT||${
    defaultToolset ? JSON.stringify(defaultToolset) : 'undefined'
  })`;
  const acceptEditsValue = `(process.env.TWEAKCC_TOOLSET_ALLOW_EDITS||${
    acceptEditsToolset ? JSON.stringify(acceptEditsToolset) : defaultValue
  })`;
  const planValue = `(process.env.TWEAKCC_TOOLSET_PLAN||${
    planModeToolset ? JSON.stringify(planModeToolset) : defaultValue
  })`;
  const autoValue = `(process.env.TWEAKCC_TOOLSET_AUTO||${defaultValue})`;

  return `${stateExpression}.toolPermissionContext?.mode!=="plan"&&${stateExpression}.toolsetAutoMode==="plan"?${defaultValue}:(${stateExpression}.toolset??(${stateExpression}.toolPermissionContext?.mode==="plan"?${planValue}:(${stateExpression}.toolPermissionContext?.mode==="acceptEdits"?${acceptEditsValue}:(${stateExpression}.toolPermissionContext?.mode==="auto"?${autoValue}:${defaultValue}))))`;
};

/**
 * Find Divider component using function signature pattern
 */
export const findDividerComponentName = (
  fileContents: string
): string | null => {
  // Pattern matches the Divider component's function signature
  // TODO: this could be refactored to a single function that takes a list of params, and maybe even finds and returns the longest match.
  const dividerPattern =
    /function ([$\w]+)(?:\([$\w]+\)\{let [$\w]+=[$\w]+\(\d+\),\{(?:(?:orientation|title|width|padding|titlePadding|titleColor|titleDimColor|dividerChar|dividerColor|dividerDimColor|boxProps):[$\w]+,?)+\}=|\(\{(?:(?:orientation|title|width|padding|titlePadding|titleColor|titleDimColor|dividerChar|dividerColor|dividerDimColor|boxProps):[$\w]+(?:=(?:[^,]+,|[^}]+\})|[,}]))+\))/g;

  const matches = Array.from(fileContents.matchAll(dividerPattern));
  if (matches.length === 0) {
    return null;
  }

  // Return the longest match (most complete signature)
  let longestMatch = matches[0];
  for (const match of matches) {
    if (match[0].length > longestMatch[0].length) {
      longestMatch = match;
    }
  }

  return longestMatch[1];
};

/**
 * Find the start of the main app component body
 */
export const getMainAppComponentBodyStart = (
  fileContents: string
): number | null => {
  // Pattern matches the main app component function signature with all its props
  // Updated for 2.1.20: added initialAgentName, initialAgentColor, taskListId, remoteSessionConfig, autoTickIntervalMs
  const appComponentPattern =
    /function ([$\w]+)\(\{(?:\w+:[$\w]+(?:=(?:[^,]+,|[^}]+\})|[,}]))+initialFileHistorySnapshots:[$\w]+,(?:\w+:[$\w]+(?:=(?:[^,]+,|[^}]+\})|[,}]))+\)/g;

  const allMatches = Array.from(fileContents.matchAll(appComponentPattern));
  // Filter to only matches that contain 'commands:' - unique to main app component
  const matches = allMatches.filter(m => m[0].includes('commands:'));
  if (matches.length === 0) {
    console.error(
      'patch: getMainAppComponentBodyStart: failed to find appComponentPattern'
    );
    return null;
  }

  // Take the very longest match
  let longestMatch = matches[0];
  for (const match of matches) {
    if (match[0].length > longestMatch[0].length) {
      longestMatch = match;
    }
  }

  if (longestMatch.index === undefined) {
    console.error(
      'patch: getMainAppComponentBodyStart: failed to find appComponentPattern longestMatch'
    );
    return null;
  }

  return longestMatch.index + longestMatch[0].length;
};

/**
 * Get app state selector and useState function names
 */
export interface AppStateFns {
  appStateUseSelectorFn: string;
  appStateSetState: string;
  selectorIndex?: number;
  setStateIndex?: number;
}

const TWEAKCC_MODULE_MARK = '/*@@TWEAKCC_MODULE:';

const moduleBoundsAt = (
  file: string,
  index: number
): { start: number; end: number } | null => {
  const start = file.lastIndexOf(TWEAKCC_MODULE_MARK, index);
  if (start === -1) return null;
  const next = file.indexOf(TWEAKCC_MODULE_MARK, start + 1);
  return { start, end: next === -1 ? file.length : next };
};

/**
 * After the 2.1.246 ESM split, a function's local name in its defining module
 * is not the name other modules import. Map defining-local → export → local
 * name at `useIndex`. On a single-module bundle there are no sentinels and
 * the defining name is used as-is.
 */
export const resolveNameAt = (
  file: string,
  definingLocal: string,
  definingIndex: number,
  useIndex: number
): string => {
  const defBounds = moduleBoundsAt(file, definingIndex);
  const useBounds = moduleBoundsAt(file, useIndex);
  if (!defBounds || !useBounds || defBounds.start === useBounds.start) {
    return definingLocal;
  }
  const defMod = file.slice(defBounds.start, defBounds.end);
  const exp = defMod.match(/export\{([^}]+)\}/);
  if (!exp) return definingLocal;
  let exported: string | null = null;
  for (const part of exp[1].split(',')) {
    const m = part.match(/^([$\w]+)(?: as ([$\w]+))?$/);
    if (m && m[1] === definingLocal) {
      exported = m[2] ?? m[1];
      break;
    }
  }
  if (!exported) return definingLocal;
  const useHead = file.slice(
    useBounds.start,
    Math.min(useBounds.end, useBounds.start + 80000)
  );
  const escaped = exported.replace(/\$/g, '\\$');
  const renamed = useHead.match(
    new RegExp(`(?:^|[,{])${escaped} as ([${'$'}\\w]+)`)
  );
  if (renamed) return renamed[1];
  return definingLocal;
};

export const getAppStateSelectorAndUseState = (
  fileContents: string
): AppStateFns | null => {
  const appStateErr =
    'useAppState/useSetAppState cannot be called outside of an <AppStateProvider />';
  const errIdx = fileContents.indexOf(appStateErr);
  if (errIdx !== -1) {
    // Method 0 — CC >= 2.1.251: the selector no longer inlines
    // useSyncExternalStore. It delegates to an imported helper:
    //   function SEL(t){let s=STORE();return HOOK(s,t)}
    //   function SET(){return STORE().setState}
    // Anchor on the unique provider error and search the enclosing module
    // (or the rest of the file when there are no module sentinels) — do not
    // require the pair to sit inside a fixed-size window.
    const bounds = moduleBoundsAt(fileContents, errIdx);
    const regionStart = bounds ? bounds.start : errIdx;
    const regionEnd = bounds ? bounds.end : fileContents.length;
    const moduleRegion = fileContents.slice(regionStart, regionEnd);

    const start334 = bounds ? bounds.start : Math.max(0, errIdx - 400);
    const region334 = fileContents.slice(start334, regionEnd);
    const throwM = region334.match(
      /function ([$\w]+)\(\)\{throw ReferenceError\("useAppState\/useSetAppState cannot be called/
    );
    if (throwM) {
      const thrower = throwM[1].replace(/\$/g, '\\$');
      const selectorPat336 = new RegExp(
        `function ([$\\w]+)\\(([$\\w]+)\\)\\{let ([$\\w]+)=[$\\w]+\\([$\\w]+,\\2,${thrower}\\);return \\3\\}`
      );
      const selectorPat334 = new RegExp(
        `function ([$\\w]+)\\(([$\\w]+)\\)\\{return [$\\w]+\\([$\\w]+,\\2,${thrower}\\)\\}`
      );
      const setPat334 =
        /function ([$\w]+)\(\)\{return ([$\w]+)\(\)\.setState\}/;
      const sel334 =
        region334.match(selectorPat336) ?? region334.match(selectorPat334);
      const set334 = region334.match(setPat334);
      if (
        sel334 &&
        sel334.index !== undefined &&
        set334 &&
        set334.index !== undefined
      ) {
        return {
          appStateUseSelectorFn: sel334[1],
          appStateSetState: set334[1],
          selectorIndex: start334 + sel334.index,
          setStateIndex: start334 + set334.index,
        };
      }
    }

    const selectorPat251 =
      /function ([$\w]+)\(([$\w]+)\)\{let ([$\w]+)=([$\w]+)\(\);return [$\w]+\(\3,\2\)\}/;
    const setPat251 = /function ([$\w]+)\(\)\{return ([$\w]+)\(\)\.setState\}/;
    const sel251 = moduleRegion.match(selectorPat251);
    const set251 = moduleRegion.match(setPat251);
    if (
      sel251 &&
      sel251.index !== undefined &&
      set251 &&
      set251.index !== undefined
    ) {
      return {
        appStateUseSelectorFn: sel251[1],
        appStateSetState: set251[1],
        selectorIndex: regionStart + sel251.index,
        setStateIndex: regionStart + set251.index,
      };
    }

    // Method 0 (CC >= 2.1.246): the app-state store is its own ESM module.
    // useSyncExternalStore is an imported binding, so the old identifier hunt
    // never sees it. Unique anchor is the provider error string. Shape:
    //   function SEL(t){let e=STORE(),n=()=>{let i=e.getState();return t(i)};return HOOK(e.subscribe,n,n)}
    //   function SET(){return STORE().setState}
    const start = Math.max(0, errIdx - 400);
    const region = fileContents.slice(start, errIdx + 1200);
    const selectorPat =
      /function ([$\w]+)\(([$\w]+)\)\{let ([$\w]+)=([$\w]+)\(\),([$\w]+)=\(\)=>\{let ([$\w]+)=\3\.getState\(\);return \2\(\6\)\};return [$\w]+\(\3\.subscribe,\5,\5\)\}/;
    const setPat = /function ([$\w]+)\(\)\{return ([$\w]+)\(\)\.setState\}/;
    const sel = region.match(selectorPat);
    const set = region.match(setPat);
    if (sel && sel.index !== undefined && set && set.index !== undefined) {
      return {
        appStateUseSelectorFn: sel[1],
        appStateSetState: set[1],
        selectorIndex: start + sel.index,
        setStateIndex: start + set.index,
      };
    }
  }

  // CC <2.1.83: function D8(...`Your selector in...function iA(){return STORE().setState}
  const oldPattern =
    /function ([$\w]+)\(.{0,110}`Your selector in.{0,1000}?function ([$\w]+)\(\)\{return [$\w]+\(\)\.setState\}/;
  const oldMatch = fileContents.match(oldPattern);

  if (oldMatch) {
    return {
      appStateUseSelectorFn: oldMatch[1],
      appStateSetState: oldMatch[2],
      selectorIndex: oldMatch.index,
    };
  }

  // CC >=2.1.83: Find selector function that uses useSyncExternalStore with a store
  // that contains thinkingEnabled. Pattern:
  //   function D8(A){...STORE(),...useSyncExternalStore(...)...}
  //   function iA(){return STORE().setState}
  // where STORE is used in context with thinkingEnabled

  // Step 1: Find setState functions: function NAME(){return STORE().setState}
  const setStatePat = /function ([$\w]+)\(\)\{return ([$\w]+)\(\)\.setState\}/g;
  const setStateMatches = Array.from(fileContents.matchAll(setStatePat));

  for (const ssMatch of setStateMatches) {
    const setStateFn = ssMatch[1];
    const storeFn = ssMatch[2];

    // Step 2: Find the selector function that calls STORE() and useSyncExternalStore
    // within its own body (no crossing function boundaries)
    const escapedStore = storeFn.replace(/\$/g, '\\$');
    const selectorPat = new RegExp(
      `function ([$\\w]+)\\([$\\w]+\\)\\{(?:(?!\\bfunction\\b).){0,300}${escapedStore}\\(\\)(?:(?!\\bfunction\\b).){0,300}useSyncExternalStore\\(`
    );
    const selectorMatch = fileContents.match(selectorPat);
    if (!selectorMatch) continue;

    const selectorFn = selectorMatch[1];

    // Step 3: Verify this is the app state store (has thinkingEnabled)
    const escapedSelector = selectorFn.replace(/\$/g, '\\$');
    const verifyPat = new RegExp(`${escapedSelector}\\(.{0,80}thinkingEnabled`);
    if (!verifyPat.test(fileContents)) continue;

    return {
      appStateUseSelectorFn: selectorFn,
      appStateSetState: setStateFn,
      selectorIndex: selectorMatch.index,
      setStateIndex: ssMatch.index,
    };
  }

  console.error(
    'patch: getAppStateSelectorAndUseState: failed to find pattern'
  );
  return null;
};

/**
 * Find the top-level position before the slash command list
 * This is where we'll insert the toolset component definition
 */
export const findTopLevelPositionBeforeSlashCommand = (
  fileContents: string
): number | null => {
  const arrayEnd = findSlashCommandListEndPosition(fileContents);
  if (arrayEnd === null) {
    console.error(
      'patch: findTopLevelPositionBeforeSlashCommand: failed to find arrayEnd'
    );
    return null;
  }

  // Example code structure (from spec):
  // var Nb2, Dj, bD, ttA, YeA, etA;
  // var OH = R(() => {
  //   _A1();
  //   mTQ();
  //   ...
  //   ((Nb2 = G0(() => [
  //     Lb2,
  //     Cv2,
  //     pTQ,  <-- We're at the end of this array
  //   ]
  //
  // We need to walk backwards from arrayEnd to find the opening '{' of the block
  // that contains this array, then find the semicolon before it.

  // Use stack machine to walk backwards out of the block
  let level = 1; // We're inside a block
  let i = arrayEnd;

  while (i >= 0 && level > 0) {
    if (fileContents[i] === '}') {
      level++; // Going backwards, so } means entering a deeper block
    } else if (fileContents[i] === '{') {
      level--; // Going backwards, so { means exiting a block
      if (level === 0) {
        break; // Found the opening brace
      }
    }
    i--;
  }

  if (i < 0) {
    console.error(
      'patch: findTopLevelPositionBeforeSlashCommand: failed to find matching open-brace'
    );
    return null;
  }

  // Now walk backwards from the '{' to find the previous semicolon
  while (i >= 0 && fileContents[i] !== ';') {
    i--;
  }

  if (i < 0) {
    console.error(
      'patch: findTopLevelPositionBeforeSlashCommand: failed to find matching semicolon'
    );
    return null;
  }

  // Return the position AFTER the semicolon
  return i + 1;
};

// ============================================================================
// SUB-PATCH IMPLEMENTATIONS
// ============================================================================

/**
 * Sub-patch 1: Add toolset field to app state initialization
 */
export const writeToolsetFieldToAppState = (oldFile: string): string | null => {
  // Find all occurrences of thinkingEnabled:SOMETHING()
  const thinkingEnabledPattern = /thinkingEnabled:([$\w]+)\(\)/g;
  const matches = Array.from(oldFile.matchAll(thinkingEnabledPattern));

  if (matches.length === 0) {
    console.error('patch: toolsets: failed to find thinkingEnabled pattern');
    return null;
  }

  // Collect all end indices
  const modifications: { index: number }[] = [];
  for (const match of matches) {
    if (match.index !== undefined) {
      const endIndex = match.index + match[0].length;
      modifications.push({ index: endIndex });
    }
  }

  // Sort in descending order to avoid index shifts
  modifications.sort((a, b) => b.index - a.index);

  // Apply modifications
  let newFile = oldFile;
  // Start both fields empty, as upstream does. The selection expression reads
  // `state.toolset ?? <mode binding>`, so ANY starting value short-circuits it:
  // seeding the default here means the permission mode and the four
  // TWEAKCC_TOOLSET_* variables are never consulted until something clears the
  // field, which in practice is the first Shift+Tab. The default is already the
  // tail of that same expression, so it still applies when no mode matches.
  const textToInsert = `,toolset:undefined,toolsetAutoMode:null`;
  for (const mod of modifications) {
    newFile =
      newFile.slice(0, mod.index) + textToInsert + newFile.slice(mod.index);
  }

  if (newFile === oldFile) {
    console.error('patch: toolsets: failed to modify app state initialization');
    return null;
  }

  // Show diff for the last modification (representative of all changes)
  const lastMod = modifications[modifications.length - 1];
  showDiff(oldFile, newFile, textToInsert, lastMod.index, lastMod.index);

  return newFile;
};

/**
 * Sub-patch 2: Modify tool fetching useMemo to respect toolset
 */
export const writeToolFetchingUseMemo = (
  oldFile: string,
  toolsets: Toolset[],
  defaultToolset: string | null,
  acceptEditsToolset?: string | null,
  planModeToolset?: string | null
): string | null => {
  const toolsetsJSON = JSON.stringify(
    Object.fromEntries(
      toolsets.map(ts => [
        ts.name,
        ts.allowedTools === '*' ? '*' : ts.allowedTools,
      ])
    )
  );

  // Method 0 — CC >= 2.1.251: the React-side `let X=F(A,B.tools,C)` merge
  // was promoted into the host class. The UI list is now
  // `renderingTools:this.addDisplayOnlyTools(TOOLS)` inside derive().
  // Anchor on that unique call and find derive()'s getState by search,
  // not by a distance window.
  // CC >= 2.1.292 passes a second argument, so match only the first one and
  // leave the remainder of the call untouched.
  const renderPat =
    /renderingTools:this\.addDisplayOnlyTools\(([$\w]+)(?=[,)])/;
  const renderMatch = oldFile.match(renderPat);
  if (renderMatch && renderMatch.index !== undefined) {
    const derivePat = /derive\(\)\{let ([$\w]+)=this\.store\.getState\(\)/g;
    let deriveMatch: RegExpExecArray | null = null;
    for (const candidate of oldFile.matchAll(derivePat)) {
      if (
        candidate.index !== undefined &&
        candidate.index < renderMatch.index
      ) {
        deriveMatch = candidate;
      } else {
        break;
      }
    }
    if (!deriveMatch || deriveMatch.index === undefined) {
      console.error(
        'patch: toolsets: toolFetchingMemo: failed to find derive() for renderingTools'
      );
      return null;
    }
    const stateVar = deriveMatch[1];
    const toolsVar = renderMatch[1];
    const helper =
      `const __ts=${toolsetsJSON},__tf=(t,s)=>{` +
      `const n=${getToolsetFallbackExpression('s', defaultToolset, acceptEditsToolset, planModeToolset)};` +
      `globalThis.__tweakcc_toolset={name:n,tools:__ts[n]};` +
      `if(__ts.hasOwnProperty(n)){const a=__ts[n];if(a==="*")return t;` +
      `return t.filter(d=>a.includes(d.name))}return t};`;
    const renderRepl = `renderingTools:this.addDisplayOnlyTools(__tf(${toolsVar},${stateVar})`;
    let newFile =
      oldFile.slice(0, renderMatch.index) +
      renderRepl +
      oldFile.slice(renderMatch.index + renderMatch[0].length);
    const insertAt = deriveMatch.index + 'derive(){'.length;
    newFile = newFile.slice(0, insertAt) + helper + newFile.slice(insertAt);
    showDiff(
      oldFile,
      newFile,
      renderRepl,
      renderMatch.index,
      renderMatch.index
    );
    return newFile;
  }

  const stateInfo = getAppStateSelectorAndUseState(oldFile);
  if (!stateInfo) {
    console.error(
      'patch: toolsets: toolFetchingMemo: failed to find app state info'
    );
    return null;
  }

  const { appStateUseSelectorFn, selectorIndex } = stateInfo;

  // Pattern to find: let toolAggregationVar=toolAggregationCode(arg1,arg2.tools,arg3);
  const pattern = /let ([$\w]+)=([$\w]+\([$\w]+,[$\w]+\.tools,[$\w]+\)),/;
  const match = oldFile.match(pattern);

  if (!match || match.index === undefined) {
    console.error('patch: toolsets: failed to find tool aggregation pattern');
    return null;
  }

  const selectorFn =
    selectorIndex !== undefined
      ? resolveNameAt(
          oldFile,
          appStateUseSelectorFn,
          selectorIndex,
          match.index
        )
      : appStateUseSelectorFn;

  const toolAggregationVar = match[1];
  const toolAggregationCode = match[2];

  // Generate the replacement code
  const replacement = `let currentToolset = ${selectorFn}(state => ${getToolsetFallbackExpression('state', defaultToolset, acceptEditsToolset, planModeToolset)});
let ${toolAggregationVar} = undefined;
const toolsets = ${toolsetsJSON};
if (toolsets.hasOwnProperty(currentToolset)) {
  const allowedTools = toolsets[currentToolset];
  if (allowedTools === "*") {
    ${toolAggregationVar} = ${toolAggregationCode};
  } else {
    ${toolAggregationVar} = ${toolAggregationCode}.filter((toolDef) => allowedTools.includes(toolDef.name));
  }
} else {
  ${toolAggregationVar} = ${toolAggregationCode};
}let `;

  const startIndex = match.index;
  const endIndex = startIndex + match[0].length;

  const newFile =
    oldFile.slice(0, startIndex) + replacement + oldFile.slice(endIndex);

  showDiff(oldFile, newFile, replacement, startIndex, endIndex);

  return newFile;
};

/**
 * Sub-patch 2b: Patch computeTools() to also filter the tools sent to the API.
 *
 * Sub-patch 2 only filters the UI display list (useMergedTools). The actual tools
 * sent to the Claude API come from computeTools() inside getToolUseContext(), which
 * independently recomputes the full unfiltered tool list from the store.
 *
 * In the minified code, computeTools looks like:
 *   VARNAME=()=>{let STATE=STORE.getState(),
 *     ASSEMBLED=assembleToolPool(STATE.toolPermissionContext,STATE.mcp.tools),
 *     MERGED=mergeAndFilterTools(INIT,ASSEMBLED,STATE.toolPermissionContext.mode);
 *     if(!AGENT)return MERGED;
 *     return resolve(AGENT,MERGED,!1,!0).resolvedTools}
 *
 * We wrap both return statements with the toolset filter.
 */
export const writeComputeToolsFilter = (
  oldFile: string,
  toolsets: Toolset[],
  defaultToolset: string | null,
  acceptEditsToolset?: string | null,
  planModeToolset?: string | null
): string | null => {
  // Create toolsets mapping (shared by both methods)
  const toolsetsMapJSON = JSON.stringify(
    Object.fromEntries(
      toolsets.map(ts => [
        ts.name,
        ts.allowedTools === '*' ? '*' : ts.allowedTools,
      ])
    )
  );

  const classFilterHelper = `globalThis.__tweakcc_appStore=this.store;const __ts=${toolsetsMapJSON},__tf=(t,s)=>{const n=${getToolsetFallbackExpression('s', defaultToolset, acceptEditsToolset, planModeToolset)};globalThis.__tweakcc_toolset={name:n,tools:__ts[n]};if(__ts.hasOwnProperty(n)){const a=__ts[n];if(a==="*")return t;return t.filter(d=>a.includes(d.name))}return t};`;

  // Method 0 — CC >= 2.1.251: computeTools is a one-line delegate
  //   computeTools=()=>this.computeToolPoolFresh().tools
  // and the cache/assemble body moved into computeToolPool. Wrapping
  // computeToolPoolFresh filters every public reader (computeTools and
  // the getToolUseContext destructure) while the snapshot comparison
  // still sees the unfiltered list. Anchor on the unique field name
  // and walk the body — do not require a window to the cache returns.
  const freshHead = oldFile.match(
    /computeToolPoolFresh=\(\)=>\{let ([$\w]+)=this\.store\.getState\(\),/
  );
  if (freshHead && freshHead.index !== undefined) {
    const braceIndex = freshHead.index + 'computeToolPoolFresh=()=>'.length;
    const bodyEnd = matchDelimiter(oldFile, braceIndex);
    if (bodyEnd !== null) {
      const stateVar = freshHead[1];
      const body = oldFile.slice(braceIndex + 1, bodyEnd);
      const ret = body.match(/return ([$\w]+);?\s*$/);
      if (ret && ret.index !== undefined) {
        const pv = ret[1];
        const patched =
          classFilterHelper +
          body.slice(0, ret.index) +
          `return{...${pv},tools:__tf(${pv}.tools,${stateVar})}` +
          body.slice(ret.index + ret[0].length);
        const newFile =
          oldFile.slice(0, braceIndex + 1) + patched + oldFile.slice(bodyEnd);
        showDiff(oldFile, newFile, patched, freshHead.index, bodyEnd + 1);
        return newFile;
      }
    }
  }

  // Method 0 (CC >= 2.1.246): computeTools is a class field that reads the
  // store off `this`, not a useCallback closure. Both exits are wrapped; the
  // cache still stores the UNFILTERED list so a /toolset switch takes effect
  // without invalidating it. Also stashes the store on globalThis so the
  // slash-command path can set `toolset` without a React hook in scope.
  const classHead = oldFile.match(
    /computeTools=\(\)=>\{let ([$\w]+)=this\.store\.getState\(\),/
  );
  if (classHead && classHead.index !== undefined) {
    const braceIndex = classHead.index + 'computeTools=()=>'.length;
    const bodyEnd = matchDelimiter(oldFile, braceIndex);
    if (bodyEnd !== null) {
      const stateVar = classHead[1];
      const body = oldFile.slice(braceIndex + 1, bodyEnd);
      let patched = classFilterHelper + body;
      const final = patched.match(
        /return this\.toolPoolCache=\{key:([$\w]+),result:([$\w]+)\},\2/
      );
      if (final && final.index !== undefined) {
        const keyVar = final[1];
        const rv = final[2];
        patched =
          patched.slice(0, final.index) +
          `return this.toolPoolCache={key:${keyVar},result:${rv}},__tf(${rv},${stateVar})` +
          patched.slice(final.index + final[0].length);
      }
      const cached = patched.match(/return ([$\w]+)\.result;/);
      if (cached && cached.index !== undefined) {
        const cv = cached[1];
        patched =
          patched.slice(0, cached.index) +
          `return __tf(${cv}.result,${stateVar});` +
          patched.slice(cached.index + cached[0].length);
      }
      const startIndex = classHead.index;
      const newFile =
        oldFile.slice(0, braceIndex + 1) + patched + oldFile.slice(bodyEnd);
      showDiff(oldFile, newFile, patched, startIndex, bodyEnd + 1);
      return newFile;
    }
  }

  const stateInfo = getAppStateSelectorAndUseState(oldFile);
  if (!stateInfo) {
    console.error(
      'patch: toolsets: computeToolsFilter: failed to find app state info'
    );
    return null;
  }

  // stateInfo validated above — computeTools reads toolset from STORE.getState() directly

  // Method 1 (CC >=2.1.219): the closure gained a ref-backed memo cache and the
  // agent-resolution branch collapsed into a ternary inside a post-filter call:
  //   VAR=NS.useCallback(()=>{let STATE=STORE.getState(),CACHE=REF.current;
  //     if(CACHE!==null&&CACHE.tpc===STATE.toolPermissionContext&&...)return CACHE.result;
  //     SIDE(...);
  //     let ASSEMBLED=ASSEMBLE(STATE.toolPermissionContext,STATE.mcp.tools,{skillTools:STATE.skillTools}),
  //       MERGED=MERGE(INIT,ASSEMBLED,STATE.toolPermissionContext.mode),
  //       RESULT=POST(AGENT?RESOLVE(AGENT,MERGED,!1,!0).resolvedTools:MERGED,STATE.toolPermissionContext);
  //     return REF.current={tpc:...,result:RESULT},RESULT},[deps])
  // Both exits are wrapped; the cache keeps storing the UNFILTERED list so a
  // /toolset switch takes effect without invalidating the memo.
  //
  // CC 2.1.232 kept this shape but grew two optional pieces, both tolerated
  // below so older builds still match: the assemble call's options object
  // gained `,activeAgents:STATE.agentDefinitions.activeAgents`, and the agent
  // arm wraps MERGED in a nested call —
  // `RESOLVE(AGENT,INNER(AGENT,MERGED,STATE.toolPermissionContext,{...}),!1,!0)`
  // instead of `RESOLVE(AGENT,MERGED,!1,!0)`. The cache-guard and cache-object
  // windows also widened to 600 because the guard gained an `ad` key.
  //
  // CC 2.1.233 added a THIRD declarator to the opening `let` — the todo-tools
  // read (`,Nn=pJ()`) that feeds the new `todoTools` cache key — landing between
  // `REF.current` and the `if(`. The optional declarator list below tolerates
  // that and any further ones, since Anthropic keeps hanging cache keys here.
  const memoPattern =
    /([,;{])([$\w]+)=([$\w]+\.useCallback\()\(\)=>\{let ([$\w]+)=([$\w]+)\.getState\(\),([$\w]+)=([$\w]+)\.current(?:,[$\w]+=[^;]{0,80})*;if\(\6!==null&&[\s\S]{0,600}?\)return \6\.result;[\s\S]{0,300}?let ([$\w]+)=[$\w]+\(\4\.toolPermissionContext,\4\.mcp\.tools(?:,\{skillTools:\4\.skillTools(?:,activeAgents:[^{}]*)?\})?\),([$\w]+)=[$\w]+\([$\w]+,\8,\4\.toolPermissionContext\.mode\),([$\w]+)=[$\w]+\([$\w]+\?[$\w]+\([$\w]+,(?:\9|[$\w]+\([$\w]+,\9,[^()]*\)),!1,!0\)\.resolvedTools:\9,\4\.toolPermissionContext\);return \7\.current=\{[\s\S]{0,600}?result:\10\},\10\},\[/;

  const memoMatch = oldFile.match(memoPattern);
  if (memoMatch && memoMatch.index !== undefined) {
    const full = memoMatch[0];
    const stateVar = memoMatch[4];
    const cacheVar = memoMatch[6];
    const resultVar = memoMatch[10];

    const helper = `const __ts=${toolsetsMapJSON},__tf=(t,s)=>{const n=${getToolsetFallbackExpression('s', defaultToolset, acceptEditsToolset, planModeToolset)};globalThis.__tweakcc_toolset={name:n,tools:__ts[n]};if(__ts.hasOwnProperty(n)){const a=__ts[n];if(a==="*")return t;return t.filter(d=>a.includes(d.name))}return t};`;

    const bodyStart = full.indexOf('()=>{');
    const cachedReturn = `return ${cacheVar}.result;`;
    const cachedIndex = full.indexOf(cachedReturn);
    const tail = `,${resultVar}},[`;

    if (bodyStart === -1 || cachedIndex === -1 || !full.endsWith(tail)) {
      console.error(
        'patch: toolsets: computeToolsFilter: memoized shape matched but landmarks missing'
      );
      return null;
    }

    // Splice from the highest index down so earlier offsets stay valid.
    let patched =
      full.slice(0, full.length - tail.length) +
      `,__tf(${resultVar},${stateVar})},[`;
    patched =
      patched.slice(0, cachedIndex) +
      `return __tf(${cacheVar}.result,${stateVar});` +
      patched.slice(cachedIndex + cachedReturn.length);
    patched =
      patched.slice(0, bodyStart + 5) + helper + patched.slice(bodyStart + 5);

    const startIndex = memoMatch.index;
    const endIndex = startIndex + full.length;
    const newFile =
      oldFile.slice(0, startIndex) + patched + oldFile.slice(endIndex);

    showDiff(oldFile, newFile, patched, startIndex, endIndex);

    return newFile;
  }

  // Method 2 (CC <=2.1.218): find the computeTools closure pattern:
  // Old form: VAR=()=>{let STATE=STORE.getState(),ASSEMBLED=ASSEMBLE(STATE.toolPermissionContext,STATE.mcp.tools),MERGED=MERGE(INIT,ASSEMBLED,STATE.toolPermissionContext.mode);if(!AGENT)return MERGED;return RESOLVE(AGENT,MERGED,!1,!0).resolvedTools}
  // CC 2.1.140+: VAR=NS.useCallback(()=>{...let ASSEMBLED=ASSEMBLE(STATE.toolPermissionContext,STATE.mcp.tools,{skillTools:STATE.skillTools}),...},[deps])
  const pattern =
    /([$\w]+)=(?:([$\w]+\.useCallback\())?\(\)=>\{let ([$\w]+)=([$\w]+)\.getState\(\),([$\w]+)=([$\w]+)\(\3\.toolPermissionContext,\3\.mcp\.tools(?:,\{skillTools:\3\.skillTools\})?\),([$\w]+)=([$\w]+)\([$\w]+,\5,\3\.toolPermissionContext\.mode\);if\(!([$\w]+)\)return \7;return ([$\w]+)\(\9,\7,!1,!0\)\.resolvedTools\}/;

  const match = oldFile.match(pattern);
  if (!match || match.index === undefined) {
    console.error(
      'patch: toolsets: computeToolsFilter: failed to find computeTools pattern'
    );
    return null;
  }

  const closureVar = match[1];
  const useCallbackPrefix = match[2] || '';
  const stateVar = match[3];
  const storeVar = match[4];
  const assembledVar = match[5];
  const assembleFn = match[6];
  const mergedVar = match[7];
  const mergeFn = match[8];
  const agentVar = match[9];
  const resolveFn = match[10];
  const skillToolsArg = match[0].includes(`{skillTools:${stateVar}.skillTools}`)
    ? `,{skillTools:${stateVar}.skillTools}`
    : '';

  // Create toolsets mapping
  const toolsetsJSON = JSON.stringify(
    Object.fromEntries(
      toolsets.map(ts => [
        ts.name,
        ts.allowedTools === '*' ? '*' : ts.allowedTools,
      ])
    )
  );

  // Actually let me re-examine the match to get the init tools var
  const fullMatch = match[0];
  // Extract the init var from MERGE(INIT,ASSEMBLED,...)
  const mergeCallMatch = fullMatch.match(
    new RegExp(
      `${mergeFn.replace(/\$/g, '\\$')}\\(([$\\w]+),${assembledVar.replace(/\$/g, '\\$')},`
    )
  );
  if (!mergeCallMatch) {
    console.error(
      'patch: toolsets: computeToolsFilter: failed to extract init var from merge call'
    );
    return null;
  }
  const initVar = mergeCallMatch[1];

  // Set globalThis.__tweakcc_toolset so the error message helper can read it
  const newClosure = `${closureVar}=${useCallbackPrefix}()=>{let ${stateVar}=${storeVar}.getState(),${assembledVar}=${assembleFn}(${stateVar}.toolPermissionContext,${stateVar}.mcp.tools${skillToolsArg}),${mergedVar}=${mergeFn}(${initVar},${assembledVar},${stateVar}.toolPermissionContext.mode);const __ts=${toolsetsJSON},__tc=${getToolsetFallbackExpression(stateVar, defaultToolset, acceptEditsToolset, planModeToolset)},__tf=(t)=>{globalThis.__tweakcc_toolset={name:__tc,tools:__ts[__tc]};if(__ts.hasOwnProperty(__tc)){const a=__ts[__tc];if(a==="*")return t;return t.filter(d=>a.includes(d.name))}return t};if(!${agentVar})return __tf(${mergedVar});return __tf(${resolveFn}(${agentVar},${mergedVar},!1,!0).resolvedTools)}`;

  const startIndex = match.index;
  const endIndex = startIndex + fullMatch.length;

  const newFile =
    oldFile.slice(0, startIndex) + newClosure + oldFile.slice(endIndex);

  showDiff(oldFile, newFile, newClosure, startIndex, endIndex);

  return newFile;
};

/**
 * Sub-patch 2c: Patch the non-interactive --print tool context.
 *
 * The interactive app passes tools from computeTools(), patched above. The
 * print path builds its own tools list from app state and passes it directly
 * to the query loop, so it needs the same filter at that callsite.
 */
export const writePrintToolsFilter = (
  oldFile: string,
  toolsets: Toolset[],
  defaultToolset: string | null,
  acceptEditsToolset?: string | null,
  planModeToolset?: string | null
): string | null => {
  const toolsetsJSON = JSON.stringify(
    Object.fromEntries(
      toolsets.map(ts => [
        ts.name,
        ts.allowedTools === '*' ? '*' : ts.allowedTools,
      ])
    )
  );

  // Anchored on unique code SHAPES, with every relationship derived by search
  // rather than by distance. Two earlier forms broke on the same class of
  // change: `let X=F(S)` plus a 2500-char lookahead (CC 2.1.235 pushed the pair
  // 2,672 apart), then `tools:X,refreshTools:()=>F(G())` in one object literal.
  //
  // CC 2.1.238 split that object. The print path now hoists its arrows into
  // named consts and hands the SAME thunk to both slots, and the eager array
  // moved to a different call:
  //
  //   let Pk=zs(sH), …                                   // eager, for ACy(...)
  //   Yh=()=>zs(l()), If=()=>Iiu(…),
  //   CS={session:e,refreshTools:Yh,refreshMcpClients:If,verbose:…}
  //   Qe??=ICy({...CS, tools:Yh, mcpClients:If, …})      // lazy branch
  //   ACy({...CS, …, tools:Pk, mcpClients:fM, …})        // eager branch
  //
  // So there are two initialisation sites, not one, and filtering only the
  // thunk would leave `--print`'s actual submission unfiltered. Pin the thunk
  // off the `{session:…,refreshTools:…}` object (one match), read `computeFn`
  // and `getterFn` out of its declaration, then find the eager declaration by
  // `computeFn` and confirm it against its own `tools:` use site.
  // CC 2.1.326 put `admitsMcpTool:(L)=>{…}` between `refreshTools:` and
  // `refreshMcpClients:`. Its body nests braces, so pin the object by its
  // `{session:…,refreshTools:X,admitsMcpTool:` head and take the first
  // `refreshMcpClients:Y,verbose:` after it.
  const findPrintContext = ():
    | { index: number; thunkVar: string; mcpVar: string }
    | undefined => {
    const head = oldFile.match(
      /\{session:[$\w]+,refreshTools:([$\w]+),admitsMcpTool:/
    );
    if (head && head.index !== undefined) {
      const tailRe = /refreshMcpClients:([$\w]+),verbose:/g;
      tailRe.lastIndex = head.index;
      const tail = tailRe.exec(oldFile);
      if (tail)
        return { index: head.index, thunkVar: head[1], mcpVar: tail[1] };
    }
    const legacy = oldFile.match(
      /\{session:[$\w]+,refreshTools:([$\w]+),refreshMcpClients:([$\w]+),verbose:/
    );
    if (legacy && legacy.index !== undefined)
      return { index: legacy.index, thunkVar: legacy[1], mcpVar: legacy[2] };
    return undefined;
  };
  const csMatch = findPrintContext();
  // Method 2 (below) handles every build up to and including CC 2.1.237, where
  // `tools:` and `refreshTools:` still shared one object literal. Fall through
  // rather than failing, so this patch keeps working on the older shape.
  const escapeIdent = (name: string) => name.replace(/\$/g, '\\$');
  if (csMatch) {
    const thunkVar = csMatch.thunkVar;

    // Already patched: the thunk was rewritten to call the filter expression.
    if (
      new RegExp(
        `[,;{ ]${escapeIdent(thunkVar)}=\\(\\)=>\\{let s=[$\\w]+\\(\\);return \\(\\(t,s\\)=>\\{const p=`
      ).test(oldFile)
    ) {
      return oldFile;
    }

    const thunkDeclRe = new RegExp(
      `${escapeIdent(thunkVar)}=\\(\\)=>([$\\w]+)\\(([$\\w]+)\\(\\)\\)`,
      'g'
    );
    let thunkDecl: RegExpExecArray | null = null;
    for (
      let candidate = thunkDeclRe.exec(oldFile);
      candidate !== null;
      candidate = thunkDeclRe.exec(oldFile)
    ) {
      if (candidate.index < csMatch.index) thunkDecl = candidate;
      else {
        if (thunkDecl === null) thunkDecl = candidate;
        break;
      }
    }
    if (!thunkDecl || thunkDecl.index === undefined) {
      console.error(
        'patch: toolsets: printToolsFilter: failed to find the print tools thunk'
      );
      return null;
    }
    const computeFn = thunkDecl[1];
    const getterFn = thunkDecl[2];

    // The filter, written as a self-contained parenthesised arrow EXPRESSION
    // rather than a `const` statement. Both splice sites are declarators inside a
    // `let` list (`let bu={…},Yh=()=>zs(l()),…` and `let Pk=zs(sH),a5=…`), so a
    // statement spliced in front of either one closes the list mid-declarator and
    // yields JS Bun cannot parse. They are also in different blocks, so a shared
    // binding declared at one site is not in scope at the other. An expression is
    // valid in every position and needs no scope analysis; the cost is repeating
    // the toolset table once, which is a few KB.
    const filterExpr =
      `((t,s)=>{const p=${toolsetsJSON},n=${getToolsetFallbackExpression('s', defaultToolset, acceptEditsToolset, planModeToolset)};` +
      `globalThis.__tweakcc_toolset={name:n,tools:p[n]};` +
      `if(p.hasOwnProperty(n)){const a=p[n];if(a==="*")return t;` +
      `return t.filter(d=>a.includes(d.name))}return t})`;

    // Site 1: the shared thunk. Covers `tools:` on the lazy branch AND
    // `refreshTools:` on both, because 2.1.238 passes one value to all of them.
    const thunkReplacement = `${thunkVar}=()=>{let s=${getterFn}();return ${filterExpr}(${computeFn}(s),s)}`;
    let newFile =
      oldFile.slice(0, thunkDecl.index) +
      thunkReplacement +
      oldFile.slice(thunkDecl.index + thunkDecl[0].length);

    showDiff(
      oldFile,
      newFile,
      thunkReplacement,
      thunkDecl.index,
      thunkDecl.index + thunkReplacement.length
    );

    // Site 2: the eager array the non-SDK branch submits, if this build still
    // has one. Each `tools:X,mcpClients:Y,appendSystemPrompt:` use site is a
    // candidate; only one whose X is declared as `X=computeFn(S)` is the print
    // path's eager array. Unrelated callers share the use-site shape (CC 2.1.322
    // has an `analysisOnly` caller passing a parameter), so a candidate with no
    // such declaration is skipped rather than treated as a failure.
    const eagerCandidates = [
      ...newFile.matchAll(
        /tools:([$\w]+),mcpClients:([$\w]+),appendSystemPrompt:/g
      ),
    ]
      .map(m => m[1])
      .filter(name => name !== thunkVar);
    let eagerUse: string | undefined;
    let eagerDecl: RegExpMatchArray | null = null;
    for (const name of eagerCandidates) {
      eagerDecl = newFile.match(
        new RegExp(
          `(?<![$\\w.])${escapeIdent(name)}=${escapeIdent(computeFn)}\\(([$\\w]+)\\)`
        )
      );
      if (eagerDecl) {
        eagerUse = name;
        break;
      }
    }
    if (eagerCandidates.length === 0) {
      // Only the lazy branch exists in this build — the thunk covers everything.
      return newFile;
    }
    if (eagerUse === undefined) {
      // Method 1 — CC >=2.1.322: the eager array is gone. The print context is
      // built by `X=(M)=>({...M,…,tools:THUNK,mcpClients:MCP,…})`, so the query
      // engine reads tools only through the thunk patched above. Confirm that
      // wiring before declaring the eager site absent.
      const directWiring = new RegExp(
        `[{,]tools:${escapeIdent(thunkVar)},mcpClients:${escapeIdent(csMatch.mcpVar)}[,}]`
      );
      if (directWiring.test(newFile)) return newFile;
    }
    if (eagerUse === undefined || !eagerDecl || eagerDecl.index === undefined) {
      console.error(
        'patch: toolsets: printToolsFilter: failed to find print tools initialization'
      );
      return null;
    }
    const stateVar = eagerDecl[1];
    const eagerReplacement = `${eagerUse}=${filterExpr}(${computeFn}(${stateVar}),${stateVar})`;
    const beforeEager = newFile;
    newFile =
      newFile.slice(0, eagerDecl.index) +
      eagerReplacement +
      newFile.slice(eagerDecl.index + eagerDecl[0].length);

    showDiff(
      beforeEager,
      newFile,
      eagerReplacement,
      eagerDecl.index,
      eagerDecl.index + eagerReplacement.length
    );

    return newFile;
  }

  // ---------------------------------------------------------------------
  // Method 2 — CC <= 2.1.237: `tools:X,refreshTools:()=>F(G())` in one object.
  // ---------------------------------------------------------------------
  // Anchor on the USE site, not the declaration. `tools:X,refreshTools:()=>F(G())`
  // is a unique code shape; the declaration is not, so the old form matched
  // `let X=F(S)` and demanded the use within 2500 chars. CC 2.1.235 pushed them
  // 2,672 apart (MCP prewait code landed between) and the sub-patch silently
  // stopped matching. A declaration dominates its use, so once X and F are
  // pinned by the use site, the nearest preceding `let X=F(S)` is correct at any
  // distance and no window needs maintaining.
  const usePattern =
    /tools:([$\w]+),refreshTools:\(\)=>([$\w]+)\(([$\w]+)\(\)\)/;
  const useMatch = oldFile.match(usePattern);
  if (!useMatch || useMatch.index === undefined) {
    console.error(
      'patch: toolsets: printToolsFilter: failed to find print tools initialization'
    );
    return null;
  }

  const toolsVar = useMatch[1];
  const computeFn = useMatch[2];
  const getterFn = useMatch[3];

  // CC >=2.1.219 folded the declaration into a multi-declarator `let`, so the
  // statement can end on `,` instead of `;`: `let TOOLS=COMPUTE(STATE),NEXT=...`.
  const declPattern = new RegExp(
    `let ${escapeIdent(toolsVar)}=${escapeIdent(computeFn)}\\(([$\\w]+)\\)([;,])`,
    'g'
  );
  let declMatch: RegExpExecArray | null = null;
  for (
    let candidate = declPattern.exec(oldFile);
    candidate !== null;
    candidate = declPattern.exec(oldFile)
  ) {
    // Nearest declaration at or before the use; keep the first one after it only
    // as a fallback for a hoisted/closured shape.
    if (candidate.index < useMatch.index) declMatch = candidate;
    else {
      if (declMatch === null) declMatch = candidate;
      break;
    }
  }
  if (declMatch === null) {
    console.error(
      'patch: toolsets: printToolsFilter: failed to find print tools initialization'
    );
    return null;
  }

  const toolsMatch = declMatch;
  const stateVar = toolsMatch[1];
  const terminator = toolsMatch[2];

  // A `,` terminator means more declarators follow — reopen the `let` after the
  // injected statements so they keep their original binding form.
  const reopen = terminator === ',' ? 'let ' : '';
  const filterCode = `let ${toolsVar}=${computeFn}(${stateVar});const __tpts=${toolsetsJSON},__tptf=(t,s)=>{const n=${getToolsetFallbackExpression('s', defaultToolset, acceptEditsToolset, planModeToolset)};globalThis.__tweakcc_toolset={name:n,tools:__tpts[n]};if(__tpts.hasOwnProperty(n)){const a=__tpts[n];if(a==="*")return t;return t.filter(d=>a.includes(d.name))}return t};${toolsVar}=__tptf(${toolsVar},${stateVar});${reopen}`;

  let newFile =
    oldFile.slice(0, toolsMatch.index) +
    filterCode +
    oldFile.slice(toolsMatch.index + toolsMatch[0].length);

  showDiff(
    oldFile,
    newFile,
    filterCode,
    toolsMatch.index,
    toolsMatch.index + toolsMatch[0].length
  );

  const refreshPattern = new RegExp(
    `refreshTools:\\(\\)=>${computeFn.replace(/\$/g, '\\$')}\\(${getterFn.replace(/\$/g, '\\$')}\\(\\)\\)`
  );
  const refreshMatch = newFile.match(refreshPattern);
  if (!refreshMatch || refreshMatch.index === undefined) {
    console.error(
      'patch: toolsets: printToolsFilter: failed to find print refreshTools'
    );
    return null;
  }

  const refreshReplacement = `refreshTools:()=>{let s=${getterFn}();return __tptf(${computeFn}(s),s)}`;
  const beforeRefresh = newFile;
  newFile =
    newFile.slice(0, refreshMatch.index) +
    refreshReplacement +
    newFile.slice(refreshMatch.index + refreshMatch[0].length);

  showDiff(
    beforeRefresh,
    newFile,
    refreshReplacement,
    refreshMatch.index,
    refreshMatch.index + refreshMatch[0].length
  );

  return newFile;
};

/**
 * Sub-patch 2d: Replace "No such tool available" errors with toolset-aware messages.
 *
 * When a toolset is active and the model tries to call a filtered-out tool,
 * the generic "No such tool available: X" error wastes output context because
 * the model often tries alternative tools that are also unavailable.
 *
 * This patch replaces those errors with messages that list the available tools
 * and the active toolset, so the model knows what it CAN use.
 */
export const writeToolsetAwareErrors = (
  oldFile: string,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  _toolsets: Toolset[],
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  _defaultToolset: string | null
): string | null => {
  // Note: toolsets/defaultToolset params are unused — the helper reads from
  // globalThis.__tweakcc_toolset at runtime (set by writeComputeToolsFilter).

  // Replace the error template strings with toolset-aware versions.
  // CC <2.1.140 pattern: `<tool_use_error>Error: No such tool available: ${VARNAME}</tool_use_error>`
  // CC >=2.1.140 pattern: `<tool_use_error>Error: No such tool available: ${VARNAME}${HINT}</tool_use_error>`
  //   (second interpolation is an extra hint produced by a helper like $N6,
  //    e.g. ". <tool> exists but is not enabled in this context.")
  const errorPattern =
    /`<tool_use_error>Error: No such tool available: \$\{([$\w.]+)\}(?:\$\{([$\w.]+)\})?<\/tool_use_error>`/g;

  let newFile = oldFile;
  let matchCount = 0;

  // Helper reads from globalThis.__tweakcc_toolset (set by computeTools filter in sub-patch 2b)
  const helperName = '__tweakcc_toolErrorMsg';
  const helperFn =
    `function ${helperName}(toolName,hint){` +
    `hint=hint||"";` +
    `var info=globalThis.__tweakcc_toolset;` +
    `if(info&&info.tools&&info.tools!=="*"&&Array.isArray(info.tools)){` +
    `return "<tool_use_error>Error: No such tool available: "+toolName+hint+". The active toolset is '"+info.name+"' which only includes: "+info.tools.join(", ")+". Do not attempt to use "+toolName+" again — it will fail. If the user switches toolsets via /toolset, you may retry.</tool_use_error>"` +
    `}return "<tool_use_error>Error: No such tool available: "+toolName+hint+"</tool_use_error>"` +
    `};`;

  // Replace all error template literals with helper calls
  newFile = newFile.replace(errorPattern, (_match, varName, hintVar) => {
    matchCount++;
    return hintVar
      ? `${helperName}(${varName},${hintVar})`
      : `${helperName}(${varName})`;
  });

  if (matchCount === 0) {
    console.error(
      'patch: toolsets: toolsetAwareErrors: failed to find error pattern'
    );
    return null;
  }

  // Also replace the toolUseResult versions (without XML tags)
  const resultPattern =
    /`Error: No such tool available: \$\{([$\w.]+)\}(?:\$\{([$\w.]+)\})?`/g;
  newFile = newFile.replace(resultPattern, (_match, varName, hintVar) => {
    const call = hintVar
      ? `${helperName}(${varName},${hintVar})`
      : `${helperName}(${varName})`;
    return `${call}.replace(/<\\/?tool_use_error>/g,"")`;
  });

  // Inject the helper function at the top of the file (after the shebang/comments)
  const insertPoint = newFile.indexOf('\n', newFile.indexOf('// Version:'));
  if (insertPoint === -1) {
    console.error(
      'patch: toolsets: toolsetAwareErrors: failed to find insertion point for helper'
    );
    return null;
  }

  newFile =
    newFile.slice(0, insertPoint + 1) +
    helperFn +
    newFile.slice(insertPoint + 1);

  return newFile;
};

/**
 * Sub-patch 3: Add the toolset component definition
 */
export const writeToolsetComponentDefinition = (
  oldFile: string,
  toolsets: Toolset[],
  defaultToolset: string | null,
  acceptEditsToolset?: string | null,
  planModeToolset?: string | null
): string | null => {
  // No React global (a code-split bundle) is expected; the caller falls back
  // to a text /toolset command and says so.
  const reactVar = getReactVar(oldFile);
  if (!reactVar) return null;

  const insertionPoint = findTopLevelPositionBeforeSlashCommand(oldFile);
  if (insertionPoint === null) {
    console.error(
      'patch: toolsets: failed to find slash command insertion point'
    );
    return null;
  }

  const boxComponent = findBoxComponent(oldFile);
  if (!boxComponent) {
    console.error('patch: toolsets: failed to find Box component');
    return null;
  }

  const textComponent = findTextComponent(oldFile);
  if (!textComponent) {
    console.error('patch: toolsets: failed to find Text component');
    return null;
  }

  const selectComponent = findSelectComponentName(oldFile);
  if (!selectComponent) {
    console.error('patch: toolsets: failed to find Select component');
    return null;
  }

  const dividerComponent = findDividerComponentName(oldFile);

  const stateInfo = getAppStateSelectorAndUseState(oldFile);
  if (!stateInfo) {
    console.error('patch: toolsets: failed to find app state getter');
    return null;
  }

  const chalkVar = findChalkVar(oldFile);
  if (!chalkVar) {
    console.error('patch: toolsets: failed to find chalk variable');
    return null;
  }

  const { appStateUseSelectorFn, appStateSetState } = stateInfo;

  // Generate toolset names array
  const toolsetNames = JSON.stringify(toolsets.map(ts => ts.name));

  // Generate select options
  const selectOptions = JSON.stringify(
    toolsets.map(ts => ({
      label: ts.name,
      value: ts.name,
      description:
        ts.allowedTools === '*'
          ? 'All tools'
          : ts.allowedTools.length === 0
            ? 'No tools'
            : `${ts.allowedTools.length} tool${ts.allowedTools.length !== 1 ? 's' : ''}: ${ts.allowedTools.join(', ')}`,
    }))
  );

  // Generate the component code
  const componentCode = `const toolsetComp = ({ onExit, input }) => {
  const currentToolset = ${appStateUseSelectorFn}(state => ${getToolsetFallbackExpression('state', defaultToolset, acceptEditsToolset, planModeToolset)});

  const setState = ${appStateSetState}();

  // Handle command-line argument
  if (input !== "" && input != null) {
    if (!${toolsetNames}.includes(input)) {
      onExit(${chalkVar}.red(\`\${${chalkVar}.bold(input)} is not a valid toolset. Valid toolsets: \` + ${JSON.stringify(
        toolsets.map(t => t.name).join(', ')
      )}));
      return;
    } else {
      setState(prev => ({ ...prev, toolset: input, toolsetAutoMode: null }));
      onExit(\`Toolset changed to \${${chalkVar}.bold(input)}\`);
      return;
    }
  }

  // Render interactive UI
  return ${reactVar}.createElement(
    ${boxComponent},
    { flexDirection: "column" },
    ${dividerComponent ? `${reactVar}.createElement(${dividerComponent}, { dividerColor: "permission" }),` : `${reactVar}.createElement(${textComponent}, { dimColor: true }, "─".repeat(40)),`}
    ${reactVar}.createElement(
      ${boxComponent},
      { paddingX: 1, marginBottom: 1, flexDirection: "column" },
      ${reactVar}.createElement(${boxComponent}, null,
        ${reactVar}.createElement(${textComponent}, { bold: true, color: "remember" }, "Select toolset")
      ),
      ${reactVar}.createElement(${boxComponent}, null,
        ${reactVar}.createElement(${textComponent}, { dimColor: true }, "A toolset is a collection of tools that Claude sees and is allowed to call.")
      ),
      ${reactVar}.createElement(${boxComponent}, { marginBottom: 1 },
        ${reactVar}.createElement(${textComponent}, { dimColor: true }, "Claude cannot call tools that are not included in the selected toolset.")
      ),
      ${reactVar}.createElement(${boxComponent}, null,
        ${reactVar}.createElement(${textComponent}, { color: "warning" }, "Note that Claude may hallucinate that it has access to tools outside of the toolset.")
      ),
      ${reactVar}.createElement(${boxComponent}, { marginBottom: 1 },
        ${reactVar}.createElement(${textComponent}, { dimColor: true }, "If so, explicitly remind it what its tool list is, or tell it to check it itself.")
      ),
      ${reactVar}.createElement(${boxComponent}, null,
        ${reactVar}.createElement(${textComponent}, { dimColor: true, bold: true }, "Toolsets are managed with tweakcc-fixed. "),
        ${reactVar}.createElement(${textComponent}, { dimColor: true }, "Run "),
        ${reactVar}.createElement(${textComponent}, { color: "permission" }, "npx tweakcc-fixed"),
        ${reactVar}.createElement(${textComponent}, { dimColor: true }, " to manage them.")
      ),
      ${reactVar}.createElement(${boxComponent}, { marginBottom: 1 },
        ${reactVar}.createElement(${textComponent}, { color: "permission" }, "https://github.com/skrabe/tweakcc-fixed")
      ),
      ${reactVar}.createElement(${boxComponent}, { marginBottom: 1 },
        ${reactVar}.createElement(${textComponent}, null, "Current toolset: "),
        ${reactVar}.createElement(${textComponent}, { bold: true }, currentToolset || "undefined")
      ),
      ${reactVar}.createElement(${boxComponent}, { marginBottom: 1 },
        ${reactVar}.createElement(${selectComponent}, {
          options: ${selectOptions},
          onChange: (input) => {
            setState(prev => ({ ...prev, toolset: input, toolsetAutoMode: null }));
            onExit(\`Toolset changed to \${${chalkVar}.bold(input)}\`);
          },
          onCancel: () => onExit(\`Toolset not changed (left as \${${chalkVar}.bold(currentToolset)})\`)
        })
      ),
      ${reactVar}.createElement(${textComponent}, { dimColor: true, italic: true }, "Enter to confirm · Esc to exit")
    )
  );
};`;

  const newFile =
    oldFile.slice(0, insertionPoint) +
    componentCode +
    oldFile.slice(insertionPoint);

  showDiff(oldFile, newFile, componentCode, insertionPoint, insertionPoint);

  return newFile;
};

// ============================================================================
// STATUS LINE COMPONENT (mode display + "? for shortcuts")
// ============================================================================

export interface StatusLineComponent {
  /** Minified name of the component function. */
  name: string;
  /** Name of the React-compiler memo cache array (`let bm=NS.c(143)`). */
  cacheVar: string;
  /** Index of the '{' that opens the component body. */
  braceIndex: number;
  /** Index just after that '{' — where `currentToolset` gets declared. */
  bodyStart: number;
  /** Index of the '}' that closes the component body. */
  bodyEnd: number;
}

// CC >=2.1.204 compiles the status line with the React compiler, so the
// component opens with its memo-cache allocation:
//   function ctl(LpI){let bm=wOn.c(143),{mode:MpI,...}=LpI,...
// The optional `currentToolset` prefix makes the locator idempotent: step 5
// injects there, and steps 6/7 must still be able to find the same component.
const compilerComponentHeader = () =>
  /function ([$\w]+)\([$\w]+\)\{(?:let currentToolset=[^;]*;)?let ([$\w]+)=[$\w]+(?:\.[$\w]+)?\(\d+\),/g;

// `Que(dne)," on",EWf` — the permission-mode label in the status line.
// CC 2.1.232 split the label into its own component and precomputes the mode
// name into a local first (`isc=Zme(B4t)` … `[osc,isc," on",T4h]`), so the
// call form is optional and a bare identifier must match too.
const modeLabelPattern = () => /([$\w]+(?:\([$\w]+\))?)," on"/g;

const SHORTCUTS_LABEL = '"? for shortcuts"';

/**
 * Locate the React-compiler-memoized status line component — the single
 * function body that renders BOTH the permission-mode label and the
 * "? for shortcuts" hint.
 *
 * Steps 5-7 must all act on this one component: step 5 declares
 * `currentToolset` in it, steps 6/7 read that binding. Injecting into a
 * different component than the readers live in is a ReferenceError at render
 * (CC 2.1.219 moved the shell-mode hint ~1.1 MB away into its own component,
 * which is exactly the trap the old bashBorder anchor fell into).
 */
/**
 * Every compiler-memoized component whose body contains `needle`.
 *
 * CC 2.1.232 broke the single-component assumption above: the permission-mode
 * label moved into its own `function JKi(props){...[osc,isc," on",T4h]...}` while
 * "? for shortcuts" stayed in the parent status line. Each component that reads
 * `currentToolset` therefore needs its own declaration, so step 5 injects into
 * all of them instead of one.
 */
export const findComponentsContaining = (
  file: string,
  needle: string
): StatusLineComponent[] => {
  const headers = Array.from(file.matchAll(compilerComponentHeader()));
  const out: StatusLineComponent[] = [];
  for (const site of matchAllIndexes(file, needle)) {
    let header: RegExpMatchArray | null = null;
    for (const h of headers) {
      if (h.index !== undefined && h.index < site) header = h;
      else break;
    }
    if (!header || header.index === undefined) continue;
    const braceIndex = header.index + header[0].indexOf('){') + 1;
    const bodyEnd = matchDelimiter(file, braceIndex);
    if (bodyEnd === null || site > bodyEnd) continue;
    if (out.some(c => c.braceIndex === braceIndex)) continue;
    out.push({
      name: header[1],
      cacheVar: header[2],
      braceIndex,
      bodyStart: braceIndex + 1,
      bodyEnd,
    });
  }
  return out;
};

const matchAllIndexes = (file: string, needle: string): number[] => {
  const out: number[] = [];
  let at = file.indexOf(needle);
  while (at !== -1) {
    out.push(at);
    at = file.indexOf(needle, at + needle.length);
  }
  return out;
};

export const findStatusLineComponent = (
  file: string
): StatusLineComponent | null => {
  const headers = Array.from(file.matchAll(compilerComponentHeader()));
  if (headers.length === 0) return null;

  const build = (header: RegExpMatchArray): StatusLineComponent | null => {
    if (header.index === undefined) return null;
    const braceIndex = header.index + header[0].indexOf('){') + 1;
    const bodyEnd = matchDelimiter(file, braceIndex);
    if (bodyEnd === null) return null;
    return {
      name: header[1],
      cacheVar: header[2],
      braceIndex,
      bodyStart: braceIndex + 1,
      bodyEnd,
    };
  };

  // Once step 5 has run, the declaration itself is the definitive anchor —
  // steps 6/7 rewrite the mode label, which would otherwise destroy the
  // discovery anchor below and send step 7 off into another component.
  for (const header of headers) {
    if (!header[0].includes('let currentToolset=')) continue;
    const comp = build(header);
    if (comp) return comp;
  }

  // Method 0 — CC >= 2.1.251: " on" was hoisted out of the children
  // array into `const LABEL=BARE?"":" on"`.
  const hoisted = findComponentsContaining(file, '?"":" on"');
  if (hoisted.length) {
    return (
      hoisted.find(
        c => file.slice(c.bodyStart, c.bodyEnd).indexOf(SHORTCUTS_LABEL) !== -1
      ) ?? hoisted[0]
    );
  }

  const candidates: StatusLineComponent[] = [];
  for (const site of file.matchAll(modeLabelPattern())) {
    if (site.index === undefined) continue;

    let header: RegExpMatchArray | null = null;
    for (const h of headers) {
      if (h.index !== undefined && h.index < site.index) header = h;
      else break;
    }
    if (!header) continue;

    const comp = build(header);
    if (!comp || site.index > comp.bodyEnd) continue;
    if (candidates.some(c => c.braceIndex === comp.braceIndex)) continue;

    candidates.push(comp);
  }

  if (candidates.length === 0) return null;

  // Prefer the component that also owns the "? for shortcuts" hint — that is
  // the status line rather than any other mode-labelled surface.
  return (
    candidates.find(
      c => file.slice(c.bodyStart, c.bodyEnd).indexOf(SHORTCUTS_LABEL) !== -1
    ) ?? candidates[0]
  );
};

/**
 * The React compiler wraps most of the status line's JSX in memo guards:
 *   let xX;if(bm[35]!==dne||bm[36]!==EWf)xX=<jsx/>,bm[35]=dne,...;else xX=bm[38];
 * A guard that does not compare `currentToolset` would keep serving the
 * element built for the previous toolset, so /toolset would appear to do
 * nothing until an unrelated dep changed. The memo cache is a pure
 * optimisation, so widening the guard to always recompute is safe.
 *
 * Returns the index of the guard's closing ')' (where `||!0` gets spliced in),
 * or null when the site is not inside a cache guard (nothing to do).
 */
const findCacheGuardConditionEnd = (
  file: string,
  comp: StatusLineComponent,
  siteIndex: number
): number | null => {
  const ifIndex = file.lastIndexOf('if(', siteIndex);
  if (ifIndex < comp.bodyStart) return null;
  if (!file.startsWith(`${comp.cacheVar}[`, ifIndex + 3)) return null;
  const close = matchDelimiter(file, ifIndex + 2);
  if (close === null || close >= siteIndex) return null;
  return close;
};

interface Splice {
  start: number;
  end: number;
  text: string;
}

const applySplices = (file: string, splices: Splice[]): string => {
  let out = file;
  for (const s of [...splices].sort((a, b) => b.start - a.start)) {
    out = out.slice(0, s.start) + s.text + out.slice(s.end);
  }
  return out;
};

/**
 * Rewrite every occurrence of `label` inside the status line component,
 * widening the enclosing memo guard of each so the new text stays live.
 */
const rewriteStatusLineLabels = (
  oldFile: string,
  comp: StatusLineComponent,
  sites: { start: number; end: number; text: string }[]
): string | null => {
  if (sites.length === 0) return null;

  const splices: Splice[] = [];
  const guardsSeen = new Set<number>();
  for (const site of sites) {
    splices.push({ start: site.start, end: site.end, text: site.text });
    const guardEnd = findCacheGuardConditionEnd(oldFile, comp, site.start);
    if (guardEnd !== null && !guardsSeen.has(guardEnd)) {
      guardsSeen.add(guardEnd);
      splices.push({ start: guardEnd, end: guardEnd, text: '||!0' });
    }
  }

  const newFile = applySplices(oldFile, splices);
  const first = sites.reduce((a, b) => (a.start <= b.start ? a : b));
  showDiff(oldFile, newFile, first.text, first.start, first.end);
  return newFile;
};

/**
 * Find where to insert the app state variable getter in the statusline component
 */
export const findShiftTabAppStateVarInsertionPoint = (
  oldFile: string
): number | null => {
  // Search for the bash mode indicator.
  // CC <2.1.140 used "! for bash mode"; CC >=2.1.140 renamed it to "! for shell mode".
  const bashModePattern = /\{color:"bashBorder"\},"! for (?:bash|shell) mode"/;
  const match = oldFile.match(bashModePattern);

  if (!match || match.index === undefined) {
    console.error(
      'patch: toolsets: findShiftTabAppStateVarInsertionPoint: failed to find bash mode pattern'
    );
    return null;
  }

  // Get 10000 chars before the match
  // where earlier patches push the function declaration further away)
  const lookbackStart = Math.max(0, match.index - 10000);
  const chunk = oldFile.slice(lookbackStart, match.index);

  // Find the function declaration pattern - handles both:
  // - function NAME({...}){ (older CC, destructured params)
  // - function NAME(T){ (CC 2.1.20+, single param destructured in body)
  const functionPattern = /function ([$\w]+)\((?:\{[^}]+\}|[$\w]+)\)\{/g;
  const matches = Array.from(chunk.matchAll(functionPattern));

  if (matches.length === 0) {
    console.error(
      'patch: toolsets: findShiftTabAppStateVarInsertionPoint: failed to find function pattern'
    );
    return null;
  }

  // Take the last match (closest to the bash mode indicator)
  const lastMatch = matches[matches.length - 1];
  if (lastMatch.index === undefined) {
    console.error(
      'patch: toolsets: findShiftTabAppStateVarInsertionPoint: match has no index'
    );
    return null;
  }

  // Return position AFTER the opening brace
  return lookbackStart + lastMatch.index + lastMatch[0].length;
};

/**
 * Insert the state getter variable at the start of the statusline component
 * This is for appendToolsetToModeDisplay which injects `currentTool` but can't define it itself.
 */
export const insertShiftTabAppStateVar = (
  oldFile: string,
  defaultToolset: string | null,
  acceptEditsToolset?: string | null,
  planModeToolset?: string | null
): string | null => {
  const stateInfo = getAppStateSelectorAndUseState(oldFile);
  if (!stateInfo) {
    console.error(
      'patch: toolsets: insertShiftTabAppStateVar: failed to find app state getter'
    );
    return null;
  }

  const { appStateUseSelectorFn, selectorIndex } = stateInfo;
  const selectorAt = (at: number): string =>
    selectorIndex !== undefined
      ? resolveNameAt(oldFile, appStateUseSelectorFn, selectorIndex, at)
      : appStateUseSelectorFn;
  const codeToInsertAt = (at: number): string =>
    `let currentToolset=${selectorAt(at)}(state => ${getToolsetFallbackExpression('state', defaultToolset, acceptEditsToolset, planModeToolset)});`;

  // Method 1 (CC >=2.1.204): declare it at the top of every React-compiler
  // component steps 6/7 rewrite a label in. Up to CC 2.1.231 that was a single
  // component owning both labels; 2.1.232 split the mode label out, so injecting
  // into just one of them leaves the other reading an undeclared binding —
  // a ReferenceError at render, not a failed match.
  const comp = findStatusLineComponent(oldFile);
  const targets = [
    ...(comp ? [comp] : []),
    ...findComponentsContaining(oldFile, SHORTCUTS_LABEL),
    ...findComponentsContaining(oldFile, '?"":" on"'),
    ...findComponentsContaining(oldFile, '," on"'),
  ];
  const seen = new Set<number>();
  const points = targets
    .filter(c =>
      seen.has(c.braceIndex) ? false : (seen.add(c.braceIndex), true)
    )
    .filter(c => !oldFile.startsWith('let currentToolset=', c.bodyStart))
    .map(c => c.bodyStart);

  if (targets.length > 0) {
    // Every target already carries the declaration — idempotent re-run.
    if (points.length === 0) return oldFile;
    const splices: Splice[] = points.map(at => ({
      start: at,
      end: at,
      text: codeToInsertAt(at),
    }));
    const newFile = applySplices(oldFile, splices);
    const first = Math.min(...points);
    showDiff(oldFile, newFile, splices[0].text, first, first);
    return newFile;
  }

  // Method 2 (CC <2.1.204): the statusline component was found by walking back
  // from the bash/shell mode hint, which used to live in the same component.
  const insertionPoint = findShiftTabAppStateVarInsertionPoint(oldFile);
  if (insertionPoint === null) {
    console.error(
      'patch: toolsets: insertShiftTabAppStateVar: failed to find insertion point'
    );
    return null;
  }

  const codeToInsert = codeToInsertAt(insertionPoint);
  const newFile =
    oldFile.slice(0, insertionPoint) +
    codeToInsert +
    oldFile.slice(insertionPoint);

  showDiff(oldFile, newFile, codeToInsert, insertionPoint, insertionPoint);

  return newFile;
};

/**
 * Append the toolset name to the mode display text
 */
export const appendToolsetToModeDisplay = (oldFile: string): string | null => {
  if (oldFile.includes('currentToolset?` on [')) return oldFile;

  // Method 0 — CC >= 2.1.251: " on" was hoisted into
  //   const LABEL=BARE?"":" on"
  // instead of sitting inline in the children array. The memo guard
  // already compares LABEL, so changing its value keeps /toolset live.
  const onConstPat = /const ([$\w]+)=([$\w]+)\?"":" on"/;
  const onConst = oldFile.match(onConstPat);
  if (onConst && onConst.index !== undefined) {
    const replacement = `const ${onConst[1]}=${onConst[2]}?"":(currentToolset?\` on [\${currentToolset}]\`:" on")`;
    const newFile =
      oldFile.slice(0, onConst.index) +
      replacement +
      oldFile.slice(onConst.index + onConst[0].length);
    showDiff(
      oldFile,
      newFile,
      replacement,
      onConst.index,
      onConst.index + onConst[0].length
    );
    return newFile;
  }

  // Method 1 (CC >=2.1.204): the label lost its `.toLowerCase()` and is now
  // rendered from a memoized slot inside the status line component:
  //   Que(dne)," on",EWf]},"mode"):null,bm[35]=dne,...
  // Rewrite every mode label inside that component so the toolset shows in
  // both the normal and the dense layout variant.
  // Target the component that actually owns the label. Since CC 2.1.232 that is
  // not necessarily the one owning "? for shortcuts", and once step 5 has run
  // several components carry the `currentToolset` declaration, so selecting by
  // declaration alone picks the wrong body and finds no label to rewrite.
  // Prefer a label-owning component that already carries the declaration (after
  // step 5 several components do, and only this one owns the label), but fall
  // back to the first label owner so the step still works called on its own.
  const labelComps = findComponentsContaining(oldFile, '," on"');
  const comp =
    labelComps.find(c =>
      oldFile.startsWith('let currentToolset=', c.bodyStart)
    ) ?? labelComps[0];
  if (comp) {
    const body = oldFile.slice(comp.bodyStart, comp.bodyEnd);
    if (body.includes('currentToolset?` on [')) return oldFile;
    const sites = Array.from(body.matchAll(modeLabelPattern()))
      .filter(m => m.index !== undefined)
      .map(m => {
        const start = comp.bodyStart + (m.index as number);
        return {
          start,
          end: start + m[0].length,
          text: `${m[1]},currentToolset?\` on [\${currentToolset}]\`:" on"`,
        };
      });
    const patched = rewriteStatusLineLabels(oldFile, comp, sites);
    if (patched) return patched;
  }

  // Method 2 (CC <2.1.204): the mode name was lower-cased inline.
  // Find the pattern where mode text is rendered
  // Looking for: tl(Y).toLowerCase(), " on"
  // We want to change it to: tl(Y).toLowerCase(), " on: ", currentToolset || "undefined"

  const modeDisplayPattern = /([$\w]+)\(([$\w]+)\)\.toLowerCase\(\)," on"/;
  const match = oldFile.match(modeDisplayPattern);

  if (!match || match.index === undefined) {
    console.error(
      'patch: toolsets: appendToolsetToModeDisplay: failed to find mode display pattern'
    );
    return null;
  }

  const tlFunction = match[1];
  const modeVar = match[2];

  // Replace with the new pattern that includes toolset
  const oldText = match[0];
  // insertShiftTabAppStateVar provides the definition for currentToolset.
  const newText = `${tlFunction}(${modeVar}).toLowerCase(),currentToolset?\` on [\${currentToolset}]\`:""`;

  // Splice by index: String.replace would reinterpret '$' sequences in both the
  // needle and the replacement, and minified identifiers routinely contain '$'.
  const newFile =
    oldFile.slice(0, match.index) +
    newText +
    oldFile.slice(match.index + oldText.length);

  showDiff(
    oldFile,
    newFile,
    newText,
    match.index,
    match.index + oldText.length
  );

  return newFile;
};

/**
 * Append the toolset name to the "? for shortcuts" display
 */
export const appendToolsetToShortcutsDisplay = (
  oldFile: string
): string | null => {
  // Method 1 (CC >=2.1.204): "? for shortcuts" occurs in several unrelated
  // components (the REPL footer, the transcript footer, ...). Only the ones
  // inside the status line component may reference `currentToolset`; rewriting
  // the last occurrence in the file — as Method 2 does — lands ~2.9 MB away in
  // a component where that binding does not exist (ReferenceError at render).
  // The hint may live in a different component from the mode label (CC 2.1.232
  // split them), so target every component that owns it — step 5 declared
  // `currentToolset` in each of those same components.
  const hintComps = findComponentsContaining(oldFile, SHORTCUTS_LABEL);
  const declared = hintComps.filter(c =>
    oldFile.startsWith('let currentToolset=', c.bodyStart)
  );
  // After step 5 only the components that will read `currentToolset` carry the
  // declaration, so restrict to those. Called standalone (no step 5 yet) nothing
  // carries it, and every hint owner is a candidate.
  const statusLine = hintComps.length ? findStatusLineComponent(oldFile) : null;
  const comps = declared.length
    ? declared
    : statusLine
      ? hintComps.filter(c => c.braceIndex === statusLine.braceIndex)
      : [];
  let result = oldFile;
  let rewroteAny = false;
  for (const comp of comps) {
    const body = result.slice(comp.bodyStart, comp.bodyEnd);
    if (body.includes('currentToolset?`? for shortcuts [')) {
      rewroteAny = true;
      continue;
    }
    const sites: { start: number; end: number; text: string }[] = [];
    let at = body.indexOf(SHORTCUTS_LABEL);
    while (at !== -1) {
      const start = comp.bodyStart + at;
      sites.push({
        start,
        end: start + SHORTCUTS_LABEL.length,
        text: `currentToolset?\`? for shortcuts [\${currentToolset}]\`:${SHORTCUTS_LABEL}`,
      });
      at = body.indexOf(SHORTCUTS_LABEL, at + SHORTCUTS_LABEL.length);
    }
    const patched = rewriteStatusLineLabels(result, comp, sites);
    if (patched) {
      // Each rewrite shifts later offsets, so re-derive the remaining
      // components against the updated file rather than reusing stale ranges.
      result = patched;
      rewroteAny = true;
      return appendToolsetToShortcutsDisplay(result);
    }
  }
  if (rewroteAny) return result;

  // Method 2 (CC <2.1.204): a single statusline component owned the hint.
  const shortcutsPattern = /"\? for shortcuts"/g;
  const matches = Array.from(oldFile.matchAll(shortcutsPattern));

  // Use the last match (there are two in 2.0.37, 1 in .41).
  const match = matches.at(-1);
  if (!match || match.index === undefined) {
    console.error(
      "patch: toolsets: appendToolsetToShortcutsDisplay: could not find '? for shortcuts'"
    );
    return null;
  }

  // Replace with the new pattern that includes toolset
  const oldText = match[0];
  const newText = `currentToolset?\`? for shortcuts [\${currentToolset}]\`:"? for shortcuts"`;

  // Splice by index: String.replace with a string needle rewrites the FIRST
  // occurrence, not the last one this method deliberately selected.
  const newFile =
    oldFile.slice(0, match.index) +
    newText +
    oldFile.slice(match.index + oldText.length);

  showDiff(
    oldFile,
    newFile,
    newText,
    match.index,
    match.index + oldText.length
  );

  return newFile;
};

/**
 * Sub-patch 4: Add the slash command definition
 */
export const writeSlashCommandDefinition = (
  oldFile: string,
  toolsets?: Toolset[],
  defaultToolset?: string | null,
  acceptEditsToolset?: string | null,
  planModeToolset?: string | null,
  componentInserted = true
): string | null => {
  // The JSX command renders `toolsetComp`, so it is only valid when step 3
  // inserted that component.
  const reactVar = componentInserted ? getReactVar(oldFile) : undefined;
  if (reactVar) {
    const commandDef = `, {
  aliases: ["change-tools"],
  type: "local-jsx",
  name: "toolset",
  description: "Select a toolset (managed by tweakcc)",
  argumentHint: "[toolset-name]",
  isEnabled: () => true,
  isHidden: false,
  load: () => Promise.resolve().then(() => ({call: (onExit, ctx, input) => {
    return ${reactVar}.createElement(toolsetComp, { onExit, input });
  }})),
  userFacingName() {
    return "toolset";
  }
}`;
    return writeSlashCommandDefinitionToArray(oldFile, commandDef);
  }

  // CC >= 2.1.246: React.createElement is not a global in the command-table
  // module. Register a text command that reads/writes the store stashed by
  // computeTools (`globalThis.__tweakcc_appStore`).
  const names = (toolsets ?? []).map(ts => ts.name);
  const namesJson = JSON.stringify(names);
  // What /toolset reports has to be what the tool filter will actually select,
  // so it reads through the same mode-aware expression rather than the plain
  // `state.toolset ?? default`. App state starts with no toolset, so the older
  // form named the default whenever a mode binding was the one in force.
  const currentExpression = getToolsetFallbackExpression(
    '__st',
    defaultToolset ?? null,
    acceptEditsToolset,
    planModeToolset
  );
  const commandDef = `, {
  aliases: ["change-tools"],
  type: "local",
  name: "toolset",
  description: "Select a toolset (managed by tweakcc)",
  argumentHint: "[toolset-name]",
  isEnabled: () => true,
  isHidden: false,
  load: () => Promise.resolve().then(() => ({call: (args) => {
    const names = ${namesJson};
    const store = globalThis.__tweakcc_appStore;
    const __st = (store && store.getState) ? store.getState() : {};
    const current = ${currentExpression};
    const input = typeof args === "string" ? args.trim() : "";
    if (!input) {
      return "Current toolset: " + current + ". Valid toolsets: " + names.join(", ") + ". Run /toolset <name> to switch.";
    }
    if (!names.includes(input)) {
      return input + " is not a valid toolset. Valid toolsets: " + names.join(", ");
    }
    if (store && store.setState) store.setState(prev => ({...prev, toolset: input, toolsetAutoMode: null}));
    return "Toolset changed to " + input;
  }})),
  userFacingName() {
    return "toolset";
  }
}`;
  return writeSlashCommandDefinitionToArray(oldFile, commandDef);
};

// ============================================================================
// MODE CHANGE TOOLSET FUNCTIONS
// ============================================================================

/**
 * Find the tool change component scope
 * Pattern: X(Y,function(Z){W("tengu_ext_at_mentioned",{});
 * CC >=2.1.219 folded the following statement into a sequence expression, so
 * the call can be terminated by ',' instead of ';':
 *   Wai(I,function(Wt){M("tengu_ext_at_mentioned",{}),eQ(Gai(Wt,te[xe-1]))});
 * Returns the start index
 */
export const findToolChangeComponentScope = (
  fileContents: string
): number | null => {
  // Method 0 (CC >= 2.1.257): the React Compiler dropped the useCallback
  // wrapper entirely — the handler is a bare arrow assigned straight into a
  // memo-cache slot, guarded by a brace-less if/else:
  //   if(is[257]!==Ur.cursorOffset||...)nno=(fYn)=>{s("tengu_ext_at_mentioned",
  //     {}),$T(Z6e(fYn,Ur.value[Ur.cursorOffset-1]))},is[257]=Ur.cursorOffset,
  //     is[258]=Ur.value,is[259]=$T,is[260]=nno;else nno=is[260];
  // The consequent is a single (comma-expression) statement with no braces, so
  // splicing a `const` between it and `else` is a SyntaxError — the true
  // statement boundary is after the alternate too. Confirm the match is an
  // if's brace-less consequent by walking back to the `if(` and matching its
  // condition parens, then walk past the consequent AND (if present) the
  // else clause before returning an insertion point.
  const compilerArrowPattern =
    /[$\w]+=\([$\w]+\)=>\{[$\w]+\("tengu_ext_at_mentioned",\{\}\)[,;]/;
  const compilerMatch = fileContents.match(compilerArrowPattern);
  if (compilerMatch && compilerMatch.index !== undefined) {
    let end = findStatementEnd(fileContents, compilerMatch.index);
    if (end !== null) {
      const lookbackStart = Math.max(0, compilerMatch.index - 500);
      const lookback = fileContents.slice(lookbackStart, compilerMatch.index);
      const ifRel = lookback.lastIndexOf('if(');
      if (ifRel !== -1) {
        const ifAbs = lookbackStart + ifRel;
        const condClose = matchDelimiter(fileContents, ifAbs + 2);
        if (condClose !== null && condClose + 1 === compilerMatch.index) {
          if (fileContents.startsWith('else', end)) {
            let afterElse = end + 'else'.length;
            if (fileContents[afterElse] === ' ') afterElse++;
            if (fileContents[afterElse] === '{') {
              const blockEnd = matchDelimiter(fileContents, afterElse);
              if (blockEnd !== null) end = blockEnd + 1;
            } else {
              const elseEnd = findStatementEnd(fileContents, afterElse);
              if (elseEnd !== null) end = elseEnd;
            }
          }
        }
      }
      return end;
    }
  }

  // Method 1 (CC >= 2.1.247): the handler became an arrow passed to useCallback
  // and assigned inside a comma-declarator chain, so there is no longer a
  // statement boundary at the match:
  //   ...,[d,G,Q,Y,j,Ko]),HM=B((E)=>{U("tengu_ext_at_mentioned",{}),Sa(...)},[d,Sa]);
  // Splicing a `const` at match.index would land mid-chain and emit
  // `...]),const currentToolset=...;HM=B(...)`. Return the index just AFTER the
  // statement's terminating `;` instead — the declaration is only read later, by
  // callbacks, so declaring it after the chain is equivalent and always valid.
  const arrowPattern =
    /[$\w]+=[$\w]+\(\([$\w]+\)=>\{[$\w]+\("tengu_ext_at_mentioned",\{\}\)[;,]/;
  const arrowMatch = fileContents.match(arrowPattern);
  if (arrowMatch && arrowMatch.index !== undefined) {
    const end = findStatementEnd(fileContents, arrowMatch.index);
    if (end !== null) return end;
  }

  // Method 2 (CC <= 2.1.246): `X(Y,function(Z){W("tengu_ext_at_mentioned",{});`
  // was its own expression statement, so its start is already a safe boundary.
  // CC >= 2.1.219 folded the next statement into a sequence expression, hence
  // the `[;,]` terminator.
  const pattern =
    /[\w$]+\([\w$]+,function\([\w$]+\)\{[\w$]+\("tengu_ext_at_mentioned",\{\}\)[;,]/;
  const match = fileContents.match(pattern);

  if (!match || match.index === undefined) {
    console.error(
      'patch: findToolChangeComponentScope: failed to find tool change component scope'
    );
    return null;
  }

  return match.index;
};

/**
 * Index just past the `;` that terminates the statement starting at `from`.
 * Skips strings, templates and nested brackets so a `;` inside any of them
 * cannot be mistaken for the terminator. Returns null if none is found.
 */
export const findStatementEnd = (
  fileContents: string,
  from: number
): number | null => {
  let depth = 0;
  let i = from;
  while (i < fileContents.length) {
    const ch = fileContents[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      i += 1;
      while (i < fileContents.length) {
        if (fileContents[i] === '\\') {
          i += 2;
          continue;
        }
        if (fileContents[i] === quote) break;
        i += 1;
      }
      if (i >= fileContents.length) return null;
      i += 1;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') {
      if (depth === 0) return null;
      depth -= 1;
    } else if (ch === ';' && depth === 0) return i + 1;
    i += 1;
  }
  return null;
};

/**
 * Add setState function access at the tool change component scope
 * So that writeModeChangeUpdateToolset can use them.
 */
export const addCurrentToolsetAtToolChangeComponentScope = (
  oldFile: string,
  defaultToolset: string | null,
  acceptEditsToolset?: string | null,
  planModeToolset?: string | null
): string | null => {
  const scopeIndex = findToolChangeComponentScope(oldFile);
  if (scopeIndex === null) {
    return null;
  }

  const stateInfo = getAppStateSelectorAndUseState(oldFile);
  if (!stateInfo) {
    console.error(
      'patch: addCurrentToolsetAtToolChangeComponentScope: failed to get app state getter function'
    );
    return null;
  }

  const { appStateUseSelectorFn, selectorIndex } = stateInfo;
  const selectorFn =
    selectorIndex !== undefined
      ? resolveNameAt(oldFile, appStateUseSelectorFn, selectorIndex, scopeIndex)
      : appStateUseSelectorFn;

  // Inject the currentToolset access right at the start of the component scope
  const injectionCode = `const currentToolset = ${selectorFn}(state => ${getToolsetFallbackExpression('state', defaultToolset, acceptEditsToolset, planModeToolset)});`;

  const newFile =
    oldFile.slice(0, scopeIndex) + injectionCode + oldFile.slice(scopeIndex);

  showDiff(oldFile, newFile, injectionCode, scopeIndex, scopeIndex);

  return newFile;
};

/**
 * Find the mode change location in the code
 * Pattern: if(X==="acceptEdits")Y("auto-accept-mode");...mode:Z
 * Returns the index after the semicolon (insertion point) and the mode variable
 */
export const findModeChange = (
  fileContents: string
): { index: number; modeVar: string; setStateVar: string } | null => {
  // Method 1 (CC 2.1.233+): the mode change moved out of an inline `if(...)`
  // into a validated setter, so there is no leading `if(` to anchor on any more:
  //
  //   return r((o)=>{let i=o.toolPermissionContext.mode;if(i===e)return o;
  //     let s=lje(i,e,o.toolPermissionContext);
  //     return{...o,toolPermissionContext:{...s,mode:e}}}),setImmediate(...),{ok:!0}
  //
  // `r` is the setState and `e` the requested mode. Everything before this
  // `return` has already rejected an unavailable mode, so injecting there runs
  // only for a mode change that is actually going to happen.
  // CC 2.1.326 turned the same-mode early return into a block
  // (`if(i===e){let k=…;return k===…?o:{…}}`), so match the head and the
  // `return{...o,toolPermissionContext:{...s,mode:e}}})` tail separately and
  // require the tail to close the same setter arrow.
  const setterHead =
    /return ([$\w]+)\(\([$\w]+\)=>\{let ([$\w]+)=[$\w]+\.toolPermissionContext\.mode;if\(\2===([$\w]+)\)/g;
  for (const head of fileContents.matchAll(setterHead)) {
    if (head.index === undefined) continue;
    const modeVar = head[3];
    const tailRe = new RegExp(
      `let ([$\\w]+)=[$\\w]+\\(${head[2].replace(/\$/g, '\\$')},${modeVar.replace(/\$/g, '\\$')},[$\\w]+\\.toolPermissionContext\\);return\\{\\.\\.\\.[$\\w]+,toolPermissionContext:\\{\\.\\.\\.\\1,mode:${modeVar.replace(/\$/g, '\\$')}\\}\\}\\}\\)`,
      'g'
    );
    tailRe.lastIndex = head.index + head[0].length;
    const tail = tailRe.exec(fileContents);
    if (!tail) continue;
    const between = fileContents.slice(head.index + head[0].length, tail.index);
    if (/\bfunction\b|\}\)[,;]/.test(between)) continue;
    return { index: head.index, modeVar, setStateVar: head[1] };
  }

  const setterPattern =
    /return ([$\w]+)\(\([$\w]+\)=>\{let ([$\w]+)=[$\w]+\.toolPermissionContext\.mode;if\(\2===([$\w]+)\)return [$\w]+;let ([$\w]+)=[$\w]+\(\2,\3,[$\w]+\.toolPermissionContext\);return\{\.\.\.[$\w]+,toolPermissionContext:\{\.\.\.\4,mode:\3\}\}\}\)/;
  const setterMatch = fileContents.match(setterPattern);
  if (setterMatch && setterMatch.index !== undefined) {
    return {
      index: setterMatch.index,
      modeVar: setterMatch[3],
      setStateVar: setterMatch[1],
    };
  }

  // Method 2 (CC <=2.1.232): the mode change was the condition of an `if`.
  const pattern =
    /if\(([$\w]+)\(\([$\w]+\)=>\(\{\.\.\.[$\w]+,toolPermissionContext.{0,200}?mode:([$\w]+)/;
  const match = fileContents.match(pattern);

  if (!match || match.index === undefined) {
    console.error('patch: findModeChange: failed to find mode change location');
    return null;
  }

  return {
    index: match.index,
    modeVar: match[2],
    // We can't get a setState ourselves because it's a hook that gets it and this code is not in
    // the top-level component.But there's already an instantiation 600+ lines back (as of 2.1.31,
    // and it's `h1 = h7()`), but even simpler, in newer versions they use in like the next line.
    setStateVar: match[1],
  };
};

/**
 * Write the mode change toolset update code
 * This injects code before the mode change to automatically switch toolsets
 */
export const writeModeChangeUpdateToolset = (
  oldFile: string,
  defaultToolset: string,
  acceptEditsToolset: string,
  planModeToolset: string
): string | null => {
  const modeChangeResult = findModeChange(oldFile);
  if (!modeChangeResult) {
    return null;
  }

  const { index: modeChangeIndex, modeVar, setStateVar } = modeChangeResult;

  // Build the injection code using setState directly. Each binding can be
  // forced at CC start via TWEAKCC_TOOLSET_* env vars (#569).
  const injectionCode = `if(${modeVar}==="plan"){${setStateVar}((prev)=>({...prev,toolset:process.env.TWEAKCC_TOOLSET_PLAN||${JSON.stringify(planModeToolset)},toolsetAutoMode:"plan"}));}else if(${modeVar}==="acceptEdits"){${setStateVar}((prev)=>({...prev,toolset:process.env.TWEAKCC_TOOLSET_ALLOW_EDITS||${JSON.stringify(acceptEditsToolset)},toolsetAutoMode:null}));}else if(${modeVar}==="auto"){${setStateVar}((prev)=>({...prev,toolset:process.env.TWEAKCC_TOOLSET_AUTO||process.env.TWEAKCC_TOOLSET_DEFAULT||${JSON.stringify(defaultToolset)},toolsetAutoMode:null}));}else{${setStateVar}((prev)=>({...prev,toolset:process.env.TWEAKCC_TOOLSET_DEFAULT||${JSON.stringify(defaultToolset)},toolsetAutoMode:null}));}`;

  // Inject right before the mode change
  const newFile =
    oldFile.slice(0, modeChangeIndex) +
    injectionCode +
    oldFile.slice(modeChangeIndex);

  showDiff(oldFile, newFile, injectionCode, modeChangeIndex, modeChangeIndex);

  return newFile;
};

// ============================================================================
// MAIN ORCHESTRATOR
// ============================================================================

/**
 * Apply all toolset patches to the file
 * @param oldFile - The file content to patch
 * @param toolsets - Array of toolset configurations
 * @param defaultToolset - The default toolset name (or null)
 * @param planModeToolset - Optional toolset to switch to when entering plan mode
 */
export const writeToolsets = (
  oldFile: string,
  toolsets: Toolset[],
  defaultToolset: string | null,
  acceptEditsToolset?: string | null,
  planModeToolset?: string | null
): string | null => {
  // Return if no toolsets are configured
  if (!toolsets || toolsets.length === 0) {
    return oldFile;
  }

  let result: string | null = oldFile;

  // Step 1: Add toolset field to app state
  result = writeToolsetFieldToAppState(result);
  if (!result) {
    console.error(
      'patch: toolsets: step 1 failed (writeToolsetFieldToAppState)'
    );
    return null;
  }

  // Step 2: Modify tool fetching useMemo
  result = writeToolFetchingUseMemo(
    result,
    toolsets,
    defaultToolset,
    acceptEditsToolset,
    planModeToolset
  );
  if (!result) {
    console.error('patch: toolsets: step 2 failed (writeToolFetchingUseMemo)');
    return null;
  }

  // Step 2b: Patch computeTools() to filter API-bound tools
  result = writeComputeToolsFilter(
    result,
    toolsets,
    defaultToolset,
    acceptEditsToolset,
    planModeToolset
  );
  if (!result) {
    console.error('patch: toolsets: step 2b failed (writeComputeToolsFilter)');
    return null;
  }

  // Step 2c: Patch the non-interactive --print tool context
  result = writePrintToolsFilter(
    result,
    toolsets,
    defaultToolset,
    acceptEditsToolset,
    planModeToolset
  );
  if (!result) {
    console.error('patch: toolsets: step 2c failed (writePrintToolsFilter)');
    return null;
  }

  // Step 2d: Patch "No such tool available" error messages to be toolset-aware
  const result2d = writeToolsetAwareErrors(result, toolsets, defaultToolset);
  if (!result2d) {
    console.error(
      'patch: toolsets: step 2d failed (writeToolsetAwareErrors) — continuing without friendlier errors'
    );
  } else {
    result = result2d;
  }

  // Step 3: Add toolset component definition (JSX UI). On ESM-split builds
  // React is not a global in the insertion module — skip the component and
  // register a text /toolset command instead.
  const hasReact = getReactVar(result) !== undefined;
  const withUi = hasReact
    ? writeToolsetComponentDefinition(
        result,
        toolsets,
        defaultToolset,
        acceptEditsToolset,
        planModeToolset
      )
    : null;
  if (withUi) {
    result = withUi;
  } else {
    console.log(
      hasReact
        ? 'patch: toolsets: step 3 skipped (toolset picker UI unavailable — using text /toolset)'
        : 'patch: toolsets: step 3 skipped (no React global — using text /toolset)'
    );
  }

  // Step 4: Add slash command definition
  result = writeSlashCommandDefinition(
    result,
    toolsets,
    defaultToolset,
    acceptEditsToolset,
    planModeToolset,
    withUi !== null
  );
  if (!result) {
    console.error(
      'patch: toolsets: step 4 failed (writeSlashCommandDefinition)'
    );
    return null;
  }

  // Step 5: Insert state getter in statusline component
  result = insertShiftTabAppStateVar(
    result,
    defaultToolset,
    acceptEditsToolset,
    planModeToolset
  );
  if (!result) {
    console.error('patch: toolsets: step 5 failed (insertShiftTabAppStateVar)');
    return null;
  }

  // Step 6: Append toolset name to mode display
  result = appendToolsetToModeDisplay(result);
  if (!result) {
    console.error(
      'patch: toolsets: step 6 failed (appendToolsetToModeDisplay)'
    );
    return null;
  }

  // Step 7: Append toolset name to shortcuts display
  result = appendToolsetToShortcutsDisplay(result);
  if (!result) {
    console.error(
      'patch: toolsets: step 7 failed (appendToolsetToShortcutsDisplay)'
    );
    return null;
  }

  // Step 8: Mode-change toolset switching (optional)
  if (defaultToolset && (acceptEditsToolset || planModeToolset)) {
    const effectiveAcceptEditsToolset = acceptEditsToolset ?? defaultToolset;
    const effectivePlanModeToolset = planModeToolset ?? defaultToolset;

    // First, add setState access at the tool change component scope
    result = addCurrentToolsetAtToolChangeComponentScope(
      result,
      defaultToolset,
      effectiveAcceptEditsToolset,
      effectivePlanModeToolset
    );
    if (!result) {
      console.error(
        'patch: toolsets: step 8a failed (addCurrentToolsetAtToolChangeComponentScope)'
      );
      return null;
    }

    // Then, inject the mode change toolset switching code
    result = writeModeChangeUpdateToolset(
      result,
      defaultToolset,
      effectiveAcceptEditsToolset,
      effectivePlanModeToolset
    );
    if (!result) {
      console.error(
        'patch: toolsets: step 8b failed (writeModeChangeUpdateToolset)'
      );
      return null;
    }
  }

  return result;
};
