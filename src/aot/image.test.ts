import { describe, expect, it } from 'vitest';

import {
  AOT_ARCHITECTURE,
  AOT_IMAGE_FLAG,
  AOT_IMAGE_FORM,
  AOT_IMAGE_MAGIC,
  AOT_IMAGE_SECTION,
  AOT_STRING_FLAG,
  AotImageView,
  findLayoutProblem,
  layOutSections,
  rebuildAotImage,
} from './image';
import {
  computeWtfRapidHash24,
  computeWtfRapidHash24FromBytes,
  encodeAotStringBytes,
  isAllLatin1,
} from './rapidhash';

const buildSyntheticAotImage = (opts: {
  formatVersion?: 5 | 6;
  imageForm?: 0 | 1;
  pageAlign?: number;
  address?: bigint;
  placedStrings: string[];
  nonPlacedStrings: string[];
  headerStrings?: Array<{ text: string; isAtom?: boolean }>;
  codeSize?: number;
}): Buffer => {
  const formatVersion = opts.formatVersion ?? 5;
  const imageForm = opts.imageForm ?? AOT_IMAGE_FORM.PositionIndependent;
  const pageAlign = opts.pageAlign ?? 16384;
  const address = opts.address ?? (imageForm === 0 ? 0x9760000n : 0n);
  const numSections = formatVersion === 5 ? 27 : 28;
  const afterSections = 112 + numSections * 8;
  const countsOffset = afterSections;
  const flagsOffset = afterSections + 48;
  const numbersOffset = afterSections + 220;
  const headerSize = afterSections + 248;

  const textChunks: Buffer[] = [Buffer.from([0])];
  let textLen = 1;
  const appendText = (
    s: string
  ): { off: number; len: number; is16: boolean; hash: number } => {
    const enc = encodeAotStringBytes(s);
    if (enc.is16Bit && textLen % 2 !== 0) {
      textChunks.push(Buffer.from([0]));
      textLen += 1;
    }
    const off = textLen;
    textChunks.push(enc.bytes);
    textLen += enc.bytes.length;
    return {
      off,
      len: enc.length,
      is16: enc.is16Bit,
      hash: computeWtfRapidHash24FromBytes(enc.bytes),
    };
  };

  const longWords: number[] = [];
  const appendListed = (off: number, len: number, hash?: number): number => {
    const idx = longWords.length;
    if (len > 0 && len <= 0xff && off >>> 24 === 0) {
      longWords.push(((off << 8) | len) >>> 0);
    } else {
      longWords.push(0, off >>> 0, len >>> 0);
    }
    if (hash !== undefined) longWords.push(hash >>> 0);
    return idx;
  };

  const placedCount = opts.placedStrings.length;
  const headerEntries = opts.headerStrings ?? [];
  const totalCells =
    placedCount + opts.nonPlacedStrings.length + headerEntries.length;

  const scBuf = Buffer.alloc((totalCells + placedCount) * 4);
  const stringsBuf = Buffer.alloc(Math.max(1, placedCount) * 4);

  for (let i = 0; i < placedCount; i++) {
    const info = appendText(opts.placedStrings[i]);
    scBuf.writeUInt32LE(((info.off << 7) | info.len) >>> 0, i * 4);
    scBuf.writeUInt32LE(info.hash >>> 0, (totalCells + i) * 4);
    const placedRefWord =
      (AOT_STRING_FLAG.HAS_TEXT |
        AOT_STRING_FLAG.HAS_NO_HEADER |
        AOT_STRING_FLAG.IS_CODED |
        AOT_STRING_FLAG.HAS_LISTED_HASH |
        i) >>>
      0;
    stringsBuf.writeUInt32LE(placedRefWord, i * 4);
  }

  let cellIdx = placedCount;
  for (const s of opts.nonPlacedStrings) {
    const info = appendText(s);
    const lsIdx = appendListed(info.off, info.len, info.hash);
    const word =
      (AOT_STRING_FLAG.HAS_TEXT |
        AOT_STRING_FLAG.HAS_NO_HEADER |
        AOT_STRING_FLAG.HAS_LISTED_HASH |
        (info.is16 ? AOT_STRING_FLAG.IS_16BIT : 0) |
        lsIdx) >>>
      0;
    scBuf.writeUInt32LE(word, cellIdx * 4);
    cellIdx++;
  }

  const endOfStringHeaders = 1 + headerEntries.length;
  const shEntrySize = imageForm === 1 ? 8 : 24;
  const shBuf = Buffer.alloc(endOfStringHeaders * shEntrySize);
  const absRelOffsets: Array<{ sid: number; rel: number }> = [];

  for (let i = 0; i < headerEntries.length; i++) {
    const sid = i + 1;
    const entry = headerEntries[i];
    const info = appendText(entry.text);
    if (imageForm === 1) {
      let roi: number;
      if (info.len > 0 && info.len <= 0xff && info.off >>> 24 === 0) {
        roi = ((info.off << 8) | info.len) >>> 0;
      } else {
        const lsIdx = appendListed(info.off, info.len);
        roi = (lsIdx << 8) >>> 0;
      }
      const hf =
        (info.hash |
          AOT_STRING_FLAG.HAS_TEXT |
          (info.is16 ? AOT_STRING_FLAG.IS_16BIT : 0) |
          (entry.isAtom ? AOT_STRING_FLAG.IS_ATOM : 0)) >>>
        0;
      shBuf.writeUInt32LE(roi, sid * 8);
      shBuf.writeUInt32LE(hf, sid * 8 + 4);
    } else {
      shBuf.writeUInt32LE(1, sid * 24);
      shBuf.writeUInt32LE(info.len, sid * 24 + 4);
      shBuf.writeBigUInt64LE(0n, sid * 24 + 8);
      const flags =
        (info.is16 ? 0 : 1 << 2) | (entry.isAtom ? 1 << 4 : 0) | (1 << 7);
      shBuf.writeUInt32LE(
        (((info.hash << 8) >>> 0) | flags) >>> 0,
        sid * 24 + 16
      );
      absRelOffsets.push({ sid, rel: info.off });
    }
    const word =
      (AOT_STRING_FLAG.HAS_TEXT |
        (entry.isAtom ? AOT_STRING_FLAG.IS_ATOM : 0) |
        sid) >>>
      0;
    scBuf.writeUInt32LE(word, cellIdx * 4);
    cellIdx++;
  }

  const lsBuf = Buffer.alloc(longWords.length * 4);
  for (let i = 0; i < longWords.length; i++)
    lsBuf.writeUInt32LE(longWords[i], i * 4);
  const textBuf = Buffer.concat(textChunks, textLen);

  const ptBuf = Buffer.alloc(256);
  ptBuf.writeUInt32LE(0x44505943, 0);
  ptBuf.writeUInt32LE(totalCells, 12);

  const fsBuf = Buffer.alloc(16);
  fsBuf.writeUInt16LE(0, 0);
  fsBuf.writeUInt16LE(16, 2);
  fsBuf.writeUInt32LE(0, 4);

  const secData: Buffer[] = Array.from({ length: numSections }, () =>
    Buffer.alloc(0)
  );
  secData[AOT_IMAGE_SECTION.FunctionStarts] = fsBuf;
  secData[AOT_IMAGE_SECTION.Strings] = stringsBuf;
  secData[AOT_IMAGE_SECTION.LongStrings] = lsBuf;
  secData[AOT_IMAGE_SECTION.Text] = textBuf;
  secData[AOT_IMAGE_SECTION.StringConstants] = scBuf;
  secData[AOT_IMAGE_SECTION.StringHeaders] = shBuf;
  secData[AOT_IMAGE_SECTION.ProgramTables] = ptBuf;
  secData[AOT_IMAGE_SECTION.MethodTable] = Buffer.alloc(16);

  const ranges: Array<{ offset: number; size: number }> = [];
  let cursor = Math.ceil(headerSize / 16) * 16;
  for (let i = 0; i < numSections; i++) {
    const align = i === AOT_IMAGE_SECTION.MethodTable ? pageAlign : 16;
    cursor = Math.ceil(cursor / align) * align;
    ranges.push({ offset: cursor, size: secData[i].length });
    cursor += secData[i].length;
  }

  if (imageForm === 0) {
    const textVaddr = address + BigInt(ranges[AOT_IMAGE_SECTION.Text].offset);
    for (const item of absRelOffsets) {
      shBuf.writeBigUInt64LE(textVaddr + BigInt(item.rel), item.sid * 24 + 8);
    }
  }

  const codeOffset = Math.ceil(cursor / pageAlign) * pageAlign;
  const dataOffset = codeOffset + 4096;
  ptBuf.writeUInt32LE(
    dataOffset - ranges[AOT_IMAGE_SECTION.ProgramTables].offset,
    132
  );
  const execSize = opts.codeSize ?? pageAlign;
  const totalSize = Math.ceil((codeOffset + execSize) / pageAlign) * pageAlign;
  const out = Buffer.alloc(totalSize);

  AOT_IMAGE_MAGIC.copy(out, 0);
  out.writeBigUInt64LE(BigInt(totalSize), 32);
  out.writeBigUInt64LE(BigInt(codeOffset), 40);
  out.writeBigUInt64LE(BigInt(execSize), 48);
  out.writeBigUInt64LE(address, 56);
  out.writeBigUInt64LE(BigInt(execSize), 64);
  out.writeUInt32LE(formatVersion, 72);
  out[90] = AOT_ARCHITECTURE.ARM64;
  out[91] = 1;
  out[93] = imageForm;
  for (let i = 0; i < numSections; i++) {
    out.writeUInt32LE(ranges[i].offset, 112 + i * 8);
    out.writeUInt32LE(ranges[i].size, 112 + i * 8 + 4);
    secData[i].copy(out, ranges[i].offset);
  }
  out.writeUInt32LE(2, countsOffset);
  out.writeUInt32LE(4096, countsOffset + 40);
  out.writeUInt32LE(64, countsOffset + 44);
  out.writeUInt32LE(0x1657, flagsOffset);
  out.writeUInt32LE(0, numbersOffset + 8);
  out.writeUInt32LE(endOfStringHeaders, numbersOffset + 12);
  out.writeUInt32LE(Math.max(1, placedCount), numbersOffset + 16);
  out.writeUInt32LE(0, numbersOffset + 20);
  out.writeUInt32LE(placedCount, numbersOffset + 24);

  return out;
};

describe('WTF RapidHash', () => {
  it('computes non-zero 24-bit hashes across all length tiers', () => {
    for (const len of [0, 1, 2, 3, 4, 7, 8, 15, 16, 17, 32, 33, 48, 49, 100]) {
      const s = 'a'.repeat(len);
      const h = computeWtfRapidHash24(s);
      expect(h).toBeGreaterThan(0);
      expect(h).toBeLessThanOrEqual(0xffffff);
    }
  });

  it('distinguishes Latin-1 vs UTF-16LE encoding cleanly', () => {
    expect(isAllLatin1('hello café')).toBe(true);
    expect(isAllLatin1('hello — ★')).toBe(false);
    const enc = encodeAotStringBytes('★');
    expect(enc.is16Bit).toBe(true);
    expect(enc.length).toBe(1);
    expect(enc.bytes.length).toBe(2);
  });
});

describe('layOutSections', () => {
  const oldRanges = [
    { offset: 592, size: 1000 },
    { offset: 1600, size: 5000 },
    { offset: 6608, size: 700 },
    { offset: 7312, size: 300 },
  ];
  const layOut = (sizes: number[], pageAlign = 16384) =>
    layOutSections({
      headerSize: 584,
      oldRanges,
      sizes,
      oldCodeOffset: 16384,
      pageAlign,
    });
  const oldSizes = oldRanges.map(r => r.size);

  it('changes nothing when no section changes size', () => {
    expect(layOut(oldSizes)).toEqual({ ranges: oldRanges, codeOffset: 16384 });
  });

  it('moves everything after the last resized section as far as the code', () => {
    for (const size of [5001, 5016, 9000, 40000]) {
      for (const page of [4096, 16384, 65536]) {
        const { ranges, codeOffset } = layOut([1000, size, 700, 300], page);
        const shift = codeOffset - 16384;
        expect(shift % page).toBe(0);
        expect(ranges[2].offset - oldRanges[2].offset).toBe(shift);
        expect(ranges[3].offset - oldRanges[3].offset).toBe(shift);
        expect(ranges[2].offset).toBeGreaterThanOrEqual(
          ranges[1].offset + size
        );
      }
    }
  });

  it('leaves the rest in place when a section shrinks', () => {
    const { ranges, codeOffset } = layOut([1000, 400, 700, 300]);
    expect(codeOffset).toBe(16384);
    expect(ranges.slice(2)).toEqual(oldRanges.slice(2));
  });
});

describe('findLayoutProblem', () => {
  const build = (formatVersion: 5 | 6, pageAlign: number) =>
    buildSyntheticAotImage({
      formatVersion,
      pageAlign,
      placedStrings: ['placed-one', 'placed-two'],
      nonPlacedStrings: ['a regular prompt', 'another regular prompt'],
      headerStrings: [{ text: 'header-atom', isAtom: true }],
    });

  it('accepts every rebuilt image, whatever changes size', () => {
    const texts = ['', 'short', 'x'.repeat(700), 'long — '.repeat(9000)];
    for (const formatVersion of [5, 6] as const) {
      for (const pageAlign of [16384, 65536]) {
        const raw = build(formatVersion, pageAlign);
        expect(findLayoutProblem(raw, pageAlign)).toBeNull();
        for (const cid of [0, 2]) {
          for (const text of texts) {
            const rebuilt = rebuildAotImage(
              new AotImageView(raw),
              {
                stringConstantReplacements: new Map([
                  [cid, text],
                  [3, 'y'.repeat(900)],
                ]),
              },
              pageAlign
            );
            expect(findLayoutProblem(rebuilt, pageAlign)).toBeNull();
          }
        }
      }
    }
  });

  it('notices sections that moved away from the code', () => {
    const image = build(6, 16384);
    const offset = image.readUInt32LE(
      112 + AOT_IMAGE_SECTION.ProgramTables * 8
    );
    image.copy(image, offset + 16, offset, offset + 256);
    for (const section of [22, 23, 24]) {
      const field = 112 + section * 8;
      image.writeUInt32LE(image.readUInt32LE(field) + 16, field);
    }
    expect(findLayoutProblem(image, 16384)).toContain('disagree');
  });

  it('refuses to patch a program with an unknown layout', () => {
    const image = build(6, 16384);
    image.writeUInt32LE(4112, 336 + 40);
    expect(() => rebuildAotImage(new AotImageView(image), {}, 16384)).toThrow(
      "doesn't know yet"
    );
  });
});

describe('AotImageView and rebuildAotImage', () => {
  it('flattens placed constants across StringConstants and Strings, supports UTF-16LE and empty strings (PIC fmtVer=5)', () => {
    const raw = buildSyntheticAotImage({
      formatVersion: 5,
      imageForm: AOT_IMAGE_FORM.PositionIndependent,
      placedStrings: ['placed-one', 'placed-two'],
      nonPlacedStrings: ['regular-prompt'],
      headerStrings: [{ text: 'header-atom', isAtom: true }],
    });
    const view = new AotImageView(raw);
    expect(view.numberOfStringCells).toBe(4);
    expect(view.decodeStringConstant(0)).toBe('placed-one');
    expect(view.decodeStringConstant(1)).toBe('placed-two');
    expect(view.decodeStringConstant(2)).toBe('regular-prompt');
    expect(view.decodeStringConstant(3)).toBe('header-atom');
    expect(view.getStringConstantMeta(3).isAtom).toBe(true);

    const longUtf16 = 'Replacement — → ★ ' + 'x'.repeat(400);
    const rebuilt = rebuildAotImage(
      view,
      {
        stringConstantReplacements: new Map([
          [0, longUtf16],
          [1, ''],
          [2, 'shorter'],
        ]),
        setFlags: AOT_IMAGE_FLAG.LoadsCodeOutsideImage,
      },
      16384
    );

    const next = new AotImageView(rebuilt);
    expect(next.header.numbers.numberOfPlacedConstants).toBe(0);
    expect(next.numberOfStringCells).toBe(4);
    expect(next.decodeStringConstant(0)).toBe(longUtf16);
    expect(next.decodeStringConstant(1)).toBe('');
    expect(next.decodeStringConstant(2)).toBe('shorter');
    expect(next.decodeStringConstant(3)).toBe('header-atom');
    expect(
      (next.header.flags & AOT_IMAGE_FLAG.LoadsCodeOutsideImage) !== 0
    ).toBe(true);

    const stringsSec = next.sectionBytes(AOT_IMAGE_SECTION.Strings);
    const w0 = stringsSec.readUInt32LE(0);
    const w1 = stringsSec.readUInt32LE(4);
    const placedFlagMask =
      AOT_STRING_FLAG.IS_CODED | AOT_STRING_FLAG.HAS_LISTED_HASH;
    expect((w0 & placedFlagMask) >>> 0 === placedFlagMask >>> 0).toBe(false);
    expect((w1 & placedFlagMask) >>> 0 === placedFlagMask >>> 0).toBe(false);
  });

  it('relocates 24-byte ImageStringHeader.characters on Absolute imgForm=0 with 64KB pageAlign and fmtVer=6', () => {
    const raw = buildSyntheticAotImage({
      formatVersion: 6,
      imageForm: AOT_IMAGE_FORM.Absolute,
      pageAlign: 65536,
      address: 0x9760000n,
      placedStrings: ['linux-placed'],
      nonPlacedStrings: ['linux-prompt'],
      headerStrings: [
        { text: 'header-text-one', isAtom: false },
        { text: 'header-text-two', isAtom: true },
      ],
    });
    const view = new AotImageView(raw);
    expect(view.header.formatVersion).toBe(6);
    expect(view.header.numSections).toBe(28);
    expect(view.decodeStringConstant(2)).toBe('header-text-one');
    expect(view.decodeStringConstant(3)).toBe('header-text-two');

    const rebuilt = rebuildAotImage(
      view,
      {
        stringConstantReplacements: new Map([[0, 'updated-linux — ★']]),
        targetAddress: 0x9800000n,
      },
      65536
    );
    const next = new AotImageView(rebuilt);
    expect(next.header.address).toBe(0x9800000n);
    expect(Number(next.header.codeOffset) % 65536).toBe(0);
    expect(Number(next.header.size) % 65536).toBe(0);
    expect(
      next.header.sections[AOT_IMAGE_SECTION.MethodTable].offset % 65536
    ).toBe(0);
    expect(next.decodeStringConstant(0)).toBe('updated-linux — ★');
    expect(next.decodeStringConstant(1)).toBe('linux-prompt');
    expect(next.decodeStringConstant(2)).toBe('header-text-one');
    expect(next.decodeStringConstant(3)).toBe('header-text-two');
  });
});
