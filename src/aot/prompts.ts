import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import chalk from 'chalk';

import { SYSTEM_PROMPTS_DIR, SYSTEM_REMINDERS_DIR } from '../config';
import {
  listLayeredPromptFiles,
  listLayeredReminderFiles,
  resolveOverlayDirs,
  type LayeredFileEntry,
} from '../promptLayers';
import {
  downloadStringsFile,
  findRepoPromptsDir,
  latestPromptsVersion,
} from '../systemPromptDownload';
import { computeMD5Hash } from '../systemPromptHashIndex';
import {
  extractShadowsFromMarkdown,
  loadShadowSet,
  parseMarkdownPrompt,
  reconstructContentFromPieces,
  type StringsFile,
  type StringsPrompt,
} from '../systemPromptSync';
import {
  loadReminderOverride,
  normalizeLineEndings,
} from '../systemReminderSync';
import { parseFrontmatter as parseInlineBlobFrontmatter } from '../patches/inlineBlobOverrides';
import { REMINDER_REGISTRY } from '../patches/systemReminderOverrides';
import { PatchGroup, type PatchResult } from '../patches/index';
import { debug } from '../utils';
import { loadLayeredAotBaselines, type AotUnmodifiedClaim } from './baselines';
import {
  compressZstd,
  decompressZstd,
  hasZstdSupport,
  type GraphModuleEntry,
  type ParsedAotGraph,
} from './bunGraph';
import {
  encodePatchedStringArray,
  locateStringArrayByFirstCid,
} from './dataTable';
import { AOT_IMAGE_SECTION, type AotImageView } from './image';
import {
  applyProxyPromptRule,
  type AotProxyPromptRule,
} from './preloadRuntime';
import { REMOVABLE_SECTIONS } from './requestTriggers';

const MIN_TEMPLATE_CHUNK_LENGTH = 16;
const MIN_REMINDER_CHUNK_LENGTH = 20;
const MIN_PROXY_PROMPT_ANCHOR_LENGTH = 24;

const MIN_RESENT_PROMPT_LENGTH = 60;

const IDENTITY_PROMPT_IDS = new Set([
  'system-prompt-identity',
  'system-prompt-cli-identity-agent-sdk',
  'system-prompt-claude-agent-identity-sdk',
]);

export interface AotPromptApplyResult {
  stringConstantReplacements: Map<number, string>;
  programTablesPatches: Array<{ offset: number; data: Buffer }>;
  assetReplacements: Map<string, Buffer>;
  results: PatchResult[];
  appliedHashUpdates: Record<string, string>;
  appliedPromptTexts: Map<string, string>;
  appliedPromptCids: Map<string, ReadonlySet<number>>;
  identityOverrideApplied: boolean;
  proxyPromptRules: AotProxyPromptRule[];
  resentPromptRules: AotProxyPromptRule[];
  removedSections: string[];
  catalogCount: number;
  expectedOverrideCount: number;
  catalogueError: string | null;
  baselinesLoadError: string | null;
  baselinesVersion: string | null;
}

export interface AotPromptValidationFinding {
  promptId: string;
  name: string;
  severity: 'error';
  message: string;
}

const SAME_AS_ORIGINAL = 'same text as the original';

const slotSpans = (text: string): Array<[number, number]> => {
  const spans: Array<[number, number]> = [];
  let from = 0;
  for (const { index, 0: match } of text.matchAll(/\\[\s\S]|\$\{/g)) {
    if (index < from || match !== '${') continue;
    const end = scanJsInterpolationEnd(text, index + 2);
    if (end < 0) continue;
    spans.push([index, end]);
    from = end;
  }
  return spans;
};

const withoutSlots = (file: string): string[] => {
  const literals: string[] = [];
  let from = 0;
  for (const [start, end] of [...slotSpans(file), [file.length, file.length]]) {
    literals.push(file.slice(from, start));
    from = end;
  }
  return literals;
};

interface EscapedStyle {
  everywhere: boolean;
  source: string;
  text: string;
}

const readEscapedStyle = (
  literals: readonly string[],
  original: string
): EscapedStyle | null => {
  if (!literals.some(t => t.includes('\\`'))) return null;
  const hasBareBacktick = literals.some(t => /(?<!\\)`/.test(t));
  const hasLoneBackslash = literals.some(t =>
    /(?<!\\)(?:\\\\)*\\(?![\\`]|\$\{)/.test(t)
  );
  const isStoredPlain = /(?<!\\)`/.test(withoutSlots(original).join(''));
  const text = isStoredPlain ? original : unescapeJsTemplatePiece(original);
  if (hasBareBacktick && text.includes('\\`')) return null;
  const comparable = (t: string) =>
    normalizeLineEndings(t).replaceAll('\\`', '`');
  return {
    everywhere: !hasBareBacktick && !hasLoneBackslash,
    source: comparable(original),
    text: comparable(text),
  };
};

export const toTemplateSource = (
  file: string,
  escapedLike?: string
): string => {
  const spans = slotSpans(file);
  const literals = withoutSlots(file);
  const style =
    escapedLike === undefined ? null : readEscapedStyle(literals, escapedLike);
  const isCopiedFromSource = (literal: string, at: number, length: number) => {
    if (!style || length % 2 !== 0) return false;
    if (style.everywhere) return true;
    const end = at + length;
    const sample = (
      literal.slice(Math.max(0, at - 4), end) +
      literal.slice(end, end + 4).replace(/\\+$/, '')
    ).replaceAll('\\`', '`');
    return style.source.includes(sample) && !style.text.includes(sample);
  };
  const sources = literals.map((literal, i) =>
    literal.replace(
      /(\\*)(\$\{|`|$)|\\+/g,
      (
        match: string,
        run: string | undefined,
        next: string | undefined,
        at: number
      ) => {
        if (run === undefined || (next === '' && i === spans.length)) {
          return isCopiedFromSource(literal, at, match.length)
            ? match
            : match + match;
        }
        if (next === '') return match;
        if (next === '${')
          return run.length % 2 === 0 ? `${run}\\${next}` : match;
        if (!style || run === '') return `${run}${run}\\\``;
        const before = run.slice(1);
        return isCopiedFromSource(literal, at, before.length)
          ? match
          : `${before}${before}\\\``;
      }
    )
  );
  return sources
    .map((source, i) => source + (spans[i] ? file.slice(...spans[i]) : ''))
    .join('');
};

const renderTemplate = (
  { chunks, slots }: { chunks: string[]; slots: string[] },
  textOf: (chunk: string) => string,
  valueOf: (slot: string) => string
): string =>
  chunks
    .map((c, i) => textOf(c) + (i < slots.length ? valueOf(slots[i]) : ''))
    .join('');

export const decodeTemplateSource = (source: string): string =>
  source.replace(/\\(\\|`|\$\{)/g, '$1');

export const unescapeJsTemplatePiece = (raw: string): string => {
  let i = raw.indexOf('\\');
  if (i === -1) return raw;
  let out = '';
  let last = 0;
  const len = raw.length;
  while (i !== -1 && i + 1 < len) {
    if (i > last) out += raw.slice(last, i);
    const next = raw[++i];
    switch (next) {
      case 'n':
        out += '\n';
        break;
      case 'r':
        out += '\r';
        break;
      case 't':
        out += '\t';
        break;
      case 'b':
        out += '\b';
        break;
      case 'f':
        out += '\f';
        break;
      case 'v':
        out += '\v';
        break;
      case '0':
        out += '\0';
        break;
      case '\\':
        out += '\\';
        break;
      case '`':
        out += '`';
        break;
      case '$':
        out += '$';
        break;
      case "'":
        out += "'";
        break;
      case '"':
        out += '"';
        break;
      case '\n':
        break;
      case '\r':
        if (i + 1 < len && raw[i + 1] === '\n') i++;
        break;
      case 'x': {
        const hex = raw.slice(i + 1, i + 3);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          out += String.fromCharCode(parseInt(hex, 16));
          i += 2;
        } else {
          out += '\\x';
        }
        break;
      }
      case 'u': {
        if (raw[i + 1] === '{') {
          const close = raw.indexOf('}', i + 2);
          if (close > i + 2) {
            const hex = raw.slice(i + 2, close);
            if (/^[0-9a-fA-F]+$/.test(hex)) {
              out += String.fromCodePoint(parseInt(hex, 16));
              i = close;
              break;
            }
          }
          out += '\\u';
        } else {
          const hex = raw.slice(i + 1, i + 5);
          if (/^[0-9a-fA-F]{4}$/.test(hex)) {
            out += String.fromCharCode(parseInt(hex, 16));
            i += 4;
          } else {
            out += '\\u';
          }
        }
        break;
      }
      default:
        out += next;
        break;
    }
    last = i + 1;
    i = raw.indexOf('\\', last);
  }
  if (last < len) out += raw.slice(last);
  return out;
};

const scanJsInterpolationEnd = (
  text: string,
  startAfterOpenBrace: number
): number => {
  type Frame =
    | { kind: 'expr'; depth: number }
    | { kind: 'quote'; char: "'" | '"' }
    | { kind: 'template' };
  const stack: Frame[] = [{ kind: 'expr', depth: 1 }];
  let j = startAfterOpenBrace;
  while (j < text.length && stack.length > 0) {
    const top = stack[stack.length - 1];
    const cj = text[j];
    if (top.kind === 'quote') {
      if (cj === '\\' && j + 1 < text.length) {
        j += 2;
        continue;
      }
      if (cj === top.char) {
        stack.pop();
      }
      j++;
      continue;
    }
    if (top.kind === 'template') {
      if (cj === '\\' && j + 1 < text.length) {
        j += 2;
        continue;
      }
      if (cj === '`') {
        stack.pop();
        j++;
        continue;
      }
      if (cj === '$' && j + 1 < text.length && text[j + 1] === '{') {
        stack.push({ kind: 'expr', depth: 1 });
        j += 2;
        continue;
      }
      j++;
      continue;
    }
    if (cj === '\\' && j + 1 < text.length) {
      j += 2;
      continue;
    }
    if (cj === "'" || cj === '"') {
      stack.push({ kind: 'quote', char: cj });
      j++;
      continue;
    }
    if (cj === '`') {
      stack.push({ kind: 'template' });
      j++;
      continue;
    }
    if (cj === '{') {
      top.depth++;
    } else if (cj === '}') {
      top.depth--;
      if (top.depth === 0) {
        stack.pop();
      }
    }
    j++;
  }
  return stack.length === 0 ? j : -1;
};

export const splitTemplateByInterpolations = (
  text: string
): { chunks: string[]; slots: string[] } | null => {
  const len = text.length;
  if (text.indexOf('${') === -1 && text.indexOf('\\') === -1) {
    return { chunks: [text], slots: [] };
  }
  const chunks: string[] = [];
  const slots: string[] = [];
  let cur = '';
  let spanStart = 0;
  let i = 0;
  while (i < len) {
    const c = text.charCodeAt(i);
    if (c === 92 && i + 1 < len) {
      const next = text.charCodeAt(i + 1);
      if (next === 92) {
        i += 2;
        continue;
      }
      if (next === 96) {
        if (i > spanStart) cur += text.slice(spanStart, i);
        cur += '`';
        i += 2;
        spanStart = i;
        continue;
      }
      if (next === 36 && i + 2 < len && text.charCodeAt(i + 2) === 123) {
        if (i > spanStart) cur += text.slice(spanStart, i);
        cur += '$';
        i += 2;
        spanStart = i;
        continue;
      }
    }
    if (c === 36 && i + 1 < len && text.charCodeAt(i + 1) === 123) {
      if (i > spanStart) cur += text.slice(spanStart, i);
      chunks.push(cur);
      cur = '';
      const end = scanJsInterpolationEnd(text, i + 2);
      if (end < 0) return null;
      slots.push(text.slice(i + 2, end - 1));
      i = end;
      spanStart = i;
      continue;
    }
    i++;
  }
  if (len > spanStart) cur += text.slice(spanStart, len);
  chunks.push(cur);
  return { chunks, slots };
};

export const splitByMustachePlaceholders = (
  text: string
): { chunks: string[]; slots: string[] } => {
  const chunks: string[] = [];
  const slots: string[] = [];
  const re = /\{\{([a-zA-Z0-9_]+)\}\}/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    chunks.push(text.slice(last, m.index));
    slots.push(m[1]);
    last = m.index + m[0].length;
  }
  chunks.push(text.slice(last));
  return { chunks, slots };
};

const isEmptyStringSlot = (slot: string): boolean => {
  const trimmed = slot.trim();
  return trimmed === '""' || trimmed === "''" || trimmed === '``';
};

const decodePureStringLiteralSlot = (slot: string): string | null => {
  const trimmed = slot.trim();
  if (trimmed.length < 2) return null;
  const quote = trimmed[0];
  if (
    (quote !== '"' && quote !== "'" && quote !== '`') ||
    trimmed[trimmed.length - 1] !== quote
  ) {
    return null;
  }
  const inner = trimmed.slice(1, -1);
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (c === '\\') {
      if (i + 1 >= inner.length) return null;
      i++;
      continue;
    }
    if (c === quote) return null;
    if (quote === '`' && c === '$' && inner[i + 1] === '{') return null;
  }
  return unescapeJsTemplatePiece(inner);
};

const extractSlotStringLiterals = (
  expr: string
): { skeleton: string; literals: string[] } | null => {
  const literals: string[] = [];
  let skeleton = '';
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      let j = i + 1;
      let raw = '';
      let closed = false;
      while (j < expr.length) {
        const c = expr[j];
        if (c === '\\' && j + 1 < expr.length) {
          raw += c + expr[j + 1];
          j += 2;
          continue;
        }
        if (quote === '`' && c === '$' && expr[j + 1] === '{') {
          literals.push(unescapeJsTemplatePiece(raw));
          skeleton += quote + '\0${';
          raw = '';
          let depth = 1;
          let k = j + 2;
          while (k < expr.length && depth > 0) {
            if (expr[k] === '\\' && k + 1 < expr.length) {
              k += 2;
              continue;
            }
            if (expr[k] === '{') depth++;
            else if (expr[k] === '}') depth--;
            k++;
          }
          if (depth !== 0) return null;
          skeleton += expr.slice(j + 2, k - 1) + '}';
          j = k;
          continue;
        }
        if (c === quote) {
          closed = true;
          j++;
          break;
        }
        raw += c;
        j++;
      }
      if (!closed) return null;
      literals.push(unescapeJsTemplatePiece(raw));
      skeleton += quote + '\0' + quote;
      i = j;
      continue;
    }
    skeleton += ch;
    i++;
  }
  return { skeleton, literals };
};

const preserveSurroundingWhitespace = (
  original: string,
  trimmedReplacement: string
): string => {
  if (trimmedReplacement.length === 0) return '';
  const leadingWs = original.match(/^(\s*)/)?.[1] ?? '';
  const trailingWs = original.match(/(\s*)$/)?.[1] ?? '';
  return `${leadingWs}${trimmedReplacement}${trailingWs}`;
};

const restoreTrimmedOuterWhitespace = (
  originalInBinary: string,
  prChunk: string,
  ovChunk: string,
  isFirst: boolean,
  isLast: boolean
): string => {
  if (ovChunk.length === 0) return '';
  let result = ovChunk;
  if (isFirst) {
    const binLead = originalInBinary.match(/^(\s*)/)?.[1] ?? '';
    const prLead = prChunk.match(/^(\s*)/)?.[1] ?? '';
    if (binLead.length > prLead.length && binLead.endsWith(prLead)) {
      const extraLead = binLead.slice(0, binLead.length - prLead.length);
      if (!result.startsWith(extraLead)) result = extraLead + result;
    }
  }
  if (isLast) {
    const binTrail = originalInBinary.match(/(\s*)$/)?.[1] ?? '';
    const prTrail = prChunk.match(/(\s*)$/)?.[1] ?? '';
    if (binTrail.length > prTrail.length && binTrail.startsWith(prTrail)) {
      const extraTrail = binTrail.slice(prTrail.length);
      if (!result.endsWith(extraTrail)) result = result + extraTrail;
    }
  }
  return result;
};

const formatCharDiff = (diff: number, suffix = ''): string =>
  diff >= 0
    ? chalk.green(`${diff} fewer chars${suffix}`)
    : chalk.red(`${Math.abs(diff)} more chars${suffix}`);

interface AotNonAtomIndex {
  resolveUniqueExact: (text: string) => number | null;
  resolveUniqueTrimmed: (text: string) => number | null;
}

const getEntryNonAtomStatus = (
  view: AotImageView,
  entry: number | readonly number[] | undefined
): number => {
  if (entry === undefined) return -2;
  if (typeof entry === 'number') {
    return view.isStringConstantAtomOrIdentifier(entry) ? -2 : entry;
  }
  let found = -2;
  for (let i = 0; i < entry.length; i++) {
    const cid = entry[i];
    if (view.isStringConstantAtomOrIdentifier(cid)) continue;
    if (found !== -2) return -1;
    found = cid;
  }
  return found;
};

const createNonAtomStringConstantIndex = (
  view: AotImageView
): AotNonAtomIndex => {
  const lookup = view.getStringConstantLookup();
  let wsTrimmed: Map<string, number> | null = null;

  const getWsTrimmed = (): Map<string, number> => {
    if (wsTrimmed !== null) return wsTrimmed;
    const map = new Map<string, number>();
    for (const text of lookup.keys()) {
      if (text.length < MIN_TEMPLATE_CHUNK_LENGTH) continue;
      const c0 = text.charCodeAt(0);
      const c1 = text.charCodeAt(text.length - 1);
      if (c0 > 32 && c0 < 160 && c1 > 32 && c1 < 160) continue;
      const trimKey = text.trim();
      if (trimKey === text || trimKey.length < MIN_TEMPLATE_CHUNK_LENGTH) {
        continue;
      }
      const status = getEntryNonAtomStatus(view, lookup.get(text));
      if (status === -2) continue;
      const prev = map.get(trimKey);
      if (prev === undefined) {
        map.set(trimKey, status);
      } else if (prev !== -1) {
        map.set(trimKey, -1);
      }
    }
    wsTrimmed = map;
    return map;
  };

  const resolveUniqueExact = (text: string): number | null => {
    if (text.length === 0) return null;
    const status = getEntryNonAtomStatus(view, lookup.get(text));
    return status >= 0 ? status : null;
  };

  const resolveUniqueTrimmed = (text: string): number | null => {
    const key = text.trim();
    if (key.length < MIN_TEMPLATE_CHUNK_LENGTH) return null;
    const exactStatus = getEntryNonAtomStatus(view, lookup.get(key));
    if (exactStatus === -1) return null;
    const wsStatus = getWsTrimmed().get(key) ?? -2;
    if (wsStatus === -1) return null;
    if (exactStatus >= 0 && wsStatus >= 0) return null;
    if (exactStatus >= 0) return exactStatus;
    return wsStatus >= 0 ? wsStatus : null;
  };

  return { resolveUniqueExact, resolveUniqueTrimmed };
};

const hasAnyNonAtomCid = (
  view: AotImageView,
  entry: number | readonly number[]
): boolean => {
  if (typeof entry === 'number') {
    return !view.isStringConstantAtomOrIdentifier(entry);
  }
  for (let i = 0; i < entry.length; i++) {
    if (!view.isStringConstantAtomOrIdentifier(entry[i])) return true;
  }
  return false;
};

const resolveUniqueConstantFoldedHost = (
  view: AotImageView,
  rawText: string
): { cid: number; needle: string; originalText: string } | null => {
  const unesc = unescapeJsTemplatePiece(rawText);
  const needles: string[] = [];
  if (rawText.length >= MIN_TEMPLATE_CHUNK_LENGTH) needles.push(rawText);
  if (unesc !== rawText && unesc.length >= MIN_TEMPLATE_CHUNK_LENGTH) {
    needles.push(unesc);
  }
  if (needles.length === 0) return null;
  const minLen =
    needles.length === 1
      ? needles[0].length
      : Math.min(needles[0].length, needles[1].length);
  const lookup = view.getStringConstantLookup();
  let found: { cid: number; needle: string; originalText: string } | null =
    null;
  for (const text of lookup.keys()) {
    if (text.length <= minLen) continue;
    let matchedNeedle: string | null = null;
    for (let i = 0; i < needles.length; i++) {
      const needle = needles[i];
      if (text.length > needle.length && text.includes(needle)) {
        matchedNeedle = needle;
        break;
      }
    }
    if (matchedNeedle === null) continue;
    const entry = lookup.get(text);
    if (entry === undefined) continue;
    let nonAtomCid: number | null = null;
    let nonAtomCount = 0;
    if (typeof entry === 'number') {
      if (!view.isStringConstantAtomOrIdentifier(entry)) {
        nonAtomCid = entry;
        nonAtomCount = 1;
      }
    } else {
      for (let i = 0; i < entry.length; i++) {
        if (!view.isStringConstantAtomOrIdentifier(entry[i])) {
          nonAtomCid = entry[i];
          nonAtomCount++;
        }
      }
    }
    if (nonAtomCount === 0) continue;
    if (nonAtomCount > 1 || found !== null) return null;
    const firstIdx = text.indexOf(matchedNeedle);
    if (firstIdx === -1 || text.indexOf(matchedNeedle, firstIdx + 1) !== -1) {
      return null;
    }
    found = { cid: nonAtomCid!, needle: matchedNeedle, originalText: text };
  }
  return found;
};

const isConstantFoldedIntoLargerString = (
  view: AotImageView,
  rawText: string
): boolean => {
  const unesc = unescapeJsTemplatePiece(rawText);
  const needles: string[] = [];
  if (rawText.length >= MIN_TEMPLATE_CHUNK_LENGTH) needles.push(rawText);
  if (unesc !== rawText && unesc.length >= MIN_TEMPLATE_CHUNK_LENGTH) {
    needles.push(unesc);
  }
  if (needles.length === 0) return false;
  const minLen =
    needles.length === 1
      ? needles[0].length
      : Math.min(needles[0].length, needles[1].length);
  const lookup = view.getStringConstantLookup();
  for (const text of lookup.keys()) {
    if (text.length <= minLen) continue;
    let matched = false;
    for (let i = 0; i < needles.length; i++) {
      const needle = needles[i];
      if (text.length > needle.length && text.includes(needle)) {
        matched = true;
        break;
      }
    }
    if (matched) {
      const entry = lookup.get(text);
      if (entry !== undefined && hasAnyNonAtomCid(view, entry)) return true;
    }
  }
  return false;
};

const loadStringsFileForAot = async (
  ccVersion: string,
  strictCatalogue = false
): Promise<{ stringsFile: StringsFile | null; error: string | null }> => {
  if (!ccVersion) {
    if (strictCatalogue) {
      return {
        stringsFile: null,
        error: 'could not derive Claude Code version from AOT binary',
      };
    }
  } else {
    try {
      return {
        stringsFile: await downloadStringsFile(ccVersion),
        error: null,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (strictCatalogue) {
        return {
          stringsFile: null,
          error: `exact prompt catalogue prompts-${ccVersion}.json unavailable (${msg})`,
        };
      }
      debug(
        `aot prompts: exact prompts-${ccVersion}.json unavailable (${msg}), trying newest local catalogue`
      );
    }
  }
  const repoDir = findRepoPromptsDir();
  if (!repoDir) {
    return {
      stringsFile: null,
      error: 'local prompt catalogue directory not found',
    };
  }
  try {
    const files = await fs.readdir(repoDir);
    const newest = latestPromptsVersion(files);
    if (!newest) {
      return { stringsFile: null, error: 'no prompt catalogue files found' };
    }
    const raw = await fs.readFile(
      path.join(repoDir, `prompts-${newest}.json`),
      'utf8'
    );
    return { stringsFile: JSON.parse(raw) as StringsFile, error: null };
  } catch (err) {
    return {
      stringsFile: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
};

const resolveUniqueCid = (
  text: string,
  scIndex: AotNonAtomIndex
): number | null => {
  const direct = scIndex.resolveUniqueExact(text);
  if (direct !== null) return direct;
  const unescaped = unescapeJsTemplatePiece(text);
  if (unescaped !== text) {
    return scIndex.resolveUniqueExact(unescaped);
  }
  return null;
};

const resolveUniqueTrimmedCid = (
  text: string,
  scIndex: AotNonAtomIndex
): number | null => scIndex.resolveUniqueTrimmed(text);

const resolveTemplateChunkCid = (params: {
  prChunk: string;
  rawPiece: string | undefined;
  isFirst: boolean;
  isLast: boolean;
  scIndex: AotNonAtomIndex;
}): {
  cid: number;
  matchedViaTrim: boolean;
  matchedSource: string;
} | null => {
  const { prChunk, rawPiece, isFirst, isLast, scIndex } = params;
  const direct = scIndex.resolveUniqueExact(prChunk);
  if (direct !== null) {
    return {
      cid: direct,
      matchedViaTrim: false,
      matchedSource: prChunk,
    };
  }
  const unescChunk = unescapeJsTemplatePiece(prChunk);
  if (unescChunk !== prChunk) {
    const hit = scIndex.resolveUniqueExact(unescChunk);
    if (hit !== null) {
      return {
        cid: hit,
        matchedViaTrim: false,
        matchedSource: unescChunk,
      };
    }
  }
  const rawUnesc =
    rawPiece !== undefined ? unescapeJsTemplatePiece(rawPiece) : null;
  if (rawUnesc !== null && rawUnesc !== prChunk && rawUnesc !== unescChunk) {
    const hit = scIndex.resolveUniqueExact(rawUnesc);
    if (hit !== null) {
      return {
        cid: hit,
        matchedViaTrim: true,
        matchedSource: rawUnesc,
      };
    }
  }
  if (isFirst || isLast) {
    const trimCid = resolveUniqueTrimmedCid(prChunk, scIndex);
    if (trimCid !== null) {
      return {
        cid: trimCid,
        matchedViaTrim: true,
        matchedSource: prChunk,
      };
    }
    if (unescChunk !== prChunk) {
      const trimUnescCid = resolveUniqueTrimmedCid(unescChunk, scIndex);
      if (trimUnescCid !== null) {
        return {
          cid: trimUnescCid,
          matchedViaTrim: true,
          matchedSource: unescChunk,
        };
      }
    }
  }
  return null;
};

const buildAssetContentIndex = (
  graph: ParsedAotGraph
): Map<string, string[]> => {
  const index = new Map<string, string[]>();
  const canZstd = hasZstdSupport();
  for (const mod of graph.modules) {
    if (mod.contents.length === 0) continue;
    const isZst = mod.name.endsWith('.zst');
    if (isZst && !canZstd) continue;
    if (!isZst && !/\.(md|txt|html|json|sh|py|ts|js|mjs)$/i.test(mod.name)) {
      continue;
    }
    try {
      const raw = isZst ? decompressZstd(mod.contents) : mod.contents;
      const text = normalizeLineEndings(raw.toString('utf8')).trim();
      if (!text) continue;
      let list = index.get(text);
      if (!list) {
        list = [];
        index.set(text, list);
      }
      list.push(mod.name);
    } catch {
      continue;
    }
  }
  return index;
};

const findAssetModule = (
  graph: ParsedAotGraph,
  moduleByName: Map<string, GraphModuleEntry>,
  assetPath: string,
  baselineTrimmed: string,
  baselineUnescapedTrimmed: string,
  getContentIndex: () => Map<string, string[]>
): string | null => {
  if (moduleByName.has(assetPath)) return assetPath;
  const contentIndex = getContentIndex();
  const byContent = contentIndex.get(baselineTrimmed);
  if (byContent && byContent.length === 1) return byContent[0];
  if (baselineUnescapedTrimmed !== baselineTrimmed) {
    const byUnescaped = contentIndex.get(baselineUnescapedTrimmed);
    if (byUnescaped && byUnescaped.length === 1) return byUnescaped[0];
  }
  const base = path.posix.basename(assetPath);
  const direct = graph.modules.find(
    m =>
      path.posix.basename(m.name) === base ||
      path.posix.basename(m.name) === `${base}.zst`
  );
  if (direct) return direct.name;
  const stem = base
    .replace(/\.zst$/, '')
    .replace(/-[0-9a-zA-Z]{6,10}(?=\.)/, '');
  const fuzzy = graph.modules.filter(m => {
    const b = path.posix.basename(m.name).replace(/\.zst$/, '');
    return b === stem || b.replace(/-[0-9a-zA-Z]{6,10}(?=\.)/, '') === stem;
  });
  return fuzzy.length === 1 ? fuzzy[0].name : null;
};

const resolveZeroSlotPromptCid = (
  prompt: StringsPrompt,
  scIndex: AotNonAtomIndex
): number | null => {
  const rawFull = prompt.pieces.join('');
  const direct = scIndex.resolveUniqueExact(rawFull);
  if (direct !== null) return direct;
  const rawTrimmed = rawFull.trim();
  if (rawTrimmed !== rawFull) {
    const hit = scIndex.resolveUniqueExact(rawTrimmed);
    if (hit !== null) return hit;
  }
  const unescFull = unescapeJsTemplatePiece(rawFull);
  if (unescFull !== rawFull) {
    const hit = scIndex.resolveUniqueExact(unescFull);
    if (hit !== null) return hit;
    const unescTrimmed = unescFull.trim();
    if (unescTrimmed !== unescFull && unescTrimmed !== rawTrimmed) {
      const hitTrim = scIndex.resolveUniqueExact(unescTrimmed);
      if (hitTrim !== null) return hitTrim;
    }
  }
  const trimHit = resolveUniqueTrimmedCid(rawFull, scIndex);
  if (trimHit !== null) return trimHit;
  return unescFull !== rawFull
    ? resolveUniqueTrimmedCid(unescFull, scIndex)
    : null;
};

const isBlockedByAtomOnly = (
  view: AotImageView,
  prompt: StringsPrompt
): boolean => {
  const rawFull = prompt.pieces.join('');
  const unescFull = unescapeJsTemplatePiece(rawFull);
  const lookup = view.getStringConstantLookup();
  const candidates = [rawFull, rawFull.trim(), unescFull, unescFull.trim()];
  for (const cand of candidates) {
    const entry = lookup.get(cand);
    if (entry === undefined) continue;
    if (typeof entry === 'number') {
      if (view.isStringConstantAtomOrIdentifier(entry)) return true;
    } else if (entry.length > 0) {
      let allAtom = true;
      for (let i = 0; i < entry.length; i++) {
        if (!view.isStringConstantAtomOrIdentifier(entry[i])) {
          allAtom = false;
          break;
        }
      }
      if (allAtom) return true;
    }
  }
  return false;
};

interface CachedPromptBaseline {
  baseline: string;
  baselineTrimmed: string;
  prSplit: { chunks: string[]; slots: string[] } | null;
}

const buildCatalogClaimSets = (
  prompts: StringsPrompt[],
  unmodifiedClaims: AotUnmodifiedClaim[],
  scIndex: AotNonAtomIndex,
  effectivePlatform: string,
  getBaselineInfo: (p: StringsPrompt) => CachedPromptBaseline
): Map<number, Set<string>> => {
  const claims = new Map<number, Set<string>>();
  const addClaim = (cid: number, promptId: string) => {
    let set = claims.get(cid);
    if (!set) {
      set = new Set();
      claims.set(cid, set);
    }
    set.add(promptId);
  };
  for (const p of prompts) {
    if (p.asset) continue;
    if (
      p.platforms &&
      p.platforms.length > 0 &&
      !p.platforms.includes(effectivePlatform)
    ) {
      continue;
    }
    if (p.identifiers.length === 0) {
      const cid = resolveZeroSlotPromptCid(p, scIndex);
      if (cid !== null) addClaim(cid, p.id);
      continue;
    }
    const { prSplit } = getBaselineInfo(p);
    if (!prSplit) continue;
    for (let idx = 0; idx < prSplit.chunks.length; idx++) {
      const prChunk = prSplit.chunks[idx];
      if (prChunk.length < MIN_TEMPLATE_CHUNK_LENGTH) continue;
      const resolved = resolveTemplateChunkCid({
        prChunk,
        rawPiece: p.pieces[idx],
        isFirst: idx === 0,
        isLast: idx === prSplit.chunks.length - 1,
        scIndex,
      });
      if (resolved) addClaim(resolved.cid, p.id);
    }
    for (const slot of prSplit.slots) {
      const pureLit = decodePureStringLiteralSlot(slot);
      if (pureLit !== null && pureLit.length >= MIN_TEMPLATE_CHUNK_LENGTH) {
        const cid = resolveUniqueCid(pureLit, scIndex);
        if (cid !== null) addClaim(cid, p.id);
      }
      const extracted = extractSlotStringLiterals(slot);
      if (extracted) {
        for (const lit of extracted.literals) {
          if (lit.length < MIN_TEMPLATE_CHUNK_LENGTH) continue;
          const cid = resolveUniqueCid(lit, scIndex);
          if (cid !== null) addClaim(cid, p.id);
        }
      }
    }
  }
  for (const claim of unmodifiedClaims) {
    const cid =
      resolveUniqueCid(claim.text, scIndex) ??
      resolveUniqueTrimmedCid(claim.text, scIndex);
    if (cid === null) continue;
    for (const owner of claim.owners) {
      if (
        owner.platforms &&
        owner.platforms.length > 0 &&
        !owner.platforms.includes(effectivePlatform)
      ) {
        continue;
      }
      addClaim(cid, owner.id);
    }
  }
  return claims;
};

const extractInlineAnchorLiterals = (anchorRegex: string): string[] => {
  const unescaped = unescapeJsTemplatePiece(
    anchorRegex.replace(/\\([.*+?^${}()|[\]\\/`"'])/g, '$1')
  );
  return unescaped
    .split(/[|()[\]?*+^$]+/)
    .map(s => s.replace(/^["'`,:=\s]+/, '').replace(/["'`,:=\s]+$/, ''))
    .filter(s => s.length >= 12)
    .sort((a, b) => b.length - a.length);
};

interface InlineAnchorMatchBucket {
  contains: Array<{ cid: number; text: string }>;
  starts: Array<{ cid: number; text: string }>;
}

const escapeRegExpLiteral = (s: string): string =>
  s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const scanInlineAnchorLiteralsBatch = (
  view: AotImageView,
  literals: string[]
): Map<string, InlineAnchorMatchBucket> => {
  const results = new Map<string, InlineAnchorMatchBucket>();
  if (literals.length === 0) return results;
  let minLen = Infinity;
  for (const lit of literals) {
    if (lit.length < minLen) minLen = lit.length;
    results.set(lit, { contains: [], starts: [] });
  }
  const combinedRe = new RegExp(literals.map(escapeRegExpLiteral).join('|'));
  const lookup = view.getStringConstantLookup();
  for (const text of lookup.keys()) {
    if (text.length < minLen) continue;
    if (!combinedRe.test(text)) continue;
    const entry = lookup.get(text);
    if (entry === undefined) continue;
    let nonAtomCids: number[] | null = null;
    for (let i = 0; i < literals.length; i++) {
      const lit = literals[i];
      if (!text.includes(lit)) continue;
      if (nonAtomCids === null) {
        nonAtomCids = [];
        if (typeof entry === 'number') {
          if (!view.isStringConstantAtomOrIdentifier(entry)) {
            nonAtomCids.push(entry);
          }
        } else {
          for (let j = 0; j < entry.length; j++) {
            if (!view.isStringConstantAtomOrIdentifier(entry[j])) {
              nonAtomCids.push(entry[j]);
            }
          }
        }
      }
      if (nonAtomCids.length === 0) break;
      const bucket = results.get(lit)!;
      const startsMatch = text.trimStart().startsWith(lit);
      for (let j = 0; j < nonAtomCids.length; j++) {
        const hit = { cid: nonAtomCids[j], text };
        bucket.contains.push(hit);
        if (startsMatch) bucket.starts.push(hit);
      }
    }
  }
  return results;
};

const parseAotPromptNameAndContent = (
  markdown: string
): { name: string; content: string } => {
  if (markdown.charCodeAt(0) === 0xfeff) {
    const md = parseMarkdownPrompt(markdown);
    return { name: md.name, content: md.content };
  }
  if (!markdown.startsWith('<!--')) {
    return { name: '', content: markdown };
  }
  let start = 4;
  if (markdown[start] === '\r' && markdown[start + 1] === '\n') start += 2;
  else if (markdown[start] === '\n') start += 1;
  else {
    const md = parseMarkdownPrompt(markdown);
    return { name: md.name, content: md.content };
  }
  const closeIdx = markdown.indexOf('\n-->', start);
  if (closeIdx === -1) {
    const md = parseMarkdownPrompt(markdown);
    return { name: md.name, content: md.content };
  }
  let afterClose = closeIdx + 4;
  if (markdown[afterClose] === '\r' && markdown[afterClose + 1] === '\n') {
    afterClose += 2;
  } else if (markdown[afterClose] === '\n') {
    afterClose += 1;
  } else if (afterClose !== markdown.length) {
    const md = parseMarkdownPrompt(markdown);
    return { name: md.name, content: md.content };
  }
  const yamlEnd =
    closeIdx > start && markdown[closeIdx - 1] === '\r'
      ? closeIdx - 1
      : closeIdx;
  const yamlBlock = markdown.slice(start, yamlEnd);
  let name: string | null = null;
  let lineStart = 0;
  while (lineStart <= yamlBlock.length) {
    const nl = yamlBlock.indexOf('\n', lineStart);
    const lineEnd = nl === -1 ? yamlBlock.length : nl;
    const trimmedEnd =
      lineEnd > lineStart && yamlBlock[lineEnd - 1] === '\r'
        ? lineEnd - 1
        : lineEnd;
    if (yamlBlock.startsWith('name:', lineStart)) {
      const rest = yamlBlock.slice(lineStart + 5, trimmedEnd);
      if (rest === '' || rest === ' ') {
        name = '';
      } else if (rest[0] === ' ') {
        const val = rest.slice(1);
        if (val === "''" || val === '""') {
          name = '';
        } else if (
          val.startsWith("'") &&
          val.endsWith("'") &&
          val.length >= 2
        ) {
          const inner = val.slice(1, -1);
          if (!inner.includes("'")) name = inner;
        } else if (
          val.startsWith('"') &&
          val.endsWith('"') &&
          val.length >= 2
        ) {
          const inner = val.slice(1, -1);
          if (!inner.includes('"') && !inner.includes('\\')) name = inner;
        } else if (
          val.length > 0 &&
          val === val.trim() &&
          !/^(?:['"[{|>}&*!?:,%@`#?-]|true$|false$|yes$|no$|on$|off$|null$|~$|-?\d+(?:\.\d+)?$)/i.test(
            val
          ) &&
          !val.includes(': ') &&
          !val.includes(' #') &&
          !val.endsWith(':')
        ) {
          name = val;
        }
      }
      if (name === null) {
        const md = parseMarkdownPrompt(markdown);
        return { name: md.name, content: md.content };
      }
      break;
    }
    if (nl === -1) break;
    lineStart = nl + 1;
  }
  return { name: name ?? '', content: markdown.slice(afterClose) };
};

const pickUniqueBucketHit = (
  bucket: InlineAnchorMatchBucket | undefined
): { cid: number; text: string } | null => {
  if (!bucket) return null;
  if (bucket.contains.length === 1) return bucket.contains[0];
  if (bucket.starts.length === 1) return bucket.starts[0];
  return null;
};

const PROXYABLE_PROMPT_ID =
  /^(?:system-prompt|agent-prompt|tool-description|tool-parameter)-/;

const MIN_UNMISTAKABLE_CHUNK = 8;

const canSplitWrongly = (chunk: string): boolean =>
  chunk.trim().length < MIN_UNMISTAKABLE_CHUNK;

const isKeptInPlace = (rule: AotProxyPromptRule, i: number): boolean => {
  const uses = rule.outSlotIndices.filter(s => s === i - 1 || s === i);
  if (new Set(uses).size !== uses.length) return false;
  const before = i === 0 ? null : rule.outSlotIndices.indexOf(i - 1);
  const after =
    i === rule.chunks.length - 1 ? null : rule.outSlotIndices.indexOf(i);
  if (before === -1 || after === -1) return false;
  const chunk = rule.chunks[i];
  if (before === null) return after === 0 && rule.outChunks[0] === chunk;
  if (after === null) {
    return (
      before === rule.outSlotIndices.length - 1 &&
      rule.outChunks[before + 1] === chunk
    );
  }
  return after === before + 1 && rule.outChunks[after] === chunk;
};

const findUncertainChunks = (rule: AotProxyPromptRule): number[] | null => {
  const uncertain = rule.chunks.flatMap((chunk, i) =>
    i === rule.anchorIndex || !canSplitWrongly(chunk) || isKeptInPlace(rule, i)
      ? []
      : [i]
  );
  const hasFirmEnds = uncertain.every(
    i =>
      rule.chunks.slice(0, i).some(c => !canSplitWrongly(c)) &&
      rule.chunks.slice(i + 1).some(c => !canSplitWrongly(c))
  );
  return hasFirmEnds ? uncertain : null;
};

const rewritesItsOwnOriginal = (rule: AotProxyPromptRule): boolean => {
  const slots = rule.chunks.slice(1).map((_, i) => `<value${i}>`);
  const render = (chunks: readonly string[], values: readonly string[]) =>
    chunks.map((c, i) => c + (values[i] ?? '')).join('');
  const expected = render(
    rule.outChunks,
    rule.outSlotIndices.map(i => slots[i])
  );
  const original = render(rule.chunks, slots);
  return (
    expected !== original && applyProxyPromptRule(original, rule) === expected
  );
};

export const toReliableProxyRule = (
  rule: AotProxyPromptRule
): AotProxyPromptRule | null => {
  const uncertainChunks = findUncertainChunks(rule);
  if (uncertainChunks === null) return null;
  const checked =
    uncertainChunks.length > 0 ? { ...rule, uncertainChunks } : rule;
  return rewritesItsOwnOriginal(checked) ? checked : null;
};

const longestIndex = (chunks: readonly string[]): number =>
  chunks.reduce(
    (best, chunk, i) => (chunk.length > chunks[best].length ? i : best),
    0
  );

export const buildResentPromptRules = (
  prompts: Iterable<Pick<StringsPrompt, 'id' | 'pieces'>>,
  editedTexts: ReadonlyMap<string, string>,
  isProgramText: (text: string) => boolean = () => false
): AotProxyPromptRule[] => {
  const byOriginal = new Map<string, AotProxyPromptRule | null>();
  const allEdited = [...editedTexts.values()];
  for (const { id, pieces } of prompts) {
    const edited = editedTexts.get(id)?.trim();
    if (
      edited === undefined ||
      !id.startsWith('system-prompt-') ||
      pieces.length !== 1
    ) {
      continue;
    }
    const raw = pieces[0];
    const original = normalizeLineEndings(
      isProgramText(raw) ? raw : unescapeJsTemplatePiece(raw)
    ).trim();
    if (
      original.length < MIN_RESENT_PROMPT_LENGTH ||
      allEdited.some(text => text.includes(original))
    ) {
      continue;
    }
    const known = byOriginal.get(original);
    if (known !== undefined) {
      if (known?.outChunks[0] !== edited) byOriginal.set(original, null);
      continue;
    }
    byOriginal.set(original, {
      id,
      chunks: [original],
      anchorIndex: 0,
      outChunks: [edited],
      outSlotIndices: [],
      trimBulletOnEmpty: edited.length === 0,
    });
  }
  return [...byOriginal.values()]
    .filter(rule => rule !== null)
    .sort((a, b) => b.chunks[0].length - a.chunks[0].length);
};

const coalesceTemplateForWire = (
  rawChunks: readonly string[],
  rawSlots: readonly string[],
  decode: (chunk: string) => string
): { chunks: string[]; slots: string[] } => {
  const unescaped = rawChunks.map(c => normalizeLineEndings(decode(c)));
  const nonEmptyChunks: string[] = [unescaped[0] ?? ''];
  const nonEmptySlots: string[] = [];
  for (let i = 0; i < rawSlots.length; i++) {
    const slot = rawSlots[i];
    const nextChunk = unescaped[i + 1] ?? '';
    const fixedText = decodePureStringLiteralSlot(slot);
    if (fixedText !== null) {
      nonEmptyChunks[nonEmptyChunks.length - 1] += fixedText + nextChunk;
    } else {
      nonEmptySlots.push(slot);
      nonEmptyChunks.push(nextChunk);
    }
  }

  const chunks: string[] = [nonEmptyChunks[0] ?? ''];
  const slots: string[] = [];
  for (let i = 0; i < nonEmptySlots.length; i++) {
    const slot = nonEmptySlots[i];
    const nextChunk = nonEmptyChunks[i + 1] ?? '';
    if (
      slots.length > 0 &&
      chunks[chunks.length - 1] === '' &&
      chunks.length > 1
    ) {
      slots[slots.length - 1] = `${slots[slots.length - 1]}\0${slot}`;
      chunks[chunks.length - 1] = nextChunk;
    } else {
      slots.push(slot);
      chunks.push(nextChunk);
    }
  }
  return { chunks, slots };
};

const existsChunkInAotPool = (
  view: AotImageView,
  scIndex: AotNonAtomIndex,
  rawText: string
): boolean => {
  const lookup = view.getStringConstantLookup();
  const direct = lookup.get(rawText);
  if (direct !== undefined && hasAnyNonAtomCid(view, direct)) return true;
  const unesc = unescapeJsTemplatePiece(rawText);
  if (unesc !== rawText) {
    const unescEntry = lookup.get(unesc);
    if (unescEntry !== undefined && hasAnyNonAtomCid(view, unescEntry)) {
      return true;
    }
  }
  if (scIndex.resolveUniqueTrimmed(rawText) !== null) return true;
  if (unesc !== rawText && scIndex.resolveUniqueTrimmed(unesc) !== null) {
    return true;
  }
  const trimmed = rawText.trim();
  if (trimmed.length >= MIN_TEMPLATE_CHUNK_LENGTH) {
    const trimEntry = lookup.get(trimmed);
    if (trimEntry !== undefined && hasAnyNonAtomCid(view, trimEntry)) {
      return true;
    }
  }
  const trimmedUnesc = unesc.trim();
  if (
    trimmedUnesc !== trimmed &&
    trimmedUnesc.length >= MIN_TEMPLATE_CHUNK_LENGTH
  ) {
    const trimUnescEntry = lookup.get(trimmedUnesc);
    if (
      trimUnescEntry !== undefined &&
      hasAnyNonAtomCid(view, trimUnescEntry)
    ) {
      return true;
    }
  }
  return isConstantFoldedIntoLargerString(view, rawText);
};

interface PlannedPromptCommit {
  promptId: string;
  name: string;
  mdContent: string;
  baselineLength: number;
  overrideLength: number;
  planned: Map<number, string>;
  isMultiChunk: boolean;
  proxyFallback?: {
    prChunks: string[];
    prSlots: string[];
    ovChunks: string[];
    ovSlots: string[];
    overrideTrimmed: string;
    baselineTrimmed: string;
  };
}

export const applyAotSystemPromptsAndReminders = async (params: {
  view: AotImageView;
  graph: ParsedAotGraph;
  ccVersion: string;
  patchFilter?: string[] | null;
  targetPlatform?: string;
  strictCatalogue?: boolean;
  strictVersion?: boolean;
  strictDirs?: boolean;
  promptsDir?: string;
  overlayDirs?: string[];
  stringsFileOverride?: StringsFile;
  unmodifiedClaimsOverride?: AotUnmodifiedClaim[];
  skipReminders?: boolean;
}): Promise<AotPromptApplyResult> => {
  const {
    view,
    graph,
    ccVersion,
    patchFilter,
    targetPlatform,
    strictCatalogue = false,
    strictVersion = true,
    strictDirs = false,
    promptsDir = SYSTEM_PROMPTS_DIR,
    overlayDirs = resolveOverlayDirs(),
    stringsFileOverride,
    unmodifiedClaimsOverride,
    skipReminders = false,
  } = params;
  const effectivePlatform =
    targetPlatform ??
    process.env.TWEAKCC_TARGET_PLATFORM?.trim() ??
    process.platform;
  const stringConstantReplacements = new Map<number, string>();
  const programTablesPatches: Array<{ offset: number; data: Buffer }> = [];
  const assetReplacements = new Map<string, Buffer>();
  const results: PatchResult[] = [];
  const appliedHashUpdates: Record<string, string> = {};
  const appliedPromptTexts = new Map<string, string>();
  const appliedPromptCids = new Map<string, ReadonlySet<number>>();
  const sentTexts = new Map<string, string>();
  const proxyPromptRules: AotProxyPromptRule[] = [];
  const removedSections: string[] = [];
  const settledIds = new Set<string>();
  let identityOverrideApplied = false;

  const sameAsSystemPromptsDir =
    !stringsFileOverride &&
    path.resolve(promptsDir) === path.resolve(SYSTEM_PROMPTS_DIR);

  const readFilesBounded = async (
    filePaths: readonly string[]
  ): Promise<Array<string | null>> => {
    const out = new Array<string | null>(filePaths.length).fill(null);
    if (filePaths.length === 0) return out;
    let cursor = 0;
    const workerCount = Math.min(48, filePaths.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < filePaths.length) {
          const idx = cursor++;
          try {
            out[idx] = await fs.readFile(filePaths[idx], 'utf8');
          } catch {
            out[idx] = null;
          }
        }
      })
    );
    return out;
  };

  const baselinesPromise = stringsFileOverride
    ? null
    : loadLayeredAotBaselines(promptsDir, overlayDirs).then(
        data => ({ ok: true as const, data }),
        err => ({ ok: false as const, err })
      );
  const layeredFilesPromise = listLayeredPromptFiles(promptsDir, overlayDirs, {
    strictDirs,
  }).then(
    files => ({ ok: true as const, files }),
    err => ({ ok: false as const, err })
  );
  const shadowSetPromise =
    stringsFileOverride || sameAsSystemPromptsDir
      ? null
      : loadShadowSet(overlayDirs);
  const reminderFilesPromise = sameAsSystemPromptsDir
    ? listLayeredReminderFiles(SYSTEM_REMINDERS_DIR, overlayDirs)
    : null;

  const [layeredOutcome, preloadedReminderFiles] = await Promise.all([
    layeredFilesPromise,
    reminderFilesPromise,
  ]);

  let preloadedFilesTask: Promise<{
    promptEntries: Array<[string, LayeredFileEntry]>;
    reminderCount: number;
    contents: Array<string | null>;
  }> | null = null;
  if (sameAsSystemPromptsDir && layeredOutcome.ok) {
    const promptEntries = [...layeredOutcome.files.entries()];
    const reminderEntries = preloadedReminderFiles
      ? [...preloadedReminderFiles.values()]
      : [];
    const allPaths = [
      ...promptEntries.map(([, e]) => e.fullPath),
      ...reminderEntries.map(e => e.fullPath),
    ];
    preloadedFilesTask = readFilesBounded(allPaths).then(contents => ({
      promptEntries,
      reminderCount: reminderEntries.length,
      contents,
    }));
  }

  const scIndex = createNonAtomStringConstantIndex(view);
  const moduleByName = new Map<string, GraphModuleEntry>();
  for (const mod of graph.modules) {
    if (!moduleByName.has(mod.name)) moduleByName.set(mod.name, mod);
  }
  let cachedAssetContentIndex: Map<string, string[]> | null = null;
  const getAssetContentIndex = (): Map<string, string[]> => {
    if (!cachedAssetContentIndex) {
      cachedAssetContentIndex = buildAssetContentIndex(graph);
    }
    return cachedAssetContentIndex;
  };

  let stringsFile: StringsFile | null = null;
  let unmodifiedClaims: AotUnmodifiedClaim[] = unmodifiedClaimsOverride ?? [];
  let catalogueError: string | null = null;
  let baselinesLoadError: string | null = null;
  let usingLocalBaselines = false;
  let plainTextDirs: ReadonlySet<string> = new Set();
  let baselinesVersion: string | null = null;

  if (stringsFileOverride) {
    stringsFile = stringsFileOverride;
  } else {
    const baselinesOutcome = await baselinesPromise!;
    if (baselinesOutcome.ok) {
      const localBaselines = baselinesOutcome.data;
      if (localBaselines) {
        usingLocalBaselines = true;
        baselinesVersion = localBaselines.ccVersion;
        stringsFile = localBaselines.stringsFile;
        unmodifiedClaims = localBaselines.unmodifiedClaims;
        plainTextDirs = localBaselines.plainTextDirs;
        const mismatchedLayers = ccVersion
          ? localBaselines.layerVersions.filter(l => l.ccVersion !== ccVersion)
          : [];
        if (mismatchedLayers.length > 0) {
          const multiLayer = localBaselines.layerVersions.length > 1;
          if (strictCatalogue && strictVersion) {
            catalogueError = mismatchedLayers
              .map(l =>
                multiLayer
                  ? `baselines.json (${l.filePath}) targets CC ${l.ccVersion}, but target binary is CC ${ccVersion}`
                  : `baselines.json targets CC ${l.ccVersion}, but target binary is CC ${ccVersion}`
              )
              .join('; ');
          } else {
            for (const l of mismatchedLayers) {
              const label = multiLayer
                ? `baselines.json (${l.filePath})`
                : 'baselines.json';
              console.log(
                chalk.yellow(
                  `ℹ ${label} targets CC ${l.ccVersion}; applying compatible overrides to CC ${ccVersion} (Day-0 mode)`
                )
              );
            }
          }
        }
      }
    } else {
      const err = baselinesOutcome.err;
      const msg = err instanceof Error ? err.message : String(err);
      catalogueError = msg;
      baselinesLoadError = msg;
    }

    if (!usingLocalBaselines && !catalogueError) {
      const loadedCatalogue = await loadStringsFileForAot(
        ccVersion,
        strictCatalogue
      );
      stringsFile = loadedCatalogue.stringsFile;
      catalogueError = loadedCatalogue.error;
    }
  }

  if (
    baselinesLoadError !== null ||
    (strictCatalogue &&
      (catalogueError || !stringsFile || stringsFile.prompts.length === 0))
  ) {
    return {
      stringConstantReplacements,
      programTablesPatches,
      assetReplacements,
      results,
      appliedHashUpdates,
      appliedPromptTexts,
      appliedPromptCids,
      identityOverrideApplied,
      proxyPromptRules,
      resentPromptRules: [],
      removedSections,
      catalogCount: stringsFile?.prompts.length ?? 0,
      expectedOverrideCount: 0,
      catalogueError,
      baselinesLoadError,
      baselinesVersion,
    };
  }

  const promptById = new Map<string, StringsPrompt>();
  if (stringsFile) {
    for (const p of stringsFile.prompts) {
      if (!promptById.has(p.id)) {
        promptById.set(p.id, p);
      }
    }
  }

  if (!layeredOutcome.ok) {
    const err = layeredOutcome.err;
    const msg = err instanceof Error ? err.message : String(err);
    return {
      stringConstantReplacements,
      programTablesPatches,
      assetReplacements,
      results,
      appliedHashUpdates,
      appliedPromptTexts,
      appliedPromptCids,
      identityOverrideApplied,
      proxyPromptRules,
      resentPromptRules: [],
      removedSections,
      catalogCount: promptById.size,
      expectedOverrideCount: 0,
      catalogueError: msg,
      baselinesLoadError,
      baselinesVersion,
    };
  }
  const layeredFiles: Map<string, LayeredFileEntry> = layeredOutcome.files;

  const preloadedRawMdByFilename = new Map<string, string | null>();
  const shadowOwners = new Map<string, string>();
  let shadowSet: Set<string>;
  if (stringsFileOverride) {
    shadowSet = new Set<string>();
  } else if (preloadedFilesTask) {
    const { promptEntries, reminderCount, contents } = await preloadedFilesTask;
    shadowSet = new Set<string>();
    for (let i = 0; i < promptEntries.length; i++) {
      const raw = contents[i];
      preloadedRawMdByFilename.set(promptEntries[i][0], raw);
      if (raw !== null) {
        for (const id of extractShadowsFromMarkdown(raw)) {
          shadowSet.add(id);
          shadowOwners.set(id, promptEntries[i][0].slice(0, -3));
        }
      }
    }
    for (let i = 0; i < reminderCount; i++) {
      const raw = contents[promptEntries.length + i];
      if (raw !== null) {
        for (const id of extractShadowsFromMarkdown(raw)) shadowSet.add(id);
      }
    }
    for (const injection of REMINDER_REGISTRY) {
      if (
        Array.isArray(injection.shadows) &&
        preloadedReminderFiles?.has(`${injection.id}.md`)
      ) {
        for (const id of injection.shadows) {
          if (typeof id === 'string' && id) shadowSet.add(id);
        }
      }
    }
  } else {
    shadowSet = await shadowSetPromise!;
  }

  const allMdFiles = [...layeredFiles.keys()].sort();
  const mdFiles = allMdFiles.filter(f => !f.startsWith('inline-'));
  const inlineMdFiles = allMdFiles.filter(f => f.startsWith('inline-'));

  let fallbackCatalogLoaded = false;
  const loadFallbackCatalogOnce = async (): Promise<void> => {
    if (fallbackCatalogLoaded || !usingLocalBaselines) return;
    fallbackCatalogLoaded = true;
    const fallback = await loadStringsFileForAot(ccVersion, false);
    if (!fallback.stringsFile) return;
    for (const p of fallback.stringsFile.prompts) {
      if (!promptById.has(p.id)) {
        promptById.set(p.id, p);
      }
    }
  };

  const missingBaselinePromptIds: string[] = [];
  const shadowedFileIds: string[] = [];
  const candidateMdEntries: Array<{
    filename: string;
    fullPath: string;
    promptId: string;
    catalogPrompt: StringsPrompt;
    isPlainText: boolean;
  }> = [];

  for (const filename of mdFiles) {
    const promptId = filename.slice(0, -3);
    if (patchFilter && !patchFilter.includes(promptId)) continue;
    if (shadowSet.has(promptId)) {
      shadowedFileIds.push(promptId);
      continue;
    }
    let catalogPrompt = promptById.get(promptId);
    if (!catalogPrompt && usingLocalBaselines) {
      await loadFallbackCatalogOnce();
      catalogPrompt = promptById.get(promptId);
    }
    if (!catalogPrompt) {
      missingBaselinePromptIds.push(promptId);
      continue;
    }
    if (
      catalogPrompt.platforms &&
      catalogPrompt.platforms.length > 0 &&
      !catalogPrompt.platforms.includes(effectivePlatform)
    ) {
      settledIds.add(promptId);
      continue;
    }
    const entry = layeredFiles.get(filename);
    if (!entry) continue;
    candidateMdEntries.push({
      filename,
      fullPath: entry.fullPath,
      isPlainText: plainTextDirs.has(entry.sourceDir),
      promptId,
      catalogPrompt,
    });
  }

  const catalogCount = promptById.size;
  const expectedOverrideCount =
    candidateMdEntries.length +
    missingBaselinePromptIds.length +
    inlineMdFiles.filter(f => {
      const id = f.slice(0, -3);
      return !patchFilter || patchFilter.includes(id);
    }).length;

  for (const missingId of missingBaselinePromptIds) {
    results.push({
      id: missingId,
      name: missingId,
      group: PatchGroup.SYSTEM_PROMPTS,
      applied: false,
      skipped: true,
      details: usingLocalBaselines
        ? 'baseline missing for override — not in baselines.json or prompt catalogue'
        : 'no prompt with this name in this Claude Code version',
    });
  }

  const baselineCache = new Map<string, CachedPromptBaseline>();
  const getBaselineInfo = (p: StringsPrompt): CachedPromptBaseline => {
    let cached = baselineCache.get(p.id);
    if (cached) return cached;
    const baseline = reconstructContentFromPieces(
      p.pieces,
      p.identifiers,
      p.identifierMap
    );
    const baselineTrimmed = normalizeLineEndings(baseline).trim();
    const prSplit =
      p.identifiers.length > 0
        ? splitTemplateByInterpolations(baselineTrimmed)
        : null;
    cached = { baseline, baselineTrimmed, prSplit };
    baselineCache.set(p.id, cached);
    return cached;
  };

  let cachedClaimSets: Map<number, Set<string>> | null = null;
  const getClaimSets = (): Map<number, Set<string>> => {
    if (!cachedClaimSets) {
      const claimPrompts = [...promptById.values()];
      cachedClaimSets = buildCatalogClaimSets(
        claimPrompts,
        unmodifiedClaims,
        scIndex,
        effectivePlatform,
        getBaselineInfo
      );
    }
    return cachedClaimSets;
  };
  const claimedByApplied = new Set<number>();
  const unshadowedClaimCount = (
    cid: number,
    ownShadows: Set<string>
  ): number => {
    const claimants = getClaimSets().get(cid);
    if (!claimants || claimants.size === 0) return 0;
    let count = 0;
    for (const ownerId of claimants) {
      if (!ownShadows.has(ownerId)) count++;
    }
    return count;
  };

  const loadedRawMd = sameAsSystemPromptsDir
    ? candidateMdEntries.map(
        e => preloadedRawMdByFilename.get(e.filename) ?? null
      )
    : await readFilesBounded(candidateMdEntries.map(e => e.fullPath));

  const deferredMultiClaimCommits: PlannedPromptCommit[] = [];

  const commitPromptPlan = (commit: PlannedPromptCommit) => {
    if (
      [...commit.planned].every(
        ([cid, val]) => view.decodeStringConstant(cid) === val
      )
    ) {
      reportNoEffect(commit.promptId, commit.name, SAME_AS_ORIGINAL);
      return;
    }
    for (const [cid, val] of commit.planned.entries()) {
      stringConstantReplacements.set(cid, val);
      claimedByApplied.add(cid);
    }
    appliedHashUpdates[commit.promptId] = computeMD5Hash(commit.mdContent);
    appliedPromptCids.set(commit.promptId, new Set(commit.planned.keys()));
    appliedPromptTexts.set(
      commit.promptId,
      sentTexts.get(commit.promptId) ?? ''
    );
    if (IDENTITY_PROMPT_IDS.has(commit.promptId)) {
      identityOverrideApplied = true;
    }
    const diff = commit.baselineLength - commit.overrideLength;
    const suffix = commit.isMultiChunk
      ? ` (${commit.planned.size} chunks)`
      : '';
    results.push({
      id: commit.promptId,
      name: commit.name,
      group: PatchGroup.SYSTEM_PROMPTS,
      applied: true,
      details: formatCharDiff(diff, suffix),
    });
  };

  let cachedUnmodifiedOwnersByText: Map<string, Set<string>> | null = null;
  const getUnmodifiedOwnersByText = (): Map<string, Set<string>> => {
    if (cachedUnmodifiedOwnersByText) return cachedUnmodifiedOwnersByText;
    const map = new Map<string, Set<string>>();
    const addOwner = (key: string, ownerId: string) => {
      if (key.length < MIN_TEMPLATE_CHUNK_LENGTH) return;
      let set = map.get(key);
      if (!set) {
        set = new Set<string>();
        map.set(key, set);
      }
      set.add(ownerId);
    };
    for (const claim of unmodifiedClaims) {
      for (const owner of claim.owners) {
        if (
          owner.platforms &&
          owner.platforms.length > 0 &&
          !owner.platforms.includes(effectivePlatform)
        ) {
          continue;
        }
        addOwner(claim.text, owner.id);
        const trimmed = claim.text.trim();
        if (trimmed !== claim.text) addOwner(trimmed, owner.id);
      }
    }
    cachedUnmodifiedOwnersByText = map;
    return map;
  };

  const hasSharedFullPromptCollision = (
    promptId: string,
    prChunks: readonly string[]
  ): boolean => {
    const sigChunks = prChunks.filter(
      c => c.trim().length >= MIN_TEMPLATE_CHUNK_LENGTH
    );
    if (sigChunks.length === 0) return true;
    const claimSets = getClaimSets();
    const lookup = view.getStringConstantLookup();
    const unmodByText = getUnmodifiedOwnersByText();
    let intersection: Set<string> | null = null;
    for (let i = 0; i < sigChunks.length; i++) {
      const raw = sigChunks[i];
      const unesc = unescapeJsTemplatePiece(raw);
      const ownersForChunk = new Set<string>();
      const addFromCid = (cid: number | null) => {
        if (cid === null) return;
        const claimants = claimSets.get(cid);
        if (!claimants) return;
        for (const ownerId of claimants) {
          if (ownerId !== promptId) ownersForChunk.add(ownerId);
        }
      };
      const addFromLookupKey = (key: string) => {
        const entry = lookup.get(key);
        if (entry === undefined) return;
        if (typeof entry === 'number') {
          if (!view.isStringConstantAtomOrIdentifier(entry)) {
            addFromCid(entry);
          }
        } else {
          for (let j = 0; j < entry.length; j++) {
            if (!view.isStringConstantAtomOrIdentifier(entry[j])) {
              addFromCid(entry[j]);
            }
          }
        }
      };
      addFromLookupKey(raw);
      if (unesc !== raw) addFromLookupKey(unesc);
      addFromLookupKey(raw.trim());
      if (unesc !== raw) addFromLookupKey(unesc.trim());
      addFromCid(scIndex.resolveUniqueTrimmed(raw));
      if (unesc !== raw) addFromCid(scIndex.resolveUniqueTrimmed(unesc));
      const addFromMap = (key: string) => {
        const set = unmodByText.get(key);
        if (!set) return;
        for (const ownerId of set) {
          if (ownerId !== promptId) ownersForChunk.add(ownerId);
        }
      };
      addFromMap(raw);
      addFromMap(raw.trim());
      if (unesc !== raw) {
        addFromMap(unesc);
        addFromMap(unesc.trim());
      }
      if (ownersForChunk.size === 0) {
        for (const [otherId, otherPrompt] of promptById.entries()) {
          if (otherId === promptId) continue;
          if (
            otherPrompt.platforms &&
            otherPrompt.platforms.length > 0 &&
            !otherPrompt.platforms.includes(effectivePlatform)
          ) {
            continue;
          }
          const otherInfo = getBaselineInfo(otherPrompt);
          const otherPieces = otherInfo.prSplit
            ? otherInfo.prSplit.chunks
            : [otherInfo.baselineTrimmed];
          for (let j = 0; j < otherPieces.length; j++) {
            const op = otherPieces[j];
            if (
              op === raw ||
              op.trim() === raw.trim() ||
              unescapeJsTemplatePiece(op).trim() === unesc.trim()
            ) {
              ownersForChunk.add(otherId);
              break;
            }
          }
        }
      }
      if (ownersForChunk.size === 0) return false;
      if (intersection === null) {
        intersection = ownersForChunk;
      } else {
        for (const ownerId of intersection) {
          if (!ownersForChunk.has(ownerId)) {
            intersection.delete(ownerId);
          }
        }
        if (intersection.size === 0) return false;
      }
    }
    return intersection !== null && intersection.size > 0;
  };

  const tryQueueProxyPromptRule = (params: {
    promptId: string;
    name: string;
    mdContent: string;
    prChunks: readonly string[];
    prSlots: readonly string[];
    ovChunks: readonly string[];
    ovSlots: readonly string[];
    baselineTrimmed: string;
    overrideTrimmed: string;
  }): { applied: boolean; drifted: boolean } => {
    if (!PROXYABLE_PROMPT_ID.test(params.promptId)) {
      return { applied: false, drifted: false };
    }
    const known = view.getStringConstantLookup();
    const pr = coalesceTemplateForWire(params.prChunks, params.prSlots, c =>
      known.has(c) ? c : unescapeJsTemplatePiece(c)
    );
    if (
      pr.chunks.length === 0 ||
      pr.chunks[0].trim().length === 0 ||
      pr.chunks[pr.chunks.length - 1].trim().length === 0
    ) {
      return { applied: false, drifted: false };
    }
    const anchorIndex = longestIndex(pr.chunks);
    if (pr.chunks[anchorIndex].trim().length < MIN_PROXY_PROMPT_ANCHOR_LENGTH) {
      return { applied: false, drifted: false };
    }
    const ov =
      params.overrideTrimmed.length === 0
        ? { chunks: [''], slots: [] }
        : coalesceTemplateForWire(
            params.ovChunks,
            params.ovSlots,
            decodeTemplateSource
          );
    const outSlotIndices: number[] = [];
    let searchSlotFrom = 0;
    for (let i = 0; i < ov.slots.length; i++) {
      const slot = ov.slots[i];
      let matchedIdx = pr.slots.indexOf(slot, searchSlotFrom);
      if (matchedIdx === -1) {
        matchedIdx = pr.slots.indexOf(slot);
      }
      if (matchedIdx === -1) {
        return { applied: false, drifted: false };
      }
      outSlotIndices.push(matchedIdx);
      searchSlotFrom = matchedIdx + 1;
    }
    for (let i = 0; i < params.prChunks.length; i++) {
      const chunk = params.prChunks[i];
      if (chunk.trim().length < 8) continue;
      if (!existsChunkInAotPool(view, scIndex, chunk)) {
        return { applied: false, drifted: true };
      }
    }
    if (hasSharedFullPromptCollision(params.promptId, params.prChunks)) {
      return { applied: false, drifted: false };
    }
    const rule: AotProxyPromptRule = {
      id: params.promptId,
      chunks: pr.chunks,
      anchorIndex,
      outChunks: ov.chunks,
      outSlotIndices,
      trimBulletOnEmpty: params.overrideTrimmed.length === 0,
    };
    const reliable = toReliableProxyRule(rule);
    if (reliable === null) return { applied: false, drifted: false };
    proxyPromptRules.push(reliable);
    appliedHashUpdates[params.promptId] = computeMD5Hash(params.mdContent);
    appliedPromptTexts.set(
      params.promptId,
      sentTexts.get(params.promptId) ?? ''
    );
    if (IDENTITY_PROMPT_IDS.has(params.promptId)) {
      identityOverrideApplied = true;
    }
    const diff = params.baselineTrimmed.length - params.overrideTrimmed.length;
    results.push({
      id: params.promptId,
      name: params.name,
      group: PatchGroup.SYSTEM_PROMPTS,
      applied: true,
      details: formatCharDiff(diff, ' (via proxy)'),
    });
    return { applied: true, drifted: false };
  };

  const isOriginalText = (prompt: StringsPrompt, content: string): boolean => {
    const { baseline, baselineTrimmed } = getBaselineInfo(prompt);
    const text = normalizeLineEndings(content).trim();
    const plain = normalizeLineEndings(
      unescapeJsTemplatePiece(baseline)
    ).trim();
    return (
      text === baselineTrimmed ||
      text === plain ||
      decodeTemplateSource(toTemplateSource(text, baseline)) === plain
    );
  };

  const reportNoEffect = (
    id: string,
    name: string,
    details: string,
    group: PatchGroup = PatchGroup.SYSTEM_PROMPTS,
    isRealEdit = usingLocalBaselines
  ): void => {
    settledIds.add(id);
    if (!isRealEdit) return;
    results.push({
      id,
      name,
      group,
      applied: false,
      skipped: true,
      details,
    });
  };

  for (let entryIdx = 0; entryIdx < candidateMdEntries.length; entryIdx++) {
    const rawMd = loadedRawMd[entryIdx];
    const { promptId, catalogPrompt, isPlainText } =
      candidateMdEntries[entryIdx];
    if (rawMd === null) {
      results.push({
        id: promptId,
        name: catalogPrompt.name,
        group: PatchGroup.SYSTEM_PROMPTS,
        applied: false,
        skipped: true,
        details: 'override file could not be read',
      });
      continue;
    }

    const md = parseAotPromptNameAndContent(rawMd);
    const baselineInfo = getBaselineInfo(catalogPrompt);
    const { baseline, baselineTrimmed } = baselineInfo;

    const overrideTrimmed = normalizeLineEndings(md.content).trim();
    const overrideSource = toTemplateSource(
      overrideTrimmed,
      isPlainText ? undefined : baseline
    );
    const ovSplit = splitTemplateByInterpolations(overrideSource);
    if (!ovSplit) {
      results.push({
        id: promptId,
        name: md.name || catalogPrompt.name,
        group: PatchGroup.SYSTEM_PROMPTS,
        applied: false,
        skipped: true,
        details: 'its slots could not be read',
      });
      continue;
    }
    const sentText = renderTemplate(
      ovSplit,
      decodeTemplateSource,
      slot => `\${${slot}}`
    );
    sentTexts.set(promptId, sentText);
    const baselineUnescaped = unescapeJsTemplatePiece(baseline);
    const baselineUnescapedTrimmed =
      baselineUnescaped === baseline
        ? baselineTrimmed
        : normalizeLineEndings(baselineUnescaped).trim();
    if (isOriginalText(catalogPrompt, md.content)) {
      reportNoEffect(promptId, md.name || catalogPrompt.name, SAME_AS_ORIGINAL);
      continue;
    }

    if (catalogPrompt.asset) {
      const modName = findAssetModule(
        graph,
        moduleByName,
        catalogPrompt.asset,
        baselineTrimmed,
        baselineUnescapedTrimmed,
        getAssetContentIndex
      );
      const mod = modName ? moduleByName.get(modName) : undefined;
      if (mod && hasZstdSupport()) {
        const isZst = mod.name.endsWith('.zst');
        const currentText = normalizeLineEndings(
          (isZst ? decompressZstd(mod.contents) : mod.contents).toString('utf8')
        ).trim();
        if (currentText === sentText) {
          reportNoEffect(
            promptId,
            md.name || catalogPrompt.name,
            SAME_AS_ORIGINAL
          );
          continue;
        }
        const newBuf = Buffer.from(sentText, 'utf8');
        assetReplacements.set(mod.name, isZst ? compressZstd(newBuf) : newBuf);
        appliedHashUpdates[promptId] = computeMD5Hash(md.content);
        appliedPromptTexts.set(promptId, sentText);
        const diff = baselineUnescapedTrimmed.length - overrideTrimmed.length;
        results.push({
          id: promptId,
          name: md.name || catalogPrompt.name,
          group: PatchGroup.SYSTEM_PROMPTS,
          applied: true,
          details: formatCharDiff(diff, ' (asset)'),
        });
        continue;
      }
      if (
        resolveUniqueCid(baselineTrimmed, scIndex) === null &&
        resolveUniqueCid(baselineUnescapedTrimmed, scIndex) === null &&
        resolveUniqueCid(baseline, scIndex) === null
      ) {
        results.push({
          id: promptId,
          name: md.name || catalogPrompt.name,
          group: PatchGroup.SYSTEM_PROMPTS,
          applied: false,
          skipped: true,
          details: !mod
            ? `embedded asset ${catalogPrompt.asset} not found in AOT graph`
            : 'zstd support unavailable in this Node.js version',
        });
        continue;
      }
    }

    if (catalogPrompt.identifiers.length === 0) {
      const cid = resolveZeroSlotPromptCid(catalogPrompt, scIndex);
      if (cid === null) {
        const atomBlocked = isBlockedByAtomOnly(view, catalogPrompt);
        results.push({
          id: promptId,
          name: md.name || catalogPrompt.name,
          group: PatchGroup.SYSTEM_PROMPTS,
          applied: false,
          skipped: true,
          details: atomBlocked
            ? 'AOT string-pool entry is an interned atom/identifier — skipped for safety'
            : 'not found uniquely in AOT string pool (drifted or folded)',
        });
        continue;
      }
      const originalInBinary = view.decodeStringConstant(cid) ?? '';
      const finalValue = preserveSurroundingWhitespace(
        originalInBinary,
        sentText
      );
      const claimants = getClaimSets().get(cid);
      if (claimants && claimants.size > 1) {
        deferredMultiClaimCommits.push({
          promptId,
          name: md.name || catalogPrompt.name,
          mdContent: md.content,
          baselineLength: baselineTrimmed.length,
          overrideLength: overrideTrimmed.length,
          planned: new Map([[cid, finalValue]]),
          isMultiChunk: false,
        });
        continue;
      }
      if (claimedByApplied.has(cid)) {
        results.push({
          id: promptId,
          name: md.name || catalogPrompt.name,
          group: PatchGroup.SYSTEM_PROMPTS,
          applied: false,
          skipped: true,
          details: 'shared AOT string-pool entry — skipped for safety',
        });
        continue;
      }
      commitPromptPlan({
        promptId,
        name: md.name || catalogPrompt.name,
        mdContent: md.content,
        baselineLength: baselineTrimmed.length,
        overrideLength: overrideTrimmed.length,
        planned: new Map([[cid, finalValue]]),
        isMultiChunk: false,
      });
      continue;
    }

    const prSplit = baselineInfo.prSplit;
    if (!prSplit) {
      results.push({
        id: promptId,
        name: md.name || catalogPrompt.name,
        group: PatchGroup.SYSTEM_PROMPTS,
        applied: false,
        skipped: true,
        details: 'unbalanced template interpolation in the original text',
      });
      continue;
    }
    const known = view.getStringConstantLookup();
    const placeholder = (slot: string): string =>
      decodePureStringLiteralSlot(slot) ?? `\0${slot}\0`;
    if (
      renderTemplate(
        prSplit,
        c => (known.has(c) ? c : unescapeJsTemplatePiece(c)),
        placeholder
      ).trim() ===
      renderTemplate(ovSplit, decodeTemplateSource, placeholder).trim()
    ) {
      reportNoEffect(promptId, md.name || catalogPrompt.name, SAME_AS_ORIGINAL);
      continue;
    }

    const planned = new Map<number, string>();
    const foldedHostCids = new Set<number>();
    let abortReason: string | null = null;
    let needsMultiClaimCheck = false;

    const exactSlotCount = prSplit.slots.length === ovSplit.slots.length;

    const alignWithDroppableLiteralSlots = (): {
      droppedSlotIndices: Set<number>;
      droppedLiteralCids: Map<number, number>;
    } | null => {
      if (exactSlotCount) return null;
      const droppedSlotIndices = new Set<number>();
      const droppedLiteralCids = new Map<number, number>();
      let oi = 0;
      for (let pi = 0; pi < prSplit.slots.length; pi++) {
        const prSlot = prSplit.slots[pi];
        if (oi < ovSplit.slots.length && prSlot === ovSplit.slots[oi]) {
          oi++;
          continue;
        }
        if (isEmptyStringSlot(prSlot)) {
          droppedSlotIndices.add(pi);
          continue;
        }
        const lit = decodePureStringLiteralSlot(prSlot);
        if (lit !== null && lit.length >= MIN_TEMPLATE_CHUNK_LENGTH) {
          const litCid = resolveUniqueCid(lit, scIndex);
          if (litCid !== null) {
            droppedSlotIndices.add(pi);
            droppedLiteralCids.set(pi, litCid);
            continue;
          }
        }
        return null;
      }
      if (oi !== ovSplit.slots.length) return null;
      return { droppedSlotIndices, droppedLiteralCids };
    };

    const droppableAlignment = alignWithDroppableLiteralSlots();

    if (!exactSlotCount && !droppableAlignment) {
      const proxyRes = tryQueueProxyPromptRule({
        promptId,
        name: md.name || catalogPrompt.name,
        mdContent: md.content,
        prChunks: prSplit.chunks,
        prSlots: prSplit.slots,
        ovChunks: ovSplit.chunks,
        ovSlots: ovSplit.slots,
        baselineTrimmed,
        overrideTrimmed,
      });
      if (proxyRes.applied) continue;
      results.push({
        id: promptId,
        name: md.name || catalogPrompt.name,
        group: PatchGroup.SYSTEM_PROMPTS,
        applied: false,
        skipped: true,
        details: proxyRes.drifted
          ? 'baseline template chunk drifted from AOT string pool'
          : `AOT template slots differ (${prSplit.slots.length} -> ${ovSplit.slots.length}) — all-or-nothing skip`,
      });
      continue;
    }

    const planFoldedReplacement = (
      label: string,
      prText: string,
      newText: string
    ): string | null => {
      const host = resolveUniqueConstantFoldedHost(view, prText);
      if (!host) {
        if (isConstantFoldedIntoLargerString(view, prText)) {
          return `${label} constant-folded into a larger AOT string constant — skipped for safety`;
        }
        return `${label} not uniquely present in AOT string pool`;
      }
      if (
        claimedByApplied.has(host.cid) ||
        (planned.has(host.cid) && !foldedHostCids.has(host.cid))
      ) {
        return `${label} constant-folded into a larger AOT string constant — skipped for safety`;
      }
      const claimants = getClaimSets().get(host.cid);
      if (claimants) {
        for (const ownerId of claimants) {
          if (ownerId !== promptId) {
            return `${label} constant-folded into a larger AOT string constant — skipped for safety`;
          }
        }
      }
      const unmodByText = getUnmodifiedOwnersByText();
      for (const claimKey of [
        prText,
        prText.trim(),
        host.needle,
        host.needle.trim(),
      ]) {
        const owners = unmodByText.get(claimKey);
        if (owners) {
          for (const ownerId of owners) {
            if (ownerId !== promptId) {
              return `${label} constant-folded into a larger AOT string constant — skipped for safety`;
            }
          }
        }
      }
      for (const claim of unmodifiedClaims) {
        if (
          claim.text.length >= MIN_TEMPLATE_CHUNK_LENGTH &&
          (claim.text.includes(host.needle) || host.needle.includes(claim.text))
        ) {
          for (const owner of claim.owners) {
            if (
              owner.id !== promptId &&
              (!owner.platforms ||
                owner.platforms.length === 0 ||
                owner.platforms.includes(effectivePlatform))
            ) {
              return `${label} constant-folded into a larger AOT string constant — skipped for safety`;
            }
          }
        }
      }
      for (const [otherId, otherPrompt] of promptById.entries()) {
        if (otherId === promptId) continue;
        if (
          otherPrompt.platforms &&
          otherPrompt.platforms.length > 0 &&
          !otherPrompt.platforms.includes(effectivePlatform)
        ) {
          continue;
        }
        const otherInfo = getBaselineInfo(otherPrompt);
        if (
          otherInfo.baselineTrimmed.includes(host.needle) ||
          unescapeJsTemplatePiece(otherInfo.baselineTrimmed).includes(
            host.needle
          )
        ) {
          return `${label} constant-folded into a larger AOT string constant — skipped for safety`;
        }
      }
      const currentText = planned.get(host.cid) ?? host.originalText;
      const idx = currentText.indexOf(host.needle);
      if (idx === -1 || currentText.indexOf(host.needle, idx + 1) !== -1) {
        return `${label} constant-folded into a larger AOT string constant — skipped for safety`;
      }
      planned.set(
        host.cid,
        currentText.slice(0, idx) +
          newText +
          currentText.slice(idx + host.needle.length)
      );
      foldedHostCids.add(host.cid);
      return null;
    };

    const planTemplateChunk = (
      chunkIdx: number,
      prChunk: string,
      ovReplacement: string
    ): string | null => {
      if (prChunk.length < MIN_TEMPLATE_CHUNK_LENGTH) {
        return `changed template chunk #${chunkIdx} is too short (${prChunk.length} chars) to map uniquely in AOT string pool`;
      }
      const isFirst = chunkIdx === 0;
      const isLast = chunkIdx === prSplit.chunks.length - 1;
      const resolved = resolveTemplateChunkCid({
        prChunk,
        rawPiece: catalogPrompt.pieces[chunkIdx],
        isFirst,
        isLast,
        scIndex,
      });
      if (!resolved) {
        return planFoldedReplacement(
          `template chunk #${chunkIdx}`,
          prChunk,
          decodeTemplateSource(ovReplacement)
        );
      }
      const { cid, matchedViaTrim, matchedSource } = resolved;
      const claimants = getClaimSets().get(cid);
      if (claimants && claimants.size > 1) needsMultiClaimCheck = true;
      if (claimedByApplied.has(cid) || planned.has(cid)) {
        return `template chunk #${chunkIdx} shares AOT string-pool entry — skipped for safety`;
      }
      let replacement = decodeTemplateSource(ovReplacement);
      if (replacement.length > 0 && matchedViaTrim) {
        const originalInBinary = view.decodeStringConstant(cid) ?? '';
        replacement = restoreTrimmedOuterWhitespace(
          originalInBinary,
          matchedSource,
          replacement,
          isFirst,
          isLast
        );
      }
      planned.set(cid, replacement);
      return null;
    };

    if (droppableAlignment) {
      for (const [sIdx, litCid] of droppableAlignment.droppedLiteralCids) {
        const claimants = getClaimSets().get(litCid);
        if (claimants && claimants.size > 1) needsMultiClaimCheck = true;
        if (claimedByApplied.has(litCid) || planned.has(litCid)) {
          abortReason = `dropped slot #${sIdx} literal shares AOT string-pool entry — skipped for safety`;
          break;
        }
        planned.set(litCid, '');
      }

      const groupedPrChunks: Array<Array<{ idx: number; text: string }>> = [];
      let curGroup: Array<{ idx: number; text: string }> = [
        { idx: 0, text: prSplit.chunks[0] },
      ];
      for (let sIdx = 0; sIdx < prSplit.slots.length; sIdx++) {
        if (droppableAlignment.droppedSlotIndices.has(sIdx)) {
          curGroup.push({ idx: sIdx + 1, text: prSplit.chunks[sIdx + 1] });
        } else {
          groupedPrChunks.push(curGroup);
          curGroup = [{ idx: sIdx + 1, text: prSplit.chunks[sIdx + 1] }];
        }
      }
      groupedPrChunks.push(curGroup);

      const groupedOvChunks = ovSplit.chunks;

      if (abortReason === null) {
        for (let g = 0; g < groupedPrChunks.length; g++) {
          const group = groupedPrChunks[g];
          const prJoined = group.map(item => item.text).join('');
          const ovText = groupedOvChunks[g];
          if (prJoined === ovText) continue;
          const targetIdx = group.findIndex(item => item.text.length > 0);
          if (targetIdx < 0) {
            abortReason = `changed template chunk #${group[0].idx} is too short (0 chars) to map uniquely in AOT string pool`;
            break;
          }
          for (let k = 0; k < group.length; k++) {
            const item = group[k];
            if (k !== targetIdx && item.text.length === 0) continue;
            const err = planTemplateChunk(
              item.idx,
              item.text,
              k === targetIdx ? ovText : ''
            );
            if (err !== null) {
              abortReason = err;
              break;
            }
          }
          if (abortReason !== null) break;
        }
      }
    } else {
      for (let sIdx = 0; sIdx < prSplit.slots.length; sIdx++) {
        const prSlot = prSplit.slots[sIdx];
        const ovSlot = ovSplit.slots[sIdx];
        if (prSlot === ovSlot) continue;
        const prLits = extractSlotStringLiterals(prSlot);
        const ovLits = extractSlotStringLiterals(ovSlot);
        if (
          !prLits ||
          !ovLits ||
          prLits.skeleton !== ovLits.skeleton ||
          prLits.literals.length !== ovLits.literals.length
        ) {
          abortReason = `AOT template slot #${sIdx} expression changed — all-or-nothing skip`;
          break;
        }
        for (let li = 0; li < prLits.literals.length; li++) {
          const prLit = prLits.literals[li];
          const ovLit = ovLits.literals[li];
          if (prLit === ovLit) continue;
          if (prLit.length < MIN_TEMPLATE_CHUNK_LENGTH) {
            abortReason = `changed slot #${sIdx} literal is too short (${prLit.length} chars) to map uniquely in AOT string pool`;
            break;
          }
          const cid = resolveUniqueCid(prLit, scIndex);
          if (cid === null) {
            const foldedErr = planFoldedReplacement(
              `slot #${sIdx} literal`,
              prLit,
              ovLit
            );
            if (foldedErr !== null) {
              abortReason = foldedErr;
              break;
            }
            continue;
          }
          const claimants = getClaimSets().get(cid);
          if (claimants && claimants.size > 1) needsMultiClaimCheck = true;
          if (claimedByApplied.has(cid) || planned.has(cid)) {
            abortReason = `slot #${sIdx} literal shares AOT string-pool entry — skipped for safety`;
            break;
          }
          planned.set(cid, ovLit);
        }
        if (abortReason !== null) break;
      }

      if (abortReason === null) {
        for (let i = 0; i < prSplit.chunks.length; i++) {
          const prChunk = prSplit.chunks[i];
          const ovChunk = ovSplit.chunks[i];
          if (prChunk === ovChunk) continue;
          const err = planTemplateChunk(i, prChunk, ovChunk);
          if (err !== null) {
            abortReason = err;
            break;
          }
        }
      }
    }

    if (abortReason !== null || planned.size === 0) {
      if (abortReason !== null && isStructuralAotSkip(abortReason)) {
        const proxyRes = tryQueueProxyPromptRule({
          promptId,
          name: md.name || catalogPrompt.name,
          mdContent: md.content,
          prChunks: prSplit.chunks,
          prSlots: prSplit.slots,
          ovChunks: ovSplit.chunks,
          ovSlots: ovSplit.slots,
          baselineTrimmed,
          overrideTrimmed,
        });
        if (proxyRes.applied) continue;
        if (proxyRes.drifted) {
          abortReason = 'baseline template chunk drifted from AOT string pool';
        }
      }
      results.push({
        id: promptId,
        name: md.name || catalogPrompt.name,
        group: PatchGroup.SYSTEM_PROMPTS,
        applied: false,
        skipped: true,
        details: abortReason ?? 'no mutable chunks changed',
      });
      continue;
    }

    const commit: PlannedPromptCommit = {
      promptId,
      name: md.name || catalogPrompt.name,
      mdContent: md.content,
      baselineLength: baselineTrimmed.length,
      overrideLength: overrideTrimmed.length,
      planned,
      isMultiChunk: true,
      proxyFallback: {
        prChunks: prSplit.chunks,
        prSlots: prSplit.slots,
        ovChunks: ovSplit.chunks,
        ovSlots: ovSplit.slots,
        overrideTrimmed,
        baselineTrimmed,
      },
    };

    if (needsMultiClaimCheck) {
      deferredMultiClaimCommits.push(commit);
    } else {
      commitPromptPlan(commit);
    }
  }

  if (deferredMultiClaimCommits.length > 0) {
    const eligible = new Map(
      deferredMultiClaimCommits.map(c => [c.promptId, c])
    );
    let pruned = true;
    while (pruned) {
      pruned = false;
      for (const [id, commit] of eligible.entries()) {
        let safe = true;
        for (const [cid, val] of commit.planned.entries()) {
          if (
            claimedByApplied.has(cid) &&
            stringConstantReplacements.get(cid) !== val
          ) {
            safe = false;
            break;
          }
          const claimants = getClaimSets().get(cid);
          if (!claimants || claimants.size <= 1) continue;
          for (const otherId of claimants) {
            const otherCommit = eligible.get(otherId);
            if (!otherCommit || otherCommit.planned.get(cid) !== val) {
              safe = false;
              break;
            }
          }
          if (!safe) break;
        }
        if (!safe) {
          eligible.delete(id);
          pruned = true;
        }
      }
    }
    for (const commit of deferredMultiClaimCommits) {
      if (eligible.has(commit.promptId)) {
        commitPromptPlan(commit);
      } else {
        if (commit.proxyFallback) {
          const proxyRes = tryQueueProxyPromptRule({
            promptId: commit.promptId,
            name: commit.name,
            mdContent: commit.mdContent,
            ...commit.proxyFallback,
          });
          if (proxyRes.applied) continue;
        }
        results.push({
          id: commit.promptId,
          name: commit.name,
          group: PatchGroup.SYSTEM_PROMPTS,
          applied: false,
          skipped: true,
          details: 'shared AOT string-pool entry — skipped for safety',
        });
      }
    }
  }

  const pt = view.sectionBytes(AOT_IMAGE_SECTION.ProgramTables);
  const inlineCandidates: Array<{
    filename: string;
    promptId: string;
    fullPath: string;
  }> = [];
  for (const filename of inlineMdFiles) {
    const promptId = filename.slice(0, -3);
    if (patchFilter && !patchFilter.includes(promptId)) continue;
    const entry = layeredFiles.get(filename);
    if (!entry) continue;
    inlineCandidates.push({ filename, promptId, fullPath: entry.fullPath });
  }

  const loadedInlineRaw = sameAsSystemPromptsDir
    ? inlineCandidates.map(
        c => preloadedRawMdByFilename.get(c.filename) ?? null
      )
    : await readFilesBounded(inlineCandidates.map(c => c.fullPath));

  interface ParsedInlineEntry {
    promptId: string;
    frontmatter: NonNullable<
      ReturnType<typeof parseInlineBlobFrontmatter>
    >['frontmatter'];
    body: string;
    ownShadows: Set<string>;
    interpolated: boolean;
    anchorLiterals: string[];
  }

  const parsedInlines: ParsedInlineEntry[] = [];
  const primaryAnchorSet = new Set<string>();
  for (let i = 0; i < inlineCandidates.length; i++) {
    const rawMd = loadedInlineRaw[i];
    if (rawMd === null) continue;
    const { filename, promptId } = inlineCandidates[i];
    const parsed = parseInlineBlobFrontmatter(filename, rawMd);
    if (!parsed) continue;
    const { frontmatter, body } = parsed;
    const ownShadows = new Set<string>(
      Array.isArray(frontmatter.shadows)
        ? frontmatter.shadows.filter(
            (id): id is string => typeof id === 'string' && id.length > 0
          )
        : []
    );
    const interpolated =
      Boolean(frontmatter.inlineBlobRawPassthrough) ||
      /(?:^|[^\\])(?:\\\\)*\$\{/.test(body);
    const anchorLiterals = interpolated
      ? []
      : extractInlineAnchorLiterals(frontmatter.inlineBlobAnchor);
    if (anchorLiterals.length > 0) {
      primaryAnchorSet.add(anchorLiterals[0]);
    }
    parsedInlines.push({
      promptId,
      frontmatter,
      body,
      ownShadows,
      interpolated,
      anchorLiterals,
    });
  }

  const primaryBuckets = scanInlineAnchorLiteralsBatch(view, [
    ...primaryAnchorSet,
  ]);
  const secondaryAnchorSet = new Set<string>();
  for (const item of parsedInlines) {
    if (item.interpolated || item.anchorLiterals.length <= 1) continue;
    if (pickUniqueBucketHit(primaryBuckets.get(item.anchorLiterals[0]))) {
      continue;
    }
    for (let k = 1; k < item.anchorLiterals.length; k++) {
      const lit = item.anchorLiterals[k];
      if (!primaryBuckets.has(lit)) secondaryAnchorSet.add(lit);
    }
  }
  const secondaryBuckets = scanInlineAnchorLiteralsBatch(view, [
    ...secondaryAnchorSet,
  ]);

  const resolveInlineAnchorHit = (
    anchorLiterals: string[]
  ): { cid: number; text: string } | null => {
    for (const lit of anchorLiterals) {
      const hit = pickUniqueBucketHit(
        primaryBuckets.get(lit) ?? secondaryBuckets.get(lit)
      );
      if (hit) return hit;
    }
    return null;
  };

  for (const item of parsedInlines) {
    const { promptId, frontmatter, body, ownShadows, interpolated } = item;
    if (interpolated) {
      results.push({
        id: promptId,
        name: frontmatter.name || promptId,
        group: PatchGroup.SYSTEM_PROMPTS,
        applied: false,
        skipped: true,
        details:
          'inline-blob override with interpolations or raw JS passthrough not safely mappable on Bun AOT',
      });
      continue;
    }

    const hit = resolveInlineAnchorHit(item.anchorLiterals);
    if (!hit) {
      results.push({
        id: promptId,
        name: frontmatter.name || promptId,
        group: PatchGroup.SYSTEM_PROMPTS,
        applied: false,
        skipped: true,
        details: 'inline-blob anchor not uniquely located in AOT string pool',
      });
      continue;
    }

    if (
      claimedByApplied.has(hit.cid) ||
      unshadowedClaimCount(hit.cid, ownShadows) > 0
    ) {
      results.push({
        id: promptId,
        name: frontmatter.name || promptId,
        group: PatchGroup.SYSTEM_PROMPTS,
        applied: false,
        skipped: true,
        details: 'inline-blob StringConstant already claimed — skipped',
      });
      continue;
    }

    if (frontmatter.inlineBlobKind === 'array' && !hit.text.includes('\n')) {
      const arr = locateStringArrayByFirstCid(view, hit.cid, 2, 64);
      if (!arr) {
        results.push({
          id: promptId,
          name: frontmatter.name || promptId,
          group: PatchGroup.SYSTEM_PROMPTS,
          applied: false,
          skipped: true,
          details: 'inline-blob array not uniquely located in AOT DataTable',
        });
        continue;
      }
      const isNonAtomSafe = (cid: number): boolean =>
        !claimedByApplied.has(cid) &&
        !view.isStringConstantAtomOrIdentifier(cid);
      const safeSlot = arr.elementCids.find(
        cid => isNonAtomSafe(cid) && unshadowedClaimCount(cid, ownShadows) === 0
      );
      if (safeSlot === undefined) {
        results.push({
          id: promptId,
          name: frontmatter.name || promptId,
          group: PatchGroup.SYSTEM_PROMPTS,
          applied: false,
          skipped: true,
          details: 'inline-blob DataTable array has no safe non-atom slot',
        });
        continue;
      }
      const origJoinedLen = arr.elementCids.reduce(
        (sum, c) => sum + (view.decodeStringConstant(c)?.length ?? 0) + 1,
        0
      );
      programTablesPatches.push(
        encodePatchedStringArray(pt, arr.headerOffset, [safeSlot])
      );
      stringConstantReplacements.set(safeSlot, body);
      claimedByApplied.add(safeSlot);
      appliedHashUpdates[promptId] = computeMD5Hash(body);
      appliedPromptTexts.set(promptId, normalizeLineEndings(body).trim());
      const diff = origJoinedLen - body.length;
      results.push({
        id: promptId,
        name: frontmatter.name || promptId,
        group: PatchGroup.SYSTEM_PROMPTS,
        applied: true,
        details: formatCharDiff(diff, ' (inline array)'),
      });
      continue;
    }

    const origText = hit.text;
    const normOrig = normalizeLineEndings(origText).trim();
    const normBody = normalizeLineEndings(body).trim();
    if (normOrig === normBody) {
      reportNoEffect(promptId, frontmatter.name || promptId, SAME_AS_ORIGINAL);
      continue;
    }
    const finalValue = preserveSurroundingWhitespace(origText, normBody);
    stringConstantReplacements.set(hit.cid, finalValue);
    claimedByApplied.add(hit.cid);
    appliedHashUpdates[promptId] = computeMD5Hash(body);
    appliedPromptTexts.set(promptId, normBody);
    const diff = normOrig.length - normBody.length;
    results.push({
      id: promptId,
      name: frontmatter.name || promptId,
      group: PatchGroup.SYSTEM_PROMPTS,
      applied: true,
      details: formatCharDiff(diff, ' (inline)'),
    });
  }

  if (shadowedFileIds.length > 0) {
    const landed = new Set(results.filter(r => r.applied).map(r => r.id));
    for (const id of shadowedFileIds) {
      const owner = shadowOwners.get(id);
      const prompt = promptById.get(id);
      const entry = layeredFiles.get(`${id}.md`);
      const [raw] = entry ? await readFilesBounded([entry.fullPath]) : [null];
      const body = raw === null ? null : parseAotPromptNameAndContent(raw);
      const isRealEdit =
        usingLocalBaselines ||
        (prompt !== undefined &&
          body !== null &&
          !isOriginalText(prompt, body.content));
      reportNoEffect(
        id,
        prompt?.name ?? id,
        owner === undefined
          ? 'replaced by a reminder edit'
          : landed.has(owner)
            ? `replaced by ${owner}`
            : `switched off by ${owner}, which did not land itself`,
        PatchGroup.SYSTEM_PROMPTS,
        isRealEdit
      );
    }
  }

  const sentReplacements = [...stringConstantReplacements].flatMap(
    ([cid, now]) => {
      const before = view.decodeStringConstant(cid) ?? '';
      return before.trim().length >= MIN_TEMPLATE_CHUNK_LENGTH
        ? [{ before, now }]
        : [];
    }
  );
  const asSentByOtherEdits = (chunk: string): string => {
    const entry = view.getStringConstantLookup().get(chunk);
    if (entry !== undefined) {
      const cids = typeof entry === 'number' ? [entry] : entry;
      const edited = cids.find(cid => stringConstantReplacements.has(cid));
      return edited === undefined
        ? chunk
        : stringConstantReplacements.get(edited)!;
    }
    const edited = sentReplacements.filter(r => chunk.includes(r.before));
    if (edited.length === 0) return chunk;
    const parts = [...edited];
    for (const text of view.getStringConstantLookup().keys()) {
      if (
        text.length > MIN_TEMPLATE_CHUNK_LENGTH &&
        chunk.includes(text) &&
        !edited.some(r => r.before === text) &&
        edited.some(r => text.includes(r.before))
      ) {
        parts.push({ before: text, now: text });
      }
    }
    parts.sort((a, b) => b.before.length - a.before.length);
    return parts
      .reduce((out, { before }, i) => out.replaceAll(before, `\0${i}\0`), chunk)
      .replace(/\0(\d+)\0/g, (_, i) => parts[Number(i)].now);
  };
  for (const rule of [...proxyPromptRules]) {
    const i = proxyPromptRules.indexOf(rule);
    const chunks = rule.chunks.map(asSentByOtherEdits);
    if (chunks.every((chunk, k) => chunk === rule.chunks[k])) continue;
    const adapted = toReliableProxyRule({
      ...rule,
      uncertainChunks: undefined,
      chunks,
      anchorIndex: longestIndex(chunks),
    });
    if (adapted !== null) {
      proxyPromptRules[i] = adapted;
      continue;
    }
    proxyPromptRules.splice(i, 1);
    appliedPromptTexts.delete(rule.id);
    delete appliedHashUpdates[rule.id];
    const result = results.find(r => r.id === rule.id);
    if (result) {
      result.applied = false;
      result.skipped = true;
      result.details = 'other edits change the text this edit looks for';
    }
  }

  if (!skipReminders) {
    const reminderIds = new Set(REMINDER_REGISTRY.map(i => i.id));
    const layeredReminders = await listLayeredReminderFiles(
      SYSTEM_REMINDERS_DIR,
      overlayDirs
    );
    for (const filename of [...layeredReminders.keys()].sort()) {
      const id = filename.replace(/\.md$/, '');
      if (reminderIds.has(id)) continue;
      const extra = await loadReminderOverride(id, overlayDirs);
      if (!extra || extra.body.trim() === '{{server_instructions}}') continue;
      results.push({
        id: `reminder:${id}`,
        name: `Reminder: ${extra.name}`,
        group: PatchGroup.SYSTEM_REMINDERS,
        applied: false,
        skipped: true,
        details: id.startsWith('mcp-')
          ? "one MCP server's instructions can't be edited in this Claude Code build"
          : 'no reminder with this name exists',
      });
    }

    const isStillSent = (text: string): boolean => {
      for (const [stock, entry] of view.getStringConstantLookup()) {
        if (!stock.includes(text)) continue;
        const cids = typeof entry === 'number' ? [entry] : entry;
        if (
          cids.some(cid =>
            (stringConstantReplacements.get(cid) ?? stock).includes(text)
          )
        ) {
          return true;
        }
      }
      return false;
    };
    const loadedReminders = await Promise.all(
      REMINDER_REGISTRY.map(injection =>
        loadReminderOverride(injection.id, overlayDirs)
      )
    );
    for (let remIdx = 0; remIdx < REMINDER_REGISTRY.length; remIdx++) {
      const injection = REMINDER_REGISTRY[remIdx];
      const override = loadedReminders[remIdx];
      if (!override) continue;
      const isSuppressed = override.isSuppressed;
      const stateLabel = isSuppressed ? 'suppressed' : 'override';
      const normDefault = normalizeLineEndings(injection.defaultBody).trim();
      const normBody = normalizeLineEndings(override.body).trim();
      const isUnchanged =
        !isSuppressed &&
        !injection.bodyIsMarker &&
        (normBody === normDefault ||
          (injection.previousDefaultBodies ?? []).some(
            prev => normalizeLineEndings(prev).trim() === normBody
          ));
      if (isUnchanged) {
        reportNoEffect(
          `reminder:${injection.id}`,
          `Reminder: ${injection.name}`,
          SAME_AS_ORIGINAL,
          PatchGroup.SYSTEM_REMINDERS
        );
        continue;
      }

      if (injection.bodyIsMarker) {
        reportNoEffect(
          `reminder:${injection.id}`,
          `Reminder: ${injection.name}`,
          'does nothing in this Claude Code build',
          PatchGroup.SYSTEM_REMINDERS
        );
        continue;
      }

      const prSplit = splitByMustachePlaceholders(normDefault);
      if (prSplit.slots.length === 0) {
        const cid = resolveUniqueCid(normDefault, scIndex);
        const claimants = cid !== null ? getClaimSets().get(cid) : undefined;
        if (
          cid !== null &&
          (!claimants || claimants.size <= 1) &&
          !claimedByApplied.has(cid)
        ) {
          stringConstantReplacements.set(cid, isSuppressed ? '' : normBody);
          claimedByApplied.add(cid);
          results.push({
            id: `reminder:${injection.id}`,
            name: `Reminder: ${injection.name} (${stateLabel})`,
            group: PatchGroup.SYSTEM_REMINDERS,
            applied: true,
            details: 'applied at AOT producer string constant',
            description: injection.description,
          });
          continue;
        }
      } else if (!isSuppressed) {
        const ovSplit = splitByMustachePlaceholders(normBody);
        const slotsMatch =
          prSplit.slots.length === ovSplit.slots.length &&
          prSplit.slots.every((s, idx) => s === ovSplit.slots[idx]);
        if (slotsMatch) {
          const planned = new Map<number, string>();
          let ok = true;
          for (let i = 0; i < prSplit.chunks.length; i++) {
            if (prSplit.chunks[i] === ovSplit.chunks[i]) continue;
            if (prSplit.chunks[i].length < MIN_REMINDER_CHUNK_LENGTH) {
              ok = false;
              break;
            }
            const cid = resolveUniqueCid(prSplit.chunks[i], scIndex);
            const claimants =
              cid !== null ? getClaimSets().get(cid) : undefined;
            if (
              cid === null ||
              (claimants && claimants.size > 1) ||
              claimedByApplied.has(cid) ||
              planned.has(cid)
            ) {
              ok = false;
              break;
            }
            planned.set(cid, ovSplit.chunks[i]);
          }
          if (ok && planned.size > 0) {
            for (const [cid, val] of planned.entries()) {
              stringConstantReplacements.set(cid, val);
              claimedByApplied.add(cid);
            }
            results.push({
              id: `reminder:${injection.id}`,
              name: `Reminder: ${injection.name} (${stateLabel})`,
              group: PatchGroup.SYSTEM_REMINDERS,
              applied: true,
              details: `applied at AOT producer (${planned.size} chunks)`,
              description: injection.description,
            });
            continue;
          }
        }
      }

      const heading = REMOVABLE_SECTIONS[injection.id];
      if (isSuppressed && heading !== undefined && isStillSent(heading)) {
        removedSections.push(injection.id);
        results.push({
          id: `reminder:${injection.id}`,
          name: `Reminder: ${injection.name} (${stateLabel})`,
          group: PatchGroup.SYSTEM_REMINDERS,
          applied: true,
          details: 'removed from every request (via proxy)',
          description: injection.description,
        });
        continue;
      }

      results.push({
        id: `reminder:${injection.id}`,
        name: `Reminder: ${injection.name} (${stateLabel})`,
        group: PatchGroup.SYSTEM_REMINDERS,
        applied: false,
        skipped: true,
        details:
          "this Claude Code build doesn't allow this reminder to be edited like this",
        description: injection.description,
      });
    }
  }

  const judged = new Set(results.map(r => r.id));
  for (const filename of allMdFiles) {
    const id = filename.slice(0, -3);
    if (judged.has(id) || settledIds.has(id)) continue;
    if (patchFilter && !patchFilter.includes(id)) continue;
    results.push({
      id,
      name: id,
      group: PatchGroup.SYSTEM_PROMPTS,
      applied: false,
      skipped: true,
      details: 'not readable as an edit: check the comment header at the top',
    });
  }
  return {
    stringConstantReplacements,
    programTablesPatches,
    assetReplacements,
    results,
    appliedHashUpdates,
    appliedPromptTexts,
    appliedPromptCids,
    identityOverrideApplied,
    proxyPromptRules,
    resentPromptRules: buildResentPromptRules(
      promptById.values(),
      appliedPromptTexts,
      text => view.getStringConstantLookup().has(text)
    ),
    removedSections,
    catalogCount,
    expectedOverrideCount,
    catalogueError,
    baselinesLoadError,
    baselinesVersion,
  };
};

const isStructuralAotSkip = (message: string): boolean =>
  message.includes('AOT template slots differ') ||
  message.includes('expression changed — all-or-nothing skip') ||
  message.includes('is too short (') ||
  message.includes('shares AOT string-pool entry') ||
  message.includes('shared AOT string-pool entry') ||
  message.includes('interned atom/identifier — skipped for safety') ||
  message.includes('constant-folded into a larger AOT string constant') ||
  message.includes('not safely mappable on Bun AOT') ||
  message.includes('already claimed — skipped');

export const validateAotSystemPrompts = async (params: {
  view: AotImageView;
  graph: ParsedAotGraph;
  ccVersion: string;
  targetPlatform?: string;
  strictCatalogue?: boolean;
  strictVersion?: boolean;
  strictDirs?: boolean;
  promptsDir?: string;
  overlayDirs?: string[];
  stringsFileOverride?: StringsFile;
  unmodifiedClaimsOverride?: AotUnmodifiedClaim[];
}): Promise<{
  catalogCount: number;
  expectedOverrideCount: number;
  checked: number;
  matched: number;
  findings: AotPromptValidationFinding[];
}> => {
  const applyRes = await applyAotSystemPromptsAndReminders({
    ...params,
    strictCatalogue: params.strictCatalogue ?? true,
    strictVersion: params.strictVersion ?? true,
    strictDirs: params.strictDirs ?? true,
    skipReminders:
      params.promptsDir !== undefined ||
      params.stringsFileOverride !== undefined,
  });
  const findings: AotPromptValidationFinding[] = [];
  if (applyRes.catalogueError || applyRes.catalogCount === 0) {
    findings.push({
      promptId: '_catalogue',
      name: 'Prompt Catalogue',
      severity: 'error',
      message:
        applyRes.catalogueError ??
        'no prompt catalogue entries loaded — nothing was validated',
    });
  }
  let checked = 0;
  let matched = 0;
  for (const r of applyRes.results) {
    checked++;
    if (r.applied) {
      matched++;
    } else {
      const msg = r.details ?? 'could not apply in AOT mode';
      findings.push({
        promptId: r.id,
        name: r.name,
        severity: 'error',
        message: msg,
      });
    }
  }
  if (applyRes.expectedOverrideCount > 0 && checked === 0) {
    findings.push({
      promptId: '_overrides',
      name: 'System Prompt Overrides',
      severity: 'error',
      message: `${applyRes.expectedOverrideCount} override file(s) found but 0 modified overrides were checked`,
    });
  }
  return {
    catalogCount: applyRes.catalogCount,
    expectedOverrideCount: applyRes.expectedOverrideCount,
    checked,
    matched,
    findings,
  };
};
