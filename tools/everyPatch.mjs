#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { readEmbeddedTransformer } from './lib/editsLand.mjs';
import { isMain } from './lib/isMain.mjs';
import { requestFiles } from './proxyReach.mjs';

const { loadAotInventory } = createRequire(import.meta.url)(
  './lib/aotInventory.cjs'
);

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(REPO, 'dist', 'index.mjs');

const IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude.";

const writeIdentityEdit = dir => {
  fs.mkdirSync(dir);
  const prompt = {
    id: 'system-prompt-identity',
    name: 'Identity',
    description: '',
    pieces: [IDENTITY],
    identifiers: [],
    identifierMap: {},
    version: '',
  };
  fs.writeFileSync(
    path.join(dir, 'baselines.json'),
    JSON.stringify({
      format: 'tweakcc-aot-baselines-v1',
      ccVersion: '2.1.340',
      prompts: [prompt],
      unmodifiedClaims: [],
    })
  );
  fs.writeFileSync(
    path.join(dir, `${prompt.id}.md`),
    "<!--\nname: 'Identity'\ndescription: ''\nccVersion: ''\n-->\nYou write code in a terminal.\n"
  );
};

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
  const listed = new Set(unsupported);
  const problems = [];
  for (const { id } of patches) {
    const { mark, text } = statuses.get(id) ?? {};
    if (mark === undefined) problems.push(`${id}: missing from the report`);
    else if (listed.has(id)) {
      if (mark !== '⊘' && mark !== '○') {
        problems.push(`${id}: the README says it doesn't work, but: ${text}`);
      }
    } else if (mark !== '✓') problems.push(`${id}: does not work: ${text}`);
  }
  for (const id of unsupported) {
    if (!patches.some(p => p.id === id)) {
      problems.push(`${id}: in the README, but no such patch exists`);
    }
  }
  return problems;
};

export const findMisrouted = ({ requests, edits, transform, models }) => {
  const applyEdits = text =>
    edits
      .reduce((t, [before], i) => t.replaceAll(before, `\0${i}\0`), text)
      .replace(/\0(\d+)\0/g, (_, i) => edits[i][1]);
  return requests
    .filter(({ body }) => (body.tools ?? []).length > 0)
    .map(({ kind, body }) => {
      const system = body.system.map(block => ({
        ...block,
        text: applyEdits(block.text),
      }));
      const { model } = transform({ ...body, system });
      return { kind, model, wanted: models[kind] ?? body.model };
    })
    .filter(({ model, wanted }) => model !== wanted);
};

const editsBetween = (original, patched) => {
  const now = new Map(
    loadAotInventory(patched).entries.map(e => [e.cid, e.text])
  );
  return loadAotInventory(original)
    .entries.filter(
      ({ cid, text }) => text.trim().length >= 16 && now.get(cid) !== text
    )
    .map(({ cid, text }) => [text, now.get(cid) ?? ''])
    .sort(([a], [b]) => b.length - a.length);
};

const main = () => {
  const args = process.argv.slice(2);
  const requestsDir = args
    .find(arg => arg.startsWith('--requests='))
    ?.slice('--requests='.length);
  const [binary, promptSet, ...overlays] = args.filter(
    arg => !arg.startsWith('--')
  );
  if (!binary) {
    console.error(
      'usage: everyPatch.mjs <original binary> [prompt set] [overlay]... [--requests=<dir with captured requests>]'
    );
    process.exit(2);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tweakcc-every-patch-'));
  try {
    const target = path.join(dir, 'claude');
    fs.copyFileSync(binary, target, fs.constants.COPYFILE_FICLONE);
    fs.chmodSync(target, 0o755);
    const configDir = path.join(dir, '.tweakcc');
    fs.mkdirSync(configDir);
    if (promptSet) {
      fs.symlinkSync(
        fs.realpathSync(promptSet),
        path.join(configDir, 'system-prompts')
      );
    }
    const identityEdit = path.join(dir, 'identity');
    writeIdentityEdit(identityEdit);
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
          TWEAKCC_OVERLAY_DIRS: [...overlays, identityEdit].join(
            path.delimiter
          ),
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
      process.exitCode = 1;
      return;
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
    if (requestsDir) {
      const { subagentModels } = everythingOn();
      const requests = fs
        .readdirSync(requestsDir)
        .flatMap(kind =>
          requestFiles(path.join(requestsDir, kind)).map(file => ({
            kind,
            body: JSON.parse(fs.readFileSync(file, 'utf8')),
          }))
        )
        .map(({ kind, body }) => ({ kind, body: body.body ?? body }));
      for (const kind of ['explore', 'plan', 'all-tools']) {
        if (!requests.some(r => r.kind === kind && r.body.tools?.length > 0)) {
          problems.push(`no captured ${kind} request to check the model with`);
        }
      }
      const { transformerFor } = readEmbeddedTransformer(
        fs.readFileSync(target)
      );
      const misrouted = findMisrouted({
        requests,
        edits: editsBetween(binary, target),
        transform: transformerFor({}),
        models: subagentModels,
      });
      for (const { kind, model, wanted } of misrouted) {
        problems.push(`a ${kind} request goes to ${model}, not ${wanted}`);
      }
    }
    for (const problem of problems) console.log(`  ${problem}`);
    console.log(`RESULT: ${problems.length > 0 ? 'FAIL' : 'PASS'}`);
    process.exitCode = problems.length > 0 ? 1 : 0;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

if (isMain(import.meta.url)) main();
