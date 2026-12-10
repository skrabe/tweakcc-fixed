const fs = require('node:fs');
const {
  loadAotInventory,
  buildAotInventoryIndex,
  isAotSourceFile,
  unescapeJsTemplatePiece,
  reconstructContentFromPieces,
  splitTemplateByInterpolations,
  normalizeLineEndings,
  normalizeAssetStem,
  MIN_TEMPLATE_CHUNK_LENGTH,
} = require('./aotInventory.cjs');
const { loadBundleSites } = require('./bundleSites.cjs');

const escapeTemplateRaw = s =>
  String(s ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/`/g, '\\`')
    .replace(/\$\{/g, '\\${');

const MINIFIED_JS_SIGNALS = [
  /function\s*\(/,
  /=>/,
  /\bvar\s+[A-Za-z_$]/,
  /\bconst\s+[A-Za-z_$]/,
  /\btypeof\s+[A-Za-z_$]/,
  /===/,
  /\bmodule\.exports\b/,
  /\.prototype\./,
  /\bObject\.defineProperty\b/,
];

const looksLikeEmbeddedCode = text => {
  if (/<script\b|<\/div>|<\/style>/i.test(text)) return true;
  if (/^\s*\(function\s*\(/.test(text)) return true;
  if (/^#\s*Changelog\b/im.test(text)) return true;
  if ((text.match(/^##\s+\[?\d+\.\d+\.\d+/gm) || []).length >= 3) return true;
  if (text.length >= 2000) {
    const lineCount = text.split('\n').length;
    if (text.length / lineCount > 500) {
      let spaces = 0;
      for (let i = 0; i < text.length; i++) {
        if (text.charCodeAt(i) === 32) spaces++;
      }
      if (spaces / text.length < 0.08 && /[;{]/.test(text)) {
        let hits = 0;
        for (const re of MINIFIED_JS_SIGNALS) {
          if (re.test(text) && ++hits >= 3) return true;
        }
      }
    }
  }
  if (/^\s*(?:const|let|var|function|import|export)\s+[A-Za-z_$]/m.test(text)) {
    const codeLines = text
      .split('\n')
      .filter(l =>
        /^\s*(?:const|let|var|function|return|if\s*\(|for\s*\(|}\s*else\b|\}\)?;?$)/.test(
          l
        )
      ).length;
    if (codeLines >= 3) return true;
  }
  return false;
};
const isNonPromptAsset = asset =>
  /\.(?:py|d\.ts|ts|tsx|js|jsx|mjs|cjs|sh|css|svg)(?:\.zst)?$/i.test(
    asset.name
  ) ||
  /(?:^|\/)changelog\.md(?:\.zst)?$/i.test(asset.name) ||
  looksLikeEmbeddedCode(asset.text);
const SUBSTR_SLICE = 16;
const SUBSTR_MAX_SLICES = 512;
const SUBSTR_MAX_BUCKET = 32;

const h1HeadingOf = text =>
  normalizeLineEndings(text)
    .split('\n')
    .map(l => l.trim())
    .find(l => l.startsWith('# ') && l.length >= 4) || null;

const commonPrefixLen = (a, b) => {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
};

const buildSubstringIndex = entries => {
  const map = new Map();
  const longEntries = [];
  const saturatedKeys = new Set();
  const overflowEntries = new Set();
  const addSlice = (key, e) => {
    let bucket = map.get(key);
    if (!bucket) {
      bucket = [];
      map.set(key, bucket);
    }
    if (bucket.length < SUBSTR_MAX_BUCKET) {
      if (bucket[bucket.length - 1] !== e) bucket.push(e);
    } else if (bucket[bucket.length - 1] !== e) {
      saturatedKeys.add(key);
      overflowEntries.add(e);
    }
  };
  for (const e of entries) {
    const t = e.text;
    if (t.length < SUBSTR_SLICE) continue;
    const maxPos = Math.min(
      t.length - SUBSTR_SLICE,
      SUBSTR_SLICE * SUBSTR_MAX_SLICES
    );
    for (let pos = 0; pos <= maxPos; pos += SUBSTR_SLICE) {
      addSlice(t.slice(pos, pos + SUBSTR_SLICE), e);
    }
    if (t.length > SUBSTR_SLICE * SUBSTR_MAX_SLICES + SUBSTR_SLICE) {
      addSlice(t.slice(t.length - SUBSTR_SLICE), e);
      longEntries.push(e);
    }
  }
  map.allEntries = entries;
  map.longEntries = longEntries;
  map.saturatedKeys = saturatedKeys;
  map.overflowEntries = overflowEntries;
  return map;
};

const findSuperstrings = (needle, substrIndex) => {
  if (!needle || needle.length < SUBSTR_SLICE) return [];
  const seen = new Set();
  const out = [];
  const testEntry = e => {
    const id = e.cid ?? e;
    if (seen.has(id)) return;
    seen.add(id);
    if (e.text.includes(needle)) out.push(e);
  };
  if (needle.length < 2 * SUBSTR_SLICE - 1 && substrIndex.allEntries) {
    for (const e of substrIndex.allEntries) {
      if (e.text.length >= needle.length) testEntry(e);
    }
    return out;
  }
  const span = 2 * SUBSTR_SLICE - 1;
  let bestBase = 0;
  if (needle.length >= span && substrIndex.saturatedKeys) {
    const bases = [0];
    if (needle.length > span) {
      bases.push(needle.length - span);
      const mid = Math.floor((needle.length - span) / 2);
      if (mid > 0 && mid < needle.length - span) bases.push(mid);
    }
    let bestScore = Infinity;
    for (const b of bases) {
      let sat = 0;
      let load = 0;
      for (let off = 0; off < SUBSTR_SLICE; off++) {
        const key = needle.slice(b + off, b + off + SUBSTR_SLICE);
        if (substrIndex.saturatedKeys.has(key)) sat++;
        const bucket = substrIndex.get(key);
        if (bucket) load += bucket.length;
      }
      const score = sat * 1e6 + load;
      if (score < bestScore) {
        bestScore = score;
        bestBase = b;
      }
    }
  }
  const maxOffset = Math.min(
    SUBSTR_SLICE - 1,
    needle.length - bestBase - SUBSTR_SLICE
  );
  let hitSaturated = false;
  for (let off = 0; off <= maxOffset; off++) {
    const key = needle.slice(bestBase + off, bestBase + off + SUBSTR_SLICE);
    if (substrIndex.saturatedKeys && substrIndex.saturatedKeys.has(key)) {
      hitSaturated = true;
    }
    const bucket = substrIndex.get(key);
    if (!bucket) continue;
    for (const e of bucket) testEntry(e);
  }
  if (hitSaturated && substrIndex.overflowEntries) {
    for (const e of substrIndex.overflowEntries) {
      if (e.text.length >= needle.length) testEntry(e);
    }
  }
  if (substrIndex.longEntries) {
    for (const e of substrIndex.longEntries) {
      if (e.text.length >= needle.length) testEntry(e);
    }
  }
  return out;
};

const wordShinglesCache = new Map();
const wordShingles = text => {
  const cached = wordShinglesCache.get(text);
  if (cached) return cached;
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const set = new Set();
  if (words.length < 3) {
    for (const w of words) set.add(w);
  } else {
    for (let i = 0; i <= words.length - 3; i++) {
      set.add(`${words[i]} ${words[i + 1]} ${words[i + 2]}`);
    }
  }
  if (wordShinglesCache.size >= 50000) wordShinglesCache.clear();
  wordShinglesCache.set(text, set);
  return set;
};

const shingleSimilarity = (a, b) => {
  const sa = wordShingles(a);
  const sb = wordShingles(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let inter = 0;
  for (const x of sa) {
    if (sb.has(x)) inter++;
  }
  const union = sa.size + sb.size - inter;
  const jaccard = union === 0 ? 0 : inter / union;
  const contain = inter / Math.min(sa.size, sb.size);
  if (jaccard >= 0.38 && contain >= 0.65) {
    return Math.max(jaccard, contain * 0.85);
  }
  return jaccard;
};

const lineOverlap = (a, b) => {
  const linesOf = s =>
    new Set(
      normalizeLineEndings(s)
        .split('\n')
        .map(l => l.trim())
        .filter(l => l.length >= 20)
    );
  const la = linesOf(a);
  const lb = linesOf(b);
  if (la.size === 0 || lb.size === 0) return shingleSimilarity(a, b);
  let inter = 0;
  for (const l of la) {
    if (lb.has(l)) inter++;
  }
  return inter / Math.min(la.size, lb.size);
};

const probesForText = text => {
  const tr = text.trim();
  if (tr.length < SUBSTR_SLICE) return [];
  const probes = [];
  const win = Math.min(32, tr.length);
  probes.push(tr.slice(0, win));
  if (tr.length >= 72) {
    const mid = Math.floor((tr.length - win) / 2);
    probes.push(tr.slice(mid, mid + win));
    probes.push(tr.slice(tr.length - win));
  } else if (tr.length >= 40) {
    probes.push(tr.slice(tr.length - win));
  }
  return [...new Set(probes)];
};

const buildPrevStringIndex = prevBundlePath => {
  if (!prevBundlePath || !fs.existsSync(prevBundlePath)) return null;
  const exact = new Set();
  const add = s => {
    if (!s) return;
    exact.add(s);
    const tr = s.trim();
    if (tr.length >= 24) {
      exact.add(tr);
    }
  };
  if (isAotSourceFile(prevBundlePath)) {
    const prevInv = loadAotInventory(prevBundlePath);
    for (const e of prevInv.entries) add(e.text);
    for (const a of prevInv.assets) add(a.text);
  } else {
    const code = fs.readFileSync(prevBundlePath, 'utf8');
    const bundle = loadBundleSites(code, { useCache: true });
    for (const site of bundle.sites) {
      if (site.kind === 'string' && site.value) add(site.value);
      else if (site.kind === 'template' && site.quasis) {
        for (const q of site.quasis) {
          add(q);
          add(unescapeJsTemplatePiece(q));
        }
      }
    }
  }
  return { exact };
};

const inPrevIndex = (text, prevIdx) => {
  if (!prevIdx) return false;
  if (prevIdx.exact.has(text)) return true;
  const tr = text.trim();
  if (prevIdx.exact.has(tr)) return true;
  return false;
};

const makeSyntheticSlotName = (promptId, num) => {
  const base = String(promptId || 'PROMPT')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return `${base || 'PROMPT'}_VAR_${num}`;
};

const computeChunkSpans = pieces => {
  const spans = [{ pieceIdx: 0, start: 0 }];
  let i = 0;
  let pos = 0;
  while (i < pieces.length) {
    const piece = pieces[i];
    if (pos >= piece.length) {
      i++;
      pos = 0;
      continue;
    }
    if (
      piece[pos] === '\\' &&
      pos + 1 < piece.length &&
      (piece[pos + 1] === '$' || piece[pos + 1] === '`')
    ) {
      pos += 2;
      continue;
    }
    if (piece[pos] === '$' && piece[pos + 1] === '{') {
      spans[spans.length - 1].endPieceIdx = i;
      spans[spans.length - 1].end = pos;
      let depth = 1;
      let quote = null;
      const tplStack = [];
      let curI = i;
      let curP = pos + 2;
      while (curI < pieces.length && depth > 0) {
        const curStr = pieces[curI];
        while (curP < curStr.length && depth > 0) {
          const cj = curStr[curP];
          if (quote !== null) {
            if (cj === '\\' && curP + 1 < curStr.length) {
              curP += 2;
              continue;
            }
            if (quote === '`' && cj === '$' && curStr[curP + 1] === '{') {
              tplStack.push(depth);
              depth = 1;
              quote = null;
              curP += 2;
              continue;
            }
            if (cj === quote) quote = null;
            curP++;
            continue;
          }
          if (cj === '"' || cj === "'" || cj === '`') {
            quote = cj;
            curP++;
            continue;
          }
          if (cj === '{') {
            depth++;
          } else if (cj === '}') {
            depth--;
            if (depth === 0 && tplStack.length > 0) {
              depth = tplStack.pop();
              quote = '`';
            }
          }
          curP++;
        }
        if (depth > 0) {
          curI++;
          curP = 0;
        }
      }
      if (depth !== 0) return null;
      spans.push({ pieceIdx: curI, start: curP });
      i = curI;
      pos = curP;
      continue;
    }
    pos++;
  }
  spans[spans.length - 1].endPieceIdx = pieces.length - 1;
  spans[spans.length - 1].end = pieces[pieces.length - 1].length;
  return spans;
};

const applyTemplateEdits = (
  oldPieces,
  identifiers,
  identifierMap,
  edits,
  promptId
) => {
  const baseline = reconstructContentFromPieces(
    oldPieces,
    identifiers,
    identifierMap
  );
  const sp = splitTemplateByInterpolations(baseline);
  if (!sp) return null;
  const spans = computeChunkSpans(oldPieces);
  if (!spans || spans.length !== sp.chunks.length) return null;

  const sorted = [...edits].sort((a, b) => b.startChunk - a.startChunk);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].endChunk >= sorted[i - 1].startChunk) return null;
  }

  let nextPieces = [...oldPieces];
  let nextIds = [...(identifiers || [])];
  const nextMap = { ...(identifierMap || {}) };
  let maxIdNum = nextIds.reduce(
    (m, id) => Math.max(m, Number.isFinite(Number(id)) ? Number(id) : -1),
    -1
  );

  for (const ed of sorted) {
    const startSpan = spans[ed.startChunk];
    const endSpan = spans[ed.endChunk];
    if (!startSpan || !endSpan) return null;
    if (ed.split) {
      if (startSpan.pieceIdx !== endSpan.pieceIdx) return null;
      const pIdx = startSpan.pieceIdx;
      const orig = nextPieces[pIdx];
      maxIdNum++;
      const newId = maxIdNum;
      const varName = makeSyntheticSlotName(promptId, newId);
      const headEsc = escapeTemplateRaw(ed.split.head);
      const tailEsc = escapeTemplateRaw(ed.split.tail);
      const left = `${orig.slice(0, startSpan.start)}${headEsc}\${`;
      const right = `}${tailEsc}${orig.slice(endSpan.end)}`;
      nextPieces = [
        ...nextPieces.slice(0, pIdx),
        left,
        right,
        ...nextPieces.slice(pIdx + 1),
      ];
      nextIds = [...nextIds.slice(0, pIdx), newId, ...nextIds.slice(pIdx)];
      nextMap[String(newId)] = varName;
      continue;
    }

    const repEsc = ed.raw ? ed.text : escapeTemplateRaw(ed.text);
    const sIdx = startSpan.pieceIdx;
    const eIdx = endSpan.pieceIdx;
    const merged =
      nextPieces[sIdx].slice(0, startSpan.start) +
      repEsc +
      nextPieces[eIdx].slice(endSpan.end);
    nextPieces = [
      ...nextPieces.slice(0, sIdx),
      merged,
      ...nextPieces.slice(eIdx + 1),
    ];
    if (eIdx > sIdx) {
      nextIds = [...nextIds.slice(0, sIdx), ...nextIds.slice(eIdx)];
    }
  }

  const liveIdKeys = new Set(nextIds.map(String));
  const prunedMap = {};
  for (const [k, v] of Object.entries(nextMap)) {
    if (liveIdKeys.has(k)) prunedMap[k] = v;
  }

  const checkBase = reconstructContentFromPieces(
    nextPieces,
    nextIds,
    prunedMap
  );
  const checkSp = splitTemplateByInterpolations(checkBase);
  if (!checkSp) return null;

  if (nextIds.length === 0 && nextPieces.length === 1) {
    return {
      pieces: [unescapeJsTemplatePiece(nextPieces[0])],
      identifiers: [],
      identifierMap: {},
    };
  }
  return {
    pieces: nextPieces,
    identifiers: nextIds,
    identifierMap: prunedMap,
  };
};

const lookupInIndex = (text, index, version) => {
  const candidates = [text];
  if (version && text.includes('<<CCVERSION>>')) {
    candidates.unshift(text.replace(/<<CCVERSION>>/g, version));
  }
  for (const c of candidates) {
    const hit = index.allStrings.get(c);
    if (hit && hit.length > 0) return hit;
    const unesc = unescapeJsTemplatePiece(c);
    if (unesc !== c) {
      const hitU = index.allStrings.get(unesc);
      if (hitU && hitU.length > 0) return hitU;
    }
  }
  return null;
};

const extractStringsFromAot = (
  inventoryOrPath,
  {
    existingData = null,
    version = null,
    minLength = 500,
    prevBundlePath = null,
    helpers,
  }
) => {
  const inventory =
    typeof inventoryOrPath === 'string'
      ? loadAotInventory(inventoryOrPath)
      : inventoryOrPath;
  const ccVer = version || inventory.version;
  if (inventory.patched && !process.env.TWEAKCC_ALLOW_PATCHED_EXTRACT) {
    throw new Error(
      'Refusing to extract prompts from a patched Bun AOT binary (use pristine ~/.tweakcc/native-binary.backup)'
    );
  }

  const index = buildAotInventoryIndex(inventory);
  const substrIndex = buildSubstringIndex(index.nonAtomEntries);
  const prevIdx = buildPrevStringIndex(
    prevBundlePath || process.env.TWEAKCC_PREV_BUNDLE || null
  );

  const claimedCids = new Set();
  const claimedAssets = new Set();
  const emitted = [];
  const emittedIds = new Set();
  const pendingSeed = [];
  const unmatchedSeed = [];
  const stats = {
    assetExact: 0,
    assetInSc: 0,
    assetEdited: 0,
    plainExact: 0,
    plainTrimmed: 0,
    plainEdited: 0,
    templateExact: 0,
    templateFolded: 0,
    templatePartialUpdated: 0,
    templatePartialCarried: 0,
    foldedIntoParent: 0,
    compositeMerged: 0,
    droppedSeed: 0,
    newAssets: 0,
    newCacheModel: 0,
    newProseAnonymous: 0,
    newGateCandidates: 0,
  };

  const seenSeedKeys = new Set();
  const seedPrompts = [];
  for (const p of existingData?.prompts || []) {
    const key = JSON.stringify([
      p.id || '',
      p.pieces || [],
      p.identifiers || [],
    ]);
    if (seenSeedKeys.has(key)) continue;
    seenSeedKeys.add(key);
    seedPrompts.push(p);
  }

  const claimCids = cids => {
    for (const cid of cids) claimedCids.add(cid);
  };

  const seedMatchedIds = new Set();
  const emitSeed = (oldP, overrides = {}) => {
    const out = {
      name: oldP.name || '',
      id: oldP.id || '',
      description: oldP.description || '',
      pieces: oldP.pieces,
      identifiers: oldP.identifiers || [],
      identifierMap: oldP.identifierMap || {},
      ...(oldP.asset ? { asset: oldP.asset } : {}),
      ...(oldP.platforms ? { platforms: oldP.platforms } : {}),
      version: oldP.version || ccVer,
      ...overrides,
    };
    if (overrides.asset === null) delete out.asset;
    emitted.push(out);
    if (out.id) {
      emittedIds.add(out.id);
      seedMatchedIds.add(out.id);
    }
  };

  for (const oldP of seedPrompts) {
    if (oldP.asset) {
      const raw = (oldP.pieces || []).join('');
      const withVer = ccVer ? raw.replace(/<<CCVERSION>>/g, ccVer) : raw;
      const unesc = unescapeJsTemplatePiece(withVer);
      const normUnesc = normalizeLineEndings(unesc).trim();
      const normRaw = normalizeLineEndings(withVer).trim();
      const byAsset =
        index.assetsByNormText.get(normUnesc) ||
        index.assetsByNormText.get(normRaw);
      if (byAsset && byAsset.length > 0) {
        const chosen =
          byAsset.find(a => !claimedAssets.has(a.name)) || byAsset[0];
        claimedAssets.add(chosen.name);
        emitSeed(oldP, { asset: chosen.name });
        stats.assetExact++;
        continue;
      }
      const scHit =
        lookupInIndex(unesc, index, ccVer) ||
        lookupInIndex(normUnesc, index, ccVer);
      if (scHit) {
        claimCids(scHit);
        emitSeed(oldP, { asset: null });
        stats.assetInSc++;
        continue;
      }
      pendingSeed.push(oldP);
      continue;
    }

    if (!oldP.identifiers || oldP.identifiers.length === 0) {
      const full = (oldP.pieces || []).join('');
      const hit = lookupInIndex(full, index, ccVer);
      if (hit) {
        claimCids(hit);
        emitSeed(oldP);
        stats.plainExact++;
        continue;
      }
      pendingSeed.push(oldP);
      continue;
    }

    const baseline = reconstructContentFromPieces(
      oldP.pieces,
      oldP.identifiers,
      oldP.identifierMap
    );
    const baselineWithVer = ccVer
      ? baseline.replace(/<<CCVERSION>>/g, ccVer)
      : baseline;
    const sp = splitTemplateByInterpolations(baselineWithVer);
    if (!sp) {
      pendingSeed.push(oldP);
      continue;
    }
    const chunks = sp.chunks.map(c => unescapeJsTemplatePiece(c));
    const nonEmpty = chunks.filter(c => c.length > 0);
    if (nonEmpty.length === 0) {
      const innerProse = (oldP.pieces || [])
        .map((piece, idx) => {
          let out = piece;
          if (idx > 0) {
            const close = out.indexOf('}');
            out = close >= 0 ? out.slice(close + 1) : out;
          }
          if (idx < oldP.pieces.length - 1) out = out.replace(/\$\{$/, '');
          return unescapeJsTemplatePiece(
            ccVer ? out.replace(/<<CCVERSION>>/g, ccVer) : out
          );
        })
        .filter(s => s.trim().length >= MIN_TEMPLATE_CHUNK_LENGTH);
      if (innerProse.length > 0) {
        let innerMatched = 0;
        let innerMatchedLong = 0;
        const innerCids = [];
        for (const seg of innerProse) {
          const hit =
            lookupInIndex(seg, index, ccVer) ||
            lookupInIndex(seg.trim(), index, ccVer);
          if (hit) {
            innerMatched++;
            if (seg.trim().length >= 28) innerMatchedLong++;
            innerCids.push(...hit);
          }
        }
        if (
          (innerMatched > 0 && innerMatched / innerProse.length >= 0.5) ||
          innerMatchedLong >= 1
        ) {
          claimCids(innerCids);
          emitSeed(oldP);
          stats.templateExact++;
          continue;
        }
      }
      pendingSeed.push(oldP);
      continue;
    }
    let matchedAll = 0;
    let longTotal = 0;
    let longMatched = 0;
    const longCids = [];
    for (const ch of nonEmpty) {
      const isLong = ch.length >= MIN_TEMPLATE_CHUNK_LENGTH;
      if (isLong) longTotal++;
      let hit = lookupInIndex(ch, index, ccVer);
      if (!hit && ch.trim().length >= MIN_TEMPLATE_CHUNK_LENGTH) {
        hit = lookupInIndex(ch.trim(), index, ccVer);
      }
      if (hit) {
        matchedAll++;
        if (isLong) {
          longMatched++;
          longCids.push(...hit);
        }
      }
    }
    if (
      matchedAll === nonEmpty.length ||
      (longTotal > 0 && longMatched === longTotal)
    ) {
      claimCids(longCids);
      emitSeed(oldP);
      stats.templateExact++;
      continue;
    }
    pendingSeed.push(oldP);
  }

  const pendingAssetInfos = [];
  for (const oldP of pendingSeed) {
    if (!oldP.asset) continue;
    const raw = (oldP.pieces || []).join('');
    const unesc = unescapeJsTemplatePiece(
      ccVer ? raw.replace(/<<CCVERSION>>/g, ccVer) : raw
    );
    pendingAssetInfos.push({
      oldP,
      unesc,
      stem: normalizeAssetStem(oldP.asset),
      h1: h1HeadingOf(unesc),
    });
  }
  const unclaimedAssetsPass2 = index.assets
    .filter(a => !claimedAssets.has(a.name))
    .map(a => ({ asset: a, h1: h1HeadingOf(a.text) }));
  const assetPairs = [];
  for (const info of pendingAssetInfos) {
    for (const candWrap of unclaimedAssetsPass2) {
      const cand = candWrap.asset;
      const sameStem = cand.stem === info.stem;
      const ov = lineOverlap(info.unesc, cand.text);
      const minOv = sameStem ? 0.25 : 0.45;
      if (ov < minOv) continue;
      if (
        info.h1 &&
        candWrap.h1 &&
        info.h1 !== candWrap.h1 &&
        shingleSimilarity(info.h1, candWrap.h1) < 0.5 &&
        ov < 0.75
      ) {
        continue;
      }
      const score =
        ov +
        (info.h1 && info.h1 === candWrap.h1 ? 0.5 : 0) +
        (sameStem ? 0.1 : 0);
      assetPairs.push({ info, cand, score });
    }
  }
  assetPairs.sort((a, b) => b.score - a.score);
  const matchedPendingAssets = new Set();
  for (const pair of assetPairs) {
    if (
      matchedPendingAssets.has(pair.info.oldP) ||
      claimedAssets.has(pair.cand.name)
    ) {
      continue;
    }
    matchedPendingAssets.add(pair.info.oldP);
    claimedAssets.add(pair.cand.name);
    emitSeed(pair.info.oldP, {
      pieces: [pair.cand.text],
      identifiers: [],
      identifierMap: {},
      asset: pair.cand.name,
      version: ccVer,
    });
    stats.assetEdited++;
  }

  for (const oldP of pendingSeed) {
    if (oldP.asset) {
      if (matchedPendingAssets.has(oldP)) continue;
      const raw = (oldP.pieces || []).join('');
      const unesc = unescapeJsTemplatePiece(
        ccVer ? raw.replace(/<<CCVERSION>>/g, ccVer) : raw
      );

      const probes = probesForText(unesc);
      let bestSc = null;
      let bestScScore = 0;
      const seenCand = new Set();
      for (const probe of probes) {
        for (const cand of findSuperstrings(probe, substrIndex)) {
          if (claimedCids.has(cand.cid) || seenCand.has(cand.cid)) continue;
          seenCand.add(cand.cid);
          if (cand.text.length < Math.min(80, unesc.length * 0.4)) continue;
          const sc = lineOverlap(unesc, cand.text);
          if (sc >= 0.45 && sc > bestScScore) {
            bestScScore = sc;
            bestSc = cand;
          }
        }
      }
      const firstHeading = h1HeadingOf(unesc);
      if (!bestSc && firstHeading && firstHeading.length >= 12) {
        const headingHits = findSuperstrings(firstHeading, substrIndex).filter(
          c =>
            !claimedCids.has(c.cid) &&
            c.text.length >= 150 &&
            normalizeLineEndings(c.text).trim().startsWith(firstHeading)
        );
        if (headingHits.length === 1) bestSc = headingHits[0];
      }
      if (bestSc) {
        claimedCids.add(bestSc.cid);
        emitSeed(oldP, {
          pieces: [bestSc.text],
          identifiers: [],
          identifierMap: {},
          asset: null,
          version: ccVer,
        });
        stats.assetEdited++;
        continue;
      }

      stats.droppedSeed++;
      unmatchedSeed.push(oldP);
      continue;
    }

    if (!oldP.identifiers || oldP.identifiers.length === 0) {
      const full = (oldP.pieces || []).join('');
      const unesc = unescapeJsTemplatePiece(
        ccVer ? full.replace(/<<CCVERSION>>/g, ccVer) : full
      );
      const trimmed = unesc.trim();
      if (trimmed.length >= MIN_TEMPLATE_CHUNK_LENGTH) {
        const trimCids = index.nonAtomStrings.get(trimmed);
        if (trimCids && trimCids.length > 0) {
          const freeCid = trimCids.find(c => !claimedCids.has(c));
          if (freeCid !== undefined) {
            claimedCids.add(freeCid);
            emitSeed(oldP, {
              pieces: [trimmed],
              version: ccVer,
            });
            stats.plainTrimmed++;
            continue;
          }
        }
      }

      const probes = probesForText(unesc);
      let bestCand = null;
      let bestScore = 0;
      let foldedIntoClaimed = false;
      const seenCand = new Set();
      for (const probe of probes) {
        for (const cand of findSuperstrings(probe, substrIndex)) {
          if (seenCand.has(cand.cid)) continue;
          seenCand.add(cand.cid);
          if (claimedCids.has(cand.cid)) {
            if (trimmed.length >= 30 && cand.text.includes(trimmed)) {
              foldedIntoClaimed = true;
            }
            continue;
          }
          const sim = shingleSimilarity(unesc, cand.text);
          const contained =
            trimmed.length >= 40 &&
            cand.text.includes(trimmed) &&
            cand.text.length <= unesc.length * 2.5 + 80;
          const prefBoost =
            commonPrefixLen(unesc, cand.text) >= 60 &&
            cand.text.length >= unesc.length * 0.45 &&
            cand.text.length <= unesc.length * 2.5 + 120 &&
            sim >= 0.2;
          const score = contained
            ? Math.max(sim, 0.7)
            : prefBoost
              ? Math.max(sim, 0.65)
              : sim;
          if (
            score >= 0.5 &&
            cand.text.length >= unesc.length * 0.45 &&
            cand.text.length <= unesc.length * 2.6 + 80 &&
            score > bestScore
          ) {
            bestScore = score;
            bestCand = cand;
          }
        }
      }
      if (bestCand) {
        claimedCids.add(bestCand.cid);
        emitSeed(oldP, {
          pieces: [bestCand.text],
          identifiers: [],
          identifierMap: {},
          version: ccVer,
        });
        stats.plainEdited++;
        continue;
      }
      if (foldedIntoClaimed) {
        stats.foldedIntoParent++;
      } else {
        stats.droppedSeed++;
        unmatchedSeed.push(oldP);
      }
      continue;
    }

    const baseline = reconstructContentFromPieces(
      oldP.pieces,
      oldP.identifiers,
      oldP.identifierMap
    );
    const baselineWithVer = ccVer
      ? baseline.replace(/<<CCVERSION>>/g, ccVer)
      : baseline;
    const sp = splitTemplateByInterpolations(baselineWithVer);
    if (!sp) {
      stats.droppedSeed++;
      continue;
    }
    const chunks = sp.chunks.map(c => unescapeJsTemplatePiece(c));
    const longIndices = [];
    const matchedExactIndices = [];
    const matchedLongCids = [];
    for (let k = 0; k < chunks.length; k++) {
      const ch = chunks[k];
      if (ch.length < MIN_TEMPLATE_CHUNK_LENGTH) continue;
      longIndices.push(k);
      const hit =
        lookupInIndex(ch, index, ccVer) ||
        (ch.trim().length >= MIN_TEMPLATE_CHUNK_LENGTH
          ? lookupInIndex(ch.trim(), index, ccVer)
          : null);
      if (hit) {
        matchedExactIndices.push(k);
        matchedLongCids.push(...hit);
      }
    }

    const reconcilePartial = (strictSingleSim, allowFallbackCarry) => {
      const matchedSet = new Set(matchedExactIndices);
      const usedCids = new Set(matchedLongCids);
      const newCids = [...matchedLongCids];
      const edits = [];
      let consumedThrough = -1;

      const findChunkInText = (chunkText, hay, fromPos) => {
        const tr = chunkText.trim();
        if (tr.length < 3) return null;
        const exactAt = hay.indexOf(tr, fromPos);
        if (exactAt >= 0) return { at: exactAt, len: tr.length };
        if (tr.length >= 28) {
          const head = tr.slice(0, Math.min(48, tr.length));
          const hAt = hay.indexOf(head, fromPos);
          if (hAt >= 0) return { at: hAt, len: head.length };
          const tail = tr.slice(-Math.min(40, tr.length));
          const tAt = hay.indexOf(tail, fromPos);
          if (tAt >= 0) return { at: tAt, len: tail.length };
        }
        return null;
      };

      const measureAbsorbedSpan = (k, candText) => {
        const hit0 = findChunkInText(chunks[k], candText, 0);
        if (!hit0) return { startK: k, endK: k };
        let startK = k;
        let pos = hit0.at + hit0.len;
        let endK = k;

        if (hit0.at >= 4) {
          let backLimit = hit0.at;
          for (let j = k - 1; j > consumedThrough; j--) {
            if (chunks[j].trim().length < 3) continue;
            const prevHit = findChunkInText(
              chunks[j],
              candText.slice(0, backLimit),
              0
            );
            if (prevHit) {
              startK = j;
              backLimit = prevHit.at;
            } else {
              break;
            }
          }
          if (
            startK === 1 &&
            consumedThrough < 0 &&
            chunks[0].trim().length === 0 &&
            backLimit >= 12
          ) {
            startK = 0;
          }
        }

        for (let j = k + 1; j < chunks.length; j++) {
          const tr = chunks[j].trim();
          if (tr.length < 3) continue;
          const hit = findChunkInText(chunks[j], candText, pos);
          if (hit) {
            endK = j;
            pos = hit.at + hit.len;
          } else {
            break;
          }
        }

        return { startK, endK };
      };

      for (const k of longIndices) {
        if (matchedSet.has(k) || k <= consumedThrough) continue;
        const missed = chunks[k];
        const trimmed = missed.trim();
        const probes = probesForText(missed);
        let best = null;
        let bestScore = 0;
        let bestSpan = { startK: k, endK: k };
        let bestPrefixCand = null;
        const seenCand = new Set();

        const considerCand = cand => {
          if (
            claimedCids.has(cand.cid) ||
            usedCids.has(cand.cid) ||
            seenCand.has(cand.cid)
          ) {
            return;
          }
          seenCand.add(cand.cid);
          const span = measureAbsorbedSpan(k, cand.text);
          if (span.startK <= consumedThrough) return;
          const spanChunks = chunks.slice(span.startK, span.endK + 1);
          const spanLen = spanChunks.reduce((a, c) => a + c.length, 0);
          const spanCount = span.endK - span.startK;

          if (spanCount > 0) {
            if (
              cand.text.length < spanLen * 0.65 ||
              cand.text.length > spanLen * 2.5 + spanCount * 450 + 250
            ) {
              return;
            }
            const sim = shingleSimilarity(spanChunks.join(' '), cand.text);
            const score = Math.max(sim, 0.72) + spanCount * 0.05;
            if (score > bestScore) {
              bestScore = score;
              best = cand;
              bestSpan = span;
            }
            return;
          }

          const sim = shingleSimilarity(missed, cand.text);
          const prefixLen = commonPrefixLen(
            missed.trimStart(),
            cand.text.trimStart()
          );
          if (
            prefixLen >= 40 &&
            cand.text.length < missed.length * 0.85 &&
            missed.length - cand.text.length >= 24
          ) {
            if (!bestPrefixCand || prefixLen > bestPrefixCand.prefixLen) {
              bestPrefixCand = { cand, prefixLen };
            }
          }
          const minLen = Math.max(20, missed.length * 0.48);
          const maxLen = missed.length * 2.2 + 80;
          const isSubChunk =
            !strictSingleSim &&
            cand.text.length >= Math.max(32, missed.length * 0.55) &&
            missed.includes(cand.text.trim());
          const score = isSubChunk ? Math.max(sim, 0.6) : sim;
          const thresh = strictSingleSim ? 0.55 : 0.5;
          if (
            score >= thresh &&
            cand.text.length >= minLen &&
            cand.text.length <= maxLen &&
            score > bestScore
          ) {
            bestScore = score;
            best = cand;
            bestSpan = span;
          }
        };

        const trimHit = index.nonAtomStrings.get(trimmed);
        if (trimHit && trimHit.length > 0) {
          const e = index.byCid.get(trimHit[0]);
          if (e) considerCand(e);
        }
        for (const probe of probes) {
          for (const cand of findSuperstrings(probe, substrIndex)) {
            considerCand(cand);
          }
        }

        const findSplitPeer = (knownCand, side) => {
          const missedTrim = missed.trim();
          const anchor =
            side === 'tail'
              ? missedTrim.slice(-Math.min(24, missedTrim.length))
              : missedTrim.slice(0, Math.min(24, missedTrim.length));
          if (anchor.length < 16 || knownCand.text.includes(anchor)) {
            return null;
          }
          const sliceRaw =
            side === 'tail'
              ? missed.slice(
                  Math.max(
                    0,
                    Math.min(
                      commonPrefixLen(
                        missed.trimStart(),
                        knownCand.text.trimStart()
                      ),
                      knownCand.text.length
                    ) - 8
                  )
                )
              : missed.slice(
                  0,
                  Math.max(0, missed.length - knownCand.text.length + 8)
                );
          if (sliceRaw.trim().length < 16) return null;
          const lines = normalizeLineEndings(sliceRaw)
            .split('\n')
            .map(l => l.trim())
            .filter(l => l.length >= 16);
          const peerProbes = [anchor];
          if (lines.length > 0) {
            peerProbes.push(
              lines[lines.length - 1].slice(0, 48),
              lines[0].slice(0, 48)
            );
          }
          if (sliceRaw.trim().length >= 32) {
            peerProbes.push(
              side === 'tail'
                ? sliceRaw.trim().slice(-48)
                : sliceRaw.trim().slice(0, 48)
            );
          }
          let peerCand = null;
          let peerBestScore = 0;
          for (const tp of [...new Set(peerProbes)]) {
            if (tp.length < SUBSTR_SLICE) continue;
            for (const cand of findSuperstrings(tp, substrIndex)) {
              if (
                cand.cid === knownCand.cid ||
                claimedCids.has(cand.cid) ||
                usedCids.has(cand.cid)
              ) {
                continue;
              }
              const sim = shingleSimilarity(sliceRaw, cand.text);
              const exactSlice =
                cand.text.trim().length >= 16 &&
                sliceRaw.includes(cand.text.trim());
              const hasAnchor = cand.text.includes(anchor);
              const sc = hasAnchor
                ? Math.max(sim, 0.75)
                : exactSlice
                  ? Math.max(sim, 0.7)
                  : sim;
              if (
                sc >= 0.45 &&
                cand.text.length >= 16 &&
                cand.text.length <= sliceRaw.length * 2.5 + 160 &&
                sc > peerBestScore
              ) {
                peerBestScore = sc;
                peerCand = cand;
              }
            }
          }
          return peerCand;
        };

        const recordSplitEdit = (headCand, tailCand) => {
          edits.push({
            startChunk: k,
            endChunk: k,
            split: { head: headCand.text, tail: tailCand.text },
          });
          usedCids.add(headCand.cid);
          usedCids.add(tailCand.cid);
          newCids.push(headCand.cid, tailCand.cid);
          consumedThrough = k;
        };

        if (best) {
          if (bestSpan.startK === bestSpan.endK) {
            const splitTail = findSplitPeer(best, 'tail');
            if (splitTail) {
              recordSplitEdit(best, splitTail);
              continue;
            }
            const splitHead = findSplitPeer(best, 'head');
            if (splitHead) {
              recordSplitEdit(splitHead, best);
              continue;
            }
          }
          while (
            edits.length > 0 &&
            edits[edits.length - 1].endChunk >= bestSpan.startK
          ) {
            edits.pop();
          }
          edits.push({
            startChunk: bestSpan.startK,
            endChunk: bestSpan.endK,
            text: best.text,
          });
          usedCids.add(best.cid);
          newCids.push(best.cid);
          consumedThrough = bestSpan.endK;
          continue;
        }

        if (bestPrefixCand) {
          const headCand = bestPrefixCand.cand;
          const tailCand = findSplitPeer(headCand, 'tail');
          if (tailCand) recordSplitEdit(headCand, tailCand);
        }
      }

      if (edits.length > 0) {
        const res = applyTemplateEdits(
          oldP.pieces,
          oldP.identifiers,
          oldP.identifierMap,
          edits,
          oldP.id
        );
        if (res) {
          claimCids(newCids);
          emitSeed(oldP, {
            pieces: res.pieces,
            identifiers: res.identifiers,
            identifierMap: res.identifierMap,
            version: ccVer,
          });
          stats.templatePartialUpdated++;
          return true;
        }
      }
      if (allowFallbackCarry) {
        claimCids(matchedLongCids);
        emitSeed(oldP);
        stats.templatePartialCarried++;
        return true;
      }
      return false;
    };

    if (matchedExactIndices.length === 0 && longIndices.length > 0) {
      const longChunks = longIndices
        .map(k => chunks[k])
        .sort((a, b) => b.length - a.length);
      const totalLitLen = chunks.reduce((acc, c) => acc + c.length, 0);
      const hasTrailingSlotRun =
        oldP.identifiers.length > 2 &&
        chunks.filter(c => c.trim().length === 0).length >= 2;
      const nonEmptyIndices = [];
      for (let k = 0; k < chunks.length; k++) {
        if (chunks[k].trim().length >= 2) nonEmptyIndices.push(k);
      }
      const startsWithSlot = chunks.length > 1 && chunks[0].trim().length === 0;
      const endsWithSlot =
        chunks.length > 1 && chunks[chunks.length - 1].trim().length === 0;
      let foldedCand = null;
      let foldedScore = 0;
      let foldedClaimed = false;
      if (!hasTrailingSlotRun && nonEmptyIndices.length > 0) {
        const probes = probesForText(longChunks[0]);
        const seenCand = new Set();
        for (const probe of probes) {
          for (const cand of findSuperstrings(probe, substrIndex)) {
            if (seenCand.has(cand.cid)) continue;
            seenCand.add(cand.cid);
            if (claimedCids.has(cand.cid)) {
              foldedClaimed = true;
              continue;
            }
            if (
              cand.text.length < totalLitLen * 0.85 ||
              cand.text.length >
                totalLitLen * 3 + oldP.identifiers.length * 600 + 512
            ) {
              continue;
            }
            let pos = 0;
            let firstMatchPos = -1;
            let matchedAllChunks = true;
            let matchedLongChars = 0;
            for (const k of nonEmptyIndices) {
              const sub = chunks[k].trim();
              const isLong = chunks[k].length >= MIN_TEMPLATE_CHUNK_LENGTH;
              const at = cand.text.indexOf(sub, pos);
              if (at >= 0) {
                if (firstMatchPos < 0) firstMatchPos = at;
                pos = at + sub.length;
                if (isLong) matchedLongChars += sub.length;
              } else if (isLong) {
                const subShort = sub.slice(0, Math.min(48, sub.length));
                const atShort = cand.text.indexOf(subShort, pos);
                if (atShort >= 0 && subShort.length >= 24) {
                  if (firstMatchPos < 0) firstMatchPos = atShort;
                  pos = atShort + subShort.length;
                  matchedLongChars += subShort.length;
                } else {
                  matchedAllChunks = false;
                  break;
                }
              } else {
                matchedAllChunks = false;
                break;
              }
            }
            if (!matchedAllChunks) continue;
            if (startsWithSlot && firstMatchPos < 3) continue;
            if (endsWithSlot && cand.text.length - pos < 3) continue;
            const sim = shingleSimilarity(chunks.join(' '), cand.text);
            const score = matchedLongChars >= 60 ? Math.max(sim, 0.5) : sim;
            if (
              (sim >= 0.35 || matchedLongChars >= 60) &&
              score > foldedScore
            ) {
              foldedScore = score;
              foldedCand = cand;
            }
          }
        }
      }
      if (foldedCand) {
        claimedCids.add(foldedCand.cid);
        emitSeed(oldP, {
          pieces: [foldedCand.text],
          identifiers: [],
          identifierMap: {},
          version: ccVer,
        });
        stats.templateFolded++;
        continue;
      }

      if (reconcilePartial(false, false)) continue;

      if (foldedClaimed) {
        stats.foldedIntoParent++;
      } else {
        stats.droppedSeed++;
        unmatchedSeed.push(oldP);
      }
      continue;
    }

    if (matchedExactIndices.length > 0) {
      reconcilePartial(true, true);
      continue;
    }

    stats.droppedSeed++;
    unmatchedSeed.push(oldP);
  }

  const compositeHolders = new Map();
  for (const oldP of unmatchedSeed) {
    const raw = oldP.asset
      ? unescapeJsTemplatePiece((oldP.pieces || []).join(''))
      : unescapeJsTemplatePiece(
          reconstructContentFromPieces(
            oldP.pieces,
            oldP.identifiers,
            oldP.identifierMap
          )
        );
    const cleaned = raw.replace(/\$\{[^}]*\}/g, '\n');
    const lines = cleaned
      .split('\n')
      .map(s => s.trim())
      .filter(s => s.length >= 24 && /[A-Za-z]{3,}/.test(s));
    if (lines.length === 0) continue;
    const probeLine = lines.sort((a, b) => b.length - a.length)[0];
    const needle = probeLine.slice(0, Math.min(40, probeLine.length));
    const hits = findSuperstrings(needle, substrIndex).filter(
      c => !claimedCids.has(c.cid) && c.text.length >= probeLine.length
    );
    if (hits.length !== 1) continue;
    const cand = hits[0];
    const pos = cand.text.indexOf(needle);
    let list = compositeHolders.get(cand.cid);
    if (!list) {
      list = [];
      compositeHolders.set(cand.cid, list);
    }
    list.push({ oldP, cand, pos, matchLen: probeLine.length });
  }
  for (const [cid, group] of compositeHolders) {
    if (claimedCids.has(cid)) continue;
    group.sort((a, b) => a.pos - b.pos || b.matchLen - a.matchLen);
    const owner = group[0];
    if (
      group.length === 1 &&
      owner.cand.text.length > owner.matchLen * 6 + 400
    ) {
      continue;
    }
    if (
      (owner.oldP.identifiers || []).length > 0 &&
      owner.cand.text.length < (owner.oldP.pieces || []).join('').length * 0.6
    ) {
      continue;
    }
    claimedCids.add(cid);
    emitSeed(owner.oldP, {
      pieces: [owner.cand.text],
      identifiers: [],
      identifierMap: {},
      asset: null,
      version: ccVer,
    });
    stats.compositeMerged++;
    stats.droppedSeed = Math.max(0, stats.droppedSeed - 1);
    if (group.length > 1) {
      stats.foldedIntoParent += group.length - 1;
      stats.droppedSeed = Math.max(0, stats.droppedSeed - (group.length - 1));
    }
  }

  const gateCandidates = [];
  const gateSeen = new Set();
  const recordGate = (body, lead) => {
    const hash = helpers.sha1Hex(body);
    if (gateSeen.has(hash)) return;
    gateSeen.add(hash);
    gateCandidates.push({
      hash,
      len: body.length,
      lead,
      body,
    });
  };

  const emitFresh = (text, extra = {}) => {
    emitted.push({
      name: '',
      id: '',
      description: '',
      pieces: [text],
      identifiers: [],
      identifierMap: {},
      version: ccVer,
      ...extra,
    });
  };

  for (const a of index.assets) {
    if (claimedAssets.has(a.name)) continue;
    const escText = escapeTemplateRaw(a.text);
    const cls =
      helpers.classifyByCache(a.text) ||
      helpers.classifyByCache(a.normText) ||
      helpers.classifyByCache(escText) ||
      helpers.classifyByCache(escapeTemplateRaw(a.normText));
    if (cls && cls.facing !== 'model') continue;
    if (cls && cls.id && emittedIds.has(cls.id)) continue;
    if (!cls && isNonPromptAsset(a)) continue;
    if (!cls) recordGate(a.text, `[AOT asset=${a.name}]`);
    emitFresh(a.text, { asset: a.name });
    if (cls && cls.id) emittedIds.add(cls.id);
    stats.newAssets++;
  }

  for (const e of index.nonAtomEntries) {
    if (claimedCids.has(e.cid)) continue;
    const text = e.text;
    if (!text || text.length < 8) continue;
    if (helpers.isHardExcluded(text)) continue;

    const needsEsc = /[\\`]|\$\{/.test(text);
    const cls =
      helpers.classifyByCache(text) ||
      (needsEsc ? helpers.classifyByCache(escapeTemplateRaw(text)) : null);
    if (cls) {
      if (cls.facing !== 'model') continue;
      if (cls.id && emittedIds.has(cls.id)) continue;
      emitFresh(text);
      if (cls.id) emittedIds.add(cls.id);
      stats.newCacheModel++;
      continue;
    }

    const sl = helpers.slotLiteralVerdict(text);
    if (sl) {
      if (sl.id && emittedIds.has(sl.id)) continue;
      emitFresh(text);
      if (sl.id) emittedIds.add(sl.id);
      stats.newCacheModel++;
      continue;
    }

    const curated = helpers.lookupNewPromptAssignment(text);
    if (curated) {
      if (curated.id && emittedIds.has(curated.id)) continue;
      emitFresh(text, {
        name: curated.name || '',
        id: curated.id || '',
        description: curated.description || '',
      });
      if (curated.id) emittedIds.add(curated.id);
      stats.newCacheModel++;
      continue;
    }

    if (inPrevIndex(text, prevIdx)) continue;
    if (text.length < helpers.ADMIT_FLOOR) continue;
    if (looksLikeEmbeddedCode(text)) continue;

    const isShortModel = helpers.contentIsModelFacingShortPrompt(text);
    const isProse = helpers.looksLikeEnglishProse(text);
    if (!isShortModel && !isProse && text.length < minLength) continue;

    if (isShortModel || (isProse && text.length >= minLength)) {
      emitFresh(text);
      stats.newProseAnonymous++;
    } else if (prevIdx && isProse) {
      recordGate(text, `[AOT cid=${e.cid}]`);
      stats.newGateCandidates++;
    }
  }

  return {
    prompts: emitted,
    gateCandidates,
    seedMatchedIds,
    stats,
    version: ccVer,
  };
};

module.exports = {
  extractStringsFromAot,
  buildSubstringIndex,
  findSuperstrings,
  applyTemplateEdits,
};
