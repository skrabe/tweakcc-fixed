import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const { loadAotInventory } = createRequire(import.meta.url)(
  './aotInventory.cjs'
);
const MIN_LENGTH = 16;

export const readTexts = binary =>
  new Map(loadAotInventory(binary).entries.map(e => [e.cid, e.text]));

export const editsBetween = (stock, patched) => {
  const long = [...stock].filter(([, t]) => t.trim().length >= MIN_LENGTH);
  const isEdited = ([cid, text]) => patched.get(cid) !== text;
  const unedited = long.filter(entry => !isEdited(entry)).map(([, t]) => t);
  const wholeTexts = new Map();
  return {
    edits: long
      .filter(isEdited)
      .map(([cid, text]) => [text, patched.get(cid) ?? ''])
      .sort(([a], [b]) => b.length - a.length),
    uneditedTextsWith: text => {
      if (!wholeTexts.has(text)) {
        wholeTexts.set(
          text,
          unedited.filter(t => t.length > text.length && t.includes(text))
        );
      }
      return wholeTexts.get(text);
    },
  };
};

export const editText = (text, { edits, uneditedTextsWith }) => {
  const found = edits.filter(([before]) => text.includes(before));
  if (found.length === 0) return text;
  const untouched = new Set(
    found.flatMap(([before]) =>
      uneditedTextsWith(before).filter(t => text.includes(t))
    )
  );
  const parts = [...found, ...[...untouched].map(t => [t, t])].sort(
    ([a], [b]) => b.length - a.length
  );
  return parts
    .reduce((out, [before], i) => out.replaceAll(before, `\0${i}\0`), text)
    .replace(/\0(\d+)\0/g, (_, i) => parts[i][1]);
};

const mapStrings = (value, change) => {
  if (typeof value === 'string') return change(value);
  if (Array.isArray(value)) return value.map(v => mapStrings(v, change));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, mapStrings(v, change)])
    );
  }
  return value;
};

export const asPatchedProgramSends = (body, edits) => {
  const change = value => mapStrings(value, text => editText(text, edits));
  return {
    ...body,
    ...(body.system === undefined ? {} : { system: change(body.system) }),
    ...(body.tools === undefined ? {} : { tools: change(body.tools) }),
    messages: change(body.messages ?? []),
  };
};

export const readRequests = dir =>
  fs
    .readdirSync(dir, { recursive: true })
    .map(String)
    .filter(file => /(?:^|[\\/])req-\d+\.json$/.test(file))
    .map(file => {
      const request = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
      return {
        file,
        folder: path.dirname(file),
        body: request.body ?? request,
      };
    });
