#!/usr/bin/env node
import fs from 'node:fs';
import { isMain } from './lib/isMain.mjs';
import { readEmbeddedTransformer } from './lib/editsLand.mjs';
import {
  asPatchedProgramSends,
  editsBetween,
  readRequests,
  readTexts,
} from './lib/requests.mjs';

export const unseenRules = ({ rules, transformerFor }, requests) => {
  const results = active => {
    const transform = transformerFor({ proxyPromptRules: active });
    return requests.map(body => JSON.stringify(transform(body)));
  };
  const complete = results(rules);
  return rules
    .filter(rule => {
      const without = results(rules.filter(other => other !== rule));
      return without.every((text, i) => text === complete[i]);
    })
    .map(rule => rule.id);
};

const main = () => {
  const [original, binary, ...dirs] = process.argv.slice(2);
  if (!binary || dirs.length === 0) {
    console.error(
      'usage: proxyReach.mjs <original binary> <patched binary> <dir with requests captured from the original>...'
    );
    process.exit(2);
  }
  const { config, transformerFor } = readEmbeddedTransformer(
    fs.readFileSync(binary)
  );
  const rules = config.apiTransforms.proxyPromptRules ?? [];
  const edits = editsBetween(readTexts(original), readTexts(binary));
  const requests = dirs
    .flatMap(readRequests)
    .map(({ body }) => asPatchedProgramSends(body, edits));
  const unseen = unseenRules({ rules, transformerFor }, requests);
  console.log(
    `proxy edits seen in real requests: ${rules.length - unseen.length} of ${rules.length} (${requests.length} requests)`
  );
  for (const id of unseen) console.log(`  ${id}: never seen`);
  process.exit(unseen.length > 0 || requests.length === 0 ? 1 : 0);
};

if (isMain(import.meta.url)) main();
