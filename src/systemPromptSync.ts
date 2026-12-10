import * as fs from 'node:fs/promises';
import * as path from 'path';
import matter from 'gray-matter';
import { downloadStringsFile } from './systemPromptDownload';
import { compareVersions } from './versionCompare';
export { compareVersions };
import {
  storeHashes,
  getPromptHash,
  readHashIndex,
  computeMD5Hash,
  type HashIndex,
} from './systemPromptHashIndex';
import chalk from 'chalk';
import { SYSTEM_PROMPTS_DIR, SYSTEM_REMINDERS_DIR } from './config';
import {
  listLayeredPromptFiles,
  listLayeredReminderFiles,
  readLayeredPromptFile,
  resolveOverlayDirs,
} from './promptLayers';
import { REMINDER_REGISTRY } from './patches/systemReminderOverrides';
import { debug, escapeNonAscii } from './utils';
import {
  generalizeExpressionIdentifiers,
  IDENTIFIER_SENTINEL,
} from './systemPromptExpressionIdentifiers';

/**
 * Scan every override .md in system-prompts/ and system-reminders/ for a
 * `shadows:` frontmatter list. An override declares the prompt ids it owns
 * via another mechanism (inline-blob region, system-reminders runtime
 * injection, or a wider named-prompt that overlaps the shadowed one).
 * Shadowed ids are skipped by syncPrompt (no auto-create) and by
 * applySystemPrompts (no iteration, no warning).
 *
 * Cached after first call within an apply; reset by clearShadowSetCache.
 */
const IO_CONCURRENCY = 48;

const runBounded = async <T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>
): Promise<void> => {
  if (items.length === 0) return;
  let next = 0;
  const count = Math.min(concurrency, items.length);
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (next < items.length) {
        const idx = next++;
        await worker(items[idx], idx);
      }
    })
  );
};

const shadowSetCache = new Map<string, Set<string>>();
export const loadShadowSet = async (
  overlayDirs: string[] = resolveOverlayDirs()
): Promise<Set<string>> => {
  const cacheKey = overlayDirs.join('\0');
  const cached = shadowSetCache.get(cacheKey);
  if (cached) return cached;
  const set = new Set<string>();
  const promptFiles = await listLayeredPromptFiles(
    SYSTEM_PROMPTS_DIR,
    overlayDirs
  );
  const reminderFiles = await listLayeredReminderFiles(
    SYSTEM_REMINDERS_DIR,
    overlayDirs
  );
  const winningPaths = [
    ...[...promptFiles.values()].map(entry => entry.fullPath),
    ...[...reminderFiles.values()].map(entry => entry.fullPath),
  ];
  await runBounded(winningPaths, IO_CONCURRENCY, async filePath => {
    let text: string;
    try {
      text = await fs.readFile(filePath, 'utf8');
    } catch {
      return;
    }
    for (const id of extractShadowsFromMarkdown(text)) {
      set.add(id);
    }
  });
  for (const injection of REMINDER_REGISTRY) {
    if (Array.isArray(injection.shadows)) {
      for (const id of injection.shadows) {
        if (typeof id === 'string' && id) set.add(id);
      }
    }
  }
  shadowSetCache.set(cacheKey, set);
  return set;
};
export const clearShadowSetCache = (): void => {
  shadowSetCache.clear();
};

/**
 * Prompt structure from strings-X.Y.Z.json files
 */
export interface StringsPrompt {
  name: string;
  id: string;
  description: string;
  pieces: string[];
  identifiers: number[]; // Can be numbers in JSON or strings when parsed
  identifierMap: Record<string, string>;
  version: string;
  /**
   * Platforms (Node `process.platform` values) whose build carries this
   * prompt, when it is NOT in every build. Anthropic ships the macOS
   * computer-use tool family in the darwin binary only; on 2.1.258 that was
   * 566 catalogued prompts a Linux apply could never find. Absent = all.
   */
  platforms?: string[];
  /**
   * Module path of the text asset this prompt is the whole document of (see
   * nativeTextAssets.ts). Absent for prompt text that lives in JS.
   */
  asset?: string;
}

/**
 * Structure of downloaded strings file
 */
export interface StringsFile {
  version: string;
  prompts: StringsPrompt[];
}

/**
 * Markdown file frontmatter structure (what users see and edit)
 */
export interface MarkdownPrompt {
  name: string;
  description: string;
  ccVersion: string; // CC version this prompt is based on
  variables?: string[]; // Available variables extracted from identifierMap
  content: string; // The actual prompt content with ${VARIABLE_NAME} placeholders
  /**
   * Line offset of the first content line within the original markdown file.
   * This counts how many lines (including frontmatter and delimiters) appear
   * before the first character of `content`, so we can map content-relative
   * line numbers back to real file line numbers when reporting errors.
   */
  contentLineOffset: number;
}

/**
 * Result of syncing a single prompt
 */
export interface SyncResult {
  id: string;
  name: string;
  description: string;
  action: 'created' | 'updated' | 'skipped' | 'conflict';
  oldVersion?: string;
  newVersion: string;
  diffHtmlPath?: string;
}

/**
 * Overall sync results
 */
export interface SyncSummary {
  ccVersion: string;
  results: SyncResult[];
}

/**
 * Parses markdown file with YAML frontmatter using gray-matter
 * Uses HTML comment delimiters to avoid conflicts with markdown content
 */
interface ParsedFrontmatter {
  data: Record<string, unknown>;
  content: string;
  contentStartIndex?: number;
}

const YAML_SCALAR_UNSAFE =
  /^(?:['"[{|>}&*!?:,%@`#?-]|true$|false$|yes$|no$|on$|off$|null$|~$|-?\d+(?:\.\d+)?$)/i;

const tryFastParseFrontmatter = (
  markdown: string
): ParsedFrontmatter | null => {
  if (markdown.charCodeAt(0) === 0xfeff) {
    return null;
  }
  if (!markdown.startsWith('<!--')) {
    return { data: {}, content: markdown, contentStartIndex: 0 };
  }
  let start = 4;
  if (markdown[start] === '\r' && markdown[start + 1] === '\n') start += 2;
  else if (markdown[start] === '\n') start += 1;
  else return null;

  const closeIdx = markdown.indexOf('\n-->', start);
  if (closeIdx === -1) return null;
  let afterClose = closeIdx + 4;
  if (markdown[afterClose] === '\r' && markdown[afterClose + 1] === '\n') {
    afterClose += 2;
  } else if (markdown[afterClose] === '\n') {
    afterClose += 1;
  } else if (afterClose !== markdown.length) {
    return null;
  }

  const yamlEnd =
    closeIdx > start && markdown[closeIdx - 1] === '\r'
      ? closeIdx - 1
      : closeIdx;
  const yamlBlock = markdown.slice(start, yamlEnd);
  const data: Record<string, unknown> = {};
  let currentListKey: string | null = null;
  let currentList: string[] | null = null;

  const lines = yamlBlock.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '') continue;
    if (line.startsWith('  - ') || line.startsWith('- ')) {
      if (!currentListKey || !currentList) return null;
      const item = line.slice(line.startsWith('  - ') ? 4 : 2);
      if (
        !item ||
        YAML_SCALAR_UNSAFE.test(item) ||
        item.includes(': ') ||
        item.includes(' #') ||
        item !== item.trim()
      ) {
        return null;
      }
      currentList.push(item);
      continue;
    }
    const colon = line.indexOf(':');
    if (colon <= 0 || line[0] === ' ' || line[0] === '\t') return null;
    const key = line.slice(0, colon);
    if (!/^[A-Za-z0-9_-]+$/.test(key)) return null;
    const rest = line.slice(colon + 1);
    if (rest === '' || rest === ' ') {
      currentListKey = key;
      currentList = [];
      data[key] = currentList;
      continue;
    }
    if (rest[0] !== ' ') return null;
    const val = rest.slice(1);
    currentListKey = null;
    currentList = null;
    if (val === "''" || val === '""') {
      data[key] = '';
      continue;
    }
    if (val.startsWith("'") && val.endsWith("'") && val.length >= 2) {
      const inner = val.slice(1, -1);
      if (inner.includes("'")) return null;
      data[key] = inner;
      continue;
    }
    if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
      const inner = val.slice(1, -1);
      if (inner.includes('"') || inner.includes('\\')) return null;
      data[key] = inner;
      continue;
    }
    if (
      !val ||
      YAML_SCALAR_UNSAFE.test(val) ||
      val.includes(': ') ||
      val.includes(' #') ||
      val.endsWith(':') ||
      val !== val.trim()
    ) {
      return null;
    }
    data[key] = val;
  }

  return {
    data,
    content: markdown.slice(afterClose),
    contentStartIndex: afterClose,
  };
};

const parseFrontmatter = (markdown: string): ParsedFrontmatter => {
  const fast = tryFastParseFrontmatter(markdown);
  if (fast) return fast;
  return matter(markdown, {
    delimiters: ['<!--', '-->'],
  });
};

export const extractShadowsFromMarkdown = (text: string): string[] => {
  if (!text.includes('shadows:')) return [];
  const parsed = parseFrontmatter(text);
  const shadows = parsed.data?.shadows;
  if (!Array.isArray(shadows)) return [];
  const out: string[] = [];
  for (const id of shadows) {
    if (typeof id === 'string' && id) out.push(id);
  }
  return out;
};

export const parseMarkdownPrompt = (markdown: string): MarkdownPrompt =>
  markdownPromptFrom(markdown, parseFrontmatter(markdown));

const markdownPromptFrom = (
  markdown: string,
  parsed: ParsedFrontmatter
): MarkdownPrompt => {
  const { name, description, ccVersion, variables } = parsed.data;

  // Compute how many lines appear before the start of parsed.content in the
  // original markdown. This lets us translate content-relative line numbers
  // (starting at 1 for the first line of `parsed.content.trim()`) back to
  // absolute file line numbers for error reporting.
  let contentLineOffset = 0;
  const contentIndex =
    parsed.contentStartIndex !== undefined
      ? parsed.contentStartIndex
      : markdown.indexOf(parsed.content);
  if (contentIndex > 0) {
    for (let i = 0; i < contentIndex; i++) {
      if (markdown.charCodeAt(i) === 10) contentLineOffset++;
    }
  }

  return {
    name: (name as string) || '',
    description: (description as string) || '',
    ccVersion: (ccVersion as string) || '',
    variables: (variables as string[]) || [],
    content: parsed.content,
    contentLineOffset,
  };
};

/**
 * `matter.stringify(content, ...)` re-parses `content` before writing it. When
 * the body itself opens with the `<!--` delimiter — CC 2.1.206's artifact
 * `template.html` fragments start with `<!-- Artifact-tool body fragment ... -->`
 * — gray-matter reads that comment as the file's front-matter and then treats
 * the remainder of its first line as an engine name, throwing
 * `gray-matter engine "..." is not registered`.
 *
 * Emitting the header from an EMPTY body sidesteps the re-parse and produces
 * byte-identical output for every ordinary body, so this is safe to use at
 * every call site.
 */
export const stringifyPromptMarkdown = (
  content: string,
  frontmatterData: Record<string, unknown>
): string => {
  const header = matter
    .stringify('', frontmatterData, { delimiters: ['<!--', '-->'] })
    .replace(/\n$/, '');
  // gray-matter appends a trailing newline only when the body lacks one.
  return header + (content.endsWith('\n') ? content : content + '\n');
};

/**
 * Generates markdown file content from a prompt using gray-matter
 * Uses HTML comment delimiters to avoid conflicts with markdown content
 */
export const generateMarkdownFromPrompt = (
  prompt: StringsPrompt,
  customContent?: string,
  extraFrontmatter?: Record<string, unknown>
): string => {
  // Reconstruct content from pieces or use custom content
  const content =
    customContent ||
    reconstructContentFromPieces(
      prompt.pieces,
      prompt.identifiers,
      prompt.identifierMap
    );

  // Extract unique variables from identifierMap
  const variables =
    Object.keys(prompt.identifierMap).length > 0
      ? [...new Set(Object.values(prompt.identifierMap))]
      : undefined;

  // Build frontmatter data. Canonical fields always come first; extra
  // fields (shadows, etc.) are preserved verbatim from the existing file.
  const frontmatterData: Record<string, unknown> = {
    name: prompt.name,
    description: prompt.description,
    ccVersion: prompt.version,
  };

  if (variables && variables.length > 0) {
    frontmatterData.variables = variables;
  }

  if (extraFrontmatter) {
    for (const [k, v] of Object.entries(extraFrontmatter)) {
      if (k in frontmatterData) continue;
      frontmatterData[k] = v;
    }
  }

  return stringifyPromptMarkdown(content, frontmatterData);
};

/**
 * Reads an existing override .md and returns any frontmatter fields that
 * aren't part of the canonical generated set (name, description, ccVersion,
 * variables). Used by syncPrompt to round-trip custom fields like `shadows:`
 * through the regenerate-on-version-bump path.
 */
const readCustomFrontmatter = async (
  promptId: string
): Promise<Record<string, unknown>> => {
  const out: Record<string, unknown> = {};
  try {
    const filePath = getPromptFilePath(promptId);
    const text = await fs.readFile(filePath, 'utf8');
    const parsed = matter(text, { delimiters: ['<!--', '-->'] });
    const canonical = new Set([
      'name',
      'description',
      'ccVersion',
      'variables',
    ]);
    for (const [k, v] of Object.entries(parsed.data)) {
      if (!canonical.has(k)) out[k] = v;
    }
  } catch {
    // No existing file or unreadable — nothing to preserve.
  }
  return out;
};

/**
 * Reconstructs full content string from pieces array with ${HUMAN_NAME} placeholders
 */
export const reconstructContentFromPieces = (
  pieces: string[],
  identifiers: (number | string)[],
  identifierMap: Record<string, string>
): string => {
  let result = '';

  for (let i = 0; i < pieces.length; i++) {
    result += pieces[i];

    // Add the identifier placeholder if there's a corresponding identifier
    if (i < identifiers.length) {
      const labelIndex = identifiers[i];
      const humanName =
        identifierMap[String(labelIndex)] || `UNKNOWN_${labelIndex}`;
      result += humanName;
    }
  }

  return result;
};

/**
 * Gets the markdown file path for a prompt (using name, not id)
 */
export const getPromptFilePath = (promptId: string): string => {
  return path.join(SYSTEM_PROMPTS_DIR, `${promptId}.md`);
};

/**
 * Checks if a markdown file exists for a prompt
 */
export const promptFileExists = async (promptId: string): Promise<boolean> => {
  try {
    await fs.access(getPromptFilePath(promptId));
    return true;
  } catch {
    return false;
  }
};

/**
 * Reads a markdown prompt file
 */
export const readPromptFile = async (
  promptId: string
): Promise<MarkdownPrompt> => {
  const filePath = getPromptFilePath(promptId);
  const content = await fs.readFile(filePath, 'utf-8');
  return parseMarkdownPrompt(content);
};

/**
 * Writes a markdown prompt file
 */
export const writePromptFile = async (
  promptId: string,
  content: string
): Promise<void> => {
  const filePath = getPromptFilePath(promptId);
  await fs.writeFile(filePath, content, 'utf-8');
};

/**
 * Updates variables list in a markdown file's frontmatter
 * This ensures the file always has the latest available variables
 */
export const updateVariables = async (
  promptId: string,
  newIdentifierMap: Record<string, string>
): Promise<void> => {
  const filePath = getPromptFilePath(promptId);
  const markdown = await fs.readFile(filePath, 'utf-8');
  await writeVariables(
    promptId,
    markdown,
    parseFrontmatter(markdown),
    newIdentifierMap
  );
};

const writeVariables = async (
  promptId: string,
  markdown: string,
  parsed: ParsedFrontmatter,
  newIdentifierMap: Record<string, string>
): Promise<void> => {
  // Extract unique variables from identifierMap
  const variables =
    Object.keys(newIdentifierMap).length > 0
      ? [...new Set(Object.values(newIdentifierMap))]
      : undefined;

  const existingVars = Array.isArray(parsed.data.variables)
    ? parsed.data.variables
    : undefined;
  const targetLen = variables?.length ?? 0;
  const existingLen = existingVars?.length ?? 0;
  if (targetLen === existingLen) {
    let same = true;
    for (let i = 0; i < targetLen; i++) {
      if (existingVars![i] !== variables![i]) {
        same = false;
        break;
      }
    }
    if (same) return;
  }

  // Update frontmatter with new variables. Preserve any custom fields
  // (shadows, inlineBlobAnchor, etc.) that aren't part of the canonical set.
  const canonicalKeys = new Set([
    'name',
    'description',
    'ccVersion',
    'variables',
  ]);
  const updatedData: Record<string, unknown> = {
    name: parsed.data.name,
    description: parsed.data.description,
    ccVersion: parsed.data.ccVersion,
  };

  if (variables && variables.length > 0) {
    updatedData.variables = variables;
  }

  for (const [k, v] of Object.entries(parsed.data)) {
    if (!canonicalKeys.has(k)) updatedData[k] = v;
  }

  const updatedMarkdown = stringifyPromptMarkdown(parsed.content, updatedData);
  if (updatedMarkdown === markdown) return;
  await writePromptFile(promptId, updatedMarkdown);
};

/**
 * Computes word-level diff for a single line
 * Returns HTML with <mark> tags around changed words
 */
const computeWordDiff = (
  oldText: string,
  newText: string
): { oldHtml: string; newHtml: string } => {
  // Split by word boundaries while preserving whitespace
  const tokenize = (text: string): string[] => {
    return text.split(/(\s+)/);
  };

  const oldTokens = tokenize(oldText);
  const newTokens = tokenize(newText);

  // Build LCS matrix for tokens
  const m = oldTokens.length;
  const n = newTokens.length;
  const lcs: number[][] = Array(m + 1)
    .fill(0)
    .map(() => Array(n + 1).fill(0));

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      if (oldTokens[i - 1] === newTokens[j - 1]) {
        lcs[i][j] = lcs[i - 1][j - 1] + 1;
      } else {
        lcs[i][j] = Math.max(lcs[i - 1][j], lcs[i][j - 1]);
      }
    }
  }

  // Backtrack to identify changed tokens
  const oldChanged: boolean[] = Array(m).fill(false);
  const newChanged: boolean[] = Array(n).fill(false);
  let i = m;
  let j = n;

  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && oldTokens[i - 1] === newTokens[j - 1]) {
      i--;
      j--;
    } else if (j > 0 && (i === 0 || lcs[i][j - 1] >= lcs[i - 1][j])) {
      newChanged[j - 1] = true;
      j--;
    } else if (i > 0) {
      oldChanged[i - 1] = true;
      i--;
    }
  }

  // Build HTML with highlights
  const escapeHtml = (text: string) =>
    text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');

  let oldHtml = '';
  for (let k = 0; k < oldTokens.length; k++) {
    const token = escapeHtml(oldTokens[k]);
    oldHtml += oldChanged[k] ? `<mark>${token}</mark>` : token;
  }

  let newHtml = '';
  for (let k = 0; k < newTokens.length; k++) {
    const token = escapeHtml(newTokens[k]);
    newHtml += newChanged[k] ? `<mark>${token}</mark>` : token;
  }

  return { oldHtml, newHtml };
};

/**
 * Simple LCS-based diff algorithm to compute line differences
 */
const computeDiff = (
  oldLines: string[],
  newLines: string[]
): Array<{
  type: 'unchanged' | 'removed' | 'added' | 'modified';
  line: string;
  oldLineNo?: number;
  newLineNo?: number;
  oldHtml?: string;
  newHtml?: string;
}> => {
  // Build LCS (Longest Common Subsequence) matrix
  const m = oldLines.length;
  const n = newLines.length;
  const lcs: number[][] = Array(m + 1)
    .fill(0)
    .map(() => Array(n + 1).fill(0));

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      if (oldLines[i - 1] === newLines[j - 1]) {
        lcs[i][j] = lcs[i - 1][j - 1] + 1;
      } else {
        lcs[i][j] = Math.max(lcs[i - 1][j], lcs[i][j - 1]);
      }
    }
  }

  // Backtrack to build diff with word-level highlighting
  const diff: Array<{
    type: 'unchanged' | 'removed' | 'added' | 'modified';
    line: string;
    oldLineNo?: number;
    newLineNo?: number;
    oldHtml?: string;
    newHtml?: string;
  }> = [];
  let i = m;
  let j = n;

  const tempDiff: Array<{
    type: 'unchanged' | 'removed' | 'added';
    line: string;
    oldLineNo?: number;
    newLineNo?: number;
  }> = [];

  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && oldLines[i - 1] === newLines[j - 1]) {
      tempDiff.unshift({
        type: 'unchanged',
        line: oldLines[i - 1],
        oldLineNo: i,
        newLineNo: j,
      });
      i--;
      j--;
    } else if (j > 0 && (i === 0 || lcs[i][j - 1] >= lcs[i - 1][j])) {
      tempDiff.unshift({ type: 'added', line: newLines[j - 1], newLineNo: j });
      j--;
    } else if (i > 0) {
      tempDiff.unshift({
        type: 'removed',
        line: oldLines[i - 1],
        oldLineNo: i,
      });
      i--;
    }
  }

  // Post-process to detect modified lines (adjacent removed+added pairs)
  for (let k = 0; k < tempDiff.length; k++) {
    const current = tempDiff[k];
    const next = tempDiff[k + 1];

    if (current.type === 'removed' && next?.type === 'added') {
      // Adjacent removed/added = modified line with word diff
      const wordDiff = computeWordDiff(current.line, next.line);
      diff.push({
        type: 'modified',
        line: current.line,
        oldLineNo: current.oldLineNo,
        newLineNo: next.newLineNo,
        oldHtml: wordDiff.oldHtml,
        newHtml: wordDiff.newHtml,
      });
      k++; // Skip next since we consumed it
    } else {
      diff.push(current);
    }
  }

  return diff;
};

/**
 * Generates an HTML diff file showing differences between old and new versions
 * Shows TWO diffs side-by-side:
 * - Left: oldcc ↔ user customizations (what the user changed)
 * - Right: oldcc ↔ newcc (what changed upstream)
 * Returns the path to the generated HTML file
 */
export const generateDiffHtml = async (
  promptId: string,
  promptName: string,
  oldBaselineContent: string,
  userContent: string,
  newBaselineContent: string,
  oldVersion: string,
  newVersion: string,
  markdownFilePath: string
): Promise<string> => {
  const oldBaselineLines = oldBaselineContent.split('\n');
  const userLines = userContent.split('\n');
  const newBaselineLines = newBaselineContent.split('\n');

  const escapeHtml = (text: string) =>
    text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');

  // Compute BOTH diffs
  const userDiff = computeDiff(oldBaselineLines, userLines); // oldcc -> user
  const upstreamDiff = computeDiff(oldBaselineLines, newBaselineLines); // oldcc -> newcc

  // Generate left diff HTML (user customizations)
  let userDiffHtml = '';
  for (const entry of userDiff) {
    const escapedLine = escapeHtml(entry.line);
    if (entry.type === 'modified') {
      // Show both old and new lines with word-level highlighting
      const oldLineNum = entry.oldLineNo
        ? String(entry.oldLineNo).padStart(4, ' ')
        : '    ';
      const newLineNum = entry.newLineNo
        ? String(entry.newLineNo).padStart(4, ' ')
        : '    ';
      userDiffHtml += `<div class="line removed"><span class="line-num">${oldLineNum}</span><span class="prefix">- </span>${entry.oldHtml}</div>\n`;
      userDiffHtml += `<div class="line added"><span class="line-num">${newLineNum}</span><span class="prefix">+ </span>${entry.newHtml}</div>\n`;
    } else if (entry.type === 'removed') {
      const lineNum = entry.oldLineNo
        ? String(entry.oldLineNo).padStart(4, ' ')
        : '    ';
      userDiffHtml += `<div class="line removed"><span class="line-num">${lineNum}</span><span class="prefix">- </span>${escapedLine}</div>\n`;
    } else if (entry.type === 'added') {
      const lineNum = entry.newLineNo
        ? String(entry.newLineNo).padStart(4, ' ')
        : '    ';
      userDiffHtml += `<div class="line added"><span class="line-num">${lineNum}</span><span class="prefix">+ </span>${escapedLine}</div>\n`;
    } else {
      const oldLineNum = entry.oldLineNo
        ? String(entry.oldLineNo).padStart(4, ' ')
        : '    ';
      const newLineNum = entry.newLineNo
        ? String(entry.newLineNo).padStart(4, ' ')
        : '    ';
      userDiffHtml += `<div class="line unchanged"><span class="line-num">${oldLineNum} ${newLineNum}</span><span class="prefix">  </span>${escapedLine}</div>\n`;
    }
  }

  // Generate right diff HTML (upstream changes)
  let upstreamDiffHtml = '';
  for (const entry of upstreamDiff) {
    const escapedLine = escapeHtml(entry.line);
    if (entry.type === 'modified') {
      // Show both old and new lines with word-level highlighting
      const oldLineNum = entry.oldLineNo
        ? String(entry.oldLineNo).padStart(4, ' ')
        : '    ';
      const newLineNum = entry.newLineNo
        ? String(entry.newLineNo).padStart(4, ' ')
        : '    ';
      upstreamDiffHtml += `<div class="line removed"><span class="line-num">${oldLineNum}</span><span class="prefix">- </span>${entry.oldHtml}</div>\n`;
      upstreamDiffHtml += `<div class="line added"><span class="line-num">${newLineNum}</span><span class="prefix">+ </span>${entry.newHtml}</div>\n`;
    } else if (entry.type === 'removed') {
      const lineNum = entry.oldLineNo
        ? String(entry.oldLineNo).padStart(4, ' ')
        : '    ';
      upstreamDiffHtml += `<div class="line removed"><span class="line-num">${lineNum}</span><span class="prefix">- </span>${escapedLine}</div>\n`;
    } else if (entry.type === 'added') {
      const lineNum = entry.newLineNo
        ? String(entry.newLineNo).padStart(4, ' ')
        : '    ';
      upstreamDiffHtml += `<div class="line added"><span class="line-num">${lineNum}</span><span class="prefix">+ </span>${escapedLine}</div>\n`;
    } else {
      const oldLineNum = entry.oldLineNo
        ? String(entry.oldLineNo).padStart(4, ' ')
        : '    ';
      const newLineNum = entry.newLineNo
        ? String(entry.newLineNo).padStart(4, ' ')
        : '    ';
      upstreamDiffHtml += `<div class="line unchanged"><span class="line-num">${oldLineNum} ${newLineNum}</span><span class="prefix">  </span>${escapedLine}</div>\n`;
    }
  }

  const diffHtml = `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <title>Diff: ${escapeHtml(promptName)} (${escapeHtml(promptId)})</title>
  <style>
    body {
      font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif;
      margin: 0;
      padding: 20px;
      background: #f5f5f5;
    }
    .header {
      background: white;
      padding: 20px;
      border-radius: 8px;
      margin-bottom: 20px;
      box-shadow: 0 2px 4px rgba(0,0,0,0.1);
    }
    h1 {
      margin: 0 0 10px 0;
      color: #333;
    }
    .version-info {
      color: #666;
      font-size: 14px;
    }
    .warning {
      background: #fff3cd;
      border-left: 4px solid #ffc107;
      padding: 15px;
      margin-bottom: 20px;
      border-radius: 4px;
    }
    .warning code {
      background: rgba(0,0,0,0.1);
      padding: 2px 6px;
      border-radius: 3px;
      font-family: 'Consolas', 'Monaco', monospace;
      font-size: 13px;
    }
    .diff-panels {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 20px;
      margin-bottom: 20px;
    }
    .diff-container {
      background: white;
      border-radius: 8px;
      overflow: hidden;
      box-shadow: 0 2px 4px rgba(0,0,0,0.1);
    }
    .diff-header {
      background: #f8f9fa;
      padding: 12px 15px;
      font-weight: bold;
      border-bottom: 2px solid #dee2e6;
      font-family: 'Consolas', 'Monaco', monospace;
      font-size: 14px;
    }
    .diff-content {
      padding: 0;
      font-family: 'Consolas', 'Monaco', monospace;
      font-size: 13px;
      line-height: 1.5;
      overflow-x: auto;
      max-height: 600px;
      overflow-y: auto;
    }
    .line {
      padding: 2px 10px;
      white-space: pre-wrap;
      word-wrap: break-word;
    }
    .line .line-num {
      display: inline-block;
      min-width: 50px;
      margin-right: 10px;
      color: #6a737d;
      text-align: right;
      user-select: none;
      font-size: 12px;
    }
    .line .prefix {
      display: inline-block;
      width: 20px;
      font-weight: bold;
      user-select: none;
    }
    .removed {
      background: #ffebe9;
      color: #24292e;
    }
    .removed .prefix {
      color: #d73a49;
    }
    .added {
      background: #e6ffed;
      color: #24292e;
    }
    .added .prefix {
      color: #22863a;
    }
    .unchanged {
      background: #ffffff;
      color: #24292e;
    }
    .unchanged .prefix {
      color: #6a737d;
    }
    mark {
      background: rgba(255, 200, 0, 0.4);
      padding: 0;
      border-radius: 2px;
    }
    .removed mark {
      background: rgba(215, 58, 73, 0.3);
    }
    .added mark {
      background: rgba(34, 134, 58, 0.3);
    }
    @media (max-width: 1200px) {
      .diff-panels {
        grid-template-columns: 1fr;
      }
    }
  </style>
</head>
<body>
  <div class="header">
    <h1>${escapeHtml(promptName)}</h1>
    <div class="version-info">
      <strong>Old Version:</strong> ${escapeHtml(oldVersion)} →
      <strong>New Version:</strong> ${escapeHtml(newVersion)}
    </div>
  </div>

  <div class="warning">
    <strong>⚠️ Version Mismatch Warning</strong><br>
    Your customized prompt file is based on version ${escapeHtml(oldVersion)},
    but Claude Code is now using version ${escapeHtml(newVersion)}.
    Review the differences below to understand both your customizations and the upstream changes.<br><br>
    <strong>File:</strong> <code>${escapeHtml(markdownFilePath)}</code><br><br>
    When you're done reviewing, update the <code>ccVersion</code> in the file to <strong>${escapeHtml(newVersion)}</strong>.
  </div>

  <div class="diff-panels">
    <div class="diff-container">
      <div class="diff-header">Your Customizations (v${escapeHtml(oldVersion)} → User)</div>
      <div class="diff-content">
${userDiffHtml}      </div>
    </div>

    <div class="diff-container">
      <div class="diff-header">Upstream Changes (v${escapeHtml(oldVersion)} → v${escapeHtml(newVersion)})</div>
      <div class="diff-content">
${upstreamDiffHtml}      </div>
    </div>
  </div>
</body>
</html>`;

  // Save to system prompts directory
  const htmlPath = path.join(SYSTEM_PROMPTS_DIR, `${promptId}.diff.html`);
  await fs.writeFile(htmlPath, diffHtml, 'utf-8');

  return htmlPath;
};

/**
 * Syncs a single prompt file with the current CC version
 * Similar to ensurePromptFile in config.ts but with version tracking
 */
interface SyncContext {
  shadowSet: Set<string>;
  existingFiles?: Set<string>;
  hashIndex?: HashIndex;
}

export const syncPrompt = async (
  prompt: StringsPrompt,
  ctx?: SyncContext
): Promise<SyncResult> => {
  const result: SyncResult = {
    id: prompt.id,
    name: prompt.name,
    description: prompt.description,
    action: 'skipped',
    newVersion: prompt.version,
  };

  // Skip prompts another override declares as shadowed — those ids are
  // delivered to the binary by inline-blob, system-reminders, or a wider
  // named-prompt that consumes the same region. Auto-creating them here
  // would just resurrect the dead duplicate every apply.
  const shadowSet = ctx?.shadowSet ?? (await loadShadowSet());
  if (shadowSet.has(prompt.id)) {
    result.action = 'skipped';
    return result;
  }

  const fileExists = ctx?.existingFiles
    ? ctx.existingFiles.has(`${prompt.id}.md`)
    : await promptFileExists(prompt.id);

  // File doesn't exist - create it. Skip only when name is empty (the
  // patcher reads markdown by id and needs the prompt itself to be
  // identifiable). Partially-extracted prompts with empty identifierMap
  // values are now safe to auto-create: reconstructContentFromPieces emits
  // `${UNKNOWN_<idx>}` placeholders and applyIdentifierMapping back-
  // substitutes them with the captured cli.js vars, so the override round-
  // trips cleanly as passthrough.
  if (!fileExists) {
    if (!prompt.name) {
      result.action = 'skipped';
      return result;
    }
    const markdown = generateMarkdownFromPrompt(prompt);
    await writePromptFile(prompt.id, markdown);
    ctx?.existingFiles?.add(`${prompt.id}.md`);
    result.action = 'created';
    return result;
  }

  // File exists - read and update
  const markdown = await fs.readFile(getPromptFilePath(prompt.id), 'utf-8');
  const parsed = parseFrontmatter(markdown);
  const existingFile = markdownPromptFrom(markdown, parsed);
  result.oldVersion = existingFile.ccVersion;

  // Always update variables list
  await writeVariables(prompt.id, markdown, parsed, prompt.identifierMap);

  // Check version comparison
  if (existingFile.ccVersion && prompt.version) {
    const versionComparison = compareVersions(
      existingFile.ccVersion,
      prompt.version
    );

    if (versionComparison === 0) {
      // Same version - already updated above
      result.action = 'skipped';
      return result;
    }

    if (versionComparison != 0) {
      // User's file is based on an older version
      // Check if the user has modified the content
      const oldHash = ctx?.hashIndex
        ? ctx.hashIndex[`${prompt.id}-${existingFile.ccVersion}`]
        : await getPromptHash(prompt.id, existingFile.ccVersion);
      const currentHash = computeMD5Hash(existingFile.content);
      const isModified = !oldHash || oldHash !== currentHash;

      if (isModified) {
        // User has modified the file
        result.action = 'conflict';

        // Get the old baseline content (unmodified version from old CC version)
        // We need to reconstruct what the old version looked like
        // For now, we'll fetch the old strings file to get the baseline
        let oldBaselineContent = existingFile.content; // Default fallback
        try {
          const oldStringsFile = await downloadStringsFile(
            existingFile.ccVersion
          );
          const oldPrompt = oldStringsFile.prompts.find(
            p => p.id === prompt.id
          );

          if (oldPrompt) {
            oldBaselineContent = reconstructContentFromPieces(
              oldPrompt.pieces,
              oldPrompt.identifiers,
              oldPrompt.identifierMap
            );
          }
        } catch {
          // If we can't download the old version, just use existing content as baseline
          console.log(
            chalk.yellow(
              `Warning: Could not fetch old version ${existingFile.ccVersion} for comparison. Using current file as baseline.`
            )
          );
        }

        // Get the new baseline content
        const newBaselineContent = reconstructContentFromPieces(
          prompt.pieces,
          prompt.identifiers,
          prompt.identifierMap
        );

        const markdownFilePath = getPromptFilePath(prompt.id);
        const diffPath = await generateDiffHtml(
          prompt.id,
          prompt.name,
          oldBaselineContent,
          existingFile.content, // User's current content
          newBaselineContent,
          existingFile.ccVersion,
          prompt.version,
          markdownFilePath
        );
        result.diffHtmlPath = diffPath;
      } else {
        // User has NOT modified the file - automatically upgrade it
        const customFm = await readCustomFrontmatter(prompt.id);
        const newMarkdown = generateMarkdownFromPrompt(
          prompt,
          undefined,
          customFm
        );
        await writePromptFile(prompt.id, newMarkdown);
        result.action = 'updated';
      }
    }
  }

  return result;
};

/**
 * Main sync function - downloads strings for current CC version and syncs all prompts
 */
export const syncSystemPrompts = async (
  ccVersion: string
): Promise<SyncSummary> => {
  const summary: SyncSummary = {
    ccVersion,
    results: [],
  };
  if (process.env.TWEAKCC_SKIP_SYNC === '1') {
    return summary;
  }

  // Download strings file for current CC version
  const stringsFile = await downloadStringsFile(ccVersion);

  // Store hashes for all prompts in this version
  await storeHashes(stringsFile);

  // Ensure system prompts directory exists
  await fs.mkdir(SYSTEM_PROMPTS_DIR, { recursive: true });

  let existingFiles: Set<string> | undefined;
  try {
    const dirEntries = await fs.readdir(SYSTEM_PROMPTS_DIR);
    if (Array.isArray(dirEntries)) {
      existingFiles = new Set(dirEntries);
    }
  } catch {
    existingFiles = undefined;
  }
  let hashIndex: HashIndex | undefined;
  try {
    hashIndex = await readHashIndex();
  } catch {
    hashIndex = undefined;
  }
  const shadowSet = await loadShadowSet();
  const ctx: SyncContext = { shadowSet, existingFiles, hashIndex };

  const ordered = new Array<SyncResult | null>(stringsFile.prompts.length).fill(
    null
  );
  const byPromptId = new Map<
    string,
    Array<{ prompt: StringsPrompt; idx: number }>
  >();
  for (let idx = 0; idx < stringsFile.prompts.length; idx++) {
    const prompt = stringsFile.prompts[idx];
    let group = byPromptId.get(prompt.id);
    if (!group) {
      group = [];
      byPromptId.set(prompt.id, group);
    }
    group.push({ prompt, idx });
  }
  await runBounded([...byPromptId.values()], IO_CONCURRENCY, async group => {
    for (const { prompt, idx } of group) {
      try {
        ordered[idx] = await syncPrompt(prompt, ctx);
      } catch (error) {
        // Keep going: rethrowing aborted the whole loop, so a single malformed
        // prompt silently left every later prompt without its override .md (and
        // the apply then logged an ENOENT per missing file instead of naming the
        // real cause). Report this prompt and sync the rest.
        console.log(
          chalk.red(
            `Failed to sync prompt ${prompt.id}: ${
              error instanceof Error ? error.message : String(error)
            }`
          )
        );
      }
    }
  });
  for (const res of ordered) {
    if (res) summary.results.push(res);
  }

  return summary;
};

// Global cache for downloaded strings file to avoid multiple downloads
// This is loaded once at app startup and reused throughout the session
let globalStringsFile: StringsFile | null = null;
let globalCachedVersion: string | null = null;

/**
 * Preloads the strings file for a given version into global cache
 * Should be called once at app startup
 * Returns an object with success status and optional error message
 * @param version - Version string to preload
 */
export const preloadStringsFile = async (
  version: string
): Promise<{ success: boolean; errorMessage?: string }> => {
  try {
    const stringsFile = await downloadStringsFile(version);
    globalStringsFile = stringsFile;
    globalCachedVersion = version;
    return { success: true };
  } catch (error) {
    // If download fails, just leave global cache as null
    globalStringsFile = null;
    globalCachedVersion = null;

    // Return the error message for display
    if (error instanceof Error) {
      return { success: false, errorMessage: error.message };
    }
    return {
      success: false,
      errorMessage: 'Unknown error occurred while downloading system prompts',
    };
  }
};

/**
 * Canonical pristine bodies per prompt id for a CC version.
 *
 * One id can hold several DISTINCT bodies when it occupies multiple binary
 * sites with different shapes, hence a Set per id. Built with
 * `reconstructContentFromPieces` — never re-derive it inline: the `${` and `}`
 * already live inside the pieces (so the BARE label is appended) and the map
 * key is `identifiers[i]`, not `i`. Getting either wrong silently makes most
 * prompts un-matchable.
 */
export const pristineBodiesById = async (
  version: string
): Promise<Map<string, Set<string>>> => {
  const file =
    globalStringsFile && globalCachedVersion === version
      ? globalStringsFile
      : await downloadStringsFile(version);
  const out = new Map<string, Set<string>>();
  for (const prompt of file.prompts) {
    if (!prompt.id) continue;
    let bodies = out.get(prompt.id);
    if (!bodies) {
      bodies = new Set<string>();
      out.set(prompt.id, bodies);
    }
    bodies.add(
      reconstructContentFromPieces(
        prompt.pieces,
        prompt.identifiers,
        prompt.identifierMap
      )
    );
  }
  return out;
};

/**
 * System prompt definition for listing
 */
export interface SystemPromptDefinition {
  id: string;
  name: string;
  description: string;
}

/**
 * Returns the list of all available system prompts for a given CC version.
 * Requires preloadStringsFile to be called first.
 * Used by --list-system-prompts flag.
 */
export const getSystemPromptDefinitions = ():
  | SystemPromptDefinition[]
  | null => {
  if (!globalStringsFile) {
    return null;
  }

  return globalStringsFile.prompts.map(prompt => ({
    id: prompt.id,
    name: prompt.name,
    description: prompt.description,
  }));
};

/**
 * Builds a regex pattern from pieces array that will match the original content in cli.js.
 * The regex captures the actual variable names used in the current CC version.
 *
 * Pieces are split at identifier boundaries, so:
 * - pieces[i] contains text ending with ${ (or no ${ for last piece)
 * - identifier appears between pieces[i] and pieces[i+1]
 * - pieces[i+1] starts with text after the identifier (e.g., .method(), }, etc.)
 *
 * We only capture the bare identifier, not the surrounding ${} or any method calls.
 */
const hexAlt = (hex: string): string =>
  hex
    .split('')
    .map(c => (/[a-f]/i.test(c) ? `[${c.toLowerCase()}${c.toUpperCase()}]` : c))
    .join('');

/**
 * Converts non-ASCII characters to regex alternations that match every JS
 * source-escape form a bundler may emit for that codepoint:
 *   - literal character    (e.g. ×)
 *   - \uXXXX               (any codepoint)
 *   - \xHH                 (codepoints <= 0xff only)
 * Hex letters match case-insensitively because Anthropic's bundler is
 * inconsistent across forms (\xD7 uppercase, — lowercase).
 */
const escapeNonAsciiForRegex = (text: string): string => {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[^\x00-\x7F]/g, char => {
    const codePoint = char.charCodeAt(0);
    const literal = char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const uForm = `\\\\u${hexAlt(codePoint.toString(16).padStart(4, '0'))}`;
    const alts = [literal, uForm];
    if (codePoint <= 0xff) {
      alts.push(`\\\\x${hexAlt(codePoint.toString(16).padStart(2, '0'))}`);
    }
    return `(?:${alts.join('|')})`;
  });
};

/**
 * Converts non-ASCII characters to Unicode escape sequences (\uXXXX).
 * Used when writing prompts back to cli.js for environments that only support ASCII.
 * MUST run after any delimiter-specific backslash escaping (the '"'/"'" paths
 * double every backslash), or the escapes it emits get doubled into literal
 * `\\uXXXX` text in the binary.
 */
export const escapeNonAsciiChars = (text: string): string =>
  escapeNonAscii(text);

export const buildSearchRegexFromPieces = (
  pieces: string[],
  ccVersion: string,
  buildTime?: string
): string => {
  let pattern = '';

  // Sentinel used to placeholder ${...} interpolations that remain INLINE in
  // a piece. These are complex JS expressions (method calls, ternaries, etc.)
  // that the extractor couldn't represent as simple identifier captures. They
  // carry minified-name content that differs between Mac and Linux native
  // builds of CC. Substitute them with a regex pattern that matches ANY
  // single-level interpolation, keeping the surrounding literal text exact.
  const INTERP_SENTINEL = '\x00INTERP\x00';

  // Sentinel for backslashes — placeholdered before regex-escape so the final
  // alternation step can swap each one for `(?:\\|\\\\)` (match a single or
  // double backslash). This handles StringLiteral pieces whose cooked value
  // has one `\` per source `\\` while cli.js retains the two-char source form.
  const BS_SENTINEL = '\x00BS\x00';

  const generalized = generalizeExpressionIdentifiers(
    pieces.map(raw => {
      const piece = raw.replace(/<<CCVERSION>>/g, ccVersion);
      return buildTime ? piece.replace(/<<BUILD_TIME>>/g, buildTime) : piece;
    })
  );

  for (let i = 0; i < generalized.length; i++) {
    let piece = generalized[i];

    // Stash inline ${...} interpolations behind a sentinel before regex-escape.
    piece = piece.replace(/\$\{[^{}]*\}/g, INTERP_SENTINEL);

    // Stash backslashes behind a sentinel before regex-escape so the
    // alternation step at the end can match either the cooked or raw form.
    piece = piece.replace(/\\/g, BS_SENTINEL);

    // Escape special regex characters in the text piece
    const escapedPiece = piece.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    // Handle non-ASCII characters by creating alternation patterns
    const withNonAsciiHandling = escapeNonAsciiForRegex(escapedPiece);

    // Handle ASCII delimiter chars that the bundler escapes inside string
    // literals. A piece extracted from a "..."-string holds a literal ", but
    // the cli.js source has \". Same for '...' / `...`. Match either form so
    // the search regex works regardless of which delimiter Anthropic chose
    // for that prompt this build.
    const withDelimHandling = withNonAsciiHandling
      .replace(/"/g, '(?:"|\\\\")')
      .replace(/'/g, "(?:'|\\\\')")
      .replace(/`/g, '(?:`|\\\\`)');

    // Handle newlines: match both actual newlines (template literals) and literal \n (string literals)
    // In regex pattern: \n matches newline, \\n matches literal backslash-n
    const withNewlineHandling = withDelimHandling.replace(
      /\n/g,
      '(?:\n|\\\\n)'
    );

    // Now restore the sentinel as an "any interpolation" wildcard. Use
    // \$\{[^{}]*\} which matches one level of ${...} with no nested braces;
    // works for the property-access / function-call / ternary expressions
    // Anthropic embeds inline.
    const withInterpHandling = withNewlineHandling.replace(
      new RegExp(INTERP_SENTINEL, 'g'),
      '\\$\\{[^{}]*\\}'
    );

    // Restore each backslash sentinel as an alternation matching either the
    // cooked form (one `\` — from StringLiteral.value) or the raw source form
    // (two `\\` — from TemplateLiteral substring or single-quoted source).
    const withBackslashHandling = withInterpHandling.replace(
      new RegExp(BS_SENTINEL, 'g'),
      '(?:\\\\|\\\\\\\\)'
    );

    pattern += withBackslashHandling.replace(
      new RegExp(IDENTIFIER_SENTINEL, 'g'),
      '[\\w$]+'
    );

    // Add capture group for the variable if this isn't the last piece
    if (i < generalized.length - 1) {
      // Match only the identifier itself - pieces contain ${, }, and any method calls
      // This is more robust as it doesn't assume where } appears
      pattern += '([\\w$]+)';
    }
  }

  return pattern;
};

const countPrecedingBackslashes = (content: string, pos: number): number => {
  let count = 0;
  let j = pos - 1;
  while (j >= 0 && content[j] === '\\') {
    count++;
    j--;
  }
  return count;
};

/**
 * Escapes unescaped backticks at depth 0 (outside ${...} interpolations).
 */
export const escapeDepthZeroBackticks = (
  content: string
): { content: string; incomplete: boolean } => {
  let out = '';
  let depth = 0;
  let inString = '';
  const templateStack: number[] = [];

  for (let i = 0; i < content.length; i++) {
    const ch = content[i];
    const next = content[i + 1];
    const unescaped = countPrecedingBackslashes(content, i) % 2 === 0;

    if (depth) {
      const inTemplate =
        templateStack.length > 0 &&
        depth === templateStack[templateStack.length - 1];
      if (inTemplate) {
        if (ch === '`' && unescaped) {
          templateStack.pop();
        } else if (ch === '$' && next === '{') {
          if (unescaped) depth++;
          out += '${';
          i++;
          continue;
        }
        out += ch;
        continue;
      }
      if (!inString) {
        if (ch === '$' && next === '{') {
          if (unescaped) depth++;
          out += '${';
          i++;
          continue;
        } else if (ch === '"' || ch === "'") {
          inString = ch;
        } else if (ch === '`' && unescaped) {
          templateStack.push(depth);
        } else if (ch === '{') {
          depth++;
        } else if (ch === '}') {
          depth--;
        }
      } else if (ch === inString && unescaped) {
        inString = '';
      }
      out += ch;
      continue;
    }

    if (ch === '$' && next === '{' && !inString) {
      if (unescaped) depth++;
      out += '${';
      i++;
      continue;
    }

    if (ch === '`' && unescaped) {
      out += '\\`';
    } else {
      out += ch;
    }
  }

  const incomplete = depth > 0 || templateStack.length > 0;
  if (incomplete) {
    debug(
      `escapeDepthZeroBackticks: unclosed interpolation detected (depth=${depth}). Some backticks may not have been escaped.`
    );
  }

  return { content: out, incomplete };
};

const escapeUnescapedChar = (str: string, char: string): string => {
  let result = '';
  for (let i = 0; i < str.length; i++) {
    if (str[i] === char) {
      let bs = 0;
      let j = i - 1;
      while (j >= 0 && str[j] === '\\') {
        bs++;
        j--;
      }
      result += bs % 2 === 0 ? '\\' + char : char;
    } else {
      result += str[i];
    }
  }
  return result;
};

export interface EncodedReplacement {
  content: string;
  /** Backtick sites only: an unclosed `${` interpolation was detected. */
  incomplete: boolean;
  /** Backtick sites only: unescaped backticks were auto-repaired. */
  autoEscaped: boolean;
}

/**
 * Encode override content for embedding at a resolved cli.js site, given the
 * delimiter the resolution determined. Shared by the apply and its preflight so
 * a dry run sees the exact bytes the apply would splice.
 *
 * Order matters: literal backslashes are doubled FIRST so they survive JS
 * string embedding (#660) — but only in quote contexts, because
 * escapeDepthZeroBackticks is parity-aware and pre-doubling breaks `` \` ``
 * (#664). Non-ASCII escaping runs LAST, after the doubling, or an already
 * emitted `\uXXXX` becomes literal `\\uXXXX` text in the binary.
 */
/**
 * Whether `text` carries anything whose encoding depends on which string
 * delimiter encloses it.
 *
 * A match is normally a whole string-literal value, so the character before it
 * names the delimiter. When the match is instead a FRAGMENT of a longer literal
 * that character is arbitrary, and `encodeReplacementForDelimiter` has no
 * branch for it — the text is embedded with no backslash doubling, no quote
 * escaping and no backtick escaping at all. Text free of every construct below
 * is inert in a '…', "…" and `…` literal alike and can be embedded safely
 * without knowing which one it is; anything else must not be guessed at, since
 * a single raw backtick or `${` emitted into a template literal ends the
 * literal early and leaves the rest of cli.js as floating syntax.
 */
export const needsDelimiterAwareEscaping = (text: string): boolean =>
  /[\\`'"\r\n]/.test(text) || text.includes('${');

export const encodeReplacementForDelimiter = (
  text: string,
  delimiter: string,
  escapeNonAsciiOutput: boolean
): EncodedReplacement => {
  let out = text;
  let incomplete = false;
  let autoEscaped = false;

  if (delimiter === '"' || delimiter === "'") {
    out = out.replace(/\\/g, '\\\\');
    out = out.replace(/\r\n|\r|\n/g, '\\n');
    out = escapeUnescapedChar(out, delimiter);
  } else if (delimiter === '`') {
    out = out.replace(/\r\n|\r/g, '\n');
    const escaped = escapeDepthZeroBackticks(out);
    incomplete = escaped.incomplete;
    autoEscaped = escaped.content !== out;
    out = escaped.content;
  }

  if (escapeNonAsciiOutput) {
    out = escapeNonAsciiChars(out);
  }

  return { content: out, incomplete, autoEscaped };
};

/**
 * Extracts leading and trailing whitespace from the original prompt pieces.
 * Returns the whitespace prefix from the first piece and suffix from the last piece.
 */
export const extractOriginalWhitespace = (
  pieces: string[]
): { leading: string; trailing: string } => {
  if (pieces.length === 0) {
    return { leading: '', trailing: '' };
  }

  // Extract leading whitespace from the first piece
  const firstPiece = pieces[0];
  const leadingMatch = firstPiece.match(/^(\s*)/);
  const leading = leadingMatch ? leadingMatch[1] : '';

  // Extract trailing whitespace from the last piece
  const lastPiece = pieces[pieces.length - 1];
  const trailingMatch = lastPiece.match(/(\s*)$/);
  const trailing = trailingMatch ? trailingMatch[1] : '';

  return { leading, trailing };
};

/**
 * Applies the original prompt's whitespace structure to user content.
 * If the user content is empty/whitespace-only, returns empty string.
 * Otherwise, trims the user content and wraps it with the original's whitespace.
 */
export const applyOriginalWhitespace = (
  userContent: string,
  originalWhitespace: { leading: string; trailing: string }
): string => {
  // If user content is empty or whitespace-only, they want it empty
  if (userContent.trim() === '') {
    return '';
  }

  // Trim user content and apply original whitespace
  const trimmed = userContent.trim();
  return originalWhitespace.leading + trimmed + originalWhitespace.trailing;
};

interface CodeRegion {
  start: number;
  end: number;
}

// Characters that can legally precede a regex literal. After anything else a
// `/` is division, so the two are told apart by the last meaningful character.
const REGEX_LITERAL_PRECEDERS = new Set([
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
  'n', // `return` / `in` — checked only via the keyword test below
]);

const IDENT_CHAR = /[$\w]/;

const isRegexLiteralStart = (content: string, at: number): boolean => {
  let i = at - 1;
  while (i >= 0 && /\s/.test(content[i])) i--;
  if (i < 0) return true;
  const ch = content[i];
  if (ch === 'n') {
    return /(?:^|[^$\w])(?:return|in)$/.test(content.slice(0, i + 1));
  }
  return REGEX_LITERAL_PRECEDERS.has(ch);
};

const skipQuotedString = (
  content: string,
  start: number,
  quote: string
): number => {
  let i = start + 1;
  while (i < content.length) {
    const ch = content[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === quote) return i + 1;
    i++;
  }
  return -1;
};

const skipRegexLiteral = (content: string, start: number): number => {
  let i = start + 1;
  let inClass = false;
  while (i < content.length) {
    const ch = content[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '\n') return -1;
    if (ch === '[') inClass = true;
    else if (ch === ']') inClass = false;
    else if (ch === '/' && !inClass) {
      i++;
      while (i < content.length && /[a-z]/i.test(content[i])) i++;
      return i;
    }
    i++;
  }
  return -1;
};

/**
 * Walks one `${...}` interpolation starting at `openIndex` (the `$`), returning
 * the index of its closing `}` plus the sub-ranges of the expression that are
 * real code — string literals, comments, regex literals and template-literal
 * text are excluded so identifier substitution never touches them.
 */
const scanInterpolation = (
  content: string,
  openIndex: number
): { end: number; codeRegions: CodeRegion[] } | null => {
  const codeRegions: CodeRegion[] = [];
  const stack: Array<'expr' | 'template'> = ['expr'];
  let regionStart = openIndex + 2;
  let i = regionStart;

  const closeRegion = (at: number): void => {
    if (at > regionStart) codeRegions.push({ start: regionStart, end: at });
  };

  while (i < content.length) {
    const ch = content[i];

    if (stack[stack.length - 1] === 'template') {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '`') {
        stack.pop();
        i++;
        regionStart = i;
        continue;
      }
      if (ch === '$' && content[i + 1] === '{') {
        stack.push('expr');
        i += 2;
        regionStart = i;
        continue;
      }
      i++;
      continue;
    }

    if (ch === '/' && content[i + 1] === '/') {
      closeRegion(i);
      const nl = content.indexOf('\n', i);
      i = nl === -1 ? content.length : nl;
      regionStart = i;
      continue;
    }

    if (ch === '/' && content[i + 1] === '*') {
      closeRegion(i);
      const close = content.indexOf('*/', i + 2);
      if (close === -1) return null;
      i = close + 2;
      regionStart = i;
      continue;
    }

    if (ch === '/' && isRegexLiteralStart(content, i)) {
      closeRegion(i);
      const after = skipRegexLiteral(content, i);
      if (after === -1) return null;
      i = after;
      regionStart = i;
      continue;
    }

    if (ch === "'" || ch === '"') {
      closeRegion(i);
      const after = skipQuotedString(content, i, ch);
      if (after === -1) return null;
      i = after;
      regionStart = i;
      continue;
    }

    if (ch === '`') {
      closeRegion(i);
      stack.push('template');
      i++;
      continue;
    }

    if (ch === '{') {
      stack.push('expr');
      i++;
      continue;
    }

    if (ch === '}') {
      stack.pop();
      if (stack.length === 0) {
        closeRegion(i);
        return { end: i, codeRegions };
      }
      if (stack[stack.length - 1] === 'template') {
        closeRegion(i);
        i++;
        continue;
      }
      i++;
      continue;
    }
    i++;
  }

  return null;
};

const prevMeaningfulIndex = (content: string, at: number): number => {
  let i = at - 1;
  while (i >= 0 && /\s/.test(content[i])) i--;
  return i;
};

const nextMeaningfulIndex = (content: string, at: number): number => {
  let i = at;
  while (i < content.length && /\s/.test(content[i])) i++;
  return i < content.length ? i : -1;
};

const isSubstitutableReference = (
  content: string,
  start: number,
  end: number
): boolean => {
  const prev = prevMeaningfulIndex(content, start);
  const prevCh = prev >= 0 ? content[prev] : '';

  // A property position is NOT excluded: buildSearchRegexFromPieces captures
  // `([\w$]+)` wherever pieces split, so a piece ending in `.`/`?.` makes the
  // property name itself a slot (e.g. pieces [..., '?.', '??', ...] yields
  // `${VAR_0?.VAR_1??VAR_2()}`). reconstructContentFromPieces writes that label
  // into the override, so excluding `x.LABEL` would stop the tool's own
  // generated markdown from round-tripping and silently emit a dead property.

  const next = nextMeaningfulIndex(content, end);
  const nextCh = next >= 0 ? content[next] : '';
  if (nextCh === ':' && (prevCh === '{' || prevCh === ',')) return false;

  return true;
};

/**
 * Substitutes mapped identifiers inside `${...}` interpolations only. Text
 * outside an interpolation is prose the model reads and is copied byte for
 * byte — Anthropic's own prompts contain label names (`$CLAUDE_JOB_DIR`) as
 * literal prose alongside the slot that resolves them.
 */
const substituteInInterpolations = (
  content: string,
  reverseMap: Record<string, string>
): string => {
  const regions: CodeRegion[] = [];

  for (let i = 0; i < content.length; i++) {
    if (
      content[i] !== '$' ||
      content[i + 1] !== '{' ||
      countPrecedingBackslashes(content, i) % 2 !== 0
    ) {
      continue;
    }
    const scanned = scanInterpolation(content, i);
    if (!scanned) {
      throw new Error(
        `applyIdentifierMapping: unbalanced \${...} interpolation at offset ${i}: ${JSON.stringify(
          content.slice(i, i + 80)
        )}`
      );
    }
    regions.push(...scanned.codeRegions);
    i = scanned.end;
  }

  if (regions.length === 0) return content;

  let out = '';
  let cursor = 0;
  for (const region of regions) {
    out += content.slice(cursor, region.start);
    let i = region.start;
    while (i < region.end) {
      if (!IDENT_CHAR.test(content[i])) {
        out += content[i];
        i++;
        continue;
      }
      let j = i;
      while (j < region.end && IDENT_CHAR.test(content[j])) j++;
      const token = content.slice(i, j);
      if (
        Object.prototype.hasOwnProperty.call(reverseMap, token) &&
        isSubstitutableReference(content, i, j)
      ) {
        out += reverseMap[token];
      } else {
        out += token;
      }
      i = j;
    }
    cursor = region.end;
  }
  out += content.slice(cursor);

  return out;
};

/**
 * Applies identifier mapping to convert human-readable names to actual minified variables.
 * Takes content with ${HUMAN_NAME} and converts to ${actualVar} using extracted variable names.
 *
 * The identifiers array tells us the order and label indices of captured variables.
 * For example:
 *   identifiers: [2, 0, 1] means:
 *     - extractedVars[0] maps to identifierMap["2"]
 *     - extractedVars[1] maps to identifierMap["0"]
 *     - extractedVars[2] maps to identifierMap["1"]
 */
export const applyIdentifierMapping = (
  content: string,
  identifiers: (number | string)[],
  identifierMap: Record<string, string>,
  extractedVars: string[],
  ccVersion: string,
  escapeNonAscii = false,
  buildTime?: string,
  pieces?: string[]
): string => {
  // Build reverse map: HUMAN_NAME -> actual minified var from cli.js
  const reverseMap: Record<string, string> = {};

  // Use identifiers array to map in correct order. Fall back to UNKNOWN_<idx>
  // when identifierMap has no entry — keeps the substitution working for
  // overrides generated against partially-extracted prompts (matches the
  // `UNKNOWN_<labelIndex>` fallback in reconstructContentFromPieces).
  for (let i = 0; i < extractedVars.length; i++) {
    const capturedVar = extractedVars[i];
    const labelIndex = String(identifiers[i]);
    const humanName = identifierMap[labelIndex] || `UNKNOWN_${labelIndex}`;
    reverseMap[humanName] = capturedVar;
  }

  let result = substituteInInterpolations(content, reverseMap);

  // Replace <<CCVERSION>> with the actual Claude Code version
  result = result.replace(/<<CCVERSION>>/g, ccVersion);

  // Replace <<BUILD_TIME>> with the actual build timestamp if provided
  if (buildTime) {
    result = result.replace(/<<BUILD_TIME>>/g, buildTime);
  }

  // Escape non-ASCII characters if requested (for Bun native executables)
  if (escapeNonAscii) {
    result = escapeNonAsciiChars(result);
  }

  // Apply original whitespace structure from pieces if provided
  if (pieces && pieces.length > 0) {
    const originalWhitespace = extractOriginalWhitespace(pieces);
    result = applyOriginalWhitespace(result, originalWhitespace);
  }

  return result;
};

/**
 * Reads system prompts from dynamically downloaded strings-X.Y.Z.json to generate search regex,
 * and from ~/.tweakcc/system-prompts for replacement content.
 *
 * The workflow:
 * 1. Download strings-X.Y.Z.json (has pieces, identifiers, identifierMap)
 * 2. Build search regex from pieces array
 * 3. Match against cli.js to extract ACTUAL variable names
 * 4. Read corresponding .md file (has ${HUMAN_NAME} placeholders)
 * 5. Replace ${HUMAN_NAME} with actual vars from cli.js
 *
 * Returns empty array if strings file is not available (not preloaded or failed to download)
 */
export const loadSystemPromptsWithRegex = async (
  ccVersion: string,
  // Kept for signature stability; non-ASCII escaping moved to
  // applySystemPrompts, AFTER delimiter-specific backslash handling.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  escapeNonAscii = false,
  buildTime?: string
): Promise<
  Array<{
    promptId: string;
    prompt: MarkdownPrompt;
    regex: string;
    getInterpolatedContent: (match: RegExpMatchArray) => string;
    pieces: string[];
    identifiers: (number | string)[];
    identifierMap: Record<string, string>;
    platforms?: string[];
    asset?: string;
  }>
> => {
  // Check if strings file was preloaded - if not, return empty array
  if (!globalStringsFile || globalCachedVersion !== ccVersion) {
    return [];
  }

  const stringsJson: StringsFile = globalStringsFile;

  const results: Array<{
    promptId: string;
    prompt: MarkdownPrompt;
    regex: string;
    getInterpolatedContent: (match: RegExpMatchArray) => string;
    pieces: string[];
    identifiers: (number | string)[];
    identifierMap: Record<string, string>;
    platforms?: string[];
    asset?: string;
  }> = [];

  const shadowSet = await loadShadowSet();

  // For each prompt in strings.json
  for (const jsonPrompt of stringsJson.prompts) {
    if (!jsonPrompt.id) continue;
    if (shadowSet.has(jsonPrompt.id)) continue;

    // Build the search regex from pieces array
    const regex = buildSearchRegexFromPieces(
      jsonPrompt.pieces,
      ccVersion,
      buildTime
    );

    const layered = await readLayeredPromptFile(
      SYSTEM_PROMPTS_DIR,
      `${jsonPrompt.id}.md`
    );
    if (!layered) {
      continue;
    }
    const replacementPrompt = parseMarkdownPrompt(layered.content);

    // Create a function that will apply identifier mapping when we have the match
    const getInterpolatedContent = (match: RegExpMatchArray): string => {
      // Extract captured variable names from the regex match (skip index 0 which is full match)
      const extractedVars = match.slice(1);

      // The markdown file has content with human-readable variable names
      // We need to replace those with the actual minified variable names from cli.js
      // Non-ASCII escaping deliberately NOT applied here: the apply loop's
      // quote-context paths double every backslash (#660/#664), which would
      // turn an early `\uXXXX` into literal `\\uXXXX` in the binary. The
      // caller (applySystemPrompts) escapes after delimiter handling instead.
      return applyIdentifierMapping(
        replacementPrompt.content,
        jsonPrompt.identifiers,
        jsonPrompt.identifierMap,
        extractedVars,
        ccVersion,
        false,
        buildTime,
        jsonPrompt.pieces
      );
    };

    results.push({
      promptId: jsonPrompt.id,
      prompt: replacementPrompt,
      regex,
      getInterpolatedContent,
      pieces: jsonPrompt.pieces,
      identifiers: jsonPrompt.identifiers,
      identifierMap: jsonPrompt.identifierMap,
      platforms: jsonPrompt.platforms,
      asset: jsonPrompt.asset,
    });
  }

  return results;
};

/**
 * Formats and displays sync results to the user
 */
export const displaySyncResults = (summary: SyncSummary): void => {
  const created = summary.results.filter(r => r.action === 'created');
  const updated = summary.results.filter(r => r.action === 'updated');
  const conflicts = summary.results.filter(r => r.action === 'conflict');
  const skipped = summary.results.filter(r => r.action === 'skipped');

  // Display skipped files (if any)
  if (
    (created.length > 0 || updated.length > 0 || conflicts.length > 0) &&
    skipped.length > 0
  ) {
    console.log(chalk.dim(`Skipped ${skipped.length} up-to-date file(s)`));
    console.log();
  }

  // Display created files
  if (created.length > 0) {
    console.log(
      chalk.bold.green(`Created ${created.length} new prompt file(s):`)
    );
    for (const result of created) {
      console.log(chalk.green(`  ${SYSTEM_PROMPTS_DIR}/${result.id}.md`));
      console.log(chalk.green.dim(`    ${result.description}`));
    }
    console.log();
  }

  // Display updated files
  if (updated.length > 0) {
    console.log(
      chalk.bold.blue(`Updated ${updated.length} system prompt file(s):`)
    );
    for (const result of updated) {
      if (result.oldVersion) {
        console.log(
          chalk.blue(
            `  ${result.id}.md  (${result.oldVersion} → ${result.newVersion})`
          )
        );
      } else {
        console.log(chalk.blue(`  ${result.id}.md  (→ ${result.newVersion})`));
      }
    }
    console.log();
  }

  // Display conflicts with warnings
  if (conflicts.length > 0) {
    console.log(
      chalk.bold.yellow(
        `WARNING: Conflicts detected for ${conflicts.length} system prompt file(s)`
      )
    );
    for (const result of conflicts) {
      console.log(
        chalk.yellow(
          ` ${result.id}.md (${result.oldVersion} → ${result.newVersion})`
        )
      );
      console.log(
        chalk.yellow(`   Open the diff in your browser: ${result.diffHtmlPath}`)
      );
    }
    console.log();
  }

  // Actionable next steps
  if (created.length > 0) {
    console.log(
      chalk.green.bold(
        `New prompt files have been created; either more are now supported by tweakcc or Anthropic has added new ones.`
      )
    );
    console.log(
      chalk.green(
        `You can now customize the markdown files at ${SYSTEM_PROMPTS_DIR} in a text editor.`
      )
    );
    console.log(
      chalk.green(
        `Then run tweakcc and select "apply" or use tweakcc --apply to update your system prompts`
      )
    );
    console.log();
  }

  if (conflicts.length > 0) {
    console.log();
    console.log(`Review conflicts:`);
    console.log(`  1. Open the diff HTML files in your browser`);
    console.log(`  2. Verify your customizations are still appropriate`);
    console.log(`  3. Update your markdown files if needed`);
    console.log(
      chalk.bold.cyan(
        `  4. Important: Update the ccVersion in your markdown files to the latest version of each prompt:`
      )
    );
    for (const result of conflicts) {
      console.log(
        chalk.yellow(`      ${result.id}.md → `) +
          chalk.bold.magenta(result.newVersion)
      );
    }
    console.log(`  5. Delete the diff HTML files`);
    console.log();
  }
};
