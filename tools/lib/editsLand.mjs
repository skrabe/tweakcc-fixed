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

const TEMPLATE_ESCAPES = [/\\`/, /\\\$\{/];

const doublesBackslashes = (before, after) =>
  [...after.matchAll(/\\{2,}/g)].some(({ index, 0: run }) => {
    const sample = after.slice(Math.max(0, index - 4), index + run.length + 8);
    return (
      !before.includes(sample) &&
      before.includes(sample.replaceAll('\\\\', '\\'))
    );
  });

const leaksEscapes = (before, after) =>
  TEMPLATE_ESCAPES.some(re => re.test(after) && !re.test(before)) ||
  doublesBackslashes(before, after);

const editForms = text => [
  ...new Set([text, text.replace(/\\(`|\$\{)/g, '$1')]),
];

const originalForms = text => [
  ...new Set([
    ...editForms(text),
    text.replace(/\\(\\|`|\$\{)/g, '$1'),
    unescapeJsTemplatePiece(text),
  ]),
];

const slotLiterals = slot =>
  [...slot.matchAll(/"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'/g)].map(m =>
    unescapeJsTemplatePiece(m[1] ?? m[2])
  );

const partsOf = text => {
  const split = splitTemplateByInterpolations(text) ?? {
    chunks: [text],
    slots: [],
  };
  return { chunks: split.chunks, literals: split.slots.flatMap(slotLiterals) };
};

const linesOf = chunks =>
  chunks
    .flatMap(c => c.split('\n'))
    .map(l => l.trim())
    .filter(l => /[\p{L}\p{N}]/u.test(l));

const hasEditLine = (haystack, line) =>
  editForms(line).some(form => haystack.includes(form));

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
  const leaks = [];
  for (const { cid, text } of pristine.entries) {
    const key = text.trim();
    if (key.length > 0) {
      const list = cidsByText.get(key);
      if (list) list.push({ cid, text });
      else cidsByText.set(key, [{ cid, text }]);
    }
    if (text.length > FOLDED_MIN_LENGTH) longTexts.push({ cid, text });
    const now = patchedByCid.get(cid);
    if (now !== undefined && now !== text && leaksEscapes(text, now)) {
      leaks.push(now);
    }
  }
  const pristineAssets = new Map(
    (pristine.assets ?? []).map(a => [a.name, a.text])
  );
  const changedAssets = [];
  for (const { name, text } of patched.assets ?? []) {
    const before = pristineAssets.get(name);
    if (before === undefined || before === text) continue;
    changedAssets.push({ before: before.trim(), after: text.trim() });
    if (leaksEscapes(before, text)) leaks.push(text);
  }
  const ruleById = new Map(proxy.rules.map(r => [r.id, r]));
  const neededByOthers = new Set(
    baselines.unmodifiedClaims.flatMap(c => originalForms(c.text.trim()))
  );

  const placesOf = part => {
    for (const form of originalForms(part.trim())) {
      const exact = cidsByText.get(form);
      if (exact) return exact;
    }
    if (part.trim().length < FOLDED_MIN_LENGTH) return [];
    const forms = originalForms(part.trim());
    return longTexts.filter(e => forms.some(f => e.text.includes(f)));
  };

  const inspectText = (body, before, after) => {
    const ours = partsOf(body);
    const missing = linesOf([...ours.chunks, ...ours.literals]).find(
      l => !hasEditLine(after, l)
    );
    if (missing !== undefined) {
      return `not in the program: "${missing.slice(0, 60)}"`;
    }
    return before !== undefined && before === after && before !== body
      ? 'the original text is still in use'
      : null;
  };

  const inspectRule = (id, prompt, body) => {
    const rule = ruleById.get(id);
    if (!Array.isArray(rule.chunks) || proxy.applyRule === null) {
      return 'its proxy rule cannot run';
    }
    const sample = rule.chunks
      .map((chunk, i) => (i === 0 ? chunk : `slot_value_${i}${chunk}`))
      .join('');
    const rewritten = proxy.applyRule(sample, rule);
    if (rewritten === sample) return 'its proxy rule changes nothing';
    const stock = partsOf(
      reconstructContentFromPieces(
        prompt.pieces,
        prompt.identifiers,
        prompt.identifierMap
      )
    );
    const stockText = stock.chunks.flatMap(originalForms).join('\n');
    const foreign = linesOf(rule.chunks).find(l => !stockText.includes(l));
    if (foreign !== undefined) return 'its proxy rule expects other text';
    const missing = linesOf(partsOf(body).chunks).find(
      l => !hasEditLine(rewritten, l)
    );
    return missing === undefined
      ? null
      : `not produced by its proxy rule: "${missing.slice(0, 60)}"`;
  };

  const inspectConstants = (prompt, body) => {
    const stock = partsOf(
      reconstructContentFromPieces(
        prompt.pieces,
        prompt.identifiers,
        prompt.identifierMap
      )
    );
    const places = new Map();
    const untouched = [];
    for (const part of [...stock.chunks, ...stock.literals]) {
      if (!/[\p{L}\p{N}]/u.test(part)) continue;
      const found = placesOf(part);
      for (const { cid, text } of found) places.set(cid, text);
      if (
        found.length > 0 &&
        found.every(({ cid, text }) => patchedByCid.get(cid) === text)
      ) {
        untouched.push(part);
      }
    }
    if (places.size === 0) return 'its original text was not found';
    const now = [...places.keys()].map(c => patchedByCid.get(c)).join('\n');
    const ours = partsOf(body);
    const missing = linesOf(ours.chunks).find(l => !hasEditLine(now, l));
    if (missing !== undefined) {
      return `not in the program: "${missing.slice(0, 60)}"`;
    }
    const kept = [...ours.chunks, ...ours.literals].flatMap(originalForms);
    const leftover = untouched.find(
      part =>
        !originalForms(part.trim()).some(
          form => neededByOthers.has(form) || kept.some(k => k.includes(form))
        )
    );
    return leftover === undefined
      ? null
      : `the original text is still in use: "${leftover.trim().slice(0, 60)}"`;
  };

  const problems = [];
  let checked = 0;
  const byId = new Map(baselines.prompts.map(p => [p.id, p]));
  const allWritten = pristine.entries
    .map(e => [e.text, patchedByCid.get(e.cid)])
    .filter(([before, now]) => now !== undefined && now !== before)
    .map(([, now]) => now)
    .join('\n');
  for (const [id, body] of bodies) {
    const prompt = byId.get(id);
    if (prompt?.platforms?.length > 0 && !prompt.platforms.includes(platform)) {
      continue;
    }
    checked++;
    let problem;
    if (!prompt) {
      problem = id.startsWith('inline-')
        ? inspectText(body, undefined, allWritten)
        : 'no original on record';
    } else if (ruleById.has(id)) {
      problem = inspectRule(id, prompt, body);
    } else if (prompt.asset) {
      const hit = changedAssets.find(a => editForms(body).includes(a.after));
      problem = hit ? null : inspectConstants(prompt, body);
    } else {
      problem = inspectConstants(prompt, body);
    }
    if (problem) problems.push({ id, problem });
  }
  for (const text of leaks) {
    problems.push({
      id: `"${text.trim().slice(0, 60)}"`,
      problem: 'escape characters reached the program',
    });
  }
  return { checked, problems };
};
