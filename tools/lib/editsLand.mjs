import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  splitTemplateByInterpolations,
  reconstructContentFromPieces,
  unescapeJsTemplatePiece,
} = require('./aotInventory.cjs');

const CONFIG_MARKER = 'const CFG = ';
const RULE_SOURCE_START = 'const MAX_PROMPT_SLOT_LEN = ';
const RULE_SOURCE_END = 'const applyProxyPromptRulesToText = ';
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

const rawLiterals = (text, slots) => {
  const out = [];
  let from = 0;
  for (const slot of slots) {
    const at = text.indexOf(`\${${slot}}`, from);
    out.push(text.slice(from, at));
    from = at + slot.length + 3;
  }
  out.push(text.slice(from));
  return out;
};

const half = run => '\\'.repeat(run.length >> 1);

export const parseEdit = text => {
  const split = splitTemplateByInterpolations(text);
  if (!split) return { chunks: [text], slots: [] };
  const raw = rawLiterals(text, split.slots);
  const escapesBackticks =
    raw.some(t => t.includes('\\`')) && !raw.some(t => /(^|[^\\])`/.test(t));
  const chunks = raw.map((literal, i) => {
    let out = literal.replace(/(\\+)\$\{/g, (_, run) => `${half(run)}\${`);
    if (i < split.slots.length) out = out.replace(/\\+$/, half);
    return escapesBackticks ? out.replaceAll('\\`', '`') : out;
  });
  return { chunks, slots: split.slots };
};

const parseStock = (prompt, isKnown) => {
  const split = splitTemplateByInterpolations(
    reconstructContentFromPieces(
      prompt.pieces,
      prompt.identifiers,
      prompt.identifierMap
    )
      .replace(/\r\n/g, '\n')
      .trim()
  );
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
  const changedAssets = (patched.assets ?? [])
    .filter(({ name, text }) => {
      const before = pristineAssets.get(name);
      return before !== undefined && before !== text;
    })
    .map(a => a.text.trim());
  const changedTexts = pristine.entries
    .map(e => [e.text, patchedByCid.get(e.cid)])
    .filter(([before, now]) => now !== undefined && now !== before)
    .map(([, now]) => now);
  const ruleById = new Map(proxy.rules.map(r => [r.id, r]));
  const neededByOthers = new Set(
    baselines.unmodifiedClaims.flatMap(c => [
      c.text.trim(),
      unescapeJsTemplatePiece(c.text).trim(),
    ])
  );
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
    const isWanted = (actual, { wanted, first, last }) =>
      (first ? actual.trimStart() : actual)[last ? 'trimEnd' : 'toString']() ===
      (first ? wanted.trimStart() : wanted)[last ? 'trimEnd' : 'toString']();
    const folded = new Map();
    let changes = 0;
    for (const pair of pairs) {
      const before = pair.parts.map(p => p.text).join('');
      if (before === pair.wanted) continue;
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
          const now = places.map(p => patchedByCid.get(p.cid));
          const written = now.find((t, i) => t !== places[i].text);
          changed ||= written !== undefined;
          actual += written ?? text;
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
          if (pair.wanted === '' && neededByOthers.has(before.trim())) continue;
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
      problem = !id.startsWith('inline-')
        ? 'no original on record'
        : changedTexts.some(t => t.trim() === body)
          ? null
          : `not in the program: ${clip(body)}`;
    } else {
      const edit = parseEdit(body);
      const stock = parseStock(prompt, text => cidsByText.has(text.trim()));
      if (ruleById.has(id)) {
        problem = inspectRule(ruleById.get(id), stock, edit);
      } else if (
        prompt.asset &&
        changedAssets.includes(render(edit, slot => `\${${slot}}`))
      ) {
        problem = null;
      } else {
        problem = inspectConstants(stock, edit);
      }
    }
    if (problem) problems.push({ id, problem });
  }
  return { checked, problems };
};
