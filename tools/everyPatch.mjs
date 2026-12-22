#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readEmbeddedTransformer } from './lib/editsLand.mjs';
import { isMain } from './lib/isMain.mjs';
import {
  asPatchedProgramSends,
  editsBetween,
  readRequests,
  readTexts,
} from './lib/requests.mjs';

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

const textOf = body => (body.system ?? []).map(b => b.text ?? '').join('\n');

export const kindOf = (folder, body) => {
  const system = textOf(body);
  if (system.includes('You are a security monitor for autonomous AI')) {
    return 'classifier';
  }
  if ((body.tools ?? []).length === 0) return 'other';
  if (system.includes('cc_is_subagent=true')) return 'general';
  return ['explore', 'plan'].includes(folder) ? folder : 'other';
};

const REMOVED_HEADINGS = {
  'agent-listing': 'Available agent types for the Agent tool:',
  'mcp-instructions': '# MCP Server Instructions',
  'skills-listing':
    'The following skills are available for use with the Skill tool:',
};

export const checkRequests = ({ requests, edits, transform, models }) => {
  const problems = [];
  const seen = new Set();
  for (const { folder, body } of requests) {
    const kind = kindOf(folder, body);
    seen.add(kind);
    const sent = transform(asPatchedProgramSends(body, edits));
    const wanted = models[kind] ?? body.model;
    if (sent.model !== wanted) {
      problems.push(
        `a ${kind} request (${folder}) goes to ${sent.model}, not ${wanted}`
      );
    }
    const context = messages =>
      JSON.stringify(messages.filter(m => m.role === 'system'));
    for (const [id, heading] of Object.entries(REMOVED_HEADINGS)) {
      if (!context(body.messages).includes(heading)) continue;
      seen.add(id);
      if (context(sent.messages).includes(heading)) {
        problems.push(`${id} is still in a request (${folder})`);
      }
    }
  }
  const expected = [...Object.keys(models), ...Object.keys(REMOVED_HEADINGS)];
  for (const kind of new Set([...expected, 'other'])) {
    if (!seen.has(kind)) problems.push(`no captured request has: ${kind}`);
  }
  return [...new Set(problems)];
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
    const reminders = path.join(configDir, 'system-reminders');
    fs.mkdirSync(reminders);
    for (const id of Object.keys(REMOVED_HEADINGS)) {
      fs.writeFileSync(
        path.join(reminders, `${id}.md`),
        `<!--\nname: ${id}\ndescription: ''\nccVersion: 2.1.340\n-->\n`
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
      const { subagentModels, misc } = everythingOn();
      const { transformerFor } = readEmbeddedTransformer(
        fs.readFileSync(target)
      );
      problems.push(
        ...checkRequests({
          requests: readRequests(requestsDir),
          edits: editsBetween(readTexts(binary), readTexts(target)),
          transform: transformerFor({}),
          models: {
            explore: subagentModels.explore,
            plan: subagentModels.plan,
            general: subagentModels.generalPurpose,
            classifier: misc.autoModeClassifierModel,
          },
        })
      );
    }
    for (const problem of problems) console.log(`  ${problem}`);
    console.log(`RESULT: ${problems.length > 0 ? 'FAIL' : 'PASS'}`);
    process.exitCode = problems.length > 0 ? 1 : 0;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

if (isMain(import.meta.url)) main();
