import path from 'node:path';
import fs from 'node:fs/promises';

import { TweakccConfig } from './types';
import { CONFIG_FILE, ensureConfigDir } from './config';

/**
 * Migrates old hideCtrlGToEditPrompt to hideCtrlGToEdit.
 * @param readConfig The config that was read.
 */
export const migrateHideCtrlGToEditPrompt = (readConfig: TweakccConfig) => {
  const misc = readConfig?.settings?.misc as unknown as Record<string, unknown>;
  if (misc && 'hideCtrlGToEditPrompt' in misc) {
    misc.hideCtrlGToEdit = misc.hideCtrlGToEditPrompt;
    delete misc.hideCtrlGToEditPrompt;
  }
};

/**
 * Migrates old ccInstallationDir config to ccInstallationPath if needed.
 * This should be called once at startup before any readConfigFile() calls.
 * @returns true if migration occurred, false otherwise
 */
export async function migrateConfigIfNeeded(): Promise<boolean> {
  try {
    const content = await fs.readFile(CONFIG_FILE, 'utf8');
    const rawConfig = JSON.parse(content) as Record<string, unknown>;

    if (!Object.hasOwn(rawConfig, 'ccInstallationDir')) {
      return false;
    }

    // Migrate ccInstallationDir to ccInstallationPath
    if (rawConfig.ccInstallationDir && !rawConfig.ccInstallationPath) {
      rawConfig.ccInstallationPath = path.join(
        rawConfig.ccInstallationDir as string,
        'cli.js'
      );
    }

    // Remove the old key
    delete rawConfig.ccInstallationDir;

    // Save the migrated config
    rawConfig.lastModified = new Date().toISOString();
    await ensureConfigDir();
    await fs.writeFile(CONFIG_FILE, JSON.stringify(rawConfig, null, 2));

    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      // Config file doesn't exist, no migration needed
      return false;
    }
    if (error instanceof SyntaxError) {
      // Corrupt config.json — nothing to migrate. readConfigFile recovers it
      // (moves it aside + resets to defaults); don't crash before then (F-69).
      return false;
    }
    throw error;
  }
}
