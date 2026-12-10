import { DEFAULT_SETTINGS } from '../defaultSettings';
import type { TableFormat, Theme } from '../types';
import { AOT_IMAGE_SECTION, type AotImageView } from './image';

export interface DataTablePatchResult {
  applied: boolean;
  details?: string;
  partial?: boolean;
  programTablesPatches: Array<{ offset: number; data: Buffer }>;
  stringConstantReplacements: Map<number, string>;
}

export const encodeDataWordStringConstant = (cid: number): bigint =>
  BigInt(cid + 1) << 3n;

export const decodeDataWordStringConstant = (word: bigint): number | null => {
  if ((word & 7n) !== 0n || word === 0n) return null;
  const val = (word >> 3n) - 1n;
  if (val < 0n || val > 0xffffffffn) return null;
  return Number(val);
};

const decodeDataWordStringConstantAt = (
  pt: Buffer,
  off: number
): number | null => {
  const lo = pt.readUInt32LE(off);
  const hi = pt.readUInt32LE(off + 4);
  if ((lo & 7) !== 0 || (lo === 0 && hi === 0)) return null;
  if (hi > 8 || (hi === 8 && lo !== 0)) return null;
  return hi * 0x20000000 + (lo >>> 3) - 1;
};

export const encodeDataWordBuf = (cid: number): Buffer => {
  const b = Buffer.allocUnsafe(8);
  b.writeBigUInt64LE(encodeDataWordStringConstant(cid), 0);
  return b;
};

const findExactCid = (view: AotImageView, text: string): number | null => {
  const entry = view.getStringConstantLookup().get(text);
  if (entry === undefined) return null;
  return typeof entry === 'number' ? entry : (entry[0] ?? null);
};

const findFirstMatchingCid = (
  entry: number | readonly number[] | undefined,
  predicate: (cid: number) => boolean
): number | undefined => {
  if (entry === undefined) return undefined;
  if (typeof entry === 'number') return predicate(entry) ? entry : undefined;
  for (let i = 0; i < entry.length; i++) {
    if (predicate(entry[i])) return entry[i];
  }
  return undefined;
};

export interface LocatedDataArray {
  headerOffset: number;
  indexingHeaderOffset: number;
  elementsOffset: number;
  count: number;
  elementCids: number[];
}

const readStringArrayAt = (
  view: AotImageView,
  pt: Buffer,
  pos: number,
  minCount: number,
  maxCount: number
): LocatedDataArray | null => {
  if (pos < 16 || pos % 8 !== 0) return null;
  const hdr = pt.readBigUInt64LE(pos - 16);
  const ih = pt.readBigUInt64LE(pos - 8);
  const count = Number(hdr & 0xffffffffn);
  const pubLen = Number(ih & 0xffffffffn);
  const vecLen = Number(ih >> 32n);
  if (
    count < minCount ||
    count > maxCount ||
    pubLen !== count ||
    vecLen !== count ||
    pos + count * 8 > pt.length
  ) {
    return null;
  }
  const elementCids: number[] = [];
  for (let i = 0; i < count; i++) {
    const cid = decodeDataWordStringConstant(pt.readBigUInt64LE(pos + i * 8));
    if (cid === null || cid >= view.numberOfStringCells) return null;
    elementCids.push(cid);
  }
  return {
    headerOffset: pos - 16,
    indexingHeaderOffset: pos - 8,
    elementsOffset: pos,
    count,
    elementCids,
  };
};

export const locateStringArrayByFirstCid = (
  view: AotImageView,
  firstCid: number,
  minCount: number,
  maxCount: number
): LocatedDataArray | null => {
  const pt = view.sectionBytes(AOT_IMAGE_SECTION.ProgramTables);
  const needle = encodeDataWordBuf(firstCid);
  const matches: LocatedDataArray[] = [];
  let pos = pt.indexOf(needle);
  while (pos >= 16) {
    const arr = readStringArrayAt(view, pt, pos, minCount, maxCount);
    if (arr) matches.push(arr);
    pos = pt.indexOf(needle, pos + 8);
  }
  return matches.length === 1 ? matches[0] : null;
};

const locateStringArrayByLeadingPair = (
  view: AotImageView,
  firstText: string,
  secondText: string,
  minCount: number,
  maxCount: number
): LocatedDataArray | null => {
  const pt = view.sectionBytes(AOT_IMAGE_SECTION.ProgramTables);
  const c1 = findExactCid(view, firstText);
  const c2 = findExactCid(view, secondText);
  if (c1 === null || c2 === null) return null;
  const pair = Buffer.concat([encodeDataWordBuf(c1), encodeDataWordBuf(c2)]);
  let pos = pt.indexOf(pair);
  while (pos >= 16) {
    const arr = readStringArrayAt(view, pt, pos, minCount, maxCount);
    if (arr) return arr;
    pos = pt.indexOf(pair, pos + 8);
  }
  return null;
};

const locateExact4ElementStringArray = (
  view: AotImageView,
  expected: readonly [string, string, string, string]
): LocatedDataArray | null => {
  const pt = view.sectionBytes(AOT_IMAGE_SECTION.ProgramTables);
  const cids = expected.map(t => findExactCid(view, t));
  if (cids.some(c => c === null)) return null;
  const seq = Buffer.concat(cids.map(c => encodeDataWordBuf(c!)));
  const matches: LocatedDataArray[] = [];
  let pos = pt.indexOf(seq);
  while (pos >= 16) {
    if (pos % 8 === 0) {
      const hdr = pt.readBigUInt64LE(pos - 16);
      const ih = pt.readBigUInt64LE(pos - 8);
      if (
        Number(hdr & 0xffffffffn) === 4 &&
        Number(ih & 0xffffffffn) === 4 &&
        Number(ih >> 32n) === 4
      ) {
        matches.push({
          headerOffset: pos - 16,
          indexingHeaderOffset: pos - 8,
          elementsOffset: pos,
          count: 4,
          elementCids: cids as number[],
        });
      }
    }
    pos = pt.indexOf(seq, pos + 8);
  }
  return matches.length === 1 ? matches[0] : null;
};

export const encodePatchedStringArray = (
  pt: Buffer,
  headerOffset: number,
  cids: readonly number[]
): { offset: number; data: Buffer } => {
  const count = cids.length;
  const origHdrHi = pt.readBigUInt64LE(headerOffset) >> 32n;
  const data = Buffer.alloc(16 + count * 8);
  data.writeBigUInt64LE((origHdrHi << 32n) | BigInt(count), 0);
  data.writeBigUInt64LE((BigInt(count) << 32n) | BigInt(count), 8);
  for (let i = 0; i < count; i++) {
    data.writeBigUInt64LE(encodeDataWordStringConstant(cids[i]), 16 + i * 8);
  }
  return { offset: headerOffset, data };
};

const patchStringArrayWithReuse = (
  view: AotImageView,
  arr: LocatedDataArray,
  targetTexts: string[],
  allCidsByText: ReadonlyMap<string, number | readonly number[]>,
  alreadyMutatedTextToCid: Map<string, number>,
  stringConstantReplacements: Map<number, string>
): { patch: { offset: number; data: Buffer }; appliedCount: number } | null => {
  const pt = view.sectionBytes(AOT_IMAGE_SECTION.ProgramTables);
  const maxItems = Math.min(targetTexts.length, arr.count);
  const desired = targetTexts.slice(0, maxItems);
  const desiredSet = new Set(desired);

  const preservedCids = new Set<number>();
  for (const cid of arr.elementCids) {
    const orig = view.decodeStringConstant(cid);
    if (
      orig !== null &&
      desiredSet.has(orig) &&
      !stringConstantReplacements.has(cid)
    ) {
      preservedCids.add(cid);
    }
  }

  const reusableSlots = Array.from(new Set(arr.elementCids)).filter(cid => {
    if (preservedCids.has(cid)) return false;
    if (stringConstantReplacements.has(cid)) return false;
    return !view.isStringConstantAtomOrIdentifier(cid);
  });

  let nextSlot = 0;
  const resolvedCids: number[] = [];

  for (const text of desired) {
    const mutatedCid = alreadyMutatedTextToCid.get(text);
    if (mutatedCid !== undefined) {
      resolvedCids.push(mutatedCid);
      continue;
    }
    const unmutatedExisting = findFirstMatchingCid(
      allCidsByText.get(text),
      c => !stringConstantReplacements.has(c)
    );
    if (unmutatedExisting !== undefined) {
      resolvedCids.push(unmutatedExisting);
      continue;
    }
    if (nextSlot >= reusableSlots.length) {
      break;
    }
    const slotCid = reusableSlots[nextSlot++];
    stringConstantReplacements.set(slotCid, text);
    alreadyMutatedTextToCid.set(text, slotCid);
    resolvedCids.push(slotCid);
  }

  if (resolvedCids.length === 0) return null;

  return {
    patch: encodePatchedStringArray(pt, arr.headerOffset, resolvedCids),
    appliedCount: resolvedCids.length,
  };
};

export const patchAotVersionIndication = (
  view: AotImageView,
  tweakccVersion: string,
  ccVersion?: string
): DataTablePatchResult => {
  const programTablesPatches: Array<{ offset: number; data: Buffer }> = [];
  const stringConstantReplacements = new Map<number, string>();

  const exactNeedle = ccVersion ? `${ccVersion} (Claude Code)` : null;
  let cid =
    exactNeedle !== null
      ? findSafeLiteralStringConstant(view, exactNeedle)
      : null;
  if (cid === null) {
    cid = findSafeLiteralStringConstant(view, s =>
      /^\d+\.\d+\.\d+ \(Claude Code\)$/.test(s)
    );
  }
  if (cid === null) {
    return {
      applied: false,
      details:
        'version display StringConstant not uniquely isolated in AOT image',
      programTablesPatches,
      stringConstantReplacements,
    };
  }

  const orig = view.decodeStringConstant(cid) ?? '';
  const suffix = `\n${tweakccVersion} (tweakcc-fixed)`;
  const nextVal = orig.includes('(tweakcc-fixed)') ? orig : `${orig}${suffix}`;
  stringConstantReplacements.set(cid, nextVal);

  return {
    applied: true,
    details: `${tweakccVersion} (tweakcc-fixed) in --version output`,
    programTablesPatches,
    stringConstantReplacements,
  };
};

export const patchAotThinkingVerbs = (
  view: AotImageView,
  verbs: string[]
): DataTablePatchResult => {
  const programTablesPatches: Array<{ offset: number; data: Buffer }> = [];
  const stringConstantReplacements = new Map<number, string>();
  const cleaned = verbs.map(v => v.trim()).filter(v => v.length > 0);
  if (cleaned.length === 0) {
    return {
      applied: false,
      details: 'no non-empty thinking verbs configured',
      programTablesPatches,
      stringConstantReplacements,
    };
  }

  const activeArr = locateStringArrayByLeadingPair(
    view,
    'Accomplishing',
    'Actioning',
    50,
    500
  );
  if (!activeArr) {
    return {
      applied: false,
      details: 'active thinking verbs DataTable array not found in AOT image',
      programTablesPatches,
      stringConstantReplacements,
    };
  }

  const allCidsByText = view.getStringConstantLookup();
  const mutatedTextToCid = new Map<string, number>();

  const defaultVerbSet = new Set(DEFAULT_SETTINGS.thinkingVerbs.verbs);
  const prioritizeCustom = (items: string[], limit: number): string[] =>
    items.length > limit
      ? [
          ...items.filter(v => !defaultVerbSet.has(v)),
          ...items.filter(v => defaultVerbSet.has(v)),
        ]
      : items;

  const activeOrdered = prioritizeCustom(cleaned, activeArr.count);

  const activePatched = patchStringArrayWithReuse(
    view,
    activeArr,
    activeOrdered,
    allCidsByText,
    mutatedTextToCid,
    stringConstantReplacements
  );
  if (!activePatched) {
    return {
      applied: false,
      details: 'no safe non-atom verb slots available in AOT image',
      programTablesPatches,
      stringConstantReplacements,
    };
  }
  programTablesPatches.push(activePatched.patch);

  const pastArr = locateStringArrayByLeadingPair(
    view,
    'Baked',
    'Brewed',
    4,
    64
  );

  let pastNote = '; past-tense array not found';
  if (pastArr) {
    const pastOrdered = prioritizeCustom(cleaned, pastArr.count).map(v =>
      v.replace(/ing$/, 'ed')
    );

    const pastPatched = patchStringArrayWithReuse(
      view,
      pastArr,
      pastOrdered,
      allCidsByText,
      mutatedTextToCid,
      stringConstantReplacements
    );
    if (pastPatched) {
      programTablesPatches.push(pastPatched.patch);
      pastNote =
        cleaned.length > pastPatched.appliedCount
          ? `; ${pastPatched.appliedCount}/${cleaned.length} past-tense verbs (capped by ${pastArr.count}-slot DataTable array)`
          : `; ${pastPatched.appliedCount} past-tense verbs with uniform weights`;
    } else {
      pastNote = '; past-tense completion verbs unchanged (no safe slots)';
    }
  }

  const truncatedNote =
    cleaned.length > activePatched.appliedCount
      ? ` (capped from ${cleaned.length} to ${activePatched.appliedCount})`
      : '';

  return {
    applied: true,
    details: `${activePatched.appliedCount} active verbs with uniform weights${truncatedNote}${pastNote}`,
    programTablesPatches,
    stringConstantReplacements,
  };
};

export const patchAotSpinnerChars = (
  view: AotImageView,
  phases: string[]
): DataTablePatchResult => {
  const programTablesPatches: Array<{ offset: number; data: Buffer }> = [];
  const stringConstantReplacements = new Map<number, string>();
  if (phases.length === 0) {
    return {
      applied: false,
      details: 'no spinner phases configured',
      programTablesPatches,
      stringConstantReplacements,
    };
  }

  const arr = locateStringArrayByLeadingPair(view, '·', '✢', 4, 24);
  if (!arr) {
    return {
      applied: false,
      details: 'spinner glyph DataTable array not found in AOT image',
      programTablesPatches,
      stringConstantReplacements,
    };
  }

  const allCidsByText = view.getStringConstantLookup();
  const mutatedTextToCid = new Map<string, number>();
  const useCount = Math.min(phases.length, arr.count);
  const patched = patchStringArrayWithReuse(
    view,
    arr,
    phases.slice(0, useCount),
    allCidsByText,
    mutatedTextToCid,
    stringConstantReplacements
  );
  if (!patched || patched.appliedCount < useCount) {
    return {
      applied: false,
      details: `insufficient safe spinner glyph slots available for ${useCount} custom phases`,
      programTablesPatches,
      stringConstantReplacements,
    };
  }

  programTablesPatches.push(patched.patch);

  return {
    applied: true,
    details: `${patched.appliedCount} spinner glyph phase(s) updated`,
    programTablesPatches,
    stringConstantReplacements,
  };
};

export const patchAotTableFormat = (
  view: AotImageView,
  tableFormat: TableFormat
): DataTablePatchResult => {
  const programTablesPatches: Array<{ offset: number; data: Buffer }> = [];
  const stringConstantReplacements = new Map<number, string>();
  const normalized =
    (tableFormat as string) === 'markdown' ? 'ascii' : tableFormat;
  if (normalized !== 'ascii' && normalized !== 'clean') {
    return {
      applied: false,
      details: `table format "${tableFormat}" requires inter-row separator code patch (not yet supported on Bun AOT)`,
      programTablesPatches,
      stringConstantReplacements,
    };
  }

  const topArr = locateExact4ElementStringArray(view, ['┌', '─', '┬', '┐']);
  const midArr = locateExact4ElementStringArray(view, ['├', '─', '┼', '┤']);
  const botArr = locateExact4ElementStringArray(view, ['└', '─', '┴', '┘']);
  if (!topArr || !midArr || !botArr) {
    return {
      applied: false,
      details: 'table border DataTable arrays not found in AOT image',
      programTablesPatches,
      stringConstantReplacements,
    };
  }

  const emptyCid = findExactCid(view, '') ?? undefined;
  const pipeCid = findExactCid(view, '|') ?? undefined;
  const dashCid = findExactCid(view, '-') ?? undefined;
  if (
    emptyCid === undefined ||
    (normalized === 'ascii' && (pipeCid === undefined || dashCid === undefined))
  ) {
    return {
      applied: false,
      details: 'required ASCII border glyphs not found in AOT string pool',
      programTablesPatches,
      stringConstantReplacements,
    };
  }

  const write4 = (
    arr: LocatedDataArray,
    cids: [number, number, number, number]
  ) => {
    const buf = Buffer.alloc(32);
    for (let i = 0; i < 4; i++) {
      buf.writeBigUInt64LE(encodeDataWordStringConstant(cids[i]), i * 8);
    }
    programTablesPatches.push({ offset: arr.elementsOffset, data: buf });
  };

  write4(topArr, [emptyCid, emptyCid, emptyCid, emptyCid]);
  write4(botArr, [emptyCid, emptyCid, emptyCid, emptyCid]);
  if (normalized === 'ascii') {
    write4(midArr, [pipeCid!, dashCid!, pipeCid!, pipeCid!]);
  }

  return {
    applied: true,
    partial: true,
    details: `${normalized} table border glyphs patched via DataTable (inter-row separator removal requires JS patch)`,
    programTablesPatches,
    stringConstantReplacements,
  };
};

interface LocatedThemeObject {
  themeId: string;
  headerOffset: number;
  count: number;
  slotCids: Array<number | null>;
}

const PROGRAM_TABLES_MAGIC = 0x44505943;

const resolveThemeShapeSlots = (
  view: AotImageView,
  objSlotCount: number
): Map<string, number> | null => {
  const pt = view.sectionBytes(AOT_IMAGE_SECTION.ProgramTables);
  if (pt.length < 96 || pt.readUInt32LE(0) !== PROGRAM_TABLES_MAGIC) {
    return null;
  }
  const shapeTableStart = pt.readUInt32LE(84);
  const shapeCount = pt.readUInt32LE(88);
  if (
    shapeCount === 0 ||
    shapeCount !== view.header.numbers.lastShape + 1 ||
    shapeTableStart + shapeCount * 4 > pt.length
  ) {
    return null;
  }

  const expectedObjSize = (objSlotCount + 2) * 8;
  const matchedMaps: Array<Map<string, number>> = [];

  for (let id = 1; id < shapeCount; id++) {
    const off = pt.readUInt32LE(shapeTableStart + id * 4);
    if (off === 0 || off + 32 > pt.length) continue;
    const objSize = pt.readUInt32LE(off + 12);
    const propCount = pt.readUInt32LE(off + 16);
    if (objSize !== expectedObjSize || propCount < 45 || propCount > 120) {
      continue;
    }
    if (off + 32 + propCount * 12 > pt.length) continue;

    const map = new Map<string, number>();
    for (let i = 0; i < propCount; i++) {
      const entryOff = off + 32 + i * 12;
      const sid = pt.readUInt32LE(entryOff);
      const byteOff = pt.readUInt32LE(entryOff + 8);
      if (byteOff < 16 || (byteOff - 16) % 8 !== 0) continue;
      const slotIdx = (byteOff - 16) / 8;
      if (slotIdx < 0 || slotIdx >= objSlotCount) continue;
      const key = view.decodeStringHeader(sid);
      if (key) map.set(key, slotIdx);
    }

    if (
      map.has('autoAccept') &&
      map.has('bashBorder') &&
      map.has('claude') &&
      map.has('rainbow_red')
    ) {
      matchedMaps.push(map);
    }
  }

  return matchedMaps.length === 1 ? matchedMaps[0] : null;
};

const locateBuiltInThemeObjects = (
  view: AotImageView
): LocatedThemeObject[] => {
  const pt = view.sectionBytes(AOT_IMAGE_SECTION.ProgramTables);
  const candidates: Array<{
    offset: number;
    alloc: number;
    count: number;
    slotCids: Array<number | null>;
    slotTexts: Array<string | null>;
  }> = [];

  const isColorLike = (s: string | null): boolean =>
    s !== null && (s.startsWith('rgb(') || s.startsWith('ansi:'));

  const nCells = view.numberOfStringCells;
  const ptU32 =
    pt.byteOffset % 4 === 0
      ? new Uint32Array(pt.buffer, pt.byteOffset, pt.byteLength >>> 2)
      : null;

  for (let off = 0; off + 8 * 60 <= pt.length; off += 8) {
    const u32Idx = off >>> 2;
    const count = ptU32 ? ptU32[u32Idx] : pt.readUInt32LE(off);
    if (count < 55 || count > 110) continue;
    const alloc = ptU32 ? ptU32[u32Idx + 1] : pt.readUInt32LE(off + 4);
    if (alloc === 0 || alloc > 0x400000) continue;
    if (off + (count + 1) * 8 > pt.length) continue;

    let colorHits = 0;
    for (let k = 1; k <= 10; k++) {
      let cid: number | null = null;
      if (ptU32) {
        const lo = ptU32[u32Idx + k * 2];
        const hi = ptU32[u32Idx + k * 2 + 1];
        if (
          (lo & 7) === 0 &&
          (lo !== 0 || hi !== 0) &&
          (hi < 8 || (hi === 8 && lo === 0))
        ) {
          cid = hi * 0x20000000 + (lo >>> 3) - 1;
        }
      } else {
        cid = decodeDataWordStringConstantAt(pt, off + k * 8);
      }
      if (cid !== null && cid < nCells) {
        const s = view.decodeStringConstant(cid);
        if (isColorLike(s)) colorHits++;
      }
      if (colorHits + (10 - k) < 6) break;
    }
    if (colorHits < 6) continue;

    const slotCids: Array<number | null> = [];
    const slotTexts: Array<string | null> = [];
    let totalColors = 0;
    for (let k = 1; k <= count; k++) {
      const cid = decodeDataWordStringConstantAt(pt, off + k * 8);
      if (cid !== null && cid < nCells) {
        const s = view.decodeStringConstant(cid);
        slotCids.push(cid);
        slotTexts.push(s);
        if (isColorLike(s)) totalColors++;
      } else {
        slotCids.push(null);
        slotTexts.push(null);
      }
    }
    if (totalColors >= 45) {
      candidates.push({ offset: off, alloc, count, slotCids, slotTexts });
    }
  }

  const byAlloc = new Map<number, typeof candidates>();
  for (const c of candidates) {
    let list = byAlloc.get(c.alloc);
    if (!list) {
      list = [];
      byAlloc.set(c.alloc, list);
    }
    list.push(c);
  }

  let bestGroup: typeof candidates = [];
  for (const group of byAlloc.values()) {
    if (group.length === 6) {
      bestGroup = group;
      break;
    }
    if (group.length > bestGroup.length) bestGroup = group;
  }
  if (bestGroup.length !== 6) return [];

  const classify = (texts: Array<string | null>): string => {
    let ansiCount = 0;
    let rgbCount = 0;
    let firstAnsi: string | null = null;
    for (const t of texts) {
      if (!t) continue;
      if (t.startsWith('ansi:')) {
        ansiCount++;
        if (firstAnsi === null) firstAnsi = t;
      } else if (t.startsWith('rgb(')) {
        rgbCount++;
      }
    }
    if (ansiCount > rgbCount) {
      return firstAnsi === 'ansi:magentaBright' ? 'dark-ansi' : 'light-ansi';
    }
    const joined = texts.filter(Boolean).join('|');
    if (joined.includes('rgb(253,93,177)')) return 'dark';
    if (joined.includes('rgb(51,153,255)')) return 'dark-daltonized';
    if (joined.includes('rgb(255,0,135)')) return 'light';
    if (joined.includes('rgb(0,102,204)')) return 'light-daltonized';
    return 'unknown';
  };

  return bestGroup.map(g => ({
    themeId: classify(g.slotTexts),
    headerOffset: g.offset,
    count: g.count,
    slotCids: g.slotCids,
  }));
};

export const patchAotThemes = (
  view: AotImageView,
  themes: Theme[]
): DataTablePatchResult => {
  const programTablesPatches: Array<{ offset: number; data: Buffer }> = [];
  const stringConstantReplacements = new Map<number, string>();

  const located = locateBuiltInThemeObjects(view);
  if (located.length === 0) {
    return {
      applied: false,
      details: 'built-in theme objects not found in AOT DataTable',
      programTablesPatches,
      stringConstantReplacements,
    };
  }

  const darkObj = located.find(l => l.themeId === 'dark');
  const defaultDark = DEFAULT_SETTINGS.themes.find(t => t.id === 'dark');
  if (!darkObj || !defaultDark) {
    return {
      applied: false,
      details: 'dark theme anchor missing in AOT DataTable',
      programTablesPatches,
      stringConstantReplacements,
    };
  }

  let keyToSlot = resolveThemeShapeSlots(view, darkObj.count);
  if (!keyToSlot) {
    const defaultKeys = Object.keys(defaultDark.colors) as Array<
      keyof Theme['colors']
    >;
    const darkSlotTexts = darkObj.slotCids.map(cid =>
      cid !== null ? view.decodeStringConstant(cid) : null
    );
    let baseOffset = -1;
    for (let start = 0; start + 10 < darkSlotTexts.length; start++) {
      let matches = 0;
      for (let k = 0; k < Math.min(12, defaultKeys.length); k++) {
        if (darkSlotTexts[start + k] === defaultDark.colors[defaultKeys[k]]) {
          matches++;
        }
      }
      if (matches >= 10) {
        baseOffset = start;
        break;
      }
    }
    if (baseOffset < 0) {
      return {
        applied: false,
        details:
          'could not align Theme color keys to AOT DataTable theme fields',
        programTablesPatches,
        stringConstantReplacements,
      };
    }
    keyToSlot = new Map<string, number>();
    for (let k = 0; k < defaultKeys.length; k++) {
      if (baseOffset + k < darkObj.count) {
        keyToSlot.set(defaultKeys[k], baseOffset + k);
      }
    }
  }

  const allCidsByText = view.getStringConstantLookup();
  const totalSlotUsesByCid = new Map<number, number>();
  for (const obj of located) {
    for (const cid of obj.slotCids) {
      if (cid === null) continue;
      totalSlotUsesByCid.set(cid, (totalSlotUsesByCid.get(cid) ?? 0) + 1);
    }
  }

  const themeById = new Map<string, Theme>();
  const customExtraThemes: string[] = [];
  const builtInIds = new Set(located.map(l => l.themeId));
  for (const t of themes) {
    if (builtInIds.has(t.id)) {
      themeById.set(t.id, t);
    } else {
      customExtraThemes.push(t.id);
    }
  }

  const plannedFieldChanges: Array<{
    obj: LocatedThemeObject;
    slotIdx: number;
    oldCid: number;
    newColor: string;
  }> = [];
  const changedSlotUsesByCid = new Map<number, number>();

  for (const obj of located) {
    const userTheme = themeById.get(obj.themeId);
    if (!userTheme) continue;
    for (const [colorKey, newColor] of Object.entries(userTheme.colors)) {
      if (!newColor) continue;
      const slotIdx = keyToSlot.get(colorKey);
      if (slotIdx === undefined || slotIdx >= obj.slotCids.length) continue;
      const oldCid = obj.slotCids[slotIdx];
      if (oldCid === null) continue;
      const oldColor = view.decodeStringConstant(oldCid);
      if (newColor === oldColor) continue;
      plannedFieldChanges.push({ obj, slotIdx, oldCid, newColor });
      changedSlotUsesByCid.set(
        oldCid,
        (changedSlotUsesByCid.get(oldCid) ?? 0) + 1
      );
    }
  }

  const freedCids: number[] = [];
  for (const [cid, changedCount] of changedSlotUsesByCid.entries()) {
    if (changedCount !== (totalSlotUsesByCid.get(cid) ?? 0)) continue;
    if (!view.isStringConstantAtomOrIdentifier(cid)) {
      freedCids.push(cid);
    }
  }
  const freedCidSet = new Set(freedCids);

  const missingColorFreq = new Map<string, number>();
  for (const change of plannedFieldChanges) {
    const existing = findFirstMatchingCid(
      allCidsByText.get(change.newColor),
      c => !freedCidSet.has(c)
    );
    if (existing !== undefined) continue;
    missingColorFreq.set(
      change.newColor,
      (missingColorFreq.get(change.newColor) ?? 0) + 1
    );
  }

  const sortedMissingColors = Array.from(missingColorFreq.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([color]) => color);

  const allocatedColorToCid = new Map<string, number>();
  let nextFreed = 0;
  for (const color of sortedMissingColors) {
    if (nextFreed >= freedCids.length) break;
    const cid = freedCids[nextFreed++];
    stringConstantReplacements.set(cid, color);
    allocatedColorToCid.set(color, cid);
  }

  let appliedColors = 0;
  let skippedShared = 0;

  for (const change of plannedFieldChanges) {
    const existing = findFirstMatchingCid(
      allCidsByText.get(change.newColor),
      c => !stringConstantReplacements.has(c)
    );
    const targetCid = existing ?? allocatedColorToCid.get(change.newColor);
    if (targetCid !== undefined) {
      programTablesPatches.push({
        offset: change.obj.headerOffset + (change.slotIdx + 1) * 8,
        data: encodeDataWordBuf(targetCid),
      });
      appliedColors++;
    } else {
      skippedShared++;
    }
  }

  const notes: string[] = [];
  if (appliedColors > 0) notes.push(`${appliedColors} theme color(s) updated`);
  if (skippedShared > 0) {
    notes.push(
      `${skippedShared} shared color(s) skipped to avoid clobbering other themes`
    );
  }
  if (customExtraThemes.length > 0) {
    notes.push(
      `custom theme IDs not injectable via DataTable: ${customExtraThemes.join(', ')}`
    );
  }

  return {
    applied: appliedColors > 0,
    partial:
      appliedColors > 0 && (skippedShared > 0 || customExtraThemes.length > 0),
    details: notes.join('; ') || 'no theme color changes needed',
    programTablesPatches,
    stringConstantReplacements,
  };
};

export const patchAotCompactionTranscriptAnchor = (
  view: AotImageView,
  currentReplacements: Map<number, string>
): DataTablePatchResult => {
  const programTablesPatches: Array<{ offset: number; data: Buffer }> = [];
  const stringConstantReplacements = new Map<number, string>();

  const stockNeedle =
    'If you need specific details from before compaction (like exact code snippets, error messages, or content you generated), read the full transcript at: ';
  const stockNeedleWithNl = `\n${stockNeedle}`;
  const stockNeedleTrimmed = stockNeedle.trim();
  const minEmitterLen = stockNeedleWithNl.length;
  const emitterCid = findSafeLiteralStringConstant(
    view,
    s =>
      s.length >= minEmitterLen &&
      s.charCodeAt(s.length - 1) === 32 &&
      s.endsWith(stockNeedleWithNl) &&
      s.trim() === stockNeedleTrimmed
  );
  const lookupCid = findSafeLiteralStringConstant(view, stockNeedle);

  if (emitterCid === null || lookupCid === null) {
    return {
      applied: false,
      details:
        'compaction transcript anchor strings not uniquely located in AOT',
      programTablesPatches,
      stringConstantReplacements,
    };
  }

  const overriddenEmitter = currentReplacements.get(emitterCid);
  if (overriddenEmitter === undefined) {
    return {
      applied: true,
      details: 'transcript note is stock — no-op',
      programTablesPatches,
      stringConstantReplacements,
    };
  }

  if (overriddenEmitter.trim().length === 0) {
    return {
      applied: true,
      details: 'transcript note is empty — lookup left as is',
      programTablesPatches,
      stringConstantReplacements,
    };
  }

  const lastNl = overriddenEmitter.lastIndexOf('\n');
  const trailingLine =
    lastNl >= 0 ? overriddenEmitter.slice(lastNl + 1) : overriddenEmitter;
  if (trailingLine.length === 0 || trailingLine === stockNeedle) {
    return {
      applied: true,
      details: 'transcript lookup needle already matches override',
      programTablesPatches,
      stringConstantReplacements,
    };
  }

  stringConstantReplacements.set(lookupCid, trailingLine);
  return {
    applied: true,
    details: 'updated AOT compaction transcript lookup needle',
    programTablesPatches,
    stringConstantReplacements,
  };
};

export const patchAotSuppressNativeInstallerWarning = (
  view: AotImageView
): DataTablePatchResult => {
  const programTablesPatches: Array<{ offset: number; data: Buffer }> = [];
  const stringConstantReplacements = new Map<number, string>();

  const exactTarget =
    'Native installation exists but ~/.local/bin is not in your PATH';
  const prefixes = [
    'Native installation exists but ~/.local/bin is not in your PATH. Run:',
    'Run: echo \'export PATH="$HOME/.local/bin:$PATH"\' >> ',
    'Claude Code has switched from npm to native installer. Run `claude install`',
  ];

  const exactCid = findSafeLiteralStringConstant(view, exactTarget);
  if (exactCid !== null) {
    stringConstantReplacements.set(exactCid, '');
  }

  const lookup = view.getStringConstantLookup();
  const prefixHits: Array<number[]> = prefixes.map(() => []);
  for (const text of lookup.keys()) {
    if (text.length < 52) continue;
    const c0 = text.charCodeAt(0);
    if (c0 !== 78 && c0 !== 82 && c0 !== 67) continue;
    for (let i = 0; i < prefixes.length; i++) {
      if (!text.startsWith(prefixes[i])) continue;
      const entry = lookup.get(text);
      if (entry === undefined) continue;
      if (typeof entry === 'number') {
        if (!view.isStringConstantAtomOrIdentifier(entry)) {
          prefixHits[i].push(entry);
        }
      } else {
        for (const cid of entry) {
          if (!view.isStringConstantAtomOrIdentifier(cid)) {
            prefixHits[i].push(cid);
          }
        }
      }
    }
  }
  for (const hits of prefixHits) {
    if (hits.length === 1) {
      stringConstantReplacements.set(hits[0], '');
    }
  }

  if (stringConstantReplacements.size === 0) {
    return {
      applied: false,
      details: 'native installer warning strings not found in AOT image',
      programTablesPatches,
      stringConstantReplacements,
    };
  }

  return {
    applied: true,
    details: `${stringConstantReplacements.size} native installer warning string(s) silenced`,
    programTablesPatches,
    stringConstantReplacements,
  };
};

export const patchAotSuppressLineNumbersPrompt = (
  view: AotImageView
): DataTablePatchResult => {
  const programTablesPatches: Array<{ offset: number; data: Buffer }> = [];
  const stringConstantReplacements = new Map<number, string>();

  const shortCid = findSafeLiteralStringConstant(
    view,
    '- Results are returned using cat -n format, with line numbers starting at 1'
  );
  if (shortCid !== null) {
    stringConstantReplacements.set(
      shortCid,
      '- Results are returned as raw file content without line-number prefixes'
    );
  }

  const longCid = findSafeLiteralStringConstant(
    view,
    s =>
      s.includes('Results are returned using cat -n format') &&
      s.includes('Each line is the line number')
  );
  if (longCid !== null) {
    stringConstantReplacements.set(
      longCid,
      '- Results are returned as raw file content without line-number prefixes.'
    );
  }

  return {
    applied: stringConstantReplacements.size > 0,
    details:
      stringConstantReplacements.size > 0
        ? `${stringConstantReplacements.size} Read tool prompt string(s) updated`
        : 'Read tool line-number prompt strings not found in AOT image',
    programTablesPatches,
    stringConstantReplacements,
  };
};

const MAX_EFFORT_OPUS_RE = /^claude-opus-(?:4-[6-9]|[5-9])/;

export const patchAotMaxEffortDefault = (
  view: AotImageView
): DataTablePatchResult => {
  const programTablesPatches: Array<{ offset: number; data: Buffer }> = [];
  const stringConstantReplacements = new Map<number, string>();

  const effortCid = findExactCid(view, 'effort');
  const effortAndModeCid = findExactCid(view, 'effort_and_mode');
  const maxCid = findExactCid(view, 'max');
  const opusFamilyCid = findExactCid(view, 'opus');
  if (effortCid === null || maxCid === null) {
    return {
      applied: false,
      details: 'effort/max StringConstants not found in AOT image',
      programTablesPatches,
      stringConstantReplacements,
    };
  }

  const pt = view.sectionBytes(AOT_IMAGE_SECTION.ProgramTables);
  const maxWord = encodeDataWordBuf(maxCid);
  const replaceableLevels = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

  const decodeAt = (off: number): string | null => {
    if (off < 0 || off + 8 > pt.length) return null;
    const cid = decodeDataWordStringConstantAt(pt, off);
    if (cid === null || cid >= view.numberOfStringCells) return null;
    return view.decodeStringConstant(cid);
  };

  const candidatePairs: Array<{
    childHdrOff: number;
    levelOff: number;
    level: string;
    model: string;
    base: number;
  }> = [];
  const baseVotes = new Map<number, number>();
  const opusPositions: number[] = [];

  const checkKindPos = (pos: number) => {
    if (pos < 16 || pos + 56 > pt.length) return;
    const childHdrOff = pos - 16;
    const parentHdrOff = childHdrOff + 40;
    const childCount = pt.readUInt32LE(childHdrOff);
    const parentCount = pt.readUInt32LE(parentHdrOff);
    if (childCount !== 4 || parentCount !== 4) return;
    const ptrLo = pt.readUInt32LE(parentHdrOff + 24);
    const ptrHi = pt.readUInt32LE(parentHdrOff + 28);
    if (ptrHi !== 0 || (ptrLo & 7) !== 4 || ptrLo >= 0x10000000) return;
    const level = decodeAt(pos + 8);
    const model = decodeAt(parentHdrOff + 16);
    if (
      level !== null &&
      replaceableLevels.has(level) &&
      model !== null &&
      model.startsWith('claude-')
    ) {
      const rel = (ptrLo & ~7) >>> 0;
      const base = childHdrOff - rel;
      if (base >= 0) {
        baseVotes.set(base, (baseVotes.get(base) ?? 0) + 1);
        candidatePairs.push({
          childHdrOff,
          levelOff: pos + 8,
          level,
          model,
          base,
        });
      }
    }
  };

  const ptU32 =
    pt.byteOffset % 4 === 0
      ? new Uint32Array(pt.buffer, pt.byteOffset, pt.byteLength >>> 2)
      : null;

  if (ptU32) {
    const encodeLoHi = (cid: number): [number, number] => {
      const w = encodeDataWordStringConstant(cid);
      return [Number(w & 0xffffffffn), Number(w >> 32n)];
    };
    const [efLo, efHi] = encodeLoHi(effortCid);
    const [emLo, emHi] =
      effortAndModeCid !== null ? encodeLoHi(effortAndModeCid) : [-1, -1];
    const [opLo, opHi] =
      opusFamilyCid !== null ? encodeLoHi(opusFamilyCid) : [-1, -1];
    const u32Limit = (pt.length >>> 3) * 2;
    for (let i = 0; i < u32Limit; i += 2) {
      const lo = ptU32[i];
      if (lo === efLo && ptU32[i + 1] === efHi) {
        checkKindPos(i * 4);
      } else if (emHi !== -1 && lo === emLo && ptU32[i + 1] === emHi) {
        checkKindPos(i * 4);
      } else if (opHi !== -1 && lo === opLo && ptU32[i + 1] === opHi) {
        opusPositions.push(i * 4);
      }
    }
  } else {
    const kindWords = [encodeDataWordBuf(effortCid)];
    if (effortAndModeCid !== null) {
      kindWords.push(encodeDataWordBuf(effortAndModeCid));
    }
    for (const kindWord of kindWords) {
      let pos = pt.indexOf(kindWord);
      while (pos !== -1 && pos + 56 <= pt.length) {
        if (pos % 8 === 0) checkKindPos(pos);
        pos = pt.indexOf(kindWord, pos + (pos % 8 === 0 ? 8 : 1));
      }
    }
    if (opusFamilyCid !== null) {
      const opusFamilyWord = encodeDataWordBuf(opusFamilyCid);
      let pos = pt.indexOf(opusFamilyWord);
      while (pos !== -1 && pos + 24 <= pt.length) {
        if (pos % 8 === 0) opusPositions.push(pos);
        pos = pt.indexOf(opusFamilyWord, pos + (pos % 8 === 0 ? 8 : 1));
      }
    }
  }

  let dataTableBase: number | null = null;
  let bestVotes = 0;
  for (const [base, votes] of baseVotes.entries()) {
    if (votes > bestVotes) {
      bestVotes = votes;
      dataTableBase = base;
    }
  }

  const patchedOffsets = new Set<number>();
  let matchedEntries = 0;

  if (dataTableBase !== null) {
    for (const pair of candidatePairs) {
      if (pair.base !== dataTableBase) continue;
      if (!MAX_EFFORT_OPUS_RE.test(pair.model)) continue;
      matchedEntries++;
      if (pair.level !== 'max' && !patchedOffsets.has(pair.levelOff)) {
        patchedOffsets.add(pair.levelOff);
        programTablesPatches.push({ offset: pair.levelOff, data: maxWord });
      }
    }

    for (const pos of opusPositions) {
      if (pos < 48 || pos + 24 > pt.length) continue;
      const capHdrOff = pos - 48;
      const capCount = pt.readUInt32LE(capHdrOff);
      const ctxLo = pt.readUInt32LE(capHdrOff + 16);
      const ctxHi = pt.readUInt32LE(capHdrOff + 20);
      const outLo = pt.readUInt32LE(capHdrOff + 24);
      const outHi = pt.readUInt32LE(capHdrOff + 28);
      const levelOff = capHdrOff + 64;
      if (
        capCount === 8 &&
        ctxHi >>> 16 === 0xfffe &&
        ctxLo >= 100000 &&
        outHi >>> 16 === 0xfffe &&
        outLo >= 8192 &&
        capHdrOff >= dataTableBase
      ) {
        const level = decodeAt(levelOff);
        if (level !== null && replaceableLevels.has(level)) {
          const expectedPtrLo = ((capHdrOff - dataTableBase) | 4) >>> 0;
          let parentModel: string | null = null;
          for (
            let fwd = 72;
            fwd <= 480 && capHdrOff + fwd + 8 <= pt.length;
            fwd += 8
          ) {
            if (
              pt.readUInt32LE(capHdrOff + fwd) === expectedPtrLo &&
              pt.readUInt32LE(capHdrOff + fwd + 4) === 0
            ) {
              for (let back = 8; back <= 96; back += 8) {
                const s = decodeAt(capHdrOff + fwd - back);
                if (s && s.startsWith('claude-')) {
                  parentModel = s;
                  break;
                }
              }
              break;
            }
          }
          if (parentModel !== null && MAX_EFFORT_OPUS_RE.test(parentModel)) {
            matchedEntries++;
            if (level !== 'max' && !patchedOffsets.has(levelOff)) {
              patchedOffsets.add(levelOff);
              programTablesPatches.push({
                offset: levelOff,
                data: maxWord,
              });
            }
          }
        }
      }
    }
  }

  if (matchedEntries === 0) {
    return {
      applied: false,
      details: 'Opus model default_effort entries not found in AOT DataTable',
      programTablesPatches,
      stringConstantReplacements,
    };
  }

  return {
    applied: true,
    details: `${matchedEntries} Opus model default_effort slot(s) set to max via DataTable`,
    programTablesPatches,
    stringConstantReplacements,
  };
};

export const hasStringConstantExact = (
  view: AotImageView,
  exact: string
): boolean => view.getStringConstantLookup().has(exact);

export const hasStringConstantContaining = (
  view: AotImageView,
  needle: string
): boolean => {
  const minLen = needle.length;
  for (const text of view.getStringConstantLookup().keys()) {
    if (text.length >= minLen && text.includes(needle)) return true;
  }
  return false;
};

export const findSafeLiteralStringConstant = (
  view: AotImageView,
  exactOrPredicate: string | ((s: string) => boolean)
): number | null => {
  const lookup = view.getStringConstantLookup();
  const matches: number[] = [];
  const checkEntry = (entry: number | readonly number[]): boolean => {
    if (typeof entry === 'number') {
      if (view.isStringConstantAtomOrIdentifier(entry)) return true;
      matches.push(entry);
      return matches.length <= 1;
    }
    for (let i = 0; i < entry.length; i++) {
      const cid = entry[i];
      if (view.isStringConstantAtomOrIdentifier(cid)) continue;
      matches.push(cid);
      if (matches.length > 1) return false;
    }
    return true;
  };

  if (typeof exactOrPredicate === 'string') {
    const entry = lookup.get(exactOrPredicate);
    if (entry === undefined || !checkEntry(entry)) return null;
    return matches.length === 1 ? matches[0] : null;
  }

  for (const text of lookup.keys()) {
    if (!exactOrPredicate(text)) continue;
    const entry = lookup.get(text);
    if (entry !== undefined && !checkEntry(entry)) return null;
  }
  return matches.length === 1 ? matches[0] : null;
};
