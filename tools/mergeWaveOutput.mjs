#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const atomicWriteJson = (filePath, value, pretty = false) => {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(
    tmp,
    pretty ? JSON.stringify(value, null, 2) + '\n' : JSON.stringify(value),
    'utf8'
  );
  fs.renameSync(tmp, filePath);
};

export const mergeWaveOutputs = ({
  setDir,
  waveDir,
  reviewedSkipsPath = null,
  targetVersion = null,
  archiveDir = null,
  unmodifiedClaims = null,
  allowEmpty = false,
}) => {
  const baselinesPath = path.join(setDir, 'baselines.json');
  if (!fs.existsSync(baselinesPath)) {
    throw new Error(`Missing baselines.json at ${baselinesPath}`);
  }
  const baselines = JSON.parse(fs.readFileSync(baselinesPath, 'utf8'));
  const promptById = new Map();
  for (const p of baselines.prompts || []) {
    if (p?.id) promptById.set(p.id, p);
  }

  const reviewedSkips =
    reviewedSkipsPath && fs.existsSync(reviewedSkipsPath)
      ? JSON.parse(fs.readFileSync(reviewedSkipsPath, 'utf8'))
      : {};

  let files = [];
  if (fs.existsSync(waveDir)) {
    files = fs
      .readdirSync(waveDir)
      .filter(f => f.endsWith('.json'))
      .sort();
  } else if (!allowEmpty) {
    throw new Error(
      `Wave output directory not found: ${waveDir} (pass --allow-empty for zero-drift clean bumps)`
    );
  }

  const operations = [];
  for (const file of files) {
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(path.join(waveDir, file), 'utf8'));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Invalid JSON in ${file}: ${msg}`);
    }
    const items = Array.isArray(raw) ? raw : [raw];
    for (const item of items) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new Error(`Invalid patch entry in ${file}`);
      }
      if (item.action === 'update') {
        if (
          typeof item.id !== 'string' ||
          item.id.length === 0 ||
          typeof item.markdown !== 'string' ||
          !item.baseline ||
          typeof item.baseline !== 'object' ||
          !Array.isArray(item.baseline.pieces)
        ) {
          throw new Error(`Invalid update patch in ${file}`);
        }
        operations.push({
          action: 'update',
          id: item.id,
          markdown: item.markdown,
          baseline: item.baseline,
        });
      } else if (item.action === 'archive') {
        if (typeof item.id !== 'string' || item.id.length === 0) {
          throw new Error(`Invalid archive patch in ${file}`);
        }
        operations.push({
          action: 'archive',
          id: item.id,
          archiveDir: item.archiveDir ?? archiveDir,
        });
      } else if (item.action === 'skip') {
        if (typeof item.hash !== 'string' || item.hash.length === 0) {
          throw new Error(`Invalid skip patch in ${file}`);
        }
        operations.push({
          action: 'skip',
          hash: item.hash,
          observedContext: item.observedContext,
          ccVersion: item.ccVersion,
          reason: item.reason,
        });
      } else if (item.action === 'update-platforms') {
        if (!Array.isArray(item.updates)) {
          throw new Error(`Invalid update-platforms patch in ${file}`);
        }
        operations.push({
          action: 'update-platforms',
          updates: item.updates,
        });
      } else {
        throw new Error(
          `Unknown patch action "${String(item.action)}" in ${file}`
        );
      }
    }
  }

  const counts = {
    updated: 0,
    archived: 0,
    skippedRecorded: 0,
    platformsUpdated: 0,
  };

  for (const op of operations) {
    if (op.action === 'update') {
      const mdPath = path.join(setDir, `${op.id}.md`);
      const tmpMd = `${mdPath}.tmp-${process.pid}`;
      fs.writeFileSync(tmpMd, op.markdown, 'utf8');
      fs.renameSync(tmpMd, mdPath);
      promptById.set(op.id, {
        ...op.baseline,
        id: op.id,
        version: targetVersion ?? op.baseline.version ?? baselines.ccVersion,
      });
      counts.updated++;
    } else if (op.action === 'archive') {
      const mdPath = path.join(setDir, `${op.id}.md`);
      if (fs.existsSync(mdPath)) {
        if (op.archiveDir) {
          fs.mkdirSync(op.archiveDir, { recursive: true });
          fs.renameSync(mdPath, path.join(op.archiveDir, `${op.id}.md`));
        } else {
          fs.unlinkSync(mdPath);
        }
      }
      promptById.delete(op.id);
      counts.archived++;
    } else if (op.action === 'skip') {
      const prev = reviewedSkips[op.hash];
      const nextCtx = op.observedContext ?? 'binary-only';
      const effectiveCtx =
        prev?.observedContext &&
        prev.observedContext !== 'binary-only' &&
        nextCtx === 'binary-only'
          ? prev.observedContext
          : nextCtx;
      reviewedSkips[op.hash] = {
        observedContext: effectiveCtx,
        ccVersion: targetVersion ?? op.ccVersion ?? baselines.ccVersion,
        reason: op.reason ?? 'not-bloat',
      };
      counts.skippedRecorded++;
    } else if (op.action === 'update-platforms') {
      for (const u of op.updates) {
        const p = promptById.get(u.id);
        if (!p) continue;
        if (Array.isArray(u.newPlatforms) && u.newPlatforms.length > 0) {
          p.platforms = [...u.newPlatforms].sort();
        } else {
          delete p.platforms;
        }
        counts.platformsUpdated++;
      }
    }
  }

  const nextBaselines = {
    format: baselines.format,
    ccVersion: targetVersion ?? baselines.ccVersion,
    prompts: [...promptById.values()].sort((a, b) => a.id.localeCompare(b.id)),
    unmodifiedClaims: unmodifiedClaims ?? baselines.unmodifiedClaims ?? [],
  };

  atomicWriteJson(baselinesPath, nextBaselines, false);
  if (reviewedSkipsPath) {
    const sortedSkips = Object.fromEntries(
      Object.entries(reviewedSkips).sort(([a], [b]) => a.localeCompare(b))
    );
    atomicWriteJson(reviewedSkipsPath, sortedSkips, true);
  }

  return {
    ...counts,
    totalPrompts: nextBaselines.prompts.length,
    ccVersion: nextBaselines.ccVersion,
  };
};

const main = () => {
  const args = process.argv.slice(2);
  const oneOf = flag => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : null;
  };
  const setDir = oneOf('--set');
  const waveDir = oneOf('--wave-dir');
  const reviewedSkipsPath = oneOf('--reviewed-skips');
  const targetVersion = oneOf('--version');
  const archiveDir = oneOf('--archive-dir');
  const allowEmpty = args.includes('--allow-empty');

  if (!setDir || !waveDir) {
    console.error(
      'usage: mergeWaveOutput.mjs --set <lccDir> --wave-dir <dir> [--reviewed-skips <json>] [--version X.Y.Z] [--archive-dir <dir>] [--allow-empty]'
    );
    process.exit(2);
  }

  const res = mergeWaveOutputs({
    setDir,
    waveDir,
    reviewedSkipsPath,
    targetVersion,
    archiveDir,
    allowEmpty,
  });
  console.log(JSON.stringify(res, null, 2));
};

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(new URL(import.meta.url).pathname)
) {
  main();
}
