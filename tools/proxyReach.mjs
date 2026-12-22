#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { isMain } from './lib/isMain.mjs';
import { readEmbeddedProxy } from './lib/editsLand.mjs';

const textOf = content =>
  typeof content === 'string'
    ? content
    : (content ?? []).map(block => block?.text ?? '').join('\n');

const descriptionsIn = node => {
  if (!node || typeof node !== 'object') return [];
  const own =
    !Array.isArray(node) && typeof node.description === 'string'
      ? [node.description]
      : [];
  return [...own, ...Object.values(node).flatMap(descriptionsIn)];
};

export const reachableText = request => {
  const body = request.body ?? request;
  return [
    textOf(body.system),
    ...(body.tools ?? []).flatMap(tool => [
      tool.description ?? '',
      ...descriptionsIn(tool.input_schema),
    ]),
    ...(body.messages ?? [])
      .filter(m => m.role === 'system')
      .map(m => textOf(m.content)),
  ].join('\n');
};

export const unseenRules = (rules, requests) => {
  const seen = requests.map(reachableText);
  return rules
    .filter(
      rule => !seen.some(text => text.includes(rule.chunks[rule.anchorIndex]))
    )
    .map(rule => rule.id);
};

const requestFiles = dir =>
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
  const { rules } = readEmbeddedProxy(fs.readFileSync(binary));
  const requests = dirs
    .flatMap(requestFiles)
    .map(f => JSON.parse(fs.readFileSync(f, 'utf8')));
  const unseen = unseenRules(rules, requests);
  console.log(
    `proxy edits seen in real requests: ${rules.length - unseen.length} of ${rules.length} (${requests.length} requests)`
  );
  for (const id of unseen) console.log(`  ${id}: never seen`);
  process.exit(unseen.length > 0 || requests.length === 0 ? 1 : 0);
};

if (isMain(import.meta.url)) main();
