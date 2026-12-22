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
  private readonly scU32: Uint32Array | null;
  private readonly lsU32: Uint32Array | null;
  private readonly shU32: Uint32Array | null;
  private readonly textVaddr: bigint;
  private readonly codedTexts: CodedTextsDecoder | null;
  private readonly codeOffsetUnit: number;
  private stringConstantLookupCache: Map<string, number | number[]> | null =
    null;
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
    this.scU32 =
      this.stringConstantsBuf.byteOffset % 4 === 0
        ? new Uint32Array(
            this.stringConstantsBuf.buffer,
            this.stringConstantsBuf.byteOffset,
            this.stringConstantsBuf.byteLength >>> 2
          )
        : null;
    this.lsU32 =
      this.longStringsBuf.byteOffset % 4 === 0
        ? new Uint32Array(
            this.longStringsBuf.buffer,
            this.longStringsBuf.byteOffset,
            this.longStringsBuf.byteLength >>> 2
          )
        : null;
    this.shU32 =
      this.stringHeadersBuf.byteOffset % 4 === 0
        ? new Uint32Array(
            this.stringHeadersBuf.buffer,
            this.stringHeadersBuf.byteOffset,
            this.stringHeadersBuf.byteLength >>> 2
          )
        : null;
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

  private decodeTextSlice(
    offset: number,
    length: number,
    is16Bit: boolean
  ): string {
    if (length === 0) return '';
    if (is16Bit) {
      return this.textBuf.toString('utf16le', offset, offset + length * 2);
    }
    return this.textBuf.toString('latin1', offset, offset + length);
  }

  private decodeListedText(index: number, is16Bit: boolean): string {
    const lsU32 = this.lsU32;
    const word = lsU32
      ? lsU32[index]
      : this.longStringsBuf.readUInt32LE(index * 4);
    const length = word & 0xff;
    if (length !== 0) {
      return this.decodeTextSlice(word >>> 8, length, is16Bit);
    }
    const offset = lsU32
      ? lsU32[index + 1]
      : this.longStringsBuf.readUInt32LE((index + 1) * 4);
    const longLen = lsU32
      ? lsU32[index + 2]
      : this.longStringsBuf.readUInt32LE((index + 2) * 4);
    return this.decodeTextSlice(offset, longLen, is16Bit);
  }

  getStringHeaderLength(sid: number): number {
    if (sid <= 0 || sid >= this.header.numbers.endOfStringHeaders) {
      return -1;
    }
    if (this.header.imageForm === AOT_IMAGE_FORM.PositionIndependent) {
      const shU32 = this.shU32;
      const rangeOrIndex = shU32
        ? shU32[sid * 2]
        : this.stringHeadersBuf.readUInt32LE(sid * 8);
      const hashAndFlags = shU32
        ? shU32[sid * 2 + 1]
        : this.stringHeadersBuf.readUInt32LE(sid * 8 + 4);
      if (hashAndFlags === 0) return -1;
      const lowLen = rangeOrIndex & 0xff;
      if (lowLen !== 0) return lowLen;
      const idx = rangeOrIndex >>> 8;
      const lsU32 = this.lsU32;
      const lw = lsU32 ? lsU32[idx] : this.longStringsBuf.readUInt32LE(idx * 4);
      const ll = lw & 0xff;
      return ll !== 0
        ? ll
        : lsU32
          ? lsU32[idx + 2]
          : this.longStringsBuf.readUInt32LE((idx + 2) * 4);
    }
    return this.stringHeadersBuf.readUInt32LE(sid * 24 + 4);
  }

  decodeStringHeader(sid: number): string | null {
    if (sid <= 0 || sid >= this.header.numbers.endOfStringHeaders) {
      return null;
    }
    if (this.header.imageForm === AOT_IMAGE_FORM.PositionIndependent) {
      const shU32 = this.shU32;
      const rangeOrIndex = shU32
        ? shU32[sid * 2]
        : this.stringHeadersBuf.readUInt32LE(sid * 8);
      const hashAndFlags = shU32
        ? shU32[sid * 2 + 1]
        : this.stringHeadersBuf.readUInt32LE(sid * 8 + 4);
      if (hashAndFlags === 0) return null;
      const is16Bit = (hashAndFlags & AOT_STRING_FLAG.IS_16BIT) !== 0;
      const lowLen = rangeOrIndex & 0xff;
      if (lowLen === 0) {
        return this.decodeListedText(rangeOrIndex >>> 8, is16Bit);
      }
      return this.decodeTextSlice(rangeOrIndex >>> 8, lowLen, is16Bit);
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

  isStringConstantAtomOrIdentifier(cid: number): boolean {
    if (cid < 0 || cid >= this.numberOfStringCells) {
      throw new RangeError(`StringConstant id out of bounds: ${cid}`);
    }
    if (cid < this.header.numbers.numberOfPlacedConstants) {
      return false;
    }
    const word = this.scU32
      ? this.scU32[cid]
      : this.stringConstantsBuf.readUInt32LE(cid * 4);
    if (
      (word &
        (AOT_STRING_FLAG.IS_ATOM | AOT_STRING_FLAG.HAS_IDENTIFIER_NUMBER)) !==
      0
    ) {
      return true;
    }
    if (
      word !== 0 &&
      !isWordCoded(word) &&
      (word & AOT_STRING_FLAG.HAS_NO_HEADER) === 0
    ) {
      const headerId = word & AOT_STRING_FLAG.HASH_MASK;
      if (headerId > 0 && headerId < this.header.numbers.endOfStringHeaders) {
        if (headerId < this.header.numbers.endOfIdentifiers) {
          return true;
        }
        if (this.header.imageForm === AOT_IMAGE_FORM.PositionIndependent) {
          const hf = this.shU32
            ? this.shU32[headerId * 2 + 1]
            : this.stringHeadersBuf.readUInt32LE(headerId * 8 + 4);
          return (hf & AOT_STRING_FLAG.IS_ATOM) !== 0;
        }
        const hf = this.stringHeadersBuf.readUInt32LE(headerId * 24 + 16);
        return (hf & STRING_IMPL_FLAG_ATOM) !== 0;
      }
    }
    return false;
  }

  getStringConstantMeta(cid: number): StringConstantMeta {
    if (cid < 0 || cid >= this.numberOfStringCells) {
      throw new RangeError(`StringConstant id out of bounds: ${cid}`);
    }
    const word = this.scU32
      ? this.scU32[cid]
      : this.stringConstantsBuf.readUInt32LE(cid * 4);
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
        const hf = this.shU32
          ? this.shU32[headerId * 2 + 1]
          : this.stringHeadersBuf.readUInt32LE(headerId * 8 + 4);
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
    const word = this.scU32
      ? this.scU32[cid]
      : this.stringConstantsBuf.readUInt32LE(cid * 4);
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
        (this.shU32
          ? this.shU32[sid * 2] === 0 && this.shU32[sid * 2 + 1] === 0
          : this.stringHeadersBuf.readUInt32LE(sid * 8) === 0 &&
            this.stringHeadersBuf.readUInt32LE(sid * 8 + 4) === 0)
      ) {
        return '';
      }
      return decoded;
    }
    const is16Bit = (word & AOT_STRING_FLAG.IS_16BIT) !== 0;
    return this.decodeListedText(word & AOT_STRING_FLAG.HASH_MASK, is16Bit);
  }

  getStringConstantLookup(): ReadonlyMap<string, number | readonly number[]> {
    if (this.stringConstantLookupCache !== null) {
      return this.stringConstantLookupCache;
    }
    const map = new Map<string, number | number[]>();
    const placedCount = Math.min(
      this.header.numbers.numberOfPlacedConstants,
      this.numberOfStringCells
    );
    const nCells = this.numberOfStringCells;
    const scU32 = this.scU32;
    const scBuf = this.stringConstantsBuf;
    const textBuf = this.textBuf;

    for (let cid = 0; cid < placedCount; cid++) {
      const word = scU32 ? scU32[cid] : scBuf.readUInt32LE(cid * 4);
      const offset = word >>> 7;
      const length = word & 0x7f;
      const s =
        length === 0 ? '' : textBuf.toString('latin1', offset, offset + length);
      const prev = map.get(s);
      if (prev === undefined) {
        map.set(s, cid);
      } else if (typeof prev === 'number') {
        map.set(s, [prev, cid]);
      } else {
        prev.push(cid);
      }
    }

    for (let cid = placedCount; cid < nCells; cid++) {
      const s = this.decodeStringConstant(cid);
      if (s === null) continue;
      const prev = map.get(s);
      if (prev === undefined) {
        map.set(s, cid);
      } else if (typeof prev === 'number') {
        map.set(s, [prev, cid]);
      } else {
        prev.push(cid);
      }
    }

    this.stringConstantLookupCache = map;
    return map;
  }

  getStringConstantsByText(): ReadonlyMap<string, readonly number[]> {
    if (this.stringConstantsByTextCache !== null) {
      return this.stringConstantsByTextCache;
    }
    const lookup = this.getStringConstantLookup();
    const map = new Map<string, number[]>();
    for (const [s, entry] of lookup.entries()) {
      map.set(s, typeof entry === 'number' ? [entry] : [...entry]);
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

export interface RebuiltAotImageChunks {
  chunks: Buffer[];
  totalSize: number;
  codeOffset: number;
  executableSize: number;
}

const SINGLE_ZERO_BYTE = Buffer.alloc(1);

const PROGRAM_TABLES_MAGIC = 0x44505943;
const DATA_DISTANCE_IN_TABLES = 132;
const DATA_DISTANCE_IN_COUNTS = 40;

export const findLayoutProblem = (
  image: Buffer,
  pageAlign: number
): string | null => {
  const { sections, codeOffset, codeSize, countsOffset } =
    parseAotImageHeader(image);
  const code = Number(codeOffset);
  for (const [i, { offset, size }] of sections.entries()) {
    const end = sections[i + 1]?.offset ?? code;
    if (offset % AOT_SECTION_ALIGNMENT !== 0 || offset + size > end) {
      return `section ${i} is out of place`;
    }
  }
  const methods = sections[AOT_IMAGE_SECTION.MethodTable];
  if (code % pageAlign !== 0) return 'the code does not start on a page';
  if (methods.size > 0 && methods.offset % pageAlign !== 0) {
    return 'the method table does not start on a page';
  }
  const tables = sections[AOT_IMAGE_SECTION.ProgramTables];
  if (
    tables.size < DATA_DISTANCE_IN_TABLES + 4 ||
    image.readUInt32LE(tables.offset) !== PROGRAM_TABLES_MAGIC
  ) {
    return 'the program tables are not in a known form';
  }
  const fromTables =
    tables.offset + image.readUInt32LE(tables.offset + DATA_DISTANCE_IN_TABLES);
  const distance = image.readUInt32LE(countsOffset + DATA_DISTANCE_IN_COUNTS);
  const size = image.readUInt32LE(countsOffset + DATA_DISTANCE_IN_COUNTS + 4);
  if (fromTables !== code + distance) {
    return 'the program tables and the header disagree about where the data is';
  }
  return distance + size > Number(codeSize)
    ? 'the data does not fit in the program'
    : null;
};

export const layOutSections = (params: {
  headerSize: number;
  oldRanges: readonly AotSectionRange[];
  sizes: readonly number[];
  oldCodeOffset: number;
  pageAlign: number;
}): { ranges: AotSectionRange[]; codeOffset: number } => {
  const { headerSize, oldRanges, sizes, oldCodeOffset, pageAlign } = params;
  const lastResized = sizes.reduce(
    (last, size, i) => (size === oldRanges[i].size ? last : i),
    -1
  );
  const ranges: AotSectionRange[] = [];
  let cursor = alignUp(headerSize, AOT_SECTION_ALIGNMENT);
  for (let i = 0; i <= lastResized; i++) {
    const alignment =
      i === AOT_IMAGE_SECTION.MethodTable && sizes[i] > 0
        ? pageAlign
        : AOT_SECTION_ALIGNMENT;
    cursor = alignUp(cursor, alignment);
    ranges.push({ offset: cursor, size: sizes[i] });
    cursor += sizes[i];
  }
  const oldStart =
    lastResized + 1 < oldRanges.length
      ? oldRanges[lastResized + 1].offset
      : oldCodeOffset;
  const shift =
    lastResized === -1 || cursor <= oldStart
      ? 0
      : alignUp(cursor - oldStart, pageAlign);
  for (let i = lastResized + 1; i < oldRanges.length; i++) {
    ranges.push({ offset: oldRanges[i].offset + shift, size: sizes[i] });
  }
  return { ranges, codeOffset: oldCodeOffset + shift };
};

export const rebuildAotImageChunks = (
  view: AotImageView,
  mutations: AotImageMutations,
  pageAlign: number
): RebuiltAotImageChunks => {
  if (pageAlign < AOT_MIN_PAGE_SIZE || pageAlign % AOT_MIN_PAGE_SIZE !== 0) {
    throw new Error(`Invalid AOT page alignment: ${pageAlign}`);
  }
  const originalProblem = findLayoutProblem(view.raw, pageAlign);
  if (originalProblem !== null) {
    throw new Error(
      `This Claude Code build has a layout that tweakcc-fixed doesn't know yet (${originalProblem}). Nothing was changed.`
    );
  }
  const h = view.header;
  const scReplacements = mutations.stringConstantReplacements ?? new Map();

  let shouldFlattenPlaced = false;
  if (h.numbers.numberOfPlacedConstants > 0) {
    for (const cid of scReplacements.keys()) {
      if (cid < h.numbers.numberOfPlacedConstants) {
        shouldFlattenPlaced = true;
        break;
      }
    }
  }

  const origLongStrings = view.sectionBytes(AOT_IMAGE_SECTION.LongStrings);
  const origLongWordCount = origLongStrings.length >>> 2;
  const oldPlaced = h.numbers.numberOfPlacedConstants;
  let longWordsCap =
    origLongWordCount +
    (shouldFlattenPlaced ? oldPlaced * 2 : 0) +
    scReplacements.size * 4 +
    16;
  let longWordsU32 = new Uint32Array(longWordsCap);
  if (origLongStrings.length > 0) {
    origLongStrings.copy(
      Buffer.from(longWordsU32.buffer, 0, origLongStrings.length),
      0
    );
  }
  let longWordLen = origLongWordCount;

  const ensureLongWordsCap = (extra: number) => {
    if (longWordLen + extra <= longWordsCap) return;
    while (longWordLen + extra > longWordsCap) {
      longWordsCap *= 2;
    }
    const next = new Uint32Array(longWordsCap);
    next.set(longWordsU32.subarray(0, longWordLen));
    longWordsU32 = next;
  };

  const origText = view.sectionBytes(AOT_IMAGE_SECTION.Text);
  const appendedTextChunks: Buffer[] = [];
  let textLength = origText.length;

  const appendText = (bytes: Buffer, is16Bit: boolean): number => {
    if (is16Bit && textLength % 2 !== 0) {
      appendedTextChunks.push(SINGLE_ZERO_BYTE);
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
    const idx = longWordLen;
    if (idx > AOT_STRING_FLAG.HASH_MASK) {
      throw new Error(
        `AOT LongStrings overflow: index ${idx} exceeds 24-bit limit`
      );
    }
    ensureLongWordsCap(4);
    if (length > 0 && length <= 0xff && offset >>> 24 === 0) {
      longWordsU32[longWordLen++] = ((offset << 8) | length) >>> 0;
    } else {
      longWordsU32[longWordLen++] = 0;
      longWordsU32[longWordLen++] = offset >>> 0;
      longWordsU32[longWordLen++] = length >>> 0;
    }
    if (hash24 !== undefined) {
      longWordsU32[longWordLen++] = hash24 >>> 0;
    }
    return idx;
  };

  const origStringsSec = view.sectionBytes(AOT_IMAGE_SECTION.Strings);
  let newStringsSec: Buffer = origStringsSec;

  const origScSec = view.sectionBytes(AOT_IMAGE_SECTION.StringConstants);
  let newPlacedCount = oldPlaced;
  let newScSec: Buffer;

  if (shouldFlattenPlaced) {
    newStringsSec = Buffer.from(origStringsSec);
    const nCells = view.numberOfStringCells;
    newScSec = Buffer.allocUnsafe(nCells * 4);
    origScSec.copy(newScSec, 0, 0, nCells * 4);
    const placedWords = new Uint32Array(oldPlaced);
    const origScU32 =
      origScSec.byteOffset % 4 === 0
        ? new Uint32Array(
            origScSec.buffer,
            origScSec.byteOffset,
            origScSec.byteLength >>> 2
          )
        : null;
    const newScU32 =
      newScSec.byteOffset % 4 === 0
        ? new Uint32Array(
            newScSec.buffer,
            newScSec.byteOffset,
            newScSec.byteLength >>> 2
          )
        : null;

    for (let cid = 0; cid < oldPlaced; cid++) {
      const packed = origScU32
        ? origScU32[cid]
        : origScSec.readUInt32LE(cid * 4);
      const off = packed >>> 7;
      const len = packed & 0x7f;
      const origHash = origScU32
        ? origScU32[nCells + cid]
        : origScSec.readUInt32LE((nCells + cid) * 4);
      const lsIdx = appendListed(off, len, origHash);
      const word =
        (AOT_STRING_FLAG.HAS_TEXT |
          AOT_STRING_FLAG.HAS_NO_HEADER |
          AOT_STRING_FLAG.HAS_LISTED_HASH |
          lsIdx) >>>
        0;
      if (newScU32) newScU32[cid] = word;
      else newScSec.writeUInt32LE(word, cid * 4);
      placedWords[cid] = word;
    }

    const nStringWords = h.numbers.numberOfStringWords;
    const newStringsU32 =
      newStringsSec.byteOffset % 4 === 0
        ? new Uint32Array(
            newStringsSec.buffer,
            newStringsSec.byteOffset,
            newStringsSec.byteLength >>> 2
          )
        : null;
    for (let i = 0; i < nStringWords; i++) {
      const w = newStringsU32
        ? newStringsU32[i]
        : newStringsSec.readUInt32LE(i * 4);
      if (isWordPlacedConstant(w)) {
        const placedIdx = w & AOT_STRING_FLAG.HASH_MASK;
        if (placedIdx >= oldPlaced) {
          throw new Error(
            `Strings[${i}] references out-of-range placed constant ${placedIdx}`
          );
        }
        if (newStringsU32) newStringsU32[i] = placedWords[placedIdx];
        else newStringsSec.writeUInt32LE(placedWords[placedIdx], i * 4);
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
  const newLongStringsSec = Buffer.from(
    longWordsU32.buffer,
    0,
    longWordLen * 4
  );
  const origPtSec = view.sectionBytes(AOT_IMAGE_SECTION.ProgramTables);
  const ptPatches = mutations.programTablesPatches ?? [];
  for (const patch of ptPatches) {
    if (
      patch.offset < 0 ||
      patch.offset + patch.data.length > origPtSec.length
    ) {
      throw new RangeError(
        `ProgramTables patch out of bounds at ${patch.offset} (${patch.data.length} bytes)`
      );
    }
  }

  const sectionSizes: number[] = [];
  for (let i = 0; i < h.numSections; i++) {
    if (i === AOT_IMAGE_SECTION.Strings)
      sectionSizes.push(newStringsSec.length);
    else if (i === AOT_IMAGE_SECTION.LongStrings)
      sectionSizes.push(newLongStringsSec.length);
    else if (i === AOT_IMAGE_SECTION.Text) sectionSizes.push(textLength);
    else if (i === AOT_IMAGE_SECTION.StringConstants)
      sectionSizes.push(newScSec.length);
    else if (i === AOT_IMAGE_SECTION.StringHeaders)
      sectionSizes.push(origShSec.length);
    else if (i === AOT_IMAGE_SECTION.ProgramTables)
      sectionSizes.push(origPtSec.length);
    else sectionSizes.push(view.header.sections[i].size);
  }

  const oldCodeOffset = Number(h.codeOffset);
  const { ranges: newRanges, codeOffset: newCodeOffset } = layOutSections({
    headerSize: h.headerSize,
    oldRanges: h.sections,
    sizes: sectionSizes,
    oldCodeOffset,
    pageAlign,
  });
  const targetAddress = mutations.targetAddress ?? h.address;

  const codeTail = view.raw.subarray(oldCodeOffset);
  const newTotalSize = alignUp(newCodeOffset + codeTail.length, pageAlign);
  const executableSize = Number(h.executableSize);

  const codePatches = mutations.codePatches ?? [];
  for (const patch of codePatches) {
    if (patch.offset < 0 || patch.offset + patch.data.length > executableSize) {
      throw new RangeError(
        `Code patch out of bounds at ${patch.offset} (${patch.data.length} bytes)`
      );
    }
  }

  const prefix = Buffer.allocUnsafe(newCodeOffset);
  view.raw.copy(prefix, 0, 0, h.headerSize);
  let zeroFrom = h.headerSize;
  for (let i = 0; i < h.numSections; i++) {
    const { offset, size } = newRanges[i];
    if (offset > zeroFrom) prefix.fill(0, zeroFrom, offset);
    if (i === AOT_IMAGE_SECTION.Strings) {
      newStringsSec.copy(prefix, offset);
    } else if (i === AOT_IMAGE_SECTION.LongStrings) {
      newLongStringsSec.copy(prefix, offset);
    } else if (i === AOT_IMAGE_SECTION.Text) {
      origText.copy(prefix, offset);
      let textPos = offset + origText.length;
      for (const chunk of appendedTextChunks) {
        chunk.copy(prefix, textPos);
        textPos += chunk.length;
      }
    } else if (i === AOT_IMAGE_SECTION.StringConstants) {
      newScSec.copy(prefix, offset);
    } else if (i === AOT_IMAGE_SECTION.StringHeaders) {
      origShSec.copy(prefix, offset);
      if (h.imageForm === AOT_IMAGE_FORM.Absolute) {
        const oldTextVaddr =
          h.address + BigInt(h.sections[AOT_IMAGE_SECTION.Text].offset);
        const newTextVaddr =
          targetAddress + BigInt(newRanges[AOT_IMAGE_SECTION.Text].offset);
        const shCount = h.numbers.endOfStringHeaders;
        for (let sid = 0; sid < shCount; sid++) {
          const base = offset + sid * 24;
          const len = prefix.readUInt32LE(base + 4);
          const chars = prefix.readBigUInt64LE(base + 8);
          if (len > 0 && chars !== 0n) {
            const rel = chars - oldTextVaddr;
            prefix.writeBigUInt64LE(newTextVaddr + rel, base + 8);
          }
        }
      }
    } else if (i === AOT_IMAGE_SECTION.ProgramTables) {
      origPtSec.copy(prefix, offset);
      for (const patch of ptPatches) {
        patch.data.copy(prefix, offset + patch.offset);
      }
    } else {
      view.sectionBytes(i).copy(prefix, offset);
    }
    zeroFrom = offset + size;
  }
  if (newCodeOffset > zeroFrom) prefix.fill(0, zeroFrom, newCodeOffset);

  const newFlags = mutations.setFlags
    ? (h.flags | mutations.setFlags) >>> 0
    : h.flags;

  prefix.writeBigUInt64LE(BigInt(newTotalSize), 32);
  prefix.writeBigUInt64LE(BigInt(newCodeOffset), 40);
  prefix.writeBigUInt64LE(targetAddress, 56);
  for (let i = 0; i < h.numSections; i++) {
    prefix.writeUInt32LE(newRanges[i].offset, 112 + i * 8);
    prefix.writeUInt32LE(newRanges[i].size, 112 + i * 8 + 4);
  }
  prefix.writeUInt32LE(newFlags, h.flagsOffset);
  prefix.writeUInt32LE(newPlacedCount, h.numbersOffset + 24);

  const newProblem = findLayoutProblem(prefix, pageAlign);
  if (newProblem !== null) {
    throw new Error(
      `The patched program would not run reliably (${newProblem}). Nothing was changed.`
    );
  }

  const chunks: Buffer[] = [prefix];
  if (codePatches.length === 0) {
    if (codeTail.length > 0) chunks.push(codeTail);
  } else {
    const sorted = [...codePatches].sort((a, b) => a.offset - b.offset);
    let hasOverlap = false;
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i].offset < sorted[i - 1].offset + sorted[i - 1].data.length) {
        hasOverlap = true;
        break;
      }
    }
    if (hasOverlap) {
      const patchedCode = Buffer.from(codeTail);
      for (const patch of codePatches) {
        patch.data.copy(patchedCode, patch.offset);
      }
      chunks.push(patchedCode);
    } else {
      let codeCursor = 0;
      for (const patch of sorted) {
        if (patch.offset > codeCursor) {
          chunks.push(codeTail.subarray(codeCursor, patch.offset));
        }
        if (patch.data.length > 0) {
          chunks.push(patch.data);
        }
        codeCursor = patch.offset + patch.data.length;
      }
      if (codeCursor < codeTail.length) {
        chunks.push(codeTail.subarray(codeCursor));
      }
    }
  }

  const tailPad = newTotalSize - (newCodeOffset + codeTail.length);
  if (tailPad > 0) {
    chunks.push(Buffer.alloc(tailPad));
  }

  return {
    chunks,
    totalSize: newTotalSize,
    codeOffset: newCodeOffset,
    executableSize,
  };
};

export const rebuildAotImage = (
  view: AotImageView,
  mutations: AotImageMutations,
  pageAlign: number
): Buffer => {
  const { chunks, totalSize } = rebuildAotImageChunks(
    view,
    mutations,
    pageAlign
  );
  return Buffer.concat(chunks, totalSize);
};
