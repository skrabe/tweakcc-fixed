#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { isMain } from './lib/isMain.mjs';
import { readEmbeddedTransformer } from './lib/editsLand.mjs';

export const unseenRules = ({ rules, transformerFor }, requests) => {
  const bodies = requests.map(request => request.body ?? request);
  const results = active => {
    const transform = transformerFor({ proxyPromptRules: active });
    return bodies.map(body => JSON.stringify(transform(body)));
  };
  const complete = results(rules);
  return rules
    .filter(rule => {
      const without = results(rules.filter(other => other !== rule));
      return without.every((text, i) => text === complete[i]);
    })
    .map(rule => rule.id);
};

export const requestFiles = dir =>
  fs
    .readdirSync(dir, { recursive: true })
    .map(String)
    .filter(f => /(?:^|[\\/])req-\d+\.json$/.test(f))
    .map(f => path.join(dir, f));

const main = () => {
  const [binary, ...dirs] = process.argv.slice(2);
  if (!binary || dirs.length === 0) {
    console.error(
      'usage: proxyReach.mjs <patched binary> <dir with requests captured from the original>...'
    );
    process.exit(2);
  }
  const { config, transformerFor } = readEmbeddedTransformer(
    fs.readFileSync(binary)
  );
  const rules = config.apiTransforms.proxyPromptRules ?? [];
  const requests = dirs
    .flatMap(requestFiles)
    .map(f => JSON.parse(fs.readFileSync(f, 'utf8')));
  const unseen = unseenRules({ rules, transformerFor }, requests);
  console.log(
    `proxy edits seen in real requests: ${rules.length - unseen.length} of ${rules.length} (${requests.length} requests)`
  );
  for (const id of unseen) console.log(`  ${id}: never seen`);
  process.exit(unseen.length > 0 || requests.length === 0 ? 1 : 0);
};

if (isMain(import.meta.url)) main();
