import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import {
  isAotNativeBinary,
  readAotBunSection,
  type AotContainerFormat,
  type AotSectionLocation,
} from './binaryPack';
import {
  decompressZstd,
  hasZstdSupport,
  isGraphPatchedByTweakcc,
  parseAotGraphFromSection,
  TWEAKCC_PRELOAD_MODULE_PATH,
  type ParsedAotGraph,
} from './bunGraph';
import { AOT_ARCHITECTURE, AotImageView } from './image';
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

const loadAotBinaryInternal = (binaryPath: string): LoadedAotBinary => {
  const { location, sectionData } = readAotBunSection(binaryPath);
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
  return { identity, location, graph, view };
};

export const readAotBinaryIdentity = (binaryPath: string): AotBinaryIdentity =>
  loadAotBinaryInternal(binaryPath).identity;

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
  if (!target.patched && mismatches.length === 0) {
    let sameFile = path.resolve(backupPath) === path.resolve(targetPath);
    if (!sameFile) {
      try {
        sameFile = fs.realpathSync(backupPath) === fs.realpathSync(targetPath);
      } catch {
        sameFile = false;
      }
    }
    if (!sameFile && sha256File(backupPath) !== sha256File(targetPath)) {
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
  ccVersion?: string
): Promise<{
  version: string | null;
  catalogCount: number;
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
  });
  return {
    version: resolvedVersion || null,
    ...report,
  };
};
