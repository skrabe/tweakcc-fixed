import { CodedTextsDecoder } from './codedTexts';
import {
  computeWtfRapidHash24FromBytes,
  encodeAotStringBytes,
} from './rapidhash';

export const AOT_IMAGE_MAGIC = Buffer.from('BUNAOT01', 'latin1');
export const AOT_SECTION_ALIGNMENT = 16;
export const AOT_MIN_PAGE_SIZE = 16384;

export const AOT_IMAGE_SECTION = {
  Functions: 0,
  FunctionStarts: 1,
  CodeGranules: 2,
  InnerEntries: 3,
  Frames: 4,
  FrameMaps: 5,
  ClosureWords: 6,
  Positions: 7,
  FaultSites: 8,
  SideTables: 9,
  SharedCodeCopies: 10,
  Strings: 11,
  LongStrings: 12,
  Text: 13,
  Identifiers: 14,
  StringConstants: 15,
  NamesOfSites: 16,
  StringHeaders: 17,
  RegExps: 18,
  RegExpHashes: 19,
  RegExpDetails: 20,
  WebAssemblyDirectory: 21,
  ProgramTables: 22,
  StubAddresses: 23,
  StubReturnSites: 24,
  MethodTable: 25,
  SlotHandlers: 26,
  InlinedStrings: 27,
} as const;

export const AOT_IMAGE_FLAG = {
  IsObfuscated: 1 << 0,
  AdmitsUnknownJavaScript: 1 << 1,
  LoadsModulesByName: 1 << 2,
  ShowsWaysBetweenModuleObjects: 1 << 3,
  IsBuiltWithLibrary: 1 << 4,
  LoadsCodeOutsideImage: 1 << 5,
} as const;

export const AOT_STRING_FLAG = {
  HASH_MASK: 0xffffff,
  IS_16BIT: 1 << 24,
  IS_ATOM: 1 << 25,
  HAS_IDENTIFIER_NUMBER: 1 << 26,
  HAS_NO_HEADER: 1 << 27,
  HAS_TEXT: 1 << 28,
  HAS_LISTED_HASH: 1 << 29,
  IS_SHORTER_THAN_TWO: 1 << 30,
  IS_CODED: 1 << 31,
} as const;

export const AOT_IMAGE_FORM = {
  Absolute: 0,
  PositionIndependent: 1,
} as const;

export const AOT_ARCHITECTURE = {
  ARM64: 0,
  X86_64: 1,
} as const;

const STRING_IMPL_FLAG_8BIT = 1 << 2;
const STRING_IMPL_FLAG_ATOM = 1 << 4;

export interface AotSectionRange {
  offset: number;
  size: number;
}

export interface AotImageNumbers {
  lastShape: number;
  endOfClosureNumbers: number;
  endOfIdentifiers: number;
  endOfStringHeaders: number;
  numberOfStringWords: number;
  numberOfCodedTexts: number;
  numberOfPlacedConstants: number;
}

export interface AotImageHeader {
  stamp: bigint;
  identity: Buffer;
  size: bigint;
  codeOffset: bigint;
  codeSize: bigint;
  address: bigint;
  executableSize: bigint;
  formatVersion: number;
  sizeOfCodeOfStart: number;
  numSections: number;
  headerSize: number;
  flagsOffset: number;
  numbersOffset: number;
  countsOffset: number;
  targetFeatures: bigint;
  validates: number;
  omitsFunctionSource: number;
  architecture: number;
  referenceWidth: number;
  admittedCode: number;
  imageForm: number;
  verifiesFastPathAnswers: number;
  sections: AotSectionRange[];
  functionCount: number;
  maxRegExpOutputSize: number;
  flags: number;
  numbers: AotImageNumbers;
}

export interface StringConstantMeta {
  cid: number;
  word: number;
  isPlaced: boolean;
  isAtom: boolean;
  hasIdentifierNumber: boolean;
  hasHeader: boolean;
  isCoded: boolean;
  is16Bit: boolean;
  headerId: number | null;
}

export interface AotImageMutations {
  stringConstantReplacements?: Map<number, string>;
  programTablesPatches?: Array<{ offset: number; data: Buffer }>;
  codePatches?: Array<{ offset: number; data: Buffer }>;
  setFlags?: number;
  targetAddress?: bigint;
}

export const alignUp = (value: number, alignment: number): number =>
  Math.ceil(value / alignment) * alignment;

const isWordPlacedConstant = (word: number): boolean =>
  (word & (AOT_STRING_FLAG.IS_CODED | AOT_STRING_FLAG.HAS_LISTED_HASH)) >>>
    0 ===
  (AOT_STRING_FLAG.IS_CODED | AOT_STRING_FLAG.HAS_LISTED_HASH) >>> 0;

const isWordCoded = (word: number): boolean =>
  (word & (AOT_STRING_FLAG.IS_CODED | AOT_STRING_FLAG.HAS_LISTED_HASH)) >>>
    0 ===
  AOT_STRING_FLAG.IS_CODED >>> 0;

const sectionCountForFormatVersion = (formatVersion: number): number => {
  if (formatVersion === 5) return 27;
  if (formatVersion === 6) return 28;
  throw new Error(
    `Unsupported Bun AOT image formatVersion=${formatVersion} (supported: 5, 6)`
  );
};

export const parseAotImageHeader = (buf: Buffer): AotImageHeader => {
  if (buf.length < 576 || !buf.subarray(0, 8).equals(AOT_IMAGE_MAGIC)) {
    throw new Error('Invalid BUNAOT01 image header');
  }
  const formatVersion = buf.readUInt32LE(72);
  const numSections = sectionCountForFormatVersion(formatVersion);
  const afterSections = 112 + numSections * 8;
  const countsOffset = afterSections;
  const flagsOffset = afterSections + 48;
  const numbersOffset = afterSections + 220;
  const headerSize = afterSections + 248;
  if (buf.length < headerSize) {
    throw new Error('Truncated BUNAOT01 image header');
  }

  const sections: AotSectionRange[] = [];
  for (let i = 0; i < numSections; i++) {
    sections.push({
      offset: buf.readUInt32LE(112 + i * 8),
      size: buf.readUInt32LE(112 + i * 8 + 4),
    });
  }

  return {
    stamp: buf.readBigUInt64LE(8),
    identity: Buffer.from(buf.subarray(16, 32)),
    size: buf.readBigUInt64LE(32),
    codeOffset: buf.readBigUInt64LE(40),
    codeSize: buf.readBigUInt64LE(48),
    address: buf.readBigUInt64LE(56),
    executableSize: buf.readBigUInt64LE(64),
    formatVersion,
    sizeOfCodeOfStart: buf.readUInt32LE(76),
    numSections,
    headerSize,
    flagsOffset,
    numbersOffset,
    countsOffset,
    targetFeatures: buf.readBigUInt64LE(80),
    validates: buf[88],
    omitsFunctionSource: buf[89],
    architecture: buf[90],
    referenceWidth: buf[91],
    admittedCode: buf[92],
    imageForm: buf[93],
    verifiesFastPathAnswers: buf[94],
    sections,
    functionCount: buf.readUInt32LE(countsOffset),
    maxRegExpOutputSize: buf.readUInt32LE(countsOffset + 4),
    flags: buf.readUInt32LE(flagsOffset),
    numbers: {
      lastShape: buf.readUInt32LE(numbersOffset),
      endOfClosureNumbers: buf.readUInt32LE(numbersOffset + 4),
      endOfIdentifiers: buf.readUInt32LE(numbersOffset + 8),
      endOfStringHeaders: buf.readUInt32LE(numbersOffset + 12),
      numberOfStringWords: buf.readUInt32LE(numbersOffset + 16),
      numberOfCodedTexts: buf.readUInt32LE(numbersOffset + 20),
      numberOfPlacedConstants: buf.readUInt32LE(numbersOffset + 24),
    },
  };
};

export class AotImageView {
  public readonly header: AotImageHeader;
  public readonly numberOfStringCells: number;
  private readonly textBuf: Buffer;
  private readonly longStringsBuf: Buffer;
  private readonly stringConstantsBuf: Buffer;
  private readonly stringHeadersBuf: Buffer;
  private readonly functionStartsBuf: Buffer;
  private readonly textVaddr: bigint;
  private readonly codedTexts: CodedTextsDecoder | null;
  private readonly codeOffsetUnit: number;
  private stringConstantsByTextCache: Map<string, number[]> | null = null;

  constructor(public readonly raw: Buffer) {
    this.header = parseAotImageHeader(raw);
    const totalScWords =
      this.header.sections[AOT_IMAGE_SECTION.StringConstants].size / 4;
    this.numberOfStringCells =
      totalScWords - this.header.numbers.numberOfPlacedConstants;
    this.textBuf = this.sectionBytes(AOT_IMAGE_SECTION.Text);
    this.longStringsBuf = this.sectionBytes(AOT_IMAGE_SECTION.LongStrings);
    this.stringConstantsBuf = this.sectionBytes(
      AOT_IMAGE_SECTION.StringConstants
    );
    this.stringHeadersBuf = this.sectionBytes(AOT_IMAGE_SECTION.StringHeaders);
    this.functionStartsBuf = this.sectionBytes(
      AOT_IMAGE_SECTION.FunctionStarts
    );
    this.textVaddr =
      this.header.address +
      BigInt(this.header.sections[AOT_IMAGE_SECTION.Text].offset);
    this.codeOffsetUnit =
      this.header.architecture === AOT_ARCHITECTURE.ARM64 ? 4 : 1;

    const stringsSec = this.sectionBytes(AOT_IMAGE_SECTION.Strings);
    const codedStart = this.header.numbers.numberOfStringWords * 4;
    if (
      this.header.numbers.numberOfCodedTexts > 0 &&
      codedStart < stringsSec.length
    ) {
      this.codedTexts = new CodedTextsDecoder(
        stringsSec.subarray(codedStart),
        this.header.numbers.numberOfCodedTexts
      );
    } else {
      this.codedTexts = null;
    }
  }

  sectionBytes(sectionIndex: number): Buffer {
    const range = this.header.sections[sectionIndex];
    return this.raw.subarray(range.offset, range.offset + range.size);
  }

  codeBytes(): Buffer {
    const start = Number(this.header.codeOffset);
    const len = Number(this.header.executableSize);
    return this.raw.subarray(start, start + len);
  }

  private decodeListedRange(index: number): { offset: number; length: number } {
    const word = this.longStringsBuf.readUInt32LE(index * 4);
    const length = word & 0xff;
    if (length !== 0) {
      return { offset: word >>> 8, length };
    }
    return {
      offset: this.longStringsBuf.readUInt32LE((index + 1) * 4),
      length: this.longStringsBuf.readUInt32LE((index + 2) * 4),
    };
  }

  private decodeTextSlice(
    offset: number,
    length: number,
    is16Bit: boolean
  ): string {
    if (length === 0) return '';
    if (is16Bit) {
      return this.textBuf
        .subarray(offset, offset + length * 2)
        .toString('utf16le');
    }
    return this.textBuf.subarray(offset, offset + length).toString('latin1');
  }

  decodeStringHeader(sid: number): string | null {
    if (sid <= 0 || sid >= this.header.numbers.endOfStringHeaders) {
      return null;
    }
    if (this.header.imageForm === AOT_IMAGE_FORM.PositionIndependent) {
      const rangeOrIndex = this.stringHeadersBuf.readUInt32LE(sid * 8);
      const hashAndFlags = this.stringHeadersBuf.readUInt32LE(sid * 8 + 4);
      if (hashAndFlags === 0) return null;
      const is16Bit = (hashAndFlags & AOT_STRING_FLAG.IS_16BIT) !== 0;
      const lowLen = rangeOrIndex & 0xff;
      const { offset, length } =
        lowLen === 0
          ? this.decodeListedRange(rangeOrIndex >>> 8)
          : { offset: rangeOrIndex >>> 8, length: lowLen };
      return this.decodeTextSlice(offset, length, is16Bit);
    }

    const base = sid * 24;
    const length = this.stringHeadersBuf.readUInt32LE(base + 4);
    if (length === 0) return '';
    const chars = this.stringHeadersBuf.readBigUInt64LE(base + 8);
    const hashAndFlags = this.stringHeadersBuf.readUInt32LE(base + 16);
    const rel = Number(chars - this.textVaddr);
    if (rel < 0 || rel >= this.textBuf.length) return null;
    const is8Bit = (hashAndFlags & STRING_IMPL_FLAG_8BIT) !== 0;
    return this.decodeTextSlice(rel, length, !is8Bit);
  }

  getStringConstantMeta(cid: number): StringConstantMeta {
    if (cid < 0 || cid >= this.numberOfStringCells) {
      throw new RangeError(`StringConstant id out of bounds: ${cid}`);
    }
    const word = this.stringConstantsBuf.readUInt32LE(cid * 4);
    if (cid < this.header.numbers.numberOfPlacedConstants) {
      return {
        cid,
        word,
        isPlaced: true,
        isAtom: false,
        hasIdentifierNumber: false,
        hasHeader: false,
        isCoded: false,
        is16Bit: false,
        headerId: null,
      };
    }
    const isCoded = isWordCoded(word);
    const hasHeader =
      word !== 0 && !isCoded && (word & AOT_STRING_FLAG.HAS_NO_HEADER) === 0;
    const headerId = hasHeader ? word & AOT_STRING_FLAG.HASH_MASK : null;
    let isAtom = (word & AOT_STRING_FLAG.IS_ATOM) !== 0;
    let hasIdentifierNumber =
      (word & AOT_STRING_FLAG.HAS_IDENTIFIER_NUMBER) !== 0;
    let is16Bit = (word & AOT_STRING_FLAG.IS_16BIT) !== 0;
    if (
      headerId !== null &&
      headerId > 0 &&
      headerId < this.header.numbers.endOfStringHeaders
    ) {
      if (headerId < this.header.numbers.endOfIdentifiers) {
        hasIdentifierNumber = true;
        isAtom = true;
      }
      if (this.header.imageForm === AOT_IMAGE_FORM.PositionIndependent) {
        const hf = this.stringHeadersBuf.readUInt32LE(headerId * 8 + 4);
        if ((hf & AOT_STRING_FLAG.IS_ATOM) !== 0) isAtom = true;
        if ((hf & AOT_STRING_FLAG.IS_16BIT) !== 0) is16Bit = true;
      } else {
        const hf = this.stringHeadersBuf.readUInt32LE(headerId * 24 + 16);
        if ((hf & STRING_IMPL_FLAG_ATOM) !== 0) isAtom = true;
        is16Bit = (hf & STRING_IMPL_FLAG_8BIT) === 0;
      }
    }
    return {
      cid,
      word,
      isPlaced: false,
      isAtom,
      hasIdentifierNumber,
      hasHeader,
      isCoded,
      is16Bit,
      headerId,
    };
  }

  decodeStringConstant(cid: number): string | null {
    if (cid < 0 || cid >= this.numberOfStringCells) return null;
    const word = this.stringConstantsBuf.readUInt32LE(cid * 4);
    if (cid < this.header.numbers.numberOfPlacedConstants) {
      const offset = word >>> 7;
      const length = word & 0x7f;
      return this.decodeTextSlice(offset, length, false);
    }
    if (word === 0) return '';
    if (isWordCoded(word)) {
      if (!this.codedTexts) return null;
      return this.codedTexts.at(word & AOT_STRING_FLAG.HASH_MASK);
    }
    if ((word & AOT_STRING_FLAG.HAS_NO_HEADER) === 0) {
      const sid = word & AOT_STRING_FLAG.HASH_MASK;
      const decoded = this.decodeStringHeader(sid);
      if (
        decoded === null &&
        (word & AOT_STRING_FLAG.IS_SHORTER_THAN_TWO) !== 0 &&
        this.header.imageForm === AOT_IMAGE_FORM.PositionIndependent &&
        sid > 0 &&
        sid < this.header.numbers.endOfStringHeaders &&
        this.stringHeadersBuf.readUInt32LE(sid * 8) === 0 &&
        this.stringHeadersBuf.readUInt32LE(sid * 8 + 4) === 0
      ) {
        return '';
      }
      return decoded;
    }
    const is16Bit = (word & AOT_STRING_FLAG.IS_16BIT) !== 0;
    const { offset, length } = this.decodeListedRange(
      word & AOT_STRING_FLAG.HASH_MASK
    );
    return this.decodeTextSlice(offset, length, is16Bit);
  }

  getStringConstantsByText(): ReadonlyMap<string, readonly number[]> {
    if (this.stringConstantsByTextCache !== null) {
      return this.stringConstantsByTextCache;
    }
    const map = new Map<string, number[]>();
    for (let cid = 0; cid < this.numberOfStringCells; cid++) {
      const s = this.decodeStringConstant(cid);
      if (s === null) continue;
      let list = map.get(s);
      if (!list) {
        list = [];
        map.set(s, list);
      }
      list.push(cid);
    }
    this.stringConstantsByTextCache = map;
    return map;
  }

  getFunctionStart(fn: number): number {
    const nFuncs = this.header.functionCount;
    if (fn < 0 || fn > nFuncs) {
      throw new RangeError(`Function index out of bounds: ${fn}`);
    }
    const stepWords = Math.floor((nFuncs + 2) / 2);
    const groupsBase = stepWords * 4;
    const groupWord = this.functionStartsBuf.readUInt32LE(
      groupsBase + (fn >>> 5) * 4
    );
    if ((groupWord & 0x80000000) !== 0) {
      const listIdx = (groupWord & 0x7fffffff) + (fn & 31);
      return (
        this.functionStartsBuf.readUInt32LE(groupsBase + listIdx * 4) *
        this.codeOffsetUnit
      );
    }
    const step = this.functionStartsBuf.readUInt16LE(fn * 2);
    return (groupWord + step) * this.codeOffsetUnit;
  }

  getFunctionRange(fn: number): { start: number; end: number } {
    const start = this.getFunctionStart(fn);
    const end =
      fn + 1 < this.header.functionCount
        ? this.getFunctionStart(fn + 1)
        : this.header.sections[AOT_IMAGE_SECTION.CodeGranules].size > 0
          ? this.raw.readUInt32LE(this.header.countsOffset + 8)
          : Number(this.header.executableSize);
    return { start, end };
  }

  findFunctionContaining(codeByteOffset: number): number {
    let lo = 0;
    let hi = this.header.functionCount - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      if (this.getFunctionStart(mid) <= codeByteOffset) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    return lo;
  }
}

export const rebuildAotImage = (
  view: AotImageView,
  mutations: AotImageMutations,
  pageAlign: number
): Buffer => {
  if (pageAlign < AOT_MIN_PAGE_SIZE || pageAlign % AOT_MIN_PAGE_SIZE !== 0) {
    throw new Error(`Invalid AOT page alignment: ${pageAlign}`);
  }
  const h = view.header;
  const scReplacements = mutations.stringConstantReplacements ?? new Map();

  const shouldFlattenPlaced =
    h.numbers.numberOfPlacedConstants > 0 &&
    Array.from(scReplacements.keys()).some(
      cid => cid < h.numbers.numberOfPlacedConstants
    );

  const origLongStrings = view.sectionBytes(AOT_IMAGE_SECTION.LongStrings);
  const longWords: number[] = [];
  for (let i = 0; i < origLongStrings.length; i += 4) {
    longWords.push(origLongStrings.readUInt32LE(i));
  }

  const origText = view.sectionBytes(AOT_IMAGE_SECTION.Text);
  const appendedTextChunks: Buffer[] = [];
  let textLength = origText.length;

  const appendText = (bytes: Buffer, is16Bit: boolean): number => {
    if (is16Bit && textLength % 2 !== 0) {
      appendedTextChunks.push(Buffer.alloc(1));
      textLength += 1;
    }
    const offset = textLength;
    if (bytes.length > 0) {
      appendedTextChunks.push(bytes);
      textLength += bytes.length;
    }
    return offset;
  };

  const appendListed = (
    offset: number,
    length: number,
    hash24?: number
  ): number => {
    const idx = longWords.length;
    if (idx > AOT_STRING_FLAG.HASH_MASK) {
      throw new Error(
        `AOT LongStrings overflow: index ${idx} exceeds 24-bit limit`
      );
    }
    if (length > 0 && length <= 0xff && offset >>> 24 === 0) {
      longWords.push(((offset << 8) | length) >>> 0);
    } else {
      longWords.push(0, offset >>> 0, length >>> 0);
    }
    if (hash24 !== undefined) {
      longWords.push(hash24 >>> 0);
    }
    return idx;
  };

  const origStringsSec = view.sectionBytes(AOT_IMAGE_SECTION.Strings);
  const newStringsSec = Buffer.from(origStringsSec);

  const origScSec = view.sectionBytes(AOT_IMAGE_SECTION.StringConstants);
  let newPlacedCount = h.numbers.numberOfPlacedConstants;
  let newScSec: Buffer;

  if (shouldFlattenPlaced) {
    const oldPlaced = h.numbers.numberOfPlacedConstants;
    const nCells = view.numberOfStringCells;
    newScSec = Buffer.allocUnsafe(nCells * 4);
    origScSec.copy(newScSec, 0, 0, nCells * 4);
    const placedWords = new Uint32Array(oldPlaced);

    for (let cid = 0; cid < oldPlaced; cid++) {
      const packed = origScSec.readUInt32LE(cid * 4);
      const off = packed >>> 7;
      const len = packed & 0x7f;
      const origHash = origScSec.readUInt32LE((nCells + cid) * 4);
      const lsIdx = appendListed(off, len, origHash);
      const word =
        (AOT_STRING_FLAG.HAS_TEXT |
          AOT_STRING_FLAG.HAS_NO_HEADER |
          AOT_STRING_FLAG.HAS_LISTED_HASH |
          lsIdx) >>>
        0;
      newScSec.writeUInt32LE(word, cid * 4);
      placedWords[cid] = word;
    }

    const nStringWords = h.numbers.numberOfStringWords;
    for (let i = 0; i < nStringWords; i++) {
      const w = newStringsSec.readUInt32LE(i * 4);
      if (isWordPlacedConstant(w)) {
        const placedIdx = w & AOT_STRING_FLAG.HASH_MASK;
        if (placedIdx >= oldPlaced) {
          throw new Error(
            `Strings[${i}] references out-of-range placed constant ${placedIdx}`
          );
        }
        newStringsSec.writeUInt32LE(placedWords[placedIdx], i * 4);
      }
    }
    newPlacedCount = 0;
  } else {
    newScSec = Buffer.from(origScSec);
  }

  for (const [cid, replacement] of scReplacements.entries()) {
    if (cid < 0 || cid >= view.numberOfStringCells) {
      throw new RangeError(`Replacement StringConstant out of bounds: ${cid}`);
    }
    if (cid < newPlacedCount) {
      throw new Error(
        `Internal error: placed constant ${cid} not flattened before replacement`
      );
    }
    const { bytes, is16Bit, length } = encodeAotStringBytes(replacement);
    if (length === 0) {
      const lsIdx = appendListed(0, 0);
      const word =
        (AOT_STRING_FLAG.HAS_TEXT | AOT_STRING_FLAG.HAS_NO_HEADER | lsIdx) >>>
        0;
      newScSec.writeUInt32LE(word, cid * 4);
    } else {
      const textOff = appendText(bytes, is16Bit);
      const hash24 = computeWtfRapidHash24FromBytes(bytes);
      const lsIdx = appendListed(textOff, length, hash24);
      const word =
        (AOT_STRING_FLAG.HAS_TEXT |
          AOT_STRING_FLAG.HAS_NO_HEADER |
          AOT_STRING_FLAG.HAS_LISTED_HASH |
          (is16Bit ? AOT_STRING_FLAG.IS_16BIT : 0) |
          lsIdx) >>>
        0;
      newScSec.writeUInt32LE(word, cid * 4);
    }
  }

  const origShSec = view.sectionBytes(AOT_IMAGE_SECTION.StringHeaders);
  const newShSec =
    h.imageForm === AOT_IMAGE_FORM.Absolute
      ? Buffer.from(origShSec)
      : origShSec;

  const newLongStringsSec = Buffer.allocUnsafe(longWords.length * 4);
  for (let i = 0; i < longWords.length; i++) {
    newLongStringsSec.writeUInt32LE(longWords[i], i * 4);
  }
  const newTextSec =
    appendedTextChunks.length === 0
      ? Buffer.from(origText)
      : Buffer.concat([origText, ...appendedTextChunks], textLength);

  const newPtSec = Buffer.from(
    view.sectionBytes(AOT_IMAGE_SECTION.ProgramTables)
  );
  for (const patch of mutations.programTablesPatches ?? []) {
    if (
      patch.offset < 0 ||
      patch.offset + patch.data.length > newPtSec.length
    ) {
      throw new RangeError(
        `ProgramTables patch out of bounds at ${patch.offset} (${patch.data.length} bytes)`
      );
    }
    patch.data.copy(newPtSec, patch.offset);
  }

  const sectionBuffers: Buffer[] = [];
  for (let i = 0; i < h.numSections; i++) {
    if (i === AOT_IMAGE_SECTION.Strings) sectionBuffers.push(newStringsSec);
    else if (i === AOT_IMAGE_SECTION.LongStrings)
      sectionBuffers.push(newLongStringsSec);
    else if (i === AOT_IMAGE_SECTION.Text) sectionBuffers.push(newTextSec);
    else if (i === AOT_IMAGE_SECTION.StringConstants)
      sectionBuffers.push(newScSec);
    else if (i === AOT_IMAGE_SECTION.StringHeaders)
      sectionBuffers.push(newShSec);
    else if (i === AOT_IMAGE_SECTION.ProgramTables)
      sectionBuffers.push(newPtSec);
    else sectionBuffers.push(view.sectionBytes(i));
  }

  const newRanges: AotSectionRange[] = [];
  let cursor = alignUp(h.headerSize, AOT_SECTION_ALIGNMENT);
  for (let i = 0; i < h.numSections; i++) {
    const alignment =
      i === AOT_IMAGE_SECTION.MethodTable && sectionBuffers[i].length > 0
        ? pageAlign
        : AOT_SECTION_ALIGNMENT;
    cursor = alignUp(cursor, alignment);
    newRanges.push({ offset: cursor, size: sectionBuffers[i].length });
    cursor += sectionBuffers[i].length;
  }

  const newCodeOffset = alignUp(cursor, pageAlign);
  const targetAddress = mutations.targetAddress ?? h.address;

  if (h.imageForm === AOT_IMAGE_FORM.Absolute) {
    const oldTextVaddr =
      h.address + BigInt(h.sections[AOT_IMAGE_SECTION.Text].offset);
    const newTextVaddr =
      targetAddress + BigInt(newRanges[AOT_IMAGE_SECTION.Text].offset);
    const shCount = h.numbers.endOfStringHeaders;
    for (let sid = 0; sid < shCount; sid++) {
      const base = sid * 24;
      const len = newShSec.readUInt32LE(base + 4);
      const chars = newShSec.readBigUInt64LE(base + 8);
      if (len > 0 && chars !== 0n) {
        const rel = chars - oldTextVaddr;
        newShSec.writeBigUInt64LE(newTextVaddr + rel, base + 8);
      }
    }
  }

  const oldCodeOffset = Number(h.codeOffset);
  const codeTail = view.raw.subarray(oldCodeOffset);
  const newTotalSize = alignUp(newCodeOffset + codeTail.length, pageAlign);
  const out = Buffer.allocUnsafe(newTotalSize);

  view.raw.copy(out, 0, 0, h.headerSize);
  let zeroFrom = h.headerSize;
  for (let i = 0; i < h.numSections; i++) {
    const { offset, size } = newRanges[i];
    if (offset > zeroFrom) out.fill(0, zeroFrom, offset);
    sectionBuffers[i].copy(out, offset);
    zeroFrom = offset + size;
  }
  if (newCodeOffset > zeroFrom) out.fill(0, zeroFrom, newCodeOffset);
  codeTail.copy(out, newCodeOffset);
  const codeEnd = newCodeOffset + codeTail.length;
  if (newTotalSize > codeEnd) out.fill(0, codeEnd, newTotalSize);

  for (const patch of mutations.codePatches ?? []) {
    if (
      patch.offset < 0 ||
      patch.offset + patch.data.length > Number(h.executableSize)
    ) {
      throw new RangeError(
        `Code patch out of bounds at ${patch.offset} (${patch.data.length} bytes)`
      );
    }
    patch.data.copy(out, newCodeOffset + patch.offset);
  }

  const newFlags = mutations.setFlags
    ? (h.flags | mutations.setFlags) >>> 0
    : h.flags;

  out.writeBigUInt64LE(BigInt(newTotalSize), 32);
  out.writeBigUInt64LE(BigInt(newCodeOffset), 40);
  out.writeBigUInt64LE(targetAddress, 56);
  for (let i = 0; i < h.numSections; i++) {
    out.writeUInt32LE(newRanges[i].offset, 112 + i * 8);
    out.writeUInt32LE(newRanges[i].size, 112 + i * 8 + 4);
  }
  out.writeUInt32LE(newFlags, h.flagsOffset);
  out.writeUInt32LE(newPlacedCount, h.numbersOffset + 24);

  return out;
};
