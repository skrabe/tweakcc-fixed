import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  findSlotEnd,
  splitTemplateByInterpolations,
  reconstructContentFromPieces,
  unescapeJsTemplatePiece,
} = require('./aotInventory.cjs');

const CONFIG_MARKER = 'const CFG = ';
const RULE_SOURCE_START = 'const MAX_PROMPT_SLOT_LEN = ';
const RULE_SOURCE_END = 'const applyProxyPromptRulesToText = ';
const TRANSFORM_SOURCE_START = 'const isStandaloneSystemReminderBlock = ';
const TRANSFORM_SOURCE_END = 'const findActiveSummaryOpen = ';
const FOLDED_MIN_LENGTH = 16;

const stripFrontmatter = raw =>
  String(raw)
    .replace(/\r\n/g, '\n')
    .replace(/^<!--[\s\S]*?\n-->[ \t]*\n?/, '')
    .trim();

export const readEdits = dirs => {
  const bodies = new Map();
  let baselines = null;
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    for (const file of fs.readdirSync(dir)) {
      if (!file.endsWith('.md')) continue;
      bodies.set(
        file.slice(0, -3),
        stripFrontmatter(fs.readFileSync(path.join(dir, file), 'utf8'))
      );
    }
    const manifest = path.join(dir, 'baselines.json');
    if (!fs.existsSync(manifest)) continue;
    const layer = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    baselines ??= { prompts: [], unmodifiedClaims: [] };
    const own = new Set((layer.prompts ?? []).map(p => p.id));
    baselines.prompts = [
      ...baselines.prompts.filter(p => !own.has(p.id)),
      ...(layer.prompts ?? []),
    ];
    baselines.unmodifiedClaims.push(...(layer.unmodifiedClaims ?? []));
  }
  return { bodies, baselines };
};

const VERSION_LINE = /^[\d.]+ \(Claude Code\)\n[\d.]+ \(tweakcc-fixed\)$/;

export const isSetByConfig = (text, config) =>
  VERSION_LINE.test(text) ||
  config.includes(JSON.stringify(text)) ||
  config.includes(JSON.stringify(text.replace(/ed$/, 'ing')));

export const readReminders = dirs =>
  new Map(
    dirs
      .filter(dir => fs.existsSync(dir))
      .flatMap(dir =>
        fs
          .readdirSync(dir)
          .filter(file => file.endsWith('.md'))
          .map(file => [
            file.slice(0, -3),
            stripFrontmatter(fs.readFileSync(path.join(dir, file), 'utf8')),
          ])
      )
  );

const readJsonAt = (binary, open) => {
  let depth = 0;
  let inString = false;
  for (let i = open; i < binary.length; i++) {
    const ch = binary[i];
    if (inString) {
      if (ch === 0x5c) i++;
      else if (ch === 0x22) inString = false;
    } else if (ch === 0x22) inString = true;
    else if (ch === 0x7b) depth++;
    else if (ch === 0x7d && --depth === 0) {
      return JSON.parse(binary.toString('latin1', open, i + 1));
    }
  }
  return null;
};

export const createRequestTransformer = (source, config) => {
  const from = source.indexOf(TRANSFORM_SOURCE_START);
  const to = source.indexOf(TRANSFORM_SOURCE_END, from);
  if (from === -1 || to === -1) {
    throw new Error('the code that rewrites requests was not found');
  }
  const transform = new Function(
    'CFG',
    'fs',
    'path',
    'os',
    'crypto',
    `${source.slice(from, to)}\nreturn transformApiRequestPayload;`
  )(config, fs, path, os, crypto);
  return request => transform(structuredClone(request)).body;
};

export const readEmbeddedTransformer = binary => {
  const at = binary.indexOf(CONFIG_MARKER);
  if (at === -1) throw new Error('the program has no embedded code');
  const config = readJsonAt(binary, at + CONFIG_MARKER.length);
  const from = binary.indexOf(TRANSFORM_SOURCE_START, at);
  const to = binary.indexOf(TRANSFORM_SOURCE_END, from);
  const source = binary.toString(
    'latin1',
    from,
    to === -1 ? from : to + TRANSFORM_SOURCE_END.length
  );
  return {
    config,
    transformerFor: changes =>
      createRequestTransformer(source, {
        ...config,
        apiTransforms: { ...config.apiTransforms, ...changes },
      }),
  };
};

export const readRemovedSections = binary => {
  const at = binary.indexOf(CONFIG_MARKER);
  return at === -1
    ? []
    : (readJsonAt(binary, at + CONFIG_MARKER.length)?.apiTransforms
        ?.removedSections ?? []);
};

export const readEmbeddedProxy = binary => {
  const at = binary.indexOf(CONFIG_MARKER);
  if (at === -1) return { rules: [], applyRule: null };
  const config = readJsonAt(binary, at + CONFIG_MARKER.length);
  const from = binary.indexOf(RULE_SOURCE_START, at);
  const to = binary.indexOf(RULE_SOURCE_END, from);
  return {
    rules: config?.apiTransforms?.proxyPromptRules ?? [],
    applyRule:
      from === -1 || to === -1
        ? null
        : new Function(
            `${binary.toString('latin1', from, to)}\nreturn applyLinearPromptRule;`
          )(),
  };
};

const half = run => '\\'.repeat(run >> 1);

export const parseEdit = text => {
  const chunks = [''];
  const slots = [];
  const add = part => {
    chunks[chunks.length - 1] += part;
  };
  for (let i = 0; i < text.length; ) {
    let run = 0;
    while (text[i + run] === '\\') run++;
    const at = i + run;
    if (text.startsWith('${', at)) {
      const end = run % 2 === 0 ? findSlotEnd(text, at) : -1;
      add(half(run));
      if (end === -1) {
        add('${');
        i = at + 2;
      } else {
        slots.push(text.slice(at + 2, end - 1));
        chunks.push('');
        i = end;
      }
      continue;
    }
    add(text.slice(i, at + 1));
    i = at + 1;
  }
  return { chunks, slots };
};

const originalOf = prompt =>
  reconstructContentFromPieces(
    prompt.pieces,
    prompt.identifiers,
    prompt.identifierMap
  )
    .replace(/\r\n/g, '\n')
    .trim();

const parseStock = (prompt, isKnown) => {
  const split = splitTemplateByInterpolations(originalOf(prompt));
  return {
    chunks: split.chunks.map(chunk =>
      isKnown(chunk) ? chunk : unescapeJsTemplatePiece(chunk)
    ),
    slots: split.slots,
  };
};

const parseSlot = slot => {
  const literals = [];
  let skeleton = '';
  let quote = null;
  let raw = '';
  for (let i = 0; i < slot.length; i++) {
    const ch = slot[i];
    if (quote === null) {
      skeleton += ch;
      if (ch === '"' || ch === "'" || ch === '`') quote = ch;
    } else if (ch === '\\') {
      raw += ch + slot[++i];
    } else if (quote === '`' && ch === '$' && slot[i + 1] === '{') {
      const inner = splitTemplateByInterpolations(slot.slice(i)).slots[0];
      literals.push(unescapeJsTemplatePiece(raw));
      raw = '';
      skeleton += `\${${inner}}`;
      i += inner.length + 2;
    } else if (ch === quote) {
      literals.push(unescapeJsTemplatePiece(raw));
      raw = '';
      skeleton += ch;
      quote = null;
    } else {
      raw += ch;
    }
  }
  return { skeleton, literals };
};

const literalSlot = slot => {
  const { skeleton, literals } = parseSlot(slot.trim());
  return ['""', "''", '``'].includes(skeleton) ? literals[0] : null;
};

const render = ({ chunks, slots }, valueOf) =>
  chunks
    .map((chunk, i) => chunk + (i < slots.length ? valueOf(slots[i]) : ''))
    .join('')
    .trim();

const clip = text => JSON.stringify(text.trim().slice(0, 60));

const firstDifference = (actual, expected) => {
  let i = 0;
  while (i < expected.length && actual[i] === expected[i]) i++;
  return clip(expected.slice(Math.max(0, i - 15)) || '(nothing)');
};

const hasWords = text => /[\p{L}\p{N}]/u.test(text);

const alignChunks = (stock, edit) => {
  const groups = [[{ text: stock.chunks[0] }]];
  let next = 0;
  for (const [i, slot] of stock.slots.entries()) {
    const chunk = { text: stock.chunks[i + 1] };
    if (slotSkeleton(slot) === slotSkeleton(edit.slots[next] ?? '')) {
      next++;
      groups.push([chunk]);
      continue;
    }
    const literal = literalSlot(slot);
    if (literal === null) return null;
    groups.at(-1).push({ text: literal }, chunk);
  }
  return next === edit.slots.length ? groups : null;
};

const slotSkeleton = slot => parseSlot(slot).skeleton;

export const findEditsThatDidNotLand = ({
  bodies,
  reminders = new Map(),
  reminderOriginals = new Map(),
  removedSections = [],
  baselines,
  pristine,
  patched,
  proxy = { rules: [], applyRule: null },
  platform,
}) => {
  const patchedByCid = new Map(patched.entries.map(e => [e.cid, e.text]));
  const cidsByText = new Map();
  const longTexts = [];
  for (const { cid, text } of pristine.entries) {
    const key = text.trim();
    if (key.length > 0) {
      const list = cidsByText.get(key);
      if (list) list.push({ cid, text });
      else cidsByText.set(key, [{ cid, text }]);
    }
    if (text.length > FOLDED_MIN_LENGTH) longTexts.push({ cid, text });
  }
  const pristineAssets = new Map(
    (pristine.assets ?? []).map(a => [a.name, a.text])
  );
  const patchedAssets = new Map(
    (patched.assets ?? []).map(a => [a.name, a.text])
  );
  const explainedAssets = new Set();
  const changed = pristine.entries
    .map(({ cid, text }) => ({ cid, before: text, now: patchedByCid.get(cid) }))
    .filter(({ before, now }) => now !== before);
  const ruleById = new Map(proxy.rules.map(r => [r.id, r]));
  const patchedText = patched.entries.map(e => e.text).join('\u0000');

  const placesOf = part => {
    const exact = cidsByText.get(part.trim());
    if (exact) return { exact: true, places: exact };
    if (part.trim().length < FOLDED_MIN_LENGTH) return { places: [] };
    return { places: longTexts.filter(e => e.text.includes(part)) };
  };

  const inspectRule = (rule, stock, edit) => {
    if (!Array.isArray(rule.chunks) || proxy.applyRule === null) {
      return 'its proxy rule cannot run';
    }
    const names = new Map();
    const valueOf = slot => {
      const literal = literalSlot(slot);
      if (literal !== null) return literal;
      if (!names.has(slot)) names.set(slot, `<value ${names.size}>`);
      return names.get(slot);
    };
    const original = render(stock, valueOf);
    const known = names.size;
    const expected = render(edit, valueOf);
    if (names.size > known) return 'it uses a value the original does not have';
    if (expected === original) return 'it says the same as the original';
    const actual = proxy.applyRule(original, rule).trim();
    if (actual === original) return 'its proxy rule changes nothing';
    if (actual !== expected) {
      return `its proxy rule writes something else at ${firstDifference(actual, expected)}`;
    }
    const gone = stock.chunks.find(
      c =>
        c.trim().length >= FOLDED_MIN_LENGTH &&
        placesOf(c).places.length > 0 &&
        !patchedText.includes(c.trim())
    );
    return gone === undefined
      ? null
      : `another edit changes the text its proxy rule looks for: ${clip(gone)}`;
  };

  const isKept = text => {
    const { exact, places } = placesOf(text);
    if (places.length > 0) {
      return places.some(({ cid, text: before }) => {
        const now = patchedByCid.get(cid);
        return exact ? now === before : now?.includes(text);
      });
    }
    const keptParts = new Map();
    for (const { cid, text: part } of longTexts) {
      if (!text.includes(part)) continue;
      keptParts.set(
        part,
        keptParts.get(part) || patchedByCid.get(cid) === part
      );
    }
    return [...keptParts.values()].every(Boolean);
  };

  const explained = new Set();

  const inspectReminder = (id, body) => {
    const splitAtPlaceholders = text => ({
      chunks: text.split(/\{\{\w+\}\}/),
      slots: text.match(/\{\{\w+\}\}/g) ?? [],
    });
    if (body === '' && removedSections.includes(id)) return null;
    const original = reminderOriginals.get(id);
    if (original === undefined) return 'no original on record';
    const stock = splitAtPlaceholders(original.trim());
    if (body === '' && stock.chunks.length > 1) return 'it cannot be removed';
    const edit = splitAtPlaceholders(body);
    if (stock.slots.join() !== edit.slots.join()) {
      return 'its placeholders do not match the original';
    }
    return inspectPairs(
      stock.chunks.map((text, i) => ({
        parts: [{ text }],
        wanted: edit.chunks[i],
        first: i === 0,
        last: i === stock.chunks.length - 1,
      }))
    );
  };

  const inspectAsset = (prompt, stock, edit) => {
    const original = originalOf(prompt);
    const originals = [original, unescapeJsTemplatePiece(original)];
    const wanted = render(edit, slot => `\${${slot}}`);
    const names = [...pristineAssets]
      .filter(([, text]) => originals.includes(text.trim()))
      .map(([name]) => name);
    if (names.length === 0) return inspectConstants(stock, edit);
    const written = names.filter(
      name => patchedAssets.get(name)?.trim() === wanted
    );
    for (const name of written) explainedAssets.add(name);
    return written.length > 0
      ? null
      : `its file has something else: ${clip(names[0])}`;
  };

  const inspectConstants = (stock, edit) => {
    const groups = alignChunks(stock, edit);
    if (!groups) return 'its slots do not match the original';
    const pairs = groups.map((parts, i) => ({
      parts,
      wanted: edit.chunks[i],
      first: i === 0,
      last: i === groups.length - 1,
    }));
    let slot = 0;
    for (const original of stock.slots) {
      const ours = edit.slots[slot];
      if (ours === undefined || slotSkeleton(original) !== slotSkeleton(ours)) {
        continue;
      }
      slot++;
      const before = parseSlot(original).literals;
      for (const [i, wanted] of parseSlot(ours).literals.entries()) {
        pairs.push({ parts: [{ text: before[i] }], wanted });
      }
    }
    return inspectPairs(pairs);
  };

  const inspectPairs = pairs => {
    const isWanted = (actual, { wanted, first, last }) =>
      (first ? actual.trimStart() : actual)[last ? 'trimEnd' : 'toString']() ===
      (first ? wanted.trimStart() : wanted)[last ? 'trimEnd' : 'toString']();
    const folded = new Map();
    let changes = 0;
    for (const pair of pairs) {
      const before = pair.parts.map(p => p.text).join('');
      if (before === pair.wanted) {
        const lost = pair.parts.find(({ text }) => !isKept(text));
        if (lost) return `text it keeps is gone: ${clip(lost.text)}`;
        continue;
      }
      changes++;
      let actual = '';
      let target = true;
      let changed = false;
      for (const { text } of pair.parts) {
        if (text === '') continue;
        const { exact, places } = placesOf(text);
        if (places.length === 0) {
          if (!hasWords(text)) {
            actual += text;
            continue;
          }
          return `its original text was not found: ${clip(text)}`;
        }
        if (exact) {
          const rewritten = places.filter(
            p => patchedByCid.get(p.cid) !== p.text
          );
          const texts = rewritten.map(p => patchedByCid.get(p.cid) ?? '');
          if (new Set(texts.map(t => t.trim())).size > 1) {
            return `its copies were changed in different ways: ${clip(text)}`;
          }
          for (const p of rewritten) explained.add(p.cid);
          changed ||= texts.length > 0;
          actual += texts[0] ?? text;
          continue;
        }
        if (places.length !== 1) {
          return `its original text is in ${places.length} places: ${clip(text)}`;
        }
        const [{ cid, text: host }] = places;
        const so = folded.get(cid) ?? host;
        const replacement = target ? pair.wanted : '';
        folded.set(
          cid,
          so.replace(text, () => replacement)
        );
        actual += replacement;
        target = false;
      }
      if (!isWanted(actual, pair)) {
        if (!changed && target) {
          return `the original text is still in use: ${clip(before)}`;
        }
        return actual === ''
          ? `not in the program: ${clip(pair.wanted)}`
          : `the program has something else at ${firstDifference(actual, pair.wanted)}`;
      }
    }
    for (const [cid, wanted] of folded) {
      const actual = patchedByCid.get(cid);
      if (actual !== wanted) {
        return `the program has something else at ${firstDifference(actual ?? '', wanted)}`;
      }
      explained.add(cid);
    }
    return changes === 0 ? 'it says the same as the original' : null;
  };

  const problems = [];
  let checked = 0;
  const byId = new Map(baselines.prompts.map(p => [p.id, p]));
  for (const [id, body] of bodies) {
    const prompt = byId.get(id);
    if (prompt?.platforms?.length > 0 && !prompt.platforms.includes(platform)) {
      continue;
    }
    checked++;
    let problem;
    if (!prompt) {
      const written = changed.find(c => c.now?.trim() === body);
      if (written) explained.add(written.cid);
      problem = !id.startsWith('inline-')
        ? 'no original on record'
        : written
          ? null
          : `not in the program: ${clip(body)}`;
    } else {
      const edit = parseEdit(body);
      const stock = parseStock(prompt, text => cidsByText.has(text.trim()));
      if (ruleById.has(id)) {
        problem = inspectRule(ruleById.get(id), stock, edit);
      } else if (prompt.asset) {
        problem = inspectAsset(prompt, stock, edit);
      } else {
        problem = inspectConstants(stock, edit);
      }
    }
    if (problem) problems.push({ id, problem });
  }
  for (const [id, body] of reminders) {
    checked++;
    const problem = inspectReminder(id, body);
    if (problem) problems.push({ id: `system-reminders/${id}`, problem });
  }
  const unexplained = [
    ...changed.filter(({ cid }) => !explained.has(cid)),
    ...[...pristineAssets]
      .map(([name, before]) => ({ name, before, now: patchedAssets.get(name) }))
      .filter(
        ({ name, before, now }) => before !== now && !explainedAssets.has(name)
      ),
  ];
  return { checked, problems, unexplained };
};
