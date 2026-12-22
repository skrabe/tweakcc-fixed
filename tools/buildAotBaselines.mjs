#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  MIN_TEMPLATE_CHUNK_LENGTH,
  normalizeLineEndings,
  unescapeJsTemplatePiece,
  reconstructContentFromPieces,
  splitTemplateByInterpolations,
} = require('./lib/aotInventory.cjs');

export const AOT_BASELINES_FORMAT = 'tweakcc-aot-baselines-v1';
export const AOT_BASELINES_FILENAME = 'baselines.json';

const stripFrontmatter = raw => {
  const norm = normalizeLineEndings(raw);
  if (!norm.startsWith('<!--')) return norm;
  const end = norm.indexOf('\n-->');
  if (end === -1) return norm;
  const after = end + 4;
  return norm.slice(norm[after] === '\n' ? after + 1 : after);
};

const decodePureStringLiteralSlot = slot => {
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

const extractSlotStringLiterals = expr => {
  const literals = [];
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
      i = j;
      continue;
    }
    i++;
  }
  return literals;
};

export const isClaimable = (text, prompt) =>
  prompt.identifiers?.length > 0
    ? text.length >= MIN_TEMPLATE_CHUNK_LENGTH
    : text.length > 0;

export const extractClaimChunksForPrompt = prompt => {
  if (prompt.asset) return [];
  const chunks = [];
  if (!prompt.identifiers || prompt.identifiers.length === 0) {
    const raw = (prompt.pieces || []).join('');
    const unesc = unescapeJsTemplatePiece(raw);
    if (unesc.length > 0) chunks.push(unesc);
    return chunks;
  }
  const baseline = reconstructContentFromPieces(
    prompt.pieces,
    prompt.identifiers,
    prompt.identifierMap
  );
  const baselineTrimmed = normalizeLineEndings(baseline).trim();
  const split = splitTemplateByInterpolations(baselineTrimmed);
  if (!split) return [];
  for (let idx = 0; idx < split.chunks.length; idx++) {
    const ch = split.chunks[idx];
    if (ch.length < MIN_TEMPLATE_CHUNK_LENGTH) continue;
    const unesc = unescapeJsTemplatePiece(ch);
    chunks.push(unesc);
    const rawPiece = prompt.pieces?.[idx];
    if (typeof rawPiece === 'string') {
      const rawUnesc = unescapeJsTemplatePiece(rawPiece);
      if (rawUnesc !== unesc && rawUnesc.length >= MIN_TEMPLATE_CHUNK_LENGTH) {
        chunks.push(rawUnesc);
      }
    }
  }
  for (const slot of split.slots) {
    const pure = decodePureStringLiteralSlot(slot);
    if (pure !== null && pure.length >= MIN_TEMPLATE_CHUNK_LENGTH) {
      chunks.push(pure);
    }
    const lits = extractSlotStringLiterals(slot);
    if (lits) {
      for (const lit of lits) {
        if (lit.length >= MIN_TEMPLATE_CHUNK_LENGTH) chunks.push(lit);
      }
    }
  }
  return chunks;
};

export const buildAotBaselines = ({ catalogPrompts, ccVersion, setDir }) => {
  const byId = new Map();
  for (const p of catalogPrompts) {
    if (p?.id && !byId.has(p.id)) byId.set(p.id, p);
  }

  const mdFiles = fs
    .readdirSync(setDir)
    .filter(f => f.endsWith('.md') && !f.startsWith('inline-'))
    .sort();

  const modifiedIds = new Set();
  const pristineFilesToPrune = [];
  const modifiedPrompts = [];
  const missingFromCatalog = [];

  for (const filename of mdFiles) {
    const id = filename.slice(0, -3);
    const cat = byId.get(id);
    if (!cat) {
      missingFromCatalog.push(id);
      continue;
    }
    const rawMd = fs.readFileSync(path.join(setDir, filename), 'utf8');
    const overrideTrimmed = normalizeLineEndings(
      stripFrontmatter(rawMd)
    ).trim();
    const baseline = reconstructContentFromPieces(
      cat.pieces,
      cat.identifiers,
      cat.identifierMap
    );
    const baselineTrimmed = normalizeLineEndings(baseline).trim();
    const baselineUnescTrimmed = normalizeLineEndings(
      unescapeJsTemplatePiece(baseline)
    ).trim();

    if (
      overrideTrimmed === baselineTrimmed ||
      overrideTrimmed === baselineUnescTrimmed
    ) {
      pristineFilesToPrune.push(filename);
    } else {
      modifiedIds.add(id);
      modifiedPrompts.push({
        id: cat.id,
        name: cat.name,
        description: '',
        pieces: cat.pieces,
        identifiers: cat.identifiers,
        identifierMap: cat.identifierMap,
        version: ccVersion,
        ...(cat.platforms && cat.platforms.length > 0
          ? { platforms: cat.platforms }
          : {}),
        ...(cat.asset ? { asset: cat.asset } : {}),
      });
    }
  }

  const modifiedTrimKeys = new Set();
  for (const p of modifiedPrompts) {
    for (const chunk of extractClaimChunksForPrompt(p)) {
      const k = chunk.trim();
      if (k.length >= MIN_TEMPLATE_CHUNK_LENGTH) modifiedTrimKeys.add(k);
      if (chunk.length > 0) modifiedTrimKeys.add(chunk);
    }
  }

  const unmodifiedByKey = new Map();
  for (const p of catalogPrompts) {
    if (!p?.id || modifiedIds.has(p.id) || p.asset) continue;
    const owner = {
      id: p.id,
      ...(p.platforms && p.platforms.length > 0
        ? { platforms: p.platforms }
        : {}),
    };
    const seenForPrompt = new Set();
    for (const chunk of extractClaimChunksForPrompt(p)) {
      const key = chunk.trim();
      if (!isClaimable(key, p)) continue;
      if (seenForPrompt.has(key)) continue;
      seenForPrompt.add(key);
      let entry = unmodifiedByKey.get(key);
      if (!entry) {
        entry = { text: chunk, owners: new Map() };
        unmodifiedByKey.set(key, entry);
      }
      if (!entry.owners.has(owner.id)) {
        entry.owners.set(owner.id, owner);
      }
    }
  }

  const unmodifiedClaims = [];
  for (const [key, entry] of unmodifiedByKey.entries()) {
    const owners = [...entry.owners.values()];
    if (
      owners.length >= 2 ||
      modifiedTrimKeys.has(key) ||
      modifiedTrimKeys.has(entry.text)
    ) {
      unmodifiedClaims.push({
        text: entry.text,
        owners: owners.sort((a, b) => a.id.localeCompare(b.id)),
      });
    }
  }
  unmodifiedClaims.sort((a, b) => a.text.localeCompare(b.text));
  modifiedPrompts.sort((a, b) => a.id.localeCompare(b.id));

  return {
    manifest: {
      format: AOT_BASELINES_FORMAT,
      ccVersion,
      prompts: modifiedPrompts,
      unmodifiedClaims,
    },
    stats: {
      totalMdFiles: mdFiles.length,
      modifiedCount: modifiedPrompts.length,
      pristineCount: pristineFilesToPrune.length,
      unmodifiedClaimCount: unmodifiedClaims.length,
      missingFromCatalog,
    },
    pristineFilesToPrune,
  };
};

const main = () => {
  const args = process.argv.slice(2);
  const argOf = flag => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : null;
  };
  const catalogPath = argOf('--catalog');
  const setDir = argOf('--set');
  const outPath =
    argOf('--out') ??
    (setDir ? path.join(setDir, AOT_BASELINES_FILENAME) : null);
  const prunePristine = args.includes('--prune-pristine');

  if (!catalogPath || !setDir || !outPath) {
    console.error(
      'usage: buildAotBaselines.mjs --catalog <prompts-X.Y.Z.json> --set <dir> [--out <baselines.json>] [--prune-pristine]'
    );
    process.exit(2);
  }

  const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
  const ccVersion =
    argOf('--version') ??
    catalog.version ??
    path.basename(catalogPath).match(/prompts-(\d+\.\d+\.\d+)\.json/)?.[1];
  if (!ccVersion) {
    console.error('buildAotBaselines: unable to determine ccVersion');
    process.exit(2);
  }

  const { manifest, stats, pristineFilesToPrune } = buildAotBaselines({
    catalogPrompts: catalog.prompts || [],
    ccVersion,
    setDir,
  });

  if (stats.missingFromCatalog.length > 0) {
    console.error(
      `buildAotBaselines: ${stats.missingFromCatalog.length} override(s) not in catalog: ${stats.missingFromCatalog.slice(0, 10).join(', ')}`
    );
    process.exit(1);
  }

  const previous = fs.existsSync(outPath)
    ? JSON.parse(fs.readFileSync(outPath, 'utf8'))
    : {};
  const json = JSON.stringify(
    previous.plainText ? { ...manifest, plainText: true } : manifest
  );
  const tmpOut = `${outPath}.tmp-${process.pid}`;
  fs.writeFileSync(tmpOut, json, 'utf8');
  fs.renameSync(tmpOut, outPath);

  if (prunePristine) {
    for (const filename of pristineFilesToPrune) {
      fs.unlinkSync(path.join(setDir, filename));
    }
  }

  console.log(
    JSON.stringify(
      {
        outPath,
        bytes: Buffer.byteLength(json, 'utf8'),
        prunedPristine: prunePristine ? pristineFilesToPrune.length : 0,
        ...stats,
      },
      null,
      2
    )
  );
};

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(new URL(import.meta.url).pathname)
) {
  main();
}
