import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import chalk from 'chalk';

import { SYSTEM_PROMPTS_DIR } from '../config';
import {
  downloadStringsFile,
  findRepoPromptsDir,
  latestPromptsVersion,
} from '../systemPromptDownload';
import { computeMD5Hash } from '../systemPromptHashIndex';
import {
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
import {
  compressZstd,
  decompressZstd,
  hasZstdSupport,
  type ParsedAotGraph,
} from './bunGraph';
import {
  encodePatchedStringArray,
  locateStringArrayByFirstCid,
} from './dataTable';
import { AOT_IMAGE_SECTION, type AotImageView } from './image';
import type { AotProxyReminderRule } from './preloadRuntime';

const MIN_TEMPLATE_CHUNK_LENGTH = 16;
const MIN_REMINDER_CHUNK_LENGTH = 20;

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
  identityOverrideApplied: boolean;
  proxyReminderRules: AotProxyReminderRule[];
  catalogCount: number;
  catalogueError: string | null;
}

export interface AotPromptValidationFinding {
  promptId: string;
  name: string;
  severity: 'error' | 'warning';
  message: string;
}

export const unescapeJsTemplatePiece = (raw: string): string => {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c !== '\\' || i + 1 >= raw.length) {
      out += c;
      continue;
    }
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
        if (i + 1 < raw.length && raw[i + 1] === '\n') i++;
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
  }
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
  const chunks: string[] = [];
  const slots: string[] = [];
  let cur = '';
  let i = 0;
  while (i < text.length) {
    if (text[i] === '\\' && i + 1 < text.length) {
      if (text[i + 1] === '\\') {
        cur += '\\\\';
        i += 2;
        continue;
      }
      if (text[i + 1] === '`') {
        cur += '`';
        i += 2;
        continue;
      }
      if (text[i + 1] === '$' && i + 2 < text.length && text[i + 2] === '{') {
        cur += '$';
        i += 2;
        continue;
      }
    }
    if (text[i] === '$' && i + 1 < text.length && text[i + 1] === '{') {
      chunks.push(cur);
      cur = '';
      const end = scanJsInterpolationEnd(text, i + 2);
      if (end < 0) return null;
      slots.push(text.slice(i + 2, end - 1));
      i = end;
      continue;
    }
    cur += text[i];
    i++;
  }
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

const buildNonAtomStringConstantIndices = (
  view: AotImageView
): { exact: Map<string, number[]>; trimmed: Map<string, number[]> } => {
  const exact = new Map<string, number[]>();
  const trimmed = new Map<string, number[]>();
  for (const [text, cids] of view.getStringConstantsByText().entries()) {
    if (text.length === 0) continue;
    const trimKey = text.trim();
    for (const cid of cids) {
      const meta = view.getStringConstantMeta(cid);
      if (meta.isAtom || meta.hasIdentifierNumber) continue;
      let list = exact.get(text);
      if (!list) {
        list = [];
        exact.set(text, list);
      }
      list.push(cid);
      if (trimKey.length >= MIN_TEMPLATE_CHUNK_LENGTH) {
        let trimList = trimmed.get(trimKey);
        if (!trimList) {
          trimList = [];
          trimmed.set(trimKey, trimList);
        }
        trimList.push(cid);
      }
    }
  }
  return { exact, trimmed };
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
  index: Map<string, number[]>
): number | null => {
  const direct = index.get(text);
  if (direct && direct.length === 1) return direct[0];
  const unescaped = unescapeJsTemplatePiece(text);
  if (unescaped !== text) {
    const hit = index.get(unescaped);
    if (hit && hit.length === 1) return hit[0];
  }
  return null;
};

const resolveUniqueTrimmedCid = (
  text: string,
  trimmedIndex: Map<string, number[]>
): number | null => {
  const key = text.trim();
  if (key.length < MIN_TEMPLATE_CHUNK_LENGTH) return null;
  const hit = trimmedIndex.get(key);
  return hit && hit.length === 1 ? hit[0] : null;
};

const resolveTemplateChunkCid = (params: {
  prChunk: string;
  rawPiece: string | undefined;
  isFirst: boolean;
  isLast: boolean;
  scIndex: Map<string, number[]>;
  trimmedScIndex: Map<string, number[]>;
}): {
  cid: number;
  matchedViaTrim: boolean;
  matchedSource: string;
} | null => {
  const { prChunk, rawPiece, isFirst, isLast, scIndex, trimmedScIndex } =
    params;
  const direct = scIndex.get(prChunk);
  if (direct && direct.length === 1) {
    return {
      cid: direct[0],
      matchedViaTrim: false,
      matchedSource: prChunk,
    };
  }
  const unescChunk = unescapeJsTemplatePiece(prChunk);
  if (unescChunk !== prChunk) {
    const hit = scIndex.get(unescChunk);
    if (hit && hit.length === 1) {
      return {
        cid: hit[0],
        matchedViaTrim: false,
        matchedSource: unescChunk,
      };
    }
  }
  const rawUnesc =
    rawPiece !== undefined ? unescapeJsTemplatePiece(rawPiece) : null;
  if (rawUnesc !== null && rawUnesc !== prChunk && rawUnesc !== unescChunk) {
    const hit = scIndex.get(rawUnesc);
    if (hit && hit.length === 1) {
      return {
        cid: hit[0],
        matchedViaTrim: true,
        matchedSource: rawUnesc,
      };
    }
  }
  if (isFirst || isLast) {
    const trimCid = resolveUniqueTrimmedCid(prChunk, trimmedScIndex);
    if (trimCid !== null) {
      return {
        cid: trimCid,
        matchedViaTrim: true,
        matchedSource: prChunk,
      };
    }
    if (unescChunk !== prChunk) {
      const trimUnescCid = resolveUniqueTrimmedCid(unescChunk, trimmedScIndex);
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
  assetPath: string,
  baselineTrimmed: string,
  baselineUnescapedTrimmed: string,
  getContentIndex: () => Map<string, string[]>
): string | null => {
  if (graph.modules.some(m => m.name === assetPath)) return assetPath;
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
  scIndex: Map<string, number[]>,
  trimmedScIndex: Map<string, number[]>
): number | null => {
  const rawFull = prompt.pieces.join('');
  const unescFull = unescapeJsTemplatePiece(rawFull);
  return (
    resolveUniqueCid(rawFull, scIndex) ??
    resolveUniqueCid(rawFull.trim(), scIndex) ??
    resolveUniqueCid(unescFull, scIndex) ??
    resolveUniqueCid(unescFull.trim(), scIndex) ??
    resolveUniqueTrimmedCid(rawFull, trimmedScIndex) ??
    resolveUniqueTrimmedCid(unescFull, trimmedScIndex)
  );
};

const isBlockedByAtomOnly = (
  view: AotImageView,
  prompt: StringsPrompt
): boolean => {
  const rawFull = prompt.pieces.join('');
  const unescFull = unescapeJsTemplatePiece(rawFull);
  const byText = view.getStringConstantsByText();
  const candidates = [rawFull, rawFull.trim(), unescFull, unescFull.trim()];
  for (const cand of candidates) {
    const cids = byText.get(cand);
    if (!cids || cids.length === 0) continue;
    const allAtom = cids.every(cid => {
      const m = view.getStringConstantMeta(cid);
      return m.isAtom || m.hasIdentifierNumber;
    });
    if (allAtom) return true;
  }
  return false;
};

const buildCatalogClaimSets = (
  prompts: StringsPrompt[],
  scIndex: Map<string, number[]>,
  trimmedScIndex: Map<string, number[]>,
  effectivePlatform: string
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
      const cid = resolveZeroSlotPromptCid(p, scIndex, trimmedScIndex);
      if (cid !== null) addClaim(cid, p.id);
      continue;
    }
    const baseline = reconstructContentFromPieces(
      p.pieces,
      p.identifiers,
      p.identifierMap
    );
    const baselineTrimmed = normalizeLineEndings(baseline).trim();
    const prSplit = splitTemplateByInterpolations(baselineTrimmed);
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
        trimmedScIndex,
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

const findUniqueCidForInlineAnchor = (
  scIndex: Map<string, number[]>,
  anchorLiterals: string[]
): { cid: number; text: string } | null => {
  for (const lit of anchorLiterals) {
    const exactStarts: Array<{ cid: number; text: string }> = [];
    const containsHits: Array<{ cid: number; text: string }> = [];
    for (const [text, cids] of scIndex.entries()) {
      if (!text.includes(lit)) continue;
      for (const cid of cids) {
        containsHits.push({ cid, text });
        if (text.trimStart().startsWith(lit)) {
          exactStarts.push({ cid, text });
        }
      }
    }
    if (containsHits.length === 1) return containsHits[0];
    if (exactStarts.length === 1) return exactStarts[0];
  }
  return null;
};

const isSafeProxyReminderTemplate = (
  chunks: string[],
  slots: string[]
): boolean => {
  const totalLiteral = chunks.reduce((sum, c) => sum + c.trim().length, 0);
  const longestLiteral = chunks.reduce(
    (max, c) => Math.max(max, c.trim().length),
    0
  );
  if (slots.length === 0) return totalLiteral >= 16;
  return longestLiteral >= 16 || totalLiteral >= 24;
};

interface PlannedPromptCommit {
  promptId: string;
  name: string;
  mdContent: string;
  baselineLength: number;
  overrideLength: number;
  planned: Map<number, string>;
  isMultiChunk: boolean;
}

export const applyAotSystemPromptsAndReminders = async (params: {
  view: AotImageView;
  graph: ParsedAotGraph;
  ccVersion: string;
  patchFilter?: string[] | null;
  targetPlatform?: string;
  strictCatalogue?: boolean;
  promptsDir?: string;
  stringsFileOverride?: StringsFile;
  skipReminders?: boolean;
}): Promise<AotPromptApplyResult> => {
  const {
    view,
    graph,
    ccVersion,
    patchFilter,
    targetPlatform,
    strictCatalogue = false,
    promptsDir = SYSTEM_PROMPTS_DIR,
    stringsFileOverride,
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
  const proxyReminderRules: AotProxyReminderRule[] = [];
  let identityOverrideApplied = false;

  const { exact: scIndex, trimmed: trimmedScIndex } =
    buildNonAtomStringConstantIndices(view);
  let cachedAssetContentIndex: Map<string, string[]> | null = null;
  const getAssetContentIndex = (): Map<string, string[]> => {
    if (!cachedAssetContentIndex) {
      cachedAssetContentIndex = buildAssetContentIndex(graph);
    }
    return cachedAssetContentIndex;
  };
  const loadedCatalogue = stringsFileOverride
    ? { stringsFile: stringsFileOverride, error: null }
    : await loadStringsFileForAot(ccVersion, strictCatalogue);
  const stringsFile = loadedCatalogue.stringsFile;
  const catalogueError = loadedCatalogue.error;
  if (strictCatalogue && (!stringsFile || stringsFile.prompts.length === 0)) {
    return {
      stringConstantReplacements,
      programTablesPatches,
      assetReplacements,
      results,
      appliedHashUpdates,
      identityOverrideApplied,
      proxyReminderRules,
      catalogCount: 0,
      catalogueError,
    };
  }
  const shadowSet = stringsFileOverride
    ? new Set<string>()
    : await loadShadowSet();

  const promptById = new Map<string, StringsPrompt>();
  if (stringsFile) {
    for (const p of stringsFile.prompts) {
      if (!promptById.has(p.id)) {
        promptById.set(p.id, p);
      }
    }
  }
  const catalogCount = promptById.size;

  let cachedClaimSets: Map<number, Set<string>> | null = null;
  const getClaimSets = (): Map<number, Set<string>> => {
    if (!cachedClaimSets) {
      cachedClaimSets = stringsFile
        ? buildCatalogClaimSets(
            stringsFile.prompts,
            scIndex,
            trimmedScIndex,
            effectivePlatform
          )
        : new Map<number, Set<string>>();
    }
    return cachedClaimSets;
  };
  const claimedByApplied = new Set<number>();

  let allMdFiles: string[] = [];
  try {
    allMdFiles = (await fs.readdir(promptsDir))
      .filter(f => f.endsWith('.md'))
      .sort();
  } catch {
    allMdFiles = [];
  }

  const mdFiles = allMdFiles.filter(f => !f.startsWith('inline-'));
  const inlineMdFiles = allMdFiles.filter(f => f.startsWith('inline-'));

  const candidateMdEntries: Array<{
    filename: string;
    promptId: string;
    catalogPrompt: StringsPrompt;
  }> = [];
  for (const filename of mdFiles) {
    const promptId = filename.slice(0, -3);
    if (shadowSet.has(promptId)) continue;
    if (patchFilter && !patchFilter.includes(promptId)) continue;
    const catalogPrompt = promptById.get(promptId);
    if (!catalogPrompt) continue;
    if (
      catalogPrompt.platforms &&
      catalogPrompt.platforms.length > 0 &&
      !catalogPrompt.platforms.includes(effectivePlatform)
    ) {
      continue;
    }
    candidateMdEntries.push({ filename, promptId, catalogPrompt });
  }

  const loadedRawMd = new Array<string | null>(candidateMdEntries.length).fill(
    null
  );
  if (candidateMdEntries.length > 0) {
    let readCursor = 0;
    const workerCount = Math.min(48, candidateMdEntries.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (readCursor < candidateMdEntries.length) {
          const idx = readCursor++;
          try {
            loadedRawMd[idx] = await fs.readFile(
              path.join(promptsDir, candidateMdEntries[idx].filename),
              'utf8'
            );
          } catch {
            loadedRawMd[idx] = null;
          }
        }
      })
    );
  }

  const deferredMultiClaimCommits: PlannedPromptCommit[] = [];

  const commitPromptPlan = (commit: PlannedPromptCommit) => {
    for (const [cid, val] of commit.planned.entries()) {
      stringConstantReplacements.set(cid, val);
      claimedByApplied.add(cid);
    }
    appliedHashUpdates[commit.promptId] = computeMD5Hash(commit.mdContent);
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

  for (let entryIdx = 0; entryIdx < candidateMdEntries.length; entryIdx++) {
    const rawMd = loadedRawMd[entryIdx];
    if (rawMd === null) continue;
    const { promptId, catalogPrompt } = candidateMdEntries[entryIdx];

    const md = parseMarkdownPrompt(rawMd);
    const baseline = reconstructContentFromPieces(
      catalogPrompt.pieces,
      catalogPrompt.identifiers,
      catalogPrompt.identifierMap
    );

    const overrideTrimmed = normalizeLineEndings(md.content).trim();
    const baselineTrimmed = normalizeLineEndings(baseline).trim();
    const baselineUnescapedTrimmed = normalizeLineEndings(
      unescapeJsTemplatePiece(baseline)
    ).trim();
    if (
      overrideTrimmed === baselineTrimmed ||
      overrideTrimmed === baselineUnescapedTrimmed
    ) {
      continue;
    }

    if (catalogPrompt.asset) {
      const modName = findAssetModule(
        graph,
        catalogPrompt.asset,
        baselineTrimmed,
        baselineUnescapedTrimmed,
        getAssetContentIndex
      );
      const mod = modName
        ? graph.modules.find(m => m.name === modName)
        : undefined;
      if (mod && hasZstdSupport()) {
        const isZst = mod.name.endsWith('.zst');
        const currentText = normalizeLineEndings(
          (isZst ? decompressZstd(mod.contents) : mod.contents).toString('utf8')
        ).trim();
        if (currentText === overrideTrimmed) continue;
        const newBuf = Buffer.from(overrideTrimmed, 'utf8');
        assetReplacements.set(mod.name, isZst ? compressZstd(newBuf) : newBuf);
        appliedHashUpdates[promptId] = computeMD5Hash(md.content);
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
      const cid = resolveZeroSlotPromptCid(
        catalogPrompt,
        scIndex,
        trimmedScIndex
      );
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
        overrideTrimmed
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

    const prSplit = splitTemplateByInterpolations(baselineTrimmed);
    const ovSplit = splitTemplateByInterpolations(overrideTrimmed);
    if (!prSplit || !ovSplit) {
      results.push({
        id: promptId,
        name: md.name || catalogPrompt.name,
        group: PatchGroup.SYSTEM_PROMPTS,
        applied: false,
        skipped: true,
        details: 'unbalanced template interpolation in override or baseline',
      });
      continue;
    }

    const planned = new Map<number, string>();
    let abortReason: string | null = null;
    let needsMultiClaimCheck = false;

    const exactSlotCount = prSplit.slots.length === ovSplit.slots.length;
    if (
      exactSlotCount &&
      prSplit.slots.every((s, idx) => s === ovSplit.slots[idx]) &&
      prSplit.chunks.every((c, idx) => c === ovSplit.chunks[idx])
    ) {
      continue;
    }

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
      results.push({
        id: promptId,
        name: md.name || catalogPrompt.name,
        group: PatchGroup.SYSTEM_PROMPTS,
        applied: false,
        skipped: true,
        details: `AOT template slots differ (${prSplit.slots.length} -> ${ovSplit.slots.length}) — all-or-nothing skip`,
      });
      continue;
    }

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
        trimmedScIndex,
      });
      if (!resolved) {
        return `template chunk #${chunkIdx} not uniquely present in AOT string pool`;
      }
      const { cid, matchedViaTrim, matchedSource } = resolved;
      const claimants = getClaimSets().get(cid);
      if (claimants && claimants.size > 1) needsMultiClaimCheck = true;
      if (claimedByApplied.has(cid) || planned.has(cid)) {
        return `template chunk #${chunkIdx} shares AOT string-pool entry — skipped for safety`;
      }
      let replacement = ovReplacement;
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
            abortReason = `slot #${sIdx} literal not uniquely present in AOT string pool`;
            break;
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
  for (const filename of inlineMdFiles) {
    const promptId = filename.slice(0, -3);
    if (patchFilter && !patchFilter.includes(promptId)) continue;

    let rawMd: string;
    try {
      rawMd = await fs.readFile(path.join(promptsDir, filename), 'utf8');
    } catch {
      continue;
    }

    const parsed = parseInlineBlobFrontmatter(filename, rawMd);
    if (!parsed) continue;

    const { frontmatter, body } = parsed;
    if (
      frontmatter.inlineBlobRawPassthrough ||
      /(?:^|[^\\])(?:\\\\)*\$\{/.test(body)
    ) {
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

    const anchorLiterals = extractInlineAnchorLiterals(
      frontmatter.inlineBlobAnchor
    );
    const hit = findUniqueCidForInlineAnchor(scIndex, anchorLiterals);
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

    if (claimedByApplied.has(hit.cid)) {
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
      const safeSlot = arr.elementCids.find(cid => {
        if (claimedByApplied.has(cid)) return false;
        const m = view.getStringConstantMeta(cid);
        return !m.isAtom && !m.hasIdentifierNumber;
      });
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
    if (normOrig === normBody) continue;
    const finalValue = preserveSurroundingWhitespace(origText, normBody);
    stringConstantReplacements.set(hit.cid, finalValue);
    claimedByApplied.add(hit.cid);
    appliedHashUpdates[promptId] = computeMD5Hash(body);
    const diff = normOrig.length - normBody.length;
    results.push({
      id: promptId,
      name: frontmatter.name || promptId,
      group: PatchGroup.SYSTEM_PROMPTS,
      applied: true,
      details: formatCharDiff(diff, ' (inline)'),
    });
  }

  if (!skipReminders) {
    for (const injection of REMINDER_REGISTRY) {
      const override = await loadReminderOverride(injection.id);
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
      if (isUnchanged) continue;

      if (injection.bodyIsMarker) {
        results.push({
          id: `reminder:${injection.id}`,
          name: `Reminder: ${injection.name} (${stateLabel})`,
          group: PatchGroup.SYSTEM_REMINDERS,
          applied: false,
          skipped: true,
          details: 'marker-driven reminder router not yet supported on Bun AOT',
          description: injection.description,
        });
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

      const canProxyMatch = isSafeProxyReminderTemplate(
        prSplit.chunks,
        prSplit.slots
      );
      const hasSystemSectionRule =
        injection.id === 'agent-listing' ||
        injection.id === 'mcp-instructions' ||
        injection.id === 'skills-listing';

      if (canProxyMatch || hasSystemSectionRule) {
        proxyReminderRules.push({
          id: injection.id,
          chunks: canProxyMatch ? prSplit.chunks : [],
          slots: canProxyMatch ? prSplit.slots : [],
          state: isSuppressed ? 'suppressed' : 'override',
          replacement: isSuppressed ? '' : normBody,
        });
        results.push({
          id: `reminder:${injection.id}`,
          name: `Reminder: ${injection.name} (${stateLabel})`,
          group: PatchGroup.SYSTEM_REMINDERS,
          applied: true,
          details: 'applied via authenticated proxy',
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
        details: 'producer string not uniquely matched in AOT',
        description: injection.description,
      });
    }
  }

  return {
    stringConstantReplacements,
    programTablesPatches,
    assetReplacements,
    results,
    appliedHashUpdates,
    identityOverrideApplied,
    proxyReminderRules,
    catalogCount,
    catalogueError,
  };
};

const isStructuralAotSkip = (message: string): boolean =>
  message.includes('AOT template slots differ') ||
  message.includes('expression changed — all-or-nothing skip') ||
  message.includes('is too short (') ||
  message.includes('shares AOT string-pool entry') ||
  message.includes('shared AOT string-pool entry') ||
  message.includes('interned atom/identifier — skipped for safety') ||
  message.includes('not safely mappable on Bun AOT') ||
  message.includes('already claimed — skipped');

export const validateAotSystemPrompts = async (params: {
  view: AotImageView;
  graph: ParsedAotGraph;
  ccVersion: string;
  targetPlatform?: string;
  strictCatalogue?: boolean;
  promptsDir?: string;
  stringsFileOverride?: StringsFile;
}): Promise<{
  catalogCount: number;
  checked: number;
  matched: number;
  findings: AotPromptValidationFinding[];
}> => {
  const applyRes = await applyAotSystemPromptsAndReminders({
    ...params,
    strictCatalogue: params.strictCatalogue ?? true,
    skipReminders: true,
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
    if (r.group !== PatchGroup.SYSTEM_PROMPTS) continue;
    checked++;
    if (r.applied) {
      matched++;
    } else {
      const msg = r.details ?? 'could not apply in AOT mode';
      findings.push({
        promptId: r.id,
        name: r.name,
        severity: isStructuralAotSkip(msg) ? 'warning' : 'error',
        message: msg,
      });
    }
  }
  return {
    catalogCount: applyRes.catalogCount,
    checked,
    matched,
    findings,
  };
};
