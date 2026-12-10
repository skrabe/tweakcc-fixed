import fs from 'node:fs/promises';
import path from 'node:path';

import { describe, it, vi, expect, beforeEach } from 'vitest';
import { migrateConfigIfNeeded } from '../migration';
import { createEnoent } from './testHelpers';

vi.mock('node:fs/promises');
vi.mock('node:fs');

beforeEach(() => {
  vi.clearAllMocks();
});

describe('migrateConfigIfNeeded', () => {
  it('should migrate ccInstallationDir to ccInstallationPath and return true', async () => {
    const mockConfig = { ccInstallationDir: '/some/path', settings: {} };
    vi.spyOn(fs, 'readFile').mockResolvedValue(JSON.stringify(mockConfig));
    vi.spyOn(fs, 'mkdir').mockResolvedValue(undefined);
    vi.spyOn(fs, 'stat').mockResolvedValue(
      {} as Awaited<ReturnType<typeof fs.stat>>
    );
    const writeSpy = vi.spyOn(fs, 'writeFile').mockResolvedValue(undefined);

    const result = await migrateConfigIfNeeded();

    expect(result).toBe(true);
    expect(writeSpy).toHaveBeenCalled();

    // Verify the written config has ccInstallationPath and not ccInstallationDir
    const writtenConfig = JSON.parse(writeSpy.mock.calls[0][1] as string);
    expect(writtenConfig.ccInstallationPath).toBe(
      path.join('/some/path', 'cli.js')
    );
    expect(writtenConfig.ccInstallationDir).toBeUndefined();
  });

  it('should return false if no migration needed', async () => {
    const mockConfig = {
      ccInstallationPath: '/some/path/cli.js',
      settings: {},
    };
    vi.spyOn(fs, 'readFile').mockResolvedValue(JSON.stringify(mockConfig));
    const writeSpy = vi.spyOn(fs, 'writeFile').mockResolvedValue(undefined);

    const result = await migrateConfigIfNeeded();

    expect(result).toBe(false);
    expect(writeSpy).not.toHaveBeenCalled();
  });

  it('should return false if config file does not exist', async () => {
    vi.spyOn(fs, 'readFile').mockRejectedValue(createEnoent());

    const result = await migrateConfigIfNeeded();

    expect(result).toBe(false);
  });

  it('should be idempotent - second call returns false after migration', async () => {
    const mockConfig = { ccInstallationDir: '/some/path', settings: {} };
    const migratedConfig = {
      ccInstallationPath: path.join('/some/path', 'cli.js'),
      settings: {},
      lastModified: expect.any(String),
    };

    let callCount = 0;
    vi.spyOn(fs, 'readFile').mockImplementation(async () => {
      callCount++;
      if (callCount === 1) {
        return JSON.stringify(mockConfig);
      }
      // After first migration, return the migrated config
      return JSON.stringify(migratedConfig);
    });
    vi.spyOn(fs, 'writeFile').mockResolvedValue(undefined);

    const result1 = await migrateConfigIfNeeded();
    const result2 = await migrateConfigIfNeeded();

    expect(result1).toBe(true);
    expect(result2).toBe(false);
  });

  it('should return false (not throw) on a corrupt config.json', async () => {
    vi.spyOn(fs, 'readFile').mockResolvedValue('{ not valid json');
    const result = await migrateConfigIfNeeded();
    expect(result).toBe(false);
  });
});
