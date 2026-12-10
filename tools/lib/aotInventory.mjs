#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from './isMain.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const DIST_LIB = path.join(REPO, 'dist', 'lib', 'index.mjs');
const RUNNER = path.join(HERE, 'aotExtractRunner.mts');

const tsxBin = () => {
  const local = path.join(REPO, 'node_modules', '.bin', 'tsx');
  return fs.existsSync(local) ? local : 'tsx';
};

const loadDistLib = async () => {
  if (!fs.existsSync(DIST_LIB)) return null;
  try {
    return await import(DIST_LIB);
  } catch {
    return null;
  }
};

const toCompactInventory = inv => {
  if (Array.isArray(inv.strings)) return inv;
  const strings = (inv.stringConstants || []).map(e => [
    e.cid,
    e.text,
    (e.isAtom ? 1 : 0) | (e.hasIdentifierNumber ? 2 : 0) | (e.isPlaced ? 4 : 0),
  ]);
  return {
    format: 'bunaot01-inventory-v1',
    version: inv.version ?? null,
    platform: inv.platform ?? 'unknown',
    arch: inv.arch ?? 'unknown',
    patched: Boolean(inv.patched),
    header: inv.header ?? {},
    strings,
    assets: inv.assets ?? [],
  };
};

export const isAotBinary = async binaryPath => {
  const lib = await loadDistLib();
  if (lib && typeof lib.isAotNativeBinary === 'function') {
    return Boolean(lib.isAotNativeBinary(binaryPath));
  }
  try {
    const out = execFileSync(tsxBin(), [RUNNER, '--is-aot', binaryPath], {
      cwd: REPO,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return out.trim() === 'true';
  } catch {
    return false;
  }
};

export const extractAotInventory = async (binaryPath, outPath) => {
  const lib = await loadDistLib();
  if (lib && typeof lib.inspectAotBinary === 'function') {
    const raw = lib.inspectAotBinary(binaryPath);
    const inv = toCompactInventory(raw);
    if (outPath) {
      fs.writeFileSync(outPath, JSON.stringify(inv));
    }
    return inv;
  }
  const args = outPath ? [RUNNER, binaryPath, outPath] : [RUNNER, binaryPath];
  const out = execFileSync(tsxBin(), args, {
    cwd: REPO,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return JSON.parse(outPath ? fs.readFileSync(outPath, 'utf8') : out);
};

if (isMain(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args[0] === '--is-aot') {
    const ok = await isAotBinary(args[1]);
    process.stdout.write(`${ok}\n`);
    process.exit(ok ? 0 : 1);
  }
  const [binPath, outPath] = args;
  if (!binPath) {
    process.stderr.write(
      'usage: aotInventory.mjs <binaryPath> [outPath] | --is-aot <binaryPath>\n'
    );
    process.exit(2);
  }
  const inv = await extractAotInventory(binPath, outPath);
  if (outPath) {
    process.stdout.write(
      `aot-inventory ${inv.version ?? 'unknown'} (${inv.platform}-${inv.arch}, patched=${inv.patched}): ${inv.strings.length} strings, ${inv.assets.length} assets -> ${outPath}\n`
    );
  } else {
    process.stdout.write(JSON.stringify(inv));
  }
}
