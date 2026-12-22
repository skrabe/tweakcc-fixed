import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { SYSTEM_PROMPTS_DIR } from '../config';
import { listLayeredPromptFiles, resolveOverlayDirs } from '../promptLayers';
import type { StringsFile, StringsPrompt } from '../systemPromptSync';

export const AOT_BASELINES_FORMAT = 'tweakcc-aot-baselines-v1';
export const AOT_BASELINES_FILENAME = 'baselines.json';

export interface AotUnmodifiedClaimOwner {
  id: string;
  platforms?: string[];
}

export interface AotUnmodifiedClaim {
  text: string;
  owners: AotUnmodifiedClaimOwner[];
}

export interface AotBaselinesFile {
  format: typeof AOT_BASELINES_FORMAT;
  ccVersion: string;
  prompts: StringsPrompt[];
  unmodifiedClaims?: AotUnmodifiedClaim[];
  plainText?: boolean;
}

export interface LoadedAotBaselines {
  ccVersion: string;
  layerVersions: Array<{ filePath: string; ccVersion: string }>;
  stringsFile: StringsFile;
  unmodifiedClaims: AotUnmodifiedClaim[];
  sourcePaths: string[];
  plainTextDirs: ReadonlySet<string>;
}

const isValidPromptEntry = (value: unknown): value is StringsPrompt => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const rec = value as Record<string, unknown>;
  return (
    typeof rec.id === 'string' &&
    rec.id.length > 0 &&
    Array.isArray(rec.pieces) &&
    Array.isArray(rec.identifiers) &&
    typeof rec.identifierMap === 'object' &&
    rec.identifierMap !== null &&
    !Array.isArray(rec.identifierMap)
  );
};

const isValidUnmodifiedClaim = (
  value: unknown
): value is AotUnmodifiedClaim => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const rec = value as Record<string, unknown>;
  if (typeof rec.text !== 'string' || rec.text.length === 0) return false;
  if (!Array.isArray(rec.owners)) return false;
  return rec.owners.every(owner => {
    if (typeof owner !== 'object' || owner === null || Array.isArray(owner)) {
      return false;
    }
    const o = owner as Record<string, unknown>;
    if (typeof o.id !== 'string' || o.id.length === 0) return false;
    if (
      o.platforms !== undefined &&
      (!Array.isArray(o.platforms) ||
        !o.platforms.every(p => typeof p === 'string'))
    ) {
      return false;
    }
    return true;
  });
};

const parseBaselinesFile = (
  raw: string,
  filePath: string
): AotBaselinesFile => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid JSON in ${filePath}: ${msg}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Invalid baselines manifest in ${filePath}: not an object`);
  }
  const rec = parsed as Record<string, unknown>;
  if (rec.format !== AOT_BASELINES_FORMAT) {
    throw new Error(
      `Unsupported baselines format in ${filePath}: ${String(rec.format)}`
    );
  }
  if (typeof rec.ccVersion !== 'string' || rec.ccVersion.trim().length === 0) {
    throw new Error(`Missing ccVersion in ${filePath}`);
  }
  if (!Array.isArray(rec.prompts)) {
    throw new Error(`Missing prompts array in ${filePath}`);
  }
  const prompts: StringsPrompt[] = [];
  for (let i = 0; i < rec.prompts.length; i++) {
    const entry = rec.prompts[i];
    if (!isValidPromptEntry(entry)) {
      throw new Error(`Invalid prompt baseline at index ${i} in ${filePath}`);
    }
    prompts.push({
      name: typeof entry.name === 'string' ? entry.name : entry.id,
      id: entry.id,
      description:
        typeof entry.description === 'string' ? entry.description : '',
      pieces: entry.pieces,
      identifiers: entry.identifiers,
      identifierMap: entry.identifierMap,
      version:
        typeof entry.version === 'string' ? entry.version : rec.ccVersion,
      ...(entry.platforms ? { platforms: entry.platforms } : {}),
      ...(entry.asset ? { asset: entry.asset } : {}),
    });
  }
  let unmodifiedClaims: AotUnmodifiedClaim[] = [];
  if (rec.unmodifiedClaims !== undefined) {
    if (!Array.isArray(rec.unmodifiedClaims)) {
      throw new Error(`Invalid unmodifiedClaims in ${filePath}`);
    }
    unmodifiedClaims = [];
    for (let i = 0; i < rec.unmodifiedClaims.length; i++) {
      const claim = rec.unmodifiedClaims[i];
      if (!isValidUnmodifiedClaim(claim)) {
        throw new Error(`Invalid unmodifiedClaim at index ${i} in ${filePath}`);
      }
      unmodifiedClaims.push(claim);
    }
  }
  return {
    format: AOT_BASELINES_FORMAT,
    ccVersion: rec.ccVersion.trim(),
    prompts,
    unmodifiedClaims,
    ...(rec.plainText === true ? { plainText: true } : {}),
  };
};

export const hasLocalBaselines = async (
  baseDir: string = SYSTEM_PROMPTS_DIR,
  overlayDirs: string[] = resolveOverlayDirs()
): Promise<boolean> => {
  const dirs = [baseDir, ...overlayDirs];
  for (const dir of dirs) {
    try {
      await fs.access(path.join(dir, AOT_BASELINES_FILENAME));
      return true;
    } catch {
      continue;
    }
  }
  return false;
};

export const loadLayeredAotBaselines = async (
  baseDir: string = SYSTEM_PROMPTS_DIR,
  overlayDirs: string[] = resolveOverlayDirs()
): Promise<LoadedAotBaselines | null> => {
  const dirs = [baseDir, ...overlayDirs];
  const parsedFiles: Array<{ filePath: string; data: AotBaselinesFile }> = [];

  for (const dir of dirs) {
    const filePath = path.join(dir, AOT_BASELINES_FILENAME);
    let raw: string;
    try {
      raw = await fs.readFile(filePath, 'utf8');
    } catch (err) {
      if (
        err instanceof Error &&
        'code' in err &&
        (err as NodeJS.ErrnoException).code === 'ENOENT'
      ) {
        continue;
      }
      throw err;
    }
    parsedFiles.push({ filePath, data: parseBaselinesFile(raw, filePath) });
  }

  if (parsedFiles.length === 0) return null;

  const promptById = new Map<string, StringsPrompt>();
  const claimsByText = new Map<string, Map<string, AotUnmodifiedClaimOwner>>();
  const sourcePaths: string[] = [];
  const layerVersions: Array<{ filePath: string; ccVersion: string }> = [];
  const ccVersion = parsedFiles[0].data.ccVersion;

  for (const { filePath, data } of parsedFiles) {
    sourcePaths.push(filePath);
    layerVersions.push({ filePath, ccVersion: data.ccVersion });
    for (const prompt of data.prompts) {
      promptById.set(prompt.id, prompt);
    }
    for (const claim of data.unmodifiedClaims ?? []) {
      let ownersMap = claimsByText.get(claim.text);
      if (!ownersMap) {
        ownersMap = new Map();
        claimsByText.set(claim.text, ownersMap);
      }
      for (const owner of claim.owners) {
        const existing = ownersMap.get(owner.id);
        if (!existing) {
          ownersMap.set(owner.id, {
            id: owner.id,
            ...(owner.platforms ? { platforms: [...owner.platforms] } : {}),
          });
        } else if (!existing.platforms || !owner.platforms) {
          delete existing.platforms;
        } else {
          existing.platforms = [
            ...new Set([...existing.platforms, ...owner.platforms]),
          ];
        }
      }
    }
  }

  const unmodifiedClaims: AotUnmodifiedClaim[] = [];
  for (const [text, ownersMap] of claimsByText.entries()) {
    unmodifiedClaims.push({
      text,
      owners: [...ownersMap.values()],
    });
  }

  const prompts = [...promptById.values()];
  return {
    ccVersion,
    layerVersions,
    stringsFile: {
      version: ccVersion,
      prompts,
    },
    unmodifiedClaims,
    sourcePaths,
    plainTextDirs: new Set(
      parsedFiles
        .filter(({ data }) => data.plainText)
        .map(({ filePath }) => path.dirname(filePath))
    ),
  };
};

export const listLayeredBaselinePromptIds = async (
  baseDir: string = SYSTEM_PROMPTS_DIR,
  overlayDirs: string[] = resolveOverlayDirs()
): Promise<string[]> => {
  const ids = new Set<string>();
  const loaded = await loadLayeredAotBaselines(baseDir, overlayDirs);
  if (loaded) {
    for (const p of loaded.stringsFile.prompts) {
      ids.add(p.id);
    }
  }
  const files = await listLayeredPromptFiles(baseDir, overlayDirs);
  for (const filename of files.keys()) {
    ids.add(filename.slice(0, -3));
  }
  return [...ids];
};
