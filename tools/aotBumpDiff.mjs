#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import matter from 'gray-matter';

const require = createRequire(import.meta.url);
const {
  MIN_TEMPLATE_CHUNK_LENGTH,
  normalizeLineEndings,
  unescapeJsTemplatePiece,
  reconstructContentFromPieces,
  normalizeAssetStem,
  loadAotInventory,
  buildAotInventoryIndex,
} = require('./lib/aotInventory.cjs');

const BLOAT_RE =
  /\b(?:IMPORTANT|NEVER|ALWAYS|CRITICAL|MANDATORY|DO NOT|MUST NOT|prefer|concise|verify|permission|compaction|subagent|skill|memory|system-reminder|tool\s+call|tool_use|parallel|worktree|background|delegate|autonomous|output\s+style|token|truncate|summariz|plan\s+mode)\b/i;

const BLOAT_CAPS_RE = /\bMUST\b/;

const matchesBloatFilter = text =>
  BLOAT_RE.test(text) || BLOAT_CAPS_RE.test(text);

const JS_SIGNAL_RE = [
  /\bfunction\s+[$\w]+\s*\(/,
  /\bconst\s+[$\w]+\s*=/,
  /\blet\s+[$\w]+\s*=/,
  /\bvar\s+[$\w]+\s*=/,
  /\breturn\s+[$\w({[]/,
  /=>\s*\{/,
  /\}\s*catch\s*\(/,
  /\btypeof\s+[$\w]+\s*===/,
  /\bmodule\.exports\b/,
  /\bimport\s+\{/,
];

export const sha256Hex = text =>
  crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');

export const looksLikeEmbeddedCode = text => {
  if (!text || text.length < 120) return false;
  let spaces = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 32 || c === 9) spaces++;
  }
  const spaceDensity = spaces / text.length;
  let signals = 0;
  for (const re of JS_SIGNAL_RE) {
    if (re.test(text)) signals++;
  }
  if (spaceDensity < 0.08 && signals >= 3) return true;
  if (
    !text.includes('\n') &&
    text.length > 400 &&
    spaceDensity < 0.05 &&
    /[;{}()=]{20,}|[;{}()]/.test(text) &&
    signals >= 2
  ) {
    return true;
  }
  if (/^\s*<svg[\s>]|^data:image\/|^#[0-9a-f]{6}$/i.test(text)) return true;
  if (
    /^[A-Za-z0-9+/=]{120,}$/.test(text.trim()) ||
    /^[0-9a-f]{64,}$/i.test(text.trim())
  ) {
    return true;
  }
  return false;
};

const scanJsInterpolationEnd = (text, startAfterOpenBrace) => {
  const stack = [{ kind: 'expr', depth: 1 }];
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

const splitTemplateByInterpolations = text => {
  const chunks = [];
  const slots = [];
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

export const parseInlineAnchor = raw => {
  const norm = normalizeLineEndings(raw);
  if (!/^<!--/.test(norm)) return null;
  try {
    const parsed = matter(norm, { delimiters: ['<!--', '-->'] });
    const anchor = parsed.data?.inlineBlobAnchor;
    return typeof anchor === 'string' && anchor.length > 0 ? anchor : null;
  } catch {
    return null;
  }
};

export const extractInlineAnchorLiterals = anchorRegex => {
  if (!anchorRegex) return [];
  const unesc = unescapeJsTemplatePiece(
    anchorRegex.replace(/\\([.*+?^${}()|[\]\\/`"'])/g, '$1')
  );
  return unesc
    .split(/[|()[\]?*+^$]+/)
    .map(s => s.replace(/^["'`,:=\s]+/, '').replace(/["'`,:=\s]+$/, ''))
    .filter(s => s.length >= 12)
    .sort((a, b) => b.length - a.length);
};

const extractSlotStringLiterals = expr => {
  const literals = [];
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

const lookupInMap = (text, map) => {
  const direct = map.get(text);
  if (direct && direct.length > 0) return direct;
  const unesc = unescapeJsTemplatePiece(text);
  if (unesc !== text) {
    const hit = map.get(unesc);
    if (hit && hit.length > 0) return hit;
  }
  return null;
};

const lookupExactOrTrim = (text, index, allowTrim = true) => {
  const nonAtom = lookupInMap(text, index.nonAtomStrings);
  if (nonAtom) return nonAtom;
  const any = lookupInMap(text, index.allStrings);
  if (any) return any;
  if (!allowTrim) return null;
  const unesc = unescapeJsTemplatePiece(text);
  const trimmed = unesc.trim();
  if (trimmed.length >= MIN_TEMPLATE_CHUNK_LENGTH) {
    const tHit =
      index.nonAtomStrings.get(trimmed) ||
      index.allStrings.get(trimmed) ||
      index.allStringsTrim.get(trimmed);
    if (tHit && tHit.length > 0) return tHit;
  }
  return null;
};

const lookupFoldedInNonAtom = (text, index, prevInvExactStrings) => {
  const unesc = unescapeJsTemplatePiece(text);
  if (unesc.length < MIN_TEMPLATE_CHUNK_LENGTH) return null;
  const hasPrev = prevInvExactStrings && prevInvExactStrings.size > 0;
  if (hasPrev && prevInvExactStrings.has(unesc)) return null;
  const hits = [];
  for (const e of index.nonAtomEntries) {
    if (e.text.length > unesc.length && e.text.includes(unesc)) {
      if (!hasPrev || prevInvExactStrings.has(e.text)) {
        hits.push(e.cid);
      }
    }
  }
  return hits.length > 0 ? hits : null;
};

const wasPresentInPrevInv = (text, prevInvExactStrings) => {
  if (!prevInvExactStrings || prevInvExactStrings.size === 0) return false;
  if (prevInvExactStrings.has(text)) return true;
  for (const s of prevInvExactStrings) {
    if (s.length > text.length && s.includes(text)) return true;
  }
  return false;
};

export const verifyBaselineStrictInIndex = (prompt, index, options = {}) => {
  const prevInvExactStrings = options.prevInvExactStrings ?? null;
  const raw = (prompt.pieces || []).join('');
  const unesc = unescapeJsTemplatePiece(raw);
  const normRaw = normalizeLineEndings(raw).trim();
  const normUnesc = normalizeLineEndings(unesc).trim();

  if (prompt.asset) {
    const exactAssets =
      index.assetsByNormText.get(normUnesc) ||
      index.assetsByNormText.get(normRaw);
    if (exactAssets && exactAssets.length === 1) {
      return {
        status: 'unchanged',
        kind: 'asset-exact',
        assetName: exactAssets[0].name,
      };
    }
    if (exactAssets && exactAssets.length > 1) {
      return {
        status: 'drifted',
        reason: 'ambiguous asset content match',
        candidates: exactAssets.map(a => ({
          kind: 'asset',
          assetName: a.name,
          text: a.normText,
          score: 1,
        })),
      };
    }
    const stem = normalizeAssetStem(prompt.asset);
    const byStem = index.assetsByStem.get(stem);
    if (byStem && byStem.length > 0) {
      return {
        status: 'drifted',
        reason: 'asset body changed (path/stem matched)',
        candidates: byStem.map(a => ({
          kind: 'asset',
          assetName: a.name,
          text: a.normText,
          score: 0.9,
        })),
      };
    }
    const scHit = lookupExactOrTrim(raw, index);
    if (scHit && scHit.length === 1) {
      return { status: 'unchanged', kind: 'asset-sc', cids: scHit };
    }
    return { status: 'missing', reason: 'asset not found in binary' };
  }

  if (!prompt.identifiers || prompt.identifiers.length === 0) {
    const hits = lookupExactOrTrim(raw, index);
    if (hits && hits.length === 1) {
      return { status: 'unchanged', kind: 'plain-exact', cids: hits };
    }
    if (hits && hits.length > 1) {
      return {
        status: 'drifted',
        reason: `ambiguous string constant match (${hits.length} CIDs)`,
      };
    }
    return { status: 'missing', reason: 'plain string not in pool' };
  }

  const baseline = reconstructContentFromPieces(
    prompt.pieces,
    prompt.identifiers,
    prompt.identifierMap
  );
  const baselineTrimmed = normalizeLineEndings(baseline).trim();
  const split = splitTemplateByInterpolations(baselineTrimmed);
  if (!split) {
    return { status: 'drifted', reason: 'unbalanced template interpolations' };
  }

  const missingChunks = [];
  const matchedCids = [];
  let exactMatchedCount = 0;
  let foldedMatchedCount = 0;
  let checkedCount = 0;

  for (let i = 0; i < split.chunks.length; i++) {
    const ch = split.chunks[i];
    if (ch.length < MIN_TEMPLATE_CHUNK_LENGTH) continue;
    checkedCount++;
    const isEdge = i === 0 || i === split.chunks.length - 1;
    const rawPiece =
      typeof prompt.pieces?.[i] === 'string' ? prompt.pieces[i] : undefined;
    const hits =
      lookupExactOrTrim(ch, index, isEdge) ||
      (rawPiece !== undefined
        ? lookupExactOrTrim(rawPiece, index, isEdge)
        : null) ||
      (!isEdge ? lookupExactOrTrim(ch, index, true) : null);
    if (hits && hits.length === 1) {
      matchedCids.push(hits[0]);
      exactMatchedCount++;
      continue;
    }
    if (hits && hits.length > 1) {
      return {
        status: 'drifted',
        reason: `ambiguous template chunk #${i} (${hits.length} CIDs)`,
      };
    }
    const folded = lookupFoldedInNonAtom(ch, index, prevInvExactStrings);
    if (folded) {
      matchedCids.push(folded[0]);
      foldedMatchedCount++;
      continue;
    }
    missingChunks.push({ idx: i, text: ch });
  }

  for (let s = 0; s < split.slots.length; s++) {
    const extracted = extractSlotStringLiterals(split.slots[s]);
    if (!extracted) continue;
    const longLits = extracted.literals.filter(
      l => l.length >= MIN_TEMPLATE_CHUNK_LENGTH
    );
    if (longLits.length === 0) continue;
    const isTernary =
      extracted.skeleton.includes('?') && extracted.skeleton.includes(':');
    const slotMissed = [];
    let slotMatched = 0;
    for (const lit of longLits) {
      checkedCount++;
      const hits = lookupExactOrTrim(lit, index, true);
      if (hits && hits.length === 1) {
        matchedCids.push(hits[0]);
        exactMatchedCount++;
        slotMatched++;
        continue;
      }
      if (hits && hits.length > 1) {
        return {
          status: 'drifted',
          reason: `ambiguous slot #${s} literal (${hits.length} CIDs)`,
        };
      }
      const folded = lookupFoldedInNonAtom(lit, index, prevInvExactStrings);
      if (folded) {
        matchedCids.push(folded[0]);
        foldedMatchedCount++;
        slotMatched++;
        continue;
      }
      slotMissed.push({ idx: `slot:${s}`, text: lit });
    }
    if (slotMissed.length > 0) {
      const allDeadBranches =
        isTernary &&
        slotMatched > 0 &&
        slotMissed.every(
          m => !wasPresentInPrevInv(m.text, prevInvExactStrings)
        );
      if (!allDeadBranches) {
        missingChunks.push(...slotMissed);
      }
    }
  }

  if (checkedCount === 0) {
    const nonEmpty = split.chunks.filter(c => c.length > 0);
    if (nonEmpty.length === 0) {
      return { status: 'drifted', reason: 'no non-empty template chunks' };
    }
    const shortCids = [];
    const shortMissing = [];
    for (let i = 0; i < split.chunks.length; i++) {
      const ch = split.chunks[i];
      if (ch.length === 0) continue;
      const hits = lookupExactOrTrim(ch, index, false);
      if (hits && hits.length > 0) {
        shortCids.push(hits[0]);
      } else {
        shortMissing.push({ idx: i, text: ch });
      }
    }
    if (shortMissing.length === 0) {
      return {
        status: 'unchanged',
        kind: 'template-short-all',
        cids: shortCids,
      };
    }
    if (shortCids.length > 0) {
      return {
        status: 'drifted',
        reason: `${shortMissing.length} of ${nonEmpty.length} short template chunk(s) changed`,
        missingChunks: shortMissing,
        matchedCids: shortCids,
      };
    }
    return {
      status: 'missing',
      reason: 'no short template chunks matched in binary',
    };
  }

  if (missingChunks.length === 0 && exactMatchedCount > 0) {
    return {
      status: 'unchanged',
      kind:
        foldedMatchedCount > 0
          ? 'template-strict-folded'
          : 'template-strict-all',
      cids: matchedCids,
    };
  }
  if (missingChunks.length === 0 && foldedMatchedCount > 0) {
    return {
      status: 'drifted',
      reason: `all ${checkedCount} template chunk(s) folded with no exact anchor`,
      matchedCids,
    };
  }
  if (matchedCids.length > 0) {
    return {
      status: 'drifted',
      reason: `${missingChunks.length} of ${checkedCount} template chunk(s) changed`,
      missingChunks,
      matchedCids,
    };
  }
  return { status: 'missing', reason: 'no template chunks matched in binary' };
};

const trigramsOf = text => {
  const clean = text.toLowerCase().replace(/\s+/g, ' ').trim();
  const set = new Set();
  for (let i = 0; i + 3 <= clean.length; i++) {
    set.add(clean.slice(i, i + 3));
  }
  return set;
};

const jaccard = (a, b) => {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  for (const g of small) {
    if (big.has(g)) inter++;
  }
  return inter / (a.size + b.size - inter);
};

const findFuzzyCandidates = (baselineText, index, maxResults = 3) => {
  const norm = normalizeLineEndings(baselineText).trim();
  if (norm.length < 24) return [];
  const prefix = norm.slice(0, Math.min(48, norm.length));
  const midStart = Math.floor(norm.length / 2) - 20;
  const mid =
    midStart > 20 && midStart + 40 < norm.length
      ? norm.slice(midStart, midStart + 40)
      : null;

  const exactSubs = [];
  for (const e of index.nonAtomEntries) {
    if (e.text.length < 24) continue;
    if (
      (prefix.length >= 32 && e.text.includes(prefix)) ||
      (mid && e.text.includes(mid))
    ) {
      exactSubs.push({ kind: 'string', cid: e.cid, text: e.text });
    }
  }
  for (const a of index.assets) {
    if (
      (prefix.length >= 32 && a.normText.includes(prefix)) ||
      (mid && a.normText.includes(mid))
    ) {
      exactSubs.push({ kind: 'asset', assetName: a.name, text: a.normText });
    }
  }

  const targetGrams = trigramsOf(norm.slice(0, 2000));
  const pool =
    exactSubs.length > 0
      ? exactSubs
      : index.nonAtomEntries
          .filter(
            e =>
              e.text.length >= Math.max(24, Math.floor(norm.length * 0.4)) &&
              e.text.length <= Math.max(600, Math.ceil(norm.length * 2.5))
          )
          .slice(0, 4000)
          .map(e => ({ kind: 'string', cid: e.cid, text: e.text }));

  const scored = [];
  for (const item of pool) {
    const score = jaccard(targetGrams, trigramsOf(item.text.slice(0, 2000)));
    if (score >= 0.35) {
      scored.push({ ...item, score: Number(score.toFixed(3)) });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, maxResults);
};

const verifyNotSubstringAnywhere = (baselineText, indices) => {
  const norm = normalizeLineEndings(baselineText).trim();
  if (norm.length < 32) return null;
  const probeLen = Math.min(64, Math.max(32, Math.floor(norm.length * 0.4)));
  const probes = [
    norm.slice(0, probeLen),
    norm.slice(
      Math.floor((norm.length - probeLen) / 2),
      Math.floor((norm.length - probeLen) / 2) + probeLen
    ),
    norm.slice(norm.length - probeLen),
  ].filter((p, i, arr) => p.length >= 32 && arr.indexOf(p) === i);

  for (const { platform, index } of indices) {
    for (const e of index.nonAtomEntries) {
      for (const probe of probes) {
        if (e.text.includes(probe)) {
          return {
            platform,
            kind: 'string',
            cid: e.cid,
            matchedProbe: probe,
            text: e.text.slice(0, 400),
          };
        }
      }
    }
    for (const a of index.assets) {
      for (const probe of probes) {
        if (a.normText.includes(probe)) {
          return {
            platform,
            kind: 'asset',
            assetName: a.name,
            matchedProbe: probe,
            text: a.normText.slice(0, 400),
          };
        }
      }
    }
  }
  return null;
};

export const extractWireSegments = wireDir => {
  const segments = new Map();
  if (!wireDir || !fs.existsSync(wireDir)) return segments;
  const reqFiles = fs
    .readdirSync(wireDir)
    .filter(f => /^req-\d+\.json$/.test(f))
    .sort();
  const addSeg = (text, context) => {
    const norm = normalizeLineEndings(text).trim();
    if (norm.length < 20) return;
    const h = sha256Hex(norm);
    if (!segments.has(h)) {
      segments.set(h, { hash: h, text: norm, wireContext: context });
    }
  };
  for (const file of reqFiles) {
    let body;
    try {
      body = JSON.parse(fs.readFileSync(path.join(wireDir, file), 'utf8'));
    } catch {
      continue;
    }
    if (!Array.isArray(body.tools) || body.tools.length === 0) continue;
    if (Array.isArray(body.system)) {
      for (const block of body.system) {
        if (typeof block?.text === 'string') {
          for (const para of block.text.split(/\n{2,}/)) {
            addSeg(para, 'wire-system');
          }
        }
      }
    } else if (typeof body.system === 'string') {
      for (const para of body.system.split(/\n{2,}/)) {
        addSeg(para, 'wire-system');
      }
    }
    for (const tool of body.tools) {
      if (typeof tool?.description === 'string') {
        addSeg(tool.description, 'wire-tools');
      }
      const props = tool?.input_schema?.properties;
      if (props && typeof props === 'object') {
        for (const prop of Object.values(props)) {
          if (typeof prop?.description === 'string') {
            addSeg(prop.description, 'wire-tools');
          }
        }
      }
    }
    if (Array.isArray(body.messages)) {
      for (const msg of body.messages) {
        const content = msg?.content;
        const blocks =
          typeof content === 'string'
            ? [{ type: 'text', text: content }]
            : Array.isArray(content)
              ? content
              : [];
        for (const blk of blocks) {
          const text =
            typeof blk?.text === 'string'
              ? blk.text
              : typeof blk?.content === 'string'
                ? blk.content
                : null;
          if (!text) continue;
          const remMatches = text.matchAll(
            /<system-reminder>([\s\S]*?)<\/system-reminder>/g
          );
          for (const m of remMatches) {
            addSeg(m[1], 'wire-messages');
          }
          if (blk?.type === 'tool_result') {
            addSeg(text, 'wire-messages');
          }
        }
      }
    }
  }
  return segments;
};

export const runAotBumpDiff = ({
  setDir,
  inventoryPaths,
  prevInventoryPaths = [],
  wireNewDir = null,
  wireOldDir = null,
  reviewedSkipsPath = null,
  overlayDir = null,
}) => {
  const t0 = Date.now();
  const baselinesPath = path.join(setDir, 'baselines.json');
  if (!fs.existsSync(baselinesPath)) {
    throw new Error(`Missing baselines.json at ${baselinesPath}`);
  }
  const baselines = JSON.parse(fs.readFileSync(baselinesPath, 'utf8'));

  const loadedInventories = inventoryPaths.map(p => {
    const inv = loadAotInventory(p);
    return {
      path: p,
      platform: inv.platform,
      arch: inv.arch,
      version: inv.version,
      index: buildAotInventoryIndex(inv),
    };
  });

  const targetVersion =
    loadedInventories.find(x => x.version)?.version ?? 'unknown';

  const prevStrings = new Set();
  const prevInvExactStrings = new Set();
  const prevAssets = new Set();
  for (const prevPath of prevInventoryPaths) {
    if (!fs.existsSync(prevPath)) continue;
    const inv = loadAotInventory(prevPath);
    for (const e of inv.entries) {
      if (!e.isAtom && !e.hasIdentifierNumber) {
        prevStrings.add(e.text.trim());
        prevInvExactStrings.add(e.text);
      }
    }
    for (const a of inv.assets) {
      prevAssets.add(normalizeLineEndings(a.text).trim());
    }
  }
  for (const p of baselines.prompts || []) {
    const raw = (p.pieces || []).join('');
    prevStrings.add(unescapeJsTemplatePiece(raw).trim());
  }

  const reviewedSkips =
    reviewedSkipsPath && fs.existsSync(reviewedSkipsPath)
      ? JSON.parse(fs.readFileSync(reviewedSkipsPath, 'utf8'))
      : {};

  const platformsSeen = [
    ...new Set(
      loadedInventories.map(x => x.platform).filter(p => p !== 'unknown')
    ),
  ].sort();

  const unchanged = [];
  const drifted = [];
  const gone = [];
  const platformTagUpdates = [];
  const activeCoveredHashes = new Set();

  for (const prompt of baselines.prompts || []) {
    const mdPath = path.join(setDir, `${prompt.id}.md`);
    if (!fs.existsSync(mdPath)) continue;

    const baselineText = reconstructContentFromPieces(
      prompt.pieces,
      prompt.identifiers,
      prompt.identifierMap
    );
    activeCoveredHashes.add(
      sha256Hex(normalizeLineEndings(baselineText).trim())
    );

    const byPlatform = new Map();
    for (const item of loadedInventories) {
      const check = verifyBaselineStrictInIndex(prompt, item.index, {
        prevInvExactStrings,
      });
      const prev = byPlatform.get(item.platform);
      if (!prev) {
        byPlatform.set(item.platform, [check]);
      } else {
        prev.push(check);
      }
    }

    const matchedPlatforms = [];
    const driftedPlatforms = [];
    for (const [plat, checks] of byPlatform.entries()) {
      if (checks.every(c => c.status === 'unchanged')) {
        matchedPlatforms.push(plat);
      } else if (checks.some(c => c.status === 'drifted')) {
        driftedPlatforms.push({ plat, checks });
      }
    }

    const expectedPlatforms =
      prompt.platforms && prompt.platforms.length > 0
        ? prompt.platforms
        : platformsSeen;

    const allExpectedMatched =
      expectedPlatforms.length > 0 &&
      expectedPlatforms.every(
        p => !byPlatform.has(p) || matchedPlatforms.includes(p)
      );

    if (
      matchedPlatforms.length > 0 &&
      driftedPlatforms.length === 0 &&
      allExpectedMatched
    ) {
      unchanged.push({ id: prompt.id, platforms: matchedPlatforms });
      const newTag =
        matchedPlatforms.length < platformsSeen.length
          ? matchedPlatforms.sort()
          : undefined;
      const oldTag =
        prompt.platforms && prompt.platforms.length > 0
          ? [...prompt.platforms].sort()
          : undefined;
      if (JSON.stringify(newTag) !== JSON.stringify(oldTag)) {
        platformTagUpdates.push({
          id: prompt.id,
          oldPlatforms: oldTag,
          newPlatforms: newTag,
        });
      }
      continue;
    }

    if (matchedPlatforms.length > 0 && driftedPlatforms.length === 0) {
      platformTagUpdates.push({
        id: prompt.id,
        oldPlatforms: prompt.platforms,
        newPlatforms: matchedPlatforms.sort(),
      });
      unchanged.push({ id: prompt.id, platforms: matchedPlatforms });
      continue;
    }

    const primaryIndex = loadedInventories[0].index;
    const candidates =
      driftedPlatforms.flatMap(d =>
        d.checks.flatMap(c => c.candidates || [])
      ) || [];
    const fuzzy =
      candidates.length > 0
        ? candidates
        : findFuzzyCandidates(baselineText, primaryIndex);

    if (driftedPlatforms.length > 0 || fuzzy.length > 0) {
      drifted.push({
        id: prompt.id,
        name: prompt.name,
        asset: prompt.asset ?? null,
        reasons: driftedPlatforms.flatMap(d =>
          d.checks.map(c => `${d.plat}: ${c.reason || c.status}`)
        ),
        oldBaseline: normalizeLineEndings(baselineText).trim(),
        candidates: fuzzy.slice(0, 3),
      });
      continue;
    }

    const subHit = verifyNotSubstringAnywhere(baselineText, loadedInventories);
    if (subHit) {
      drifted.push({
        id: prompt.id,
        name: prompt.name,
        asset: prompt.asset ?? null,
        reasons: ['exact substring still present in binary'],
        oldBaseline: normalizeLineEndings(baselineText).trim(),
        candidates: [subHit],
      });
    } else {
      gone.push({
        id: prompt.id,
        name: prompt.name,
        asset: prompt.asset ?? null,
        oldBaselinePreview: normalizeLineEndings(baselineText)
          .trim()
          .slice(0, 240),
      });
    }
  }

  const inlineDrift = [];
  for (const filename of fs
    .readdirSync(setDir)
    .filter(f => f.startsWith('inline-') && f.endsWith('.md'))
    .sort()) {
    const raw = fs.readFileSync(path.join(setDir, filename), 'utf8');
    const anchor = parseInlineAnchor(raw);
    const lits = extractInlineAnchorLiterals(anchor);
    const found =
      lits.length > 0 &&
      loadedInventories.every(item =>
        lits.some(lit =>
          item.index.nonAtomEntries.some(e => e.text.includes(lit))
        )
      );
    if (!found) {
      inlineDrift.push({ filename, anchor, lits });
    }
  }

  const wireNew = extractWireSegments(wireNewDir);
  const wireOld = extractWireSegments(wireOldDir);
  const newBloatByHash = new Map();

  for (const [h, seg] of wireNew.entries()) {
    if (wireOld.has(h) || activeCoveredHashes.has(h)) continue;
    const prevSkip = reviewedSkips[h];
    if (
      prevSkip &&
      prevSkip.observedContext &&
      prevSkip.observedContext !== 'binary-only'
    ) {
      continue;
    }
    newBloatByHash.set(h, {
      hash: h,
      source: 'wire',
      onWire: true,
      wireContext: seg.wireContext,
      reopenedFromSkip: Boolean(prevSkip),
      length: seg.text.length,
      text: seg.text,
    });
  }

  const seenNewBinaryTexts = new Map();
  for (const item of loadedInventories) {
    for (const e of item.index.nonAtomEntries) {
      const trimmed = normalizeLineEndings(e.text).trim();
      if (trimmed.length < 40) continue;
      if (prevStrings.has(trimmed)) continue;
      const h = sha256Hex(trimmed);
      if (activeCoveredHashes.has(h)) continue;
      if (reviewedSkips[h]) continue;
      const passFilter = trimmed.length >= 300 || matchesBloatFilter(trimmed);
      if (!passFilter) continue;
      if (looksLikeEmbeddedCode(trimmed)) continue;
      let rec = seenNewBinaryTexts.get(h);
      if (!rec) {
        rec = {
          hash: h,
          source: 'binary-string',
          onWire: false,
          wireContext: null,
          reopenedFromSkip: false,
          length: trimmed.length,
          cid: e.cid,
          platforms: new Set(),
          text: trimmed,
        };
        seenNewBinaryTexts.set(h, rec);
      }
      rec.platforms.add(item.platform);
    }

    for (const a of item.index.assets) {
      const trimmed = a.normText;
      if (trimmed.length < 40) continue;
      if (prevAssets.has(trimmed)) continue;
      const isMdAsset = /\.(md|txt)(\.zst)?$/i.test(a.name);
      if (!isMdAsset && trimmed.length < 300 && !matchesBloatFilter(trimmed))
        continue;
      const h = sha256Hex(trimmed);
      if (activeCoveredHashes.has(h)) continue;
      if (reviewedSkips[h]) continue;
      let rec = seenNewBinaryTexts.get(h);
      if (!rec) {
        rec = {
          hash: h,
          source: 'binary-asset',
          assetName: a.name,
          onWire: false,
          wireContext: null,
          reopenedFromSkip: false,
          length: trimmed.length,
          platforms: new Set(),
          text: trimmed,
        };
        seenNewBinaryTexts.set(h, rec);
      }
      rec.platforms.add(item.platform);
    }
  }

  for (const [h, rec] of seenNewBinaryTexts.entries()) {
    if (newBloatByHash.has(h)) {
      const existing = newBloatByHash.get(h);
      existing.cid = rec.cid ?? existing.cid;
      existing.assetName = rec.assetName ?? existing.assetName;
      existing.platforms = [...rec.platforms].sort();
    } else {
      newBloatByHash.set(h, {
        ...rec,
        platforms: [...rec.platforms].sort(),
      });
    }
  }

  const newBloat = [...newBloatByHash.values()].sort((a, b) => {
    if (a.onWire !== b.onWire) return a.onWire ? -1 : 1;
    return b.length - a.length;
  });

  const overlayDrift = [];
  if (overlayDir && fs.existsSync(overlayDir)) {
    const hashFile = path.join(overlayDir, '.base-hashes.json');
    if (fs.existsSync(hashFile)) {
      const recorded = JSON.parse(fs.readFileSync(hashFile, 'utf8'));
      for (const [filename, expectedHash] of Object.entries(recorded)) {
        const basePath = path.join(setDir, filename);
        if (!fs.existsSync(basePath)) {
          overlayDrift.push({
            filename,
            status: 'base-missing',
            expectedHash,
            actualHash: null,
          });
          continue;
        }
        const actualHash = sha256Hex(fs.readFileSync(basePath, 'utf8'));
        if (actualHash !== expectedHash) {
          overlayDrift.push({
            filename,
            status: 'base-changed',
            expectedHash,
            actualHash,
          });
        }
      }
    }
  }

  const refreshedUnmodifiedClaims = (baselines.unmodifiedClaims || []).filter(
    claim =>
      loadedInventories.some(
        item => lookupExactOrTrim(claim.text, item.index) !== null
      )
  );

  return {
    targetVersion,
    elapsedMs: Date.now() - t0,
    platforms: platformsSeen,
    drift: {
      unchangedCount: unchanged.length,
      drifted,
      gone,
      inlineDrift,
      platformTagUpdates,
    },
    newBloat,
    overlayDrift,
    refreshedUnmodifiedClaims,
  };
};

const main = () => {
  const args = process.argv.slice(2);
  const allOf = flag => {
    const out = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] === flag && args[i + 1]) out.push(args[++i]);
    }
    return out;
  };
  const oneOf = flag => allOf(flag)[0] ?? null;

  const setDir = oneOf('--set');
  const invs = allOf('--inv');
  const prevInvs = allOf('--prev-inv');
  const wireNewDir = oneOf('--wire-new');
  const wireOldDir = oneOf('--wire-old');
  const reviewedSkipsPath = oneOf('--reviewed-skips');
  const overlayDir = oneOf('--overlay-dir');
  const outDir = oneOf('--out');

  if (!setDir || invs.length === 0 || !outDir) {
    console.error(
      'usage: aotBumpDiff.mjs --set <lccDir> --inv <aot.json> [--inv ...] [--prev-inv <old.json>] [--wire-new <dir>] [--wire-old <dir>] [--reviewed-skips <json>] [--overlay-dir <dir>] --out <dir>'
    );
    process.exit(2);
  }

  const report = runAotBumpDiff({
    setDir,
    inventoryPaths: invs,
    prevInventoryPaths: prevInvs,
    wireNewDir,
    wireOldDir,
    reviewedSkipsPath,
    overlayDir,
  });

  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(
    path.join(outDir, 'drift.json'),
    JSON.stringify(report.drift, null, 2)
  );
  fs.writeFileSync(
    path.join(outDir, 'new-bloat.json'),
    JSON.stringify(report.newBloat, null, 2)
  );
  fs.writeFileSync(
    path.join(outDir, 'overlay-drift.json'),
    JSON.stringify(report.overlayDrift, null, 2)
  );
  const summary = {
    targetVersion: report.targetVersion,
    elapsedMs: report.elapsedMs,
    platforms: report.platforms,
    unchanged: report.drift.unchangedCount,
    drifted: report.drift.drifted.length,
    gone: report.drift.gone.length,
    inlineDrift: report.drift.inlineDrift.length,
    platformTagUpdates: report.drift.platformTagUpdates.length,
    newBloatTotal: report.newBloat.length,
    newBloatOnWire: report.newBloat.filter(x => x.onWire).length,
    overlayDrift: report.overlayDrift.length,
    refreshedUnmodifiedClaims: report.refreshedUnmodifiedClaims.length,
  };
  fs.writeFileSync(
    path.join(outDir, 'summary.json'),
    JSON.stringify(summary, null, 2)
  );
  console.log(JSON.stringify(summary, null, 2));
};

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(new URL(import.meta.url).pathname)
) {
  main();
}
