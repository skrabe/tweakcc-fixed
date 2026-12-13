import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isAdjacencyRun } from './lib/adjacency.mjs';
import { loadGitBaselineHistory } from './checkStaleReinjection.mjs';

const SCRIPT = path.join(import.meta.dirname, 'checkStaleReinjection.mjs');
const cur =
  'it tells you what is available to this user and how to use it prefer a state capability over browser storage omitting the field on a redeploy keeps what the page already has';

const tempDirs = [];
const makeTempDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-reinj-test-'));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('isAdjacencyRun', () => {
  it('detects a cut whose two halves are both live', () => {
    expect(
      isAdjacencyRun(
        'available to this user and how to use it omitting the field on a redeploy keeps what',
        cur
      )
    ).toBe(true);
  });

  it('still flags a genuine re-injection whose left half is not live', () => {
    expect(
      isAdjacencyRun(
        'always ask before deleting anything from the shared drive omitting the field on a redeploy keeps what',
        cur
      )
    ).toBe(false);
  });

  it('does not treat halves shorter than 3 tokens as adjacency', () => {
    expect(isAdjacencyRun('how to use it zzz qqq', cur)).toBe(false);
    expect(isAdjacencyRun('zzz qqq available to this user', cur)).toBe(false);
    expect(isAdjacencyRun('how to xxx yyy zzz', cur)).toBe(false);
  });
});

describe('checkStaleReinjection AOT git baseline history', () => {
  const setupGitSet = () => {
    const root = makeTempDir();
    const setDir = path.join(root, 'system-prompts-lcc');
    const emptyPromptsDir = path.join(root, 'empty-prompts');
    const allowPath = path.join(root, 'allow.json');
    const basePath = path.join(root, 'base.json');
    fs.mkdirSync(setDir, { recursive: true });
    fs.mkdirSync(emptyPromptsDir, { recursive: true });
    fs.writeFileSync(allowPath, '{}\n');
    fs.writeFileSync(basePath, '[]\n');

    const cleanEnv = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))
    );
    const git = (...args) =>
      execFileSync('git', ['-C', root, ...args], {
        env: {
          ...cleanEnv,
          GIT_AUTHOR_NAME: 'Test',
          GIT_AUTHOR_EMAIL: 'test@example.com',
          GIT_COMMITTER_NAME: 'Test',
          GIT_COMMITTER_EMAIL: 'test@example.com',
        },
        stdio: 'pipe',
      });

    git('init');

    const oldSentence =
      'Always include verbose whiteboard telemetry diagnostics before answering every user request thoroughly.';
    const keptSentence =
      'Keep responses concise and directly grounded in verified repository state.';

    const writeBaseline = (ver, body) => {
      fs.writeFileSync(
        path.join(setDir, 'baselines.json'),
        JSON.stringify(
          {
            format: 'tweakcc-aot-baselines-v1',
            ccVersion: ver,
            prompts: [
              {
                id: 'system-prompt-sample',
                name: 'Sample',
                pieces: [body],
                identifiers: [],
                identifierMap: {},
              },
            ],
          },
          null,
          2
        )
      );
    };

    writeBaseline('2.1.345', `${keptSentence}\n\n${oldSentence}`);
    git('add', '.');
    git('commit', '-m', 'v2.1.345');

    writeBaseline('2.1.346', keptSentence);
    fs.writeFileSync(
      path.join(setDir, 'system-prompt-sample.md'),
      `<!--\nname: Sample\nccVersion: 2.1.346\n-->\n${keptSentence} Extra override note.\n\n${oldSentence}\n`
    );
    git('add', '.');
    git('commit', '-m', 'v2.1.346');

    return { root, setDir, emptyPromptsDir, allowPath, basePath, keptSentence };
  };

  const runCli = ({ setDir, emptyPromptsDir, allowPath, basePath }) =>
    spawnSync(
      process.execPath,
      [
        SCRIPT,
        '2.1.346',
        `--set=${setDir}`,
        `--prompts-dir=${emptyPromptsDir}`,
        `--allowlist=${allowPath}`,
        `--baseline=${basePath}`,
      ],
      { encoding: 'utf8' }
    );

  it('returns empty history for a non-git directory', () => {
    const dir = makeTempDir();
    fs.writeFileSync(
      path.join(dir, 'baselines.json'),
      JSON.stringify({ ccVersion: '2.1.346', prompts: [] })
    );
    expect(loadGitBaselineHistory(dir)).toEqual([]);
  });

  it('catches a deleted sentence from baselines.json git history without data/prompts snapshots', () => {
    const ctx = setupGitSet();
    const res = runCli(ctx);
    expect(res.status).toBe(1);
    expect(res.stdout).toContain('Anthropic last shipped this at 2.1.345');
    const keyMatch = res.stdout.match(/allowlist key:\s+(\S+)/);
    expect(keyMatch).toBeTruthy();

    fs.writeFileSync(
      ctx.allowPath,
      JSON.stringify({ [keyMatch[1]]: 'deliberate retention' }, null, 2)
    );
    const allowedRes = runCli(ctx);
    expect(allowedRes.status).toBe(0);
    expect(allowedRes.stdout).toContain('1 allowlisted');

    fs.writeFileSync(
      path.join(ctx.setDir, 'system-prompt-sample.md'),
      `<!--\nname: Sample\nccVersion: 2.1.346\n-->\n${ctx.keptSentence} Extra override note.\n`
    );
    const stalePassageRes = runCli(ctx);
    expect(stalePassageRes.status).toBe(1);
    expect(stalePassageRes.stdout).toContain('allowlist row is stale');
    expect(stalePassageRes.stdout).toContain('no longer re-injected');

    fs.rmSync(path.join(ctx.setDir, 'system-prompt-sample.md'));
    const staleMissingRes = runCli(ctx);
    expect(staleMissingRes.status).toBe(1);
    expect(staleMissingRes.stdout).toContain(
      'no audited set has this override'
    );
  });
});
