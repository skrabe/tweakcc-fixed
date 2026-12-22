#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { isMain } from './lib/isMain.mjs';
import { readEmbeddedProxy } from './lib/editsLand.mjs';

const descriptionsIn = node => {
  if (!node || typeof node !== 'object') return [];
  const own =
    !Array.isArray(node) && typeof node.description === 'string'
      ? [node.description]
      : [];
  return [...own, ...Object.values(node).flatMap(descriptionsIn)];
};

const partsOf = content =>
  typeof content === 'string'
    ? [content]
    : (content ?? []).map(block => block?.text ?? '');

export const reachableTexts = request => {
  const body = request.body ?? request;
  return [
    ...partsOf(body.system),
    ...(body.tools ?? []).flatMap(tool => [
      tool.description ?? '',
      ...descriptionsIn(tool.input_schema),
    ]),
    ...(body.messages ?? [])
      .filter(m => m.role === 'system')
      .flatMap(m => partsOf(m.content)),
  ];
};

export const unseenRules = ({ rules, applyRule }, requests) => {
  const seen = new Set();
  for (const original of new Set(requests.flatMap(reachableTexts))) {
    let text = original;
    for (const rule of rules) {
      const next = applyRule(text, rule);
      if (next !== text) seen.add(rule.id);
      text = next;
    }
  }
  return rules.map(rule => rule.id).filter(id => !seen.has(id));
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
  const proxy = readEmbeddedProxy(fs.readFileSync(binary));
  const { rules } = proxy;
  const requests = dirs
    .flatMap(requestFiles)
    .map(f => JSON.parse(fs.readFileSync(f, 'utf8')));
  const unseen = unseenRules(proxy, requests);
  console.log(
    `proxy edits seen in real requests: ${rules.length - unseen.length} of ${rules.length} (${requests.length} requests)`
  );
  for (const id of unseen) console.log(`  ${id}: never seen`);
  process.exit(unseen.length > 0 || requests.length === 0 ? 1 : 0);
};

if (isMain(import.meta.url)) main();
