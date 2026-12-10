import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { expandTilde } from './utils';

let cliOverlayDirs: string[] = [];
let activeConfigOverlayDirs: string[] = [];

export const setCliOverlayDirs = (dirs: string[]): void => {
  cliOverlayDirs = dirs
    .map(d => d.trim())
    .filter(d => d.length > 0)
    .map(d => path.resolve(expandTilde(d)));
};

export const setActiveConfigOverlayDirs = (dirs: string[]): void => {
  activeConfigOverlayDirs = dirs
    .map(d => d.trim())
    .filter(d => d.length > 0)
    .map(d => path.resolve(expandTilde(d)));
};

export const getCliOverlayDirs = (): string[] => [...cliOverlayDirs];

export const parseEnvOverlayDirs = (
  raw = process.env.TWEAKCC_OVERLAY_DIRS
): string[] => {
  if (!raw || !raw.trim()) return [];
  return raw
    .split(path.delimiter)
    .map(part => part.trim())
    .filter(part => part.length > 0)
    .map(part => path.resolve(expandTilde(part)));
};

export const resolveOverlayDirs = (
  configOverlayDirs?: string[],
  explicitCliOverlayDirs?: string[]
): string[] => {
  const fromConfig = (configOverlayDirs ?? activeConfigOverlayDirs)
    .map(d => d.trim())
    .filter(d => d.length > 0)
    .map(d => path.resolve(expandTilde(d)));
  const fromEnv = parseEnvOverlayDirs();
  const fromCli = (explicitCliOverlayDirs ?? cliOverlayDirs)
    .map(d => d.trim())
    .filter(d => d.length > 0)
    .map(d => path.resolve(expandTilde(d)));

  const combined = [...fromConfig, ...fromEnv, ...fromCli];
  const dedupedReversed: string[] = [];
  const seen = new Set<string>();
  for (let i = combined.length - 1; i >= 0; i--) {
    const dir = combined[i];
    if (seen.has(dir)) continue;
    seen.add(dir);
    dedupedReversed.push(dir);
  }
  return dedupedReversed.reverse();
};

export interface LayeredFileEntry {
  filename: string;
  fullPath: string;
  sourceDir: string;
  isOverlay: boolean;
}

export const listLayeredPromptFiles = async (
  baseDir: string,
  overlayDirs: string[] = resolveOverlayDirs(),
  options?: { strictDirs?: boolean }
): Promise<Map<string, LayeredFileEntry>> => {
  const strictDirs = options?.strictDirs ?? false;
  const files = new Map<string, LayeredFileEntry>();

  const scanDir = async (dir: string, isOverlay: boolean): Promise<void> => {
    let entries: string[];
    try {
      entries = await fs.readdir(dir);
    } catch (err) {
      if (strictDirs) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(
          `Unable to read ${isOverlay ? 'overlay' : 'system prompts'} directory ${dir}: ${msg}`
        );
      }
      return;
    }
    if (!Array.isArray(entries)) return;
    for (const filename of entries) {
      if (!filename.endsWith('.md')) continue;
      files.set(filename, {
        filename,
        fullPath: path.join(dir, filename),
        sourceDir: dir,
        isOverlay,
      });
    }
  };

  await scanDir(baseDir, false);
  for (const overlayDir of overlayDirs) {
    await scanDir(overlayDir, true);
  }

  return files;
};

export const readLayeredPromptFile = async (
  baseDir: string,
  filename: string,
  overlayDirs: string[] = resolveOverlayDirs()
): Promise<{
  fullPath: string;
  content: string;
  isOverlay: boolean;
} | null> => {
  for (let i = overlayDirs.length - 1; i >= 0; i--) {
    const fullPath = path.join(overlayDirs[i], filename);
    try {
      const content = await fs.readFile(fullPath, 'utf8');
      return { fullPath, content, isOverlay: true };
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
  }

  const basePath = path.join(baseDir, filename);
  try {
    const content = await fs.readFile(basePath, 'utf8');
    return { fullPath: basePath, content, isOverlay: false };
  } catch (err) {
    if (
      err instanceof Error &&
      'code' in err &&
      (err as NodeJS.ErrnoException).code === 'ENOENT'
    ) {
      return null;
    }
    throw err;
  }
};

export const listLayeredReminderFiles = async (
  baseRemindersDir: string,
  overlayDirs: string[] = resolveOverlayDirs()
): Promise<Map<string, LayeredFileEntry>> => {
  const files = new Map<string, LayeredFileEntry>();

  const scanDir = async (dir: string, isOverlay: boolean): Promise<void> => {
    let entries: string[];
    try {
      entries = await fs.readdir(dir);
    } catch {
      return;
    }
    if (!Array.isArray(entries)) return;
    for (const filename of entries) {
      if (!filename.endsWith('.md')) continue;
      files.set(filename, {
        filename,
        fullPath: path.join(dir, filename),
        sourceDir: dir,
        isOverlay,
      });
    }
  };

  await scanDir(baseRemindersDir, false);
  for (const overlayDir of overlayDirs) {
    await scanDir(path.join(overlayDir, 'system-reminders'), true);
  }

  return files;
};

export const readLayeredReminderFile = async (
  baseRemindersDir: string,
  id: string,
  overlayDirs: string[] = resolveOverlayDirs()
): Promise<{
  fullPath: string;
  content: string;
  isOverlay: boolean;
} | null> => {
  const filename = `${id}.md`;
  for (let i = overlayDirs.length - 1; i >= 0; i--) {
    const fullPath = path.join(overlayDirs[i], 'system-reminders', filename);
    try {
      const content = await fs.readFile(fullPath, 'utf8');
      return { fullPath, content, isOverlay: true };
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
  }

  const basePath = path.join(baseRemindersDir, filename);
  try {
    const content = await fs.readFile(basePath, 'utf8');
    return { fullPath: basePath, content, isOverlay: false };
  } catch (err) {
    if (
      err instanceof Error &&
      'code' in err &&
      (err as NodeJS.ErrnoException).code === 'ENOENT'
    ) {
      return null;
    }
    throw err;
  }
};
