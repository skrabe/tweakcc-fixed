import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { Worker } from 'node:worker_threads';

import {
  isAotNativeBinary,
  isAotNativeBinaryFromBuffer,
  locateAotBunSectionFromFd,
  readAotBunSection,
  readAotBunSectionFromBuffer,
  readExact,
  type AotContainerFormat,
  type AotSectionLocation,
} from './binaryPack';
import {
  BUN_TRAILER,
  decompressZstd,
  GRAPH_FLAG,
  hasZstdSupport,
  isGraphPatchedByTweakcc,
  MODULE_STRUCT_SIZE,
  parseAotGraphFromSection,
  TWEAKCC_PRELOAD_MODULE_PATH,
  type ParsedAotGraph,
} from './bunGraph';
import {
  AOT_ARCHITECTURE,
  AOT_IMAGE_SECTION,
  AotImageView,
  parseAotImageHeader,
} from './image';
import {
  validateAotSystemPrompts,
  type AotPromptValidationFinding,
} from './prompts';

export interface AotBinaryIdentity {
  format: AotContainerFormat;
  architecture: number;
  imageForm: number;
  version: string | null;
  functionCount: number;
  numberOfStringCells: number;
  patched: boolean;
  stamp: bigint;
  identity: Buffer;
}

export interface LoadedAotBinary {
  identity: AotBinaryIdentity;
  location: AotSectionLocation;
  graph: ParsedAotGraph;
  view: AotImageView;
  rawBinaryBuffer?: Buffer;
}

export const resolveAotTargetPlatform = (
  format?: AotContainerFormat
): string => {
  const envTarget = process.env.TWEAKCC_TARGET_PLATFORM?.trim();
  if (envTarget) return envTarget;
  if (format === 'ELF') return 'linux';
  if (format === 'MachO') return 'darwin';
  if (format === 'PE') return 'win32';
  return process.platform;
};

const sha256File = (filePath: string): string => {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(4 * 1024 * 1024);
    let bytesRead: number;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
};

const SHA256_WORKER_CODE = `
const { parentPort, workerData } = require('node:worker_threads');
const fs = require('node:fs');
const crypto = require('node:crypto');
const hash = crypto.createHash('sha256');
const fd = fs.openSync(workerData, 'r');
try {
  const buf = Buffer.allocUnsafe(4 * 1024 * 1024);
  let n;
  while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
    hash.update(n === buf.length ? buf : buf.subarray(0, n));
  }
} finally {
  fs.closeSync(fd);
}
parentPort.postMessage(hash.digest('hex'));
`;

interface CancellableHashTask {
  promise: Promise<string>;
  cancel: () => void;
}

const startSha256FileInWorker = (filePath: string): CancellableHashTask => {
  let worker: Worker | null = null;
  let cancelled = false;
  const promise = new Promise<string>((resolve, reject) => {
    let settled = false;
    try {
      worker = new Worker(SHA256_WORKER_CODE, {
        eval: true,
        workerData: filePath,
      });
    } catch {
      try {
        resolve(sha256File(filePath));
      } catch (err) {
        reject(err);
      }
      return;
    }
    worker.once('message', (digest: string) => {
      if (settled) return;
      settled = true;
      resolve(digest);
    });
    worker.once('error', () => {
      if (settled || cancelled) return;
      settled = true;
      try {
        resolve(sha256File(filePath));
      } catch (err) {
        reject(err);
      }
    });
    worker.once('exit', code => {
      if (settled || cancelled) return;
      settled = true;
      if (code !== 0) {
        try {
          resolve(sha256File(filePath));
        } catch (err) {
          reject(err);
        }
      }
    });
  });
  return {
    promise,
    cancel: () => {
      cancelled = true;
      if (worker) {
        void worker.terminate();
      }
    },
  };
};

const buildLoadedAotBinary = (
  location: AotSectionLocation,
  sectionData: Buffer,
  rawBinaryBuffer?: Buffer
): LoadedAotBinary => {
  const graph = parseAotGraphFromSection(sectionData);
  const view = new AotImageView(graph.compiledProgram.imageBytes);
  const identity: AotBinaryIdentity = {
    format: location.format,
    architecture: view.header.architecture,
    imageForm: view.header.imageForm,
    version: extractVersionFromAotImage(view),
    functionCount: view.header.functionCount,
    numberOfStringCells: view.numberOfStringCells,
    patched: isGraphPatchedByTweakcc(graph),
    stamp: view.header.stamp,
    identity: view.header.identity,
  };
  return { identity, location, graph, view, rawBinaryBuffer };
};

const loadAotBinaryInternal = (binaryPath: string): LoadedAotBinary => {
  const { location, sectionData } = readAotBunSection(binaryPath);
  return buildLoadedAotBinary(location, sectionData);
};

const tryReadAotBinaryIdentityFast = (
  binaryPath: string
): AotBinaryIdentity | null => {
  let fd: number | null = null;
  try {
    const stat = fs.statSync(binaryPath);
    if (!stat.isFile()) return null;
    fd = fs.openSync(binaryPath, 'r');
    const location = locateAotBunSectionFromFd(fd, stat.size);
    if (!location || location.sectionSize < 64) return null;

    const lenBuf = Buffer.allocUnsafe(8);
    readExact(fd, lenBuf, location.sectionOffset, 'Bun payload length');
    const payloadLength = Number(lenBuf.readBigUInt64LE(0));
    if (payloadLength < 48 || 8 + payloadLength > location.sectionSize) {
      return null;
    }

    const payloadBase = location.sectionOffset + 8;
    const footer = Buffer.allocUnsafe(48);
    readExact(fd, footer, payloadBase + payloadLength - 48, 'Bun footer');
    if (!footer.subarray(32, 48).equals(BUN_TRAILER)) return null;

    const byteCount = Number(footer.readBigUInt64LE(0));
    const modOff = footer.readUInt32LE(8);
    const modLen = footer.readUInt32LE(12);
    const execOff = footer.readUInt32LE(20);
    const execLen = footer.readUInt32LE(24);
    const flags = footer.readUInt32LE(28);
    if ((flags & GRAPH_FLAG.HAS_COMPILED_PROGRAM) === 0) return null;
    if (modLen % MODULE_STRUCT_SIZE !== 0) return null;
    if (
      byteCount > payloadLength - 48 ||
      modOff + modLen > byteCount ||
      byteCount - modOff > 8 * 1024 * 1024
    ) {
      return null;
    }

    const metaTail = Buffer.allocUnsafe(byteCount - modOff);
    readExact(fd, metaTail, payloadBase + modOff, 'Bun graph metadata');

    const modCount = modLen / MODULE_STRUCT_SIZE;
    let patched = false;
    if (execLen > 0) {
      let execStr: string;
      if (execOff >= modOff && execOff + execLen <= byteCount) {
        execStr = metaTail
          .subarray(execOff - modOff, execOff - modOff + execLen)
          .toString('utf8');
      } else {
        const execBuf = Buffer.allocUnsafe(execLen);
        readExact(fd, execBuf, payloadBase + execOff, 'Bun compileExecArgv');
        execStr = execBuf.toString('utf8');
      }
      if (execStr.includes(TWEAKCC_PRELOAD_MODULE_PATH)) {
        patched = true;
      }
    }

    if (!patched && modCount > 0) {
      let minNameOff = Infinity;
      let maxNameEnd = 0;
      for (let i = 0; i < modCount; i++) {
        const o = i * MODULE_STRUCT_SIZE;
        const nOff = metaTail.readUInt32LE(o);
        const nLen = metaTail.readUInt32LE(o + 4);
        if (nLen === 0) continue;
        if (nOff < minNameOff) minNameOff = nOff;
        if (nOff + nLen > maxNameEnd) maxNameEnd = nOff + nLen;
      }
      if (
        maxNameEnd > minNameOff &&
        maxNameEnd - minNameOff <= 4 * 1024 * 1024
      ) {
        const namesBuf = Buffer.allocUnsafe(maxNameEnd - minNameOff);
        readExact(fd, namesBuf, payloadBase + minNameOff, 'Bun module names');
        for (let i = 0; i < modCount; i++) {
          const o = i * MODULE_STRUCT_SIZE;
          const nOff = metaTail.readUInt32LE(o);
          const nLen = metaTail.readUInt32LE(o + 4);
          if (nLen !== TWEAKCC_PRELOAD_MODULE_PATH.length) continue;
          const rel = nOff - minNameOff;
          if (
            namesBuf.toString('utf8', rel, rel + nLen) ===
            TWEAKCC_PRELOAD_MODULE_PATH
          ) {
            patched = true;
            break;
          }
        }
      } else if (maxNameEnd > minNameOff) {
        return null;
      }
    }

    let recordAt = modLen;
    if ((flags & GRAPH_FLAG.HAS_SOURCE_HASHES) !== 0) {
      recordAt += modCount * 4;
    }
    if ((flags & GRAPH_FLAG.HAS_BUILTIN_BYTECODE) !== 0) {
      const count = metaTail.readUInt32LE(recordAt);
      recordAt += 4 + count * 12;
    }
    if ((flags & GRAPH_FLAG.HAS_BYTECODE_STRING_TABLE) !== 0) {
      recordAt += 8;
    }
    if ((flags & GRAPH_FLAG.HAS_STARTUP_MODULE_COUNT) !== 0) {
      recordAt += 4;
    }
    if ((flags & GRAPH_FLAG.HAS_MODULE_INFO_STRING_TABLE) !== 0) {
      recordAt += 8;
    }
    if ((flags & GRAPH_FLAG.HAS_PRELINKED_MODULE_GRAPH) !== 0) {
      const count = metaTail.readUInt32LE(recordAt + 8);
      recordAt += 12 + count * 4;
    }
    if ((flags & GRAPH_FLAG.HAS_RUNTIME_OPTIONS) !== 0) {
      recordAt += 8;
    }
    if ((flags & GRAPH_FLAG.HAS_LINKED_BYTECODE_PAYLOAD) !== 0) {
      recordAt += 24;
    }
    if (recordAt + 16 > metaTail.length) return null;

    const imageOff = metaTail.readUInt32LE(recordAt);
    const imageLen = metaTail.readUInt32LE(recordAt + 4);
    if (imageLen < 576 || imageOff + imageLen > byteCount) return null;

    const imageBase = payloadBase + imageOff;
    const hdrLen = Math.min(1024, imageLen);
    const hdrBuf = Buffer.allocUnsafe(hdrLen);
    readExact(fd, hdrBuf, imageBase, 'BUNAOT01 header');
    const header = parseAotImageHeader(hdrBuf);

    const scSec = header.sections[AOT_IMAGE_SECTION.StringConstants];
    const textSec = header.sections[AOT_IMAGE_SECTION.Text];
    const placedCount = header.numbers.numberOfPlacedConstants;
    const numberOfStringCells = scSec.size / 4 - placedCount;
    if (placedCount <= 0 || textSec.size === 0) return null;

    const placedBuf = Buffer.allocUnsafe(placedCount * 4);
    readExact(fd, placedBuf, imageBase + scSec.offset, 'AOT placed constants');
    const textBuf = Buffer.allocUnsafe(textSec.size);
    readExact(fd, textBuf, imageBase + textSec.offset, 'AOT text section');

    let version: string | null = null;
    for (let cid = 0; cid < placedCount; cid++) {
      const word = placedBuf.readUInt32LE(cid * 4);
      const len = word & 0x7f;
      if (len < 17) continue;
      const off = word >>> 7;
      if (off + len > textBuf.length) continue;
      const text = textBuf.toString('latin1', off, off + len);
      const exact = text.match(AOT_VERSION_EXACT_RE);
      if (exact) {
        version = exact[1];
        break;
      }
    }
    if (version === null) return null;

    return {
      format: location.format,
      architecture: header.architecture,
      imageForm: header.imageForm,
      version,
      functionCount: header.functionCount,
      numberOfStringCells,
      patched,
      stamp: header.stamp,
      identity: header.identity,
    };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        void 0;
      }
    }
  }
};

export const readAotBinaryIdentity = (binaryPath: string): AotBinaryIdentity =>
  tryReadAotBinaryIdentityFast(binaryPath) ??
  loadAotBinaryInternal(binaryPath).identity;

const collectAotBackupMismatches = (
  backup: AotBinaryIdentity,
  target: AotBinaryIdentity,
  expectedVersion?: string
): string[] => {
  const mismatches: string[] = [];
  if (backup.format !== target.format) {
    mismatches.push(`format ${backup.format} != ${target.format}`);
  }
  if (backup.architecture !== target.architecture) {
    mismatches.push(`arch ${backup.architecture} != ${target.architecture}`);
  }
  if (backup.imageForm !== target.imageForm) {
    mismatches.push(`imageForm ${backup.imageForm} != ${target.imageForm}`);
  }
  if (backup.version !== target.version) {
    mismatches.push(
      `version ${backup.version ?? 'unknown'} != ${target.version ?? 'unknown'}`
    );
  }
  if (expectedVersion && backup.version !== expectedVersion) {
    mismatches.push(
      `backup version ${backup.version ?? 'unknown'} != expected ${expectedVersion}`
    );
  }
  if (backup.functionCount !== target.functionCount) {
    mismatches.push(
      `functionCount ${backup.functionCount} != ${target.functionCount}`
    );
  }
  if (backup.numberOfStringCells !== target.numberOfStringCells) {
    mismatches.push(
      `stringCells ${backup.numberOfStringCells} != ${target.numberOfStringCells}`
    );
  }
  if (
    !backup.identity.equals(target.identity) ||
    backup.stamp !== target.stamp
  ) {
    mismatches.push('AOT image header identity/stamp differs from target');
  }
  return mismatches;
};

const isSameFilePath = (a: string, b: string): boolean => {
  if (path.resolve(a) === path.resolve(b)) return true;
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return false;
  }
};

export const loadVerifiedAotBackup = (
  backupPath: string,
  targetPath: string,
  expectedVersion?: string
): LoadedAotBinary => {
  const backupIsAot = isAotNativeBinary(backupPath);
  const targetIsAot = isAotNativeBinary(targetPath);
  if (!backupIsAot || !targetIsAot) {
    throw new Error(
      `Backup binary format mismatch between ${backupPath} (aot=${backupIsAot}) and ${targetPath} (aot=${targetIsAot}). Reinstall Claude Code or replace the backup before continuing.`
    );
  }

  const loadedBackup = loadAotBinaryInternal(backupPath);
  const backup = loadedBackup.identity;
  if (backup.patched) {
    throw new Error(
      `Backup binary at ${backupPath} appears to be already patched by tweakcc. Reinstall Claude Code or restore a pristine backup before continuing.`
    );
  }

  const target = readAotBinaryIdentity(targetPath);
  const mismatches = collectAotBackupMismatches(
    backup,
    target,
    expectedVersion
  );
  if (!target.patched && mismatches.length === 0) {
    if (
      !isSameFilePath(backupPath, targetPath) &&
      sha256File(backupPath) !== sha256File(targetPath)
    ) {
      mismatches.push('pristine binary SHA-256 differs from target');
    }
  }

  if (mismatches.length > 0) {
    throw new Error(
      `Refusing to use mismatched AOT backup ${backupPath} for target ${targetPath}: ${mismatches.join(', ')}.`
    );
  }

  return loadedBackup;
};

export const loadVerifiedAotBackupAsync = async (
  backupPath: string,
  targetPath: string,
  expectedVersion?: string
): Promise<LoadedAotBinary> => {
  const backupBufPromise = fsp.readFile(backupPath).catch(() => null);
  const targetIsAot = isAotNativeBinary(targetPath);
  const preloadedTarget = targetIsAot
    ? tryReadAotBinaryIdentityFast(targetPath)
    : null;
  const sameFile = isSameFilePath(backupPath, targetPath);
  const earlyTargetHashTask =
    preloadedTarget && !preloadedTarget.patched && !sameFile
      ? startSha256FileInWorker(targetPath)
      : null;

  try {
    const backupBuf = await backupBufPromise;
    const backupIsAot = backupBuf
      ? isAotNativeBinaryFromBuffer(backupBuf)
      : isAotNativeBinary(backupPath);
    if (!backupIsAot || !targetIsAot) {
      earlyTargetHashTask?.cancel();
      throw new Error(
        `Backup binary format mismatch between ${backupPath} (aot=${backupIsAot}) and ${targetPath} (aot=${targetIsAot}). Reinstall Claude Code or replace the backup before continuing.`
      );
    }

    const loadedBackup = backupBuf
      ? (() => {
          const { location, sectionData } = readAotBunSectionFromBuffer(
            backupBuf,
            backupPath
          );
          return buildLoadedAotBinary(location, sectionData, backupBuf);
        })()
      : loadAotBinaryInternal(backupPath);

    const backup = loadedBackup.identity;
    if (backup.patched) {
      earlyTargetHashTask?.cancel();
      throw new Error(
        `Backup binary at ${backupPath} appears to be already patched by tweakcc. Reinstall Claude Code or restore a pristine backup before continuing.`
      );
    }

    const target = preloadedTarget ?? readAotBinaryIdentity(targetPath);
    const mismatches = collectAotBackupMismatches(
      backup,
      target,
      expectedVersion
    );

    if (!target.patched && mismatches.length === 0 && !sameFile) {
      const targetHashTask =
        earlyTargetHashTask ?? startSha256FileInWorker(targetPath);
      const backupHash = backupBuf
        ? crypto.createHash('sha256').update(backupBuf).digest('hex')
        : sha256File(backupPath);
      const targetHash = await targetHashTask.promise;
      if (backupHash !== targetHash) {
        mismatches.push('pristine binary SHA-256 differs from target');
      }
    } else {
      earlyTargetHashTask?.cancel();
    }

    if (mismatches.length > 0) {
      throw new Error(
        `Refusing to use mismatched AOT backup ${backupPath} for target ${targetPath}: ${mismatches.join(', ')}.`
      );
    }

    return loadedBackup;
  } catch (err) {
    earlyTargetHashTask?.cancel();
    throw err;
  }
};

export const assertAotBackupMatchesTarget = (
  backupPath: string,
  targetPath: string,
  expectedVersion?: string
): AotBinaryIdentity =>
  loadVerifiedAotBackup(backupPath, targetPath, expectedVersion).identity;

export interface AotBinaryInventoryStringConstant {
  cid: number;
  text: string;
  isAtom: boolean;
  hasIdentifierNumber: boolean;
  isPlaced: boolean;
}

export interface AotBinaryInventoryAsset {
  name: string;
  isZst: boolean;
  text: string;
}

export interface AotBinaryInventory {
  format: 'bunaot01-inventory-v1';
  version: string | null;
  platform: 'darwin' | 'linux' | 'win32' | 'unknown';
  arch: 'arm64' | 'x64' | 'unknown';
  patched: boolean;
  header: {
    formatVersion: number;
    architecture: number;
    imageForm: number;
    functionCount: number;
  };
  stringConstants: AotBinaryInventoryStringConstant[];
  assets: AotBinaryInventoryAsset[];
}

const AOT_VERSION_EXACT_RE = /^(\d+\.\d+\.\d+) \(Claude Code\)(?:$|\r?\n| \()/;
const AOT_VERSION_UA_RE = /^claude-code\/(\d+\.\d+\.\d+)$/;

export const extractVersionFromAotImage = (
  view: AotImageView
): string | null => {
  let fallback: string | null = null;
  for (let pass = 0; pass < 2; pass++) {
    const wantCoded = pass === 1;
    for (let cid = 0; cid < view.numberOfStringCells; cid++) {
      if (view.getStringConstantMeta(cid).isCoded !== wantCoded) continue;
      const text = view.decodeStringConstant(cid);
      if (!text) continue;
      const exact = text.match(AOT_VERSION_EXACT_RE);
      if (exact) return exact[1];
      if (fallback === null) {
        const ua = text.match(AOT_VERSION_UA_RE);
        if (ua) fallback = ua[1];
      }
    }
  }
  return fallback;
};

const isUtf8TextBuffer = (buf: Buffer): boolean => {
  if (buf.length === 0) return false;
  return buf.indexOf(0) === -1;
};

export const inspectAotBinary = (binaryPath: string): AotBinaryInventory => {
  const { location, sectionData } = readAotBunSection(binaryPath);
  const graph = parseAotGraphFromSection(sectionData);
  const view = new AotImageView(graph.compiledProgram.imageBytes);

  const stringConstants: AotBinaryInventoryStringConstant[] = [];
  let version: string | null = null;
  let versionFallback: string | null = null;

  for (let cid = 0; cid < view.numberOfStringCells; cid++) {
    const text = view.decodeStringConstant(cid);
    if (text === null) continue;
    const meta = view.getStringConstantMeta(cid);
    stringConstants.push({
      cid,
      text,
      isAtom: meta.isAtom,
      hasIdentifierNumber: meta.hasIdentifierNumber,
      isPlaced: meta.isPlaced,
    });
    if (version === null) {
      const m = text.match(AOT_VERSION_EXACT_RE);
      if (m) version = m[1];
    }
    if (versionFallback === null) {
      const ua = text.match(AOT_VERSION_UA_RE);
      if (ua) versionFallback = ua[1];
    }
  }

  const assets: AotBinaryInventoryAsset[] = [];
  const canZstd = hasZstdSupport();
  for (const mod of graph.modules) {
    if (mod.name === TWEAKCC_PRELOAD_MODULE_PATH || mod.contents.length === 0) {
      continue;
    }
    const isZst = mod.name.endsWith('.zst');
    if (isZst && !canZstd) continue;
    try {
      const raw = isZst ? decompressZstd(mod.contents) : mod.contents;
      if (!isUtf8TextBuffer(raw)) continue;
      assets.push({
        name: mod.name,
        isZst,
        text: raw.toString('utf8'),
      });
    } catch {
      continue;
    }
  }

  const platform: AotBinaryInventory['platform'] =
    location.format === 'MachO'
      ? 'darwin'
      : location.format === 'ELF'
        ? 'linux'
        : location.format === 'PE'
          ? 'win32'
          : 'unknown';

  const arch: AotBinaryInventory['arch'] =
    view.header.architecture === AOT_ARCHITECTURE.ARM64
      ? 'arm64'
      : view.header.architecture === AOT_ARCHITECTURE.X86_64
        ? 'x64'
        : 'unknown';

  return {
    format: 'bunaot01-inventory-v1',
    version: version ?? versionFallback,
    platform,
    arch,
    patched: isGraphPatchedByTweakcc(graph),
    header: {
      formatVersion: view.header.formatVersion,
      architecture: view.header.architecture,
      imageForm: view.header.imageForm,
      functionCount: view.header.functionCount,
    },
    stringConstants,
    assets,
  };
};

export const validateAotBinaryPrompts = async (
  binaryPath: string,
  ccVersion?: string,
  options?: { overlayDirs?: string[]; strictVersion?: boolean }
): Promise<{
  version: string | null;
  catalogCount: number;
  expectedOverrideCount: number;
  checked: number;
  matched: number;
  findings: AotPromptValidationFinding[];
}> => {
  const { location, sectionData } = readAotBunSection(binaryPath);
  const graph = parseAotGraphFromSection(sectionData);
  const view = new AotImageView(graph.compiledProgram.imageBytes);
  const resolvedVersion =
    ccVersion && ccVersion.trim().length > 0
      ? ccVersion.trim()
      : (extractVersionFromAotImage(view) ?? '');
  const report = await validateAotSystemPrompts({
    view,
    graph,
    ccVersion: resolvedVersion,
    targetPlatform: resolveAotTargetPlatform(location.format),
    strictCatalogue: true,
    strictVersion: options?.strictVersion ?? true,
    strictDirs: true,
    overlayDirs: options?.overlayDirs,
  });
  return {
    version: resolvedVersion || null,
    ...report,
  };
};
