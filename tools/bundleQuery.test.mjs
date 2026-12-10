import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadIndex, renderQueryAnswer } from './bundleQuery.mjs';

const tmpDirs = [];
const mkTmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bundleQuery-aot-'));
  tmpDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tmpDirs.length) {
    fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
  }
});

describe('bundleQuery AOT inventory support', () => {
  it('answers text, regex, cid, asset, and catalogue queries and degrades JS-only queries cleanly', () => {
    const dir = mkTmp();
    const invPath = path.join(dir, 'aot-2.1.340.json');
    const catPath = path.join(dir, 'prompts-2.1.340.json');
    fs.writeFileSync(
      invPath,
      JSON.stringify({
        format: 'bunaot01-inventory-v1',
        version: '2.1.340',
        platform: 'darwin',
        arch: 'arm64',
        patched: false,
        header: {
          formatVersion: 5,
          architecture: 0,
          imageForm: 1,
          functionCount: 1,
        },
        strings: [
          [10, 'neighbor before string', 0],
          [11, 'Always inspect files before editing them.', 0],
          [12, 'neighbor after string', 0],
        ],
        assets: [
          {
            name: '/$bunfs/root/SKILL-abc123.md.zst',
            isZst: true,
            text: '# Demo Skill\nUse verified outputs only.\n',
          },
        ],
      })
    );
    fs.writeFileSync(
      catPath,
      JSON.stringify({
        version: '2.1.340',
        prompts: [
          {
            id: 'system-prompt-inspect-first',
            pieces: ['Always inspect files before editing them.'],
          },
        ],
      })
    );

    const { index, note } = loadIndex({ cli: invPath, catalogue: catPath });
    expect(note).toContain('AOT inventory mode');

    const textOut = renderQueryAnswer(index.run({ text: 'inspect files' }));
    expect(textOut).toContain('cid 11');

    const regexOut = renderQueryAnswer(
      index.run({ regex: 'verified\\s+outputs', flags: 'i' })
    );
    expect(regexOut).toContain('SKILL-abc123.md.zst');

    const cidOut = renderQueryAnswer(index.run({ cid: 11, context: 1 }));
    expect(cidOut).toContain('Always inspect files before editing them.');
    expect(cidOut).toContain('pool proximity only');
    expect(cidOut).toContain('cid 10');

    const assetOut = renderQueryAnswer(index.run({ asset: 'SKILL' }));
    expect(assetOut).toContain('SKILL-abc123.md.zst');

    const catOut = renderQueryAnswer(index.run({ catalogue: 'inspect-first' }));
    expect(catOut).toContain('system-prompt-inspect-first');

    const jsOnlyOut = renderQueryAnswer(index.run({ fn: 123 }));
    expect(jsOnlyOut).toContain('requires JS AST');
  });
});
