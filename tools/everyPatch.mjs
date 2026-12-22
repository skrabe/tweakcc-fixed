#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from './lib/isMain.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(REPO, 'dist', 'index.mjs');

const NEEDS_A_PROMPT_EDIT = ['no-global-cache-scope'];

const everythingOn = () => {
  const source = fs.readFileSync(path.join(REPO, 'src', 'types.ts'), 'utf8');
  const misc = source.match(/export interface MiscConfig \{([\s\S]*?)\n\}/)[1];
  const switches = [...misc.matchAll(/^ {2}(\w+): boolean(?: \| null)?;/gm)];
  return {
    themes: [
      {
        id: 'dark',
        name: 'Dark mode',
        colors: { diffAddedWord: 'rgb(1,2,3)' },
      },
    ],
    thinkingVerbs: { format: '{}!', verbs: ['Testing'] },
    thinkingStyle: {
      phases: ['a', 'b', 'c'],
      updateInterval: 90,
      reverseMirror: false,
    },
    inputBox: {
      removeBorder: true,
      chevronIdleThemeColor: 'claude',
      cursorColor: 'claude',
    },
    toolsets: [{ name: 'readers', allowedTools: ['Read'] }],
    subagentModels: {
      plan: 'claude-a',
      explore: 'claude-b',
      generalPurpose: 'claude-c',
    },
    inputPatternHighlighters: [
      {
        name: 'todo',
        regex: 'TODO',
        regexFlags: 'g',
        format: '{MATCH}',
        styling: ['bold'],
        foregroundColor: null,
        backgroundColor: null,
        enabled: true,
      },
    ],
    claudeMdAltNames: ['AGENTS.md'],
    misc: {
      ...Object.fromEntries(switches.map(m => [m[1], true])),
      mcpServerBatchSize: 5,
      statuslineThrottleMs: 100,
      tokenCountRounding: 100,
      autoModeClassifierModel: 'claude-haiku-4-5',
      webFetchUserAgent: 'test',
      shimmer: { enabled: true, stepMs: 100, width: 5 },
    },
  };
};

export const readUnsupportedList = readme => {
  const block = readme.match(
    /<summary>\d+ patches don't work[\s\S]*?<\/details>/
  );
  return block ? [...block[0].matchAll(/`([a-z0-9-]+)`/g)].map(m => m[1]) : [];
};

export const readStatuses = (log, patches) => {
  const statuses = new Map();
  for (const line of log.split('\n')) {
    const m = line.match(/^ {4}([✓✗⚠⊘○]) (.*)$/u);
    if (!m) continue;
    const patch = patches
      .filter(p => m[2] === p.name || m[2].startsWith(`${p.name}:`))
      .sort((a, b) => b.name.length - a.name.length)[0];
    if (patch) statuses.set(patch.id, { mark: m[1], text: m[2] });
  }
  return statuses;
};

export const findBrokenPatches = ({ patches, statuses, unsupported }) => {
  const problems = [];
  const listed = new Set(unsupported);
  for (const { id } of patches) {
    const { mark, text } = statuses.get(id) ?? {};
    if (mark === '⊘') {
      if (!listed.has(id)) problems.push(`${id}: stopped working (${text})`);
    } else if (mark === '✓' || mark === '⚠') {
      if (listed.has(id)) {
        problems.push(`${id}: works, but the README says it doesn't`);
      }
    } else if (!listed.has(id) && !NEEDS_A_PROMPT_EDIT.includes(id)) {
      problems.push(`${id}: ${text ?? 'missing from the report'}`);
    }
  }
  for (const id of unsupported) {
    if (!patches.some(p => p.id === id)) {
      problems.push(`${id}: in the README, but no such patch exists`);
    }
  }
  return problems;
};

const main = () => {
  const binary = process.argv[2];
  if (!binary) {
    console.error('usage: everyPatch.mjs <original binary>');
    process.exit(2);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tweakcc-every-patch-'));
  try {
    const target = path.join(dir, 'claude');
    fs.copyFileSync(binary, target, fs.constants.COPYFILE_FICLONE);
    fs.chmodSync(target, 0o755);
    const configDir = path.join(dir, '.tweakcc');
    fs.mkdirSync(configDir);
    fs.writeFileSync(
      path.join(configDir, 'config.json'),
      JSON.stringify({ settings: everythingOn() })
    );
    const patches = JSON.parse(
      execFileSync(process.execPath, [CLI, '--list-patches', '--json'], {
        encoding: 'utf8',
      })
    );
    const run = spawnSync(
      process.execPath,
      [CLI, '--apply', '--show-unchanged'],
      {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        env: {
          ...process.env,
          NO_COLOR: '1',
          FORCE_COLOR: '0',
          HOME: dir,
          TWEAKCC_CONFIG_DIR: configDir,
          TWEAKCC_CC_INSTALLATION_PATH: target,
          TWEAKCC_SKIP_SYNC: '1',
          TWEAKCC_OVERLAY_DIRS: '',
          ...((process.env.TWEAKCC_TARGET_PLATFORM ?? process.platform) !==
          process.platform
            ? { TWEAKCC_ALLOW_CROSS_PLATFORM: '1' }
            : {}),
        },
      }
    );
    const log = `${run.stdout}\n${run.stderr}`;
    if (run.status !== 0) {
      console.log(log.trim().split('\n').slice(-12).join('\n'));
      console.log('RESULT: FAIL');
      process.exit(1);
    }
    const statuses = readStatuses(log, patches);
    const problems = findBrokenPatches({
      patches,
      statuses,
      unsupported: readUnsupportedList(
        fs.readFileSync(path.join(REPO, 'README.md'), 'utf8')
      ),
    });
    const working = [...statuses.values()].filter(s => s.mark === '✓').length;
    console.log(`patches that apply: ${working} of ${patches.length}`);
    for (const problem of problems) console.log(`  ${problem}`);
    console.log(`RESULT: ${problems.length > 0 ? 'FAIL' : 'PASS'}`);
    process.exitCode = problems.length > 0 ? 1 : 0;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

if (isMain(import.meta.url)) main();
