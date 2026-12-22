#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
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
} from './lib/requests.mjs';

const { loadAotInventory } = createRequire(import.meta.url)(
  './lib/aotInventory.cjs'
);
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const withoutEscapes = text => text.replace(/\\(\\|`|\$\{)/g, '$1');

export const compareTexts = triples => {
  const lost = [];
  const different = [];
  for (const { where, stock, released, current } of triples) {
    if (released === current) continue;
    if (withoutEscapes(released) === withoutEscapes(current)) {
      different.push({ where, released, current });
    } else if (current === stock) lost.push({ where, released, current });
    else different.push({ where, released, current });
  }
  return { lost, different };
};

const textsOf = body => {
  const out = [];
  const add = (where, text) => {
    if (typeof text === 'string') out.push([where, text]);
  };
  for (const [i, block] of (body.system ?? []).entries()) {
    add(`system ${i}`, block.text);
  }
  for (const tool of body.tools ?? []) {
    add(`tool ${tool.name}`, tool.description);
    add(`tool ${tool.name} input`, JSON.stringify(tool.input_schema));
  }
  for (const [i, message] of body.messages.entries()) {
    const blocks = Array.isArray(message.content)
      ? message.content
      : [{ text: message.content }];
    for (const [j, block] of blocks.entries()) {
      add(`message ${i}.${j}`, block?.text);
    }
  }
  return new Map(out);
};

const patch = async ({ cli, original, set, reminders, dir }) => {
  const config = path.join(dir, '.tweakcc');
  fs.mkdirSync(config, { recursive: true });
  fs.symlinkSync(path.resolve(set), path.join(config, 'system-prompts'));
  if (fs.existsSync(reminders)) {
    fs.symlinkSync(
      path.resolve(reminders),
      path.join(config, 'system-reminders')
    );
  }
  fs.writeFileSync(path.join(config, 'config.json'), '{"settings":{}}');
  const target = path.join(dir, 'claude');
  fs.copyFileSync(original, target, fs.constants.COPYFILE_FICLONE);
  fs.chmodSync(target, 0o755);
  const log = fs.openSync(path.join(dir, 'apply.log'), 'w');
  const code = await new Promise((resolve, reject) => {
    spawn(process.execPath, [cli, '--apply'], {
      stdio: ['ignore', log, log],
      env: {
        ...process.env,
        HOME: dir,
        TWEAKCC_CONFIG_DIR: config,
        TWEAKCC_CC_INSTALLATION_PATH: target,
        TWEAKCC_PRISTINE_SOURCE: path.resolve(original),
        TWEAKCC_SKIP_SYNC: '1',
        TWEAKCC_OVERLAY_DIRS: '',
      },
    })
      .on('error', reject)
      .on('exit', resolve);
  });
  if (code !== 0) {
    const tail = fs.readFileSync(path.join(dir, 'apply.log'), 'utf8').trim();
    throw new Error(`${cli} failed: ${tail.split('\n').at(-1).slice(0, 300)}`);
  }
  const inventory = loadAotInventory(target);
  return {
    texts: new Map(inventory.entries.map(e => [e.cid, e.text])),
    assets: new Map(inventory.assets.map(a => [a.name, a.text])),
    transform: readEmbeddedTransformer(fs.readFileSync(target)).transformerFor(
      {}
    ),
  };
};

const sendWith = (version, stock) => {
  const edits = editsBetween(stock.texts, version.texts);
  return body => textsOf(version.transform(asPatchedProgramSends(body, edits)));
};

const main = async () => {
  const [original, releasedCli, set, reminders, requestsDir] =
    process.argv.slice(2);
  if (!requestsDir) {
    console.error(
      'usage: releaseCompare.mjs <original binary> <released dist/index.mjs> <prompt set> <reminders> <dir with captured requests>'
    );
    process.exit(2);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tweakcc-compare-'));
  try {
    const [released, current] = await Promise.all(
      [releasedCli, path.join(REPO, 'dist', 'index.mjs')].map((cli, i) =>
        patch({
          cli,
          original,
          set,
          reminders,
          dir: path.join(dir, String(i)),
        })
      )
    );
    const inventory = loadAotInventory(original);
    const stock = {
      texts: new Map(inventory.entries.map(e => [e.cid, e.text])),
      assets: new Map(inventory.assets.map(a => [a.name, a.text])),
    };
    const triples = ['texts', 'assets'].flatMap(kind =>
      [...stock[kind]].map(([key, text]) => ({
        where: `${kind === 'texts' ? 'text' : 'file'} ${key}`,
        stock: text,
        released: released[kind].get(key) ?? '',
        current: current[kind].get(key) ?? '',
      }))
    );
    const [sendReleased, sendCurrent] = [released, current].map(v =>
      sendWith(v, stock)
    );
    const requests = readRequests(requestsDir);
    for (const { file, body } of requests) {
      const [before, old, now] = [
        textsOf(body),
        sendReleased(body),
        sendCurrent(body),
      ];
      for (const [where, text] of before) {
        triples.push({
          where: `${file} ${where}`,
          stock: text,
          released: old.get(where) ?? '',
          current: now.get(where) ?? '',
        });
      }
    }
    const { lost, different } = compareTexts(triples);
    console.log(
      `edits that work in the released version and are lost now: ${lost.length} (${requests.length} requests, ${different.length} texts differ)`
    );
    const show = ({ where, released: a, current: b }) => {
      let i = 0;
      while (i < a.length && a[i] === b[i]) i++;
      const from = Math.max(0, i - 30);
      console.log(
        `  ${where}: ${JSON.stringify(a.slice(from, i + 60))} -> ${JSON.stringify(b.slice(from, i + 60))}`
      );
    };
    lost.forEach(show);
    if (process.env.SHOW_DIFFERENT) different.forEach(show);
    process.exitCode = lost.length > 0 || requests.length === 0 ? 1 : 0;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

if (isMain(import.meta.url)) await main();
