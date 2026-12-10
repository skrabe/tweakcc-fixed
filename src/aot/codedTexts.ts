const PUNCTUATION = [0, 46, 40, 41, 95, 36, 32, 34, 39, 91, 93];
const UPPERCASE_CODE = 26;
const DIGIT_CODE = 27;
const FIRST_PUNCTUATION_CODE = 28;
const OTHER_BYTE_CODE = FIRST_PUNCTUATION_CODE + PUNCTUATION.length;
const PREFIX_LENGTH_CODE = OTHER_BYTE_CODE + 1;
const NUMBER_OF_TEXT_CODES = PREFIX_LENGTH_CODE + 1;
const TEXTS_IN_GROUP = 8;
const MAX_LENGTH = 15;
const END_OF_STREAM = 256;
const BITS_OF_SHIFT = 6;
const SHIFT_MASK = (1 << BITS_OF_SHIFT) - 1;

const CODE_BY_PREVIOUS_BYTE = (() => {
  const table = new Uint8Array(256);
  table.fill(OTHER_BYTE_CODE);
  for (let c = 97; c <= 122; c++) table[c] = c - 97;
  for (let c = 65; c <= 90; c++) table[c] = UPPERCASE_CODE;
  for (let c = 48; c <= 57; c++) table[c] = DIGIT_CODE;
  for (let i = 0; i < PUNCTUATION.length; i++) {
    table[PUNCTUATION[i]] = FIRST_PUNCTUATION_CODE + i;
  }
  return table;
})();

interface PrefixCodeView {
  shortWordsOffset: number;
  shortCodeBits: number;
  shortShift32: number;
  endOfShortWordsOffset: number;
}

const getCodeView = (buf: Buffer, codeIndex: number): PrefixCodeView => {
  const place = buf.readUInt32LE(codeIndex * 4);
  const shortWordsOffset = place >>> BITS_OF_SHIFT;
  const shift = place & SHIFT_MASK;
  const shortCodeBits = 64 - shift;
  const endOfShortWordsOffset = shortWordsOffset + (2 << shortCodeBits);
  return {
    shortWordsOffset,
    shortCodeBits,
    shortShift32: 32 - shortCodeBits,
    endOfShortWordsOffset,
  };
};

const findLongWordPacked = (
  buf: Buffer,
  endOfShortWordsOffset: number,
  shortCodeBits: number,
  nextBits: number
): number => {
  let firstWord = buf.readUInt16LE(endOfShortWordsOffset);
  const shortWords = buf.readUInt16LE(endOfShortWordsOffset + 2);
  const numbersOfWordsOffset = endOfShortWordsOffset + 4;
  let bytesOffset = numbersOfWordsOffset + MAX_LENGTH + shortWords;
  for (let length = shortCodeBits + 1; length <= MAX_LENGTH; length++) {
    const word = nextBits >>> (MAX_LENGTH - length);
    const number = buf[numbersOfWordsOffset + length - 1];
    const diff = (word - firstWord) >>> 0;
    if (diff < number) {
      return (length << 16) | buf[bytesOffset + diff];
    }
    bytesOffset += number;
    firstWord = ((firstWord + number) << 1) >>> 0;
  }
  return END_OF_STREAM;
};

class PrefixCodeReader {
  private cursor: number;
  private readonly end: number;
  private bits = 0;
  private numberOfBits = 0;

  constructor(
    private readonly buf: Buffer,
    begin: number,
    end: number
  ) {
    this.cursor = begin;
    this.end = end;
  }

  private fill(): void {
    const b0 = this.cursor < this.end ? this.buf[this.cursor++] : 0xff;
    const b1 = this.cursor < this.end ? this.buf[this.cursor++] : 0xff;
    const next16 = (b0 << 8) | b1;
    this.bits = (this.bits | (next16 << (16 - this.numberOfBits))) >>> 0;
    this.numberOfBits += 16;
  }

  read(view: PrefixCodeView): number {
    if (this.numberOfBits < MAX_LENGTH) {
      this.fill();
    }
    const shortIdx =
      view.shortCodeBits === 0 ? 0 : this.bits >>> view.shortShift32;
    const shortWord = this.buf.readUInt16LE(
      view.shortWordsOffset + shortIdx * 2
    );
    let length = shortWord >>> 8;
    let byte = shortWord & 0xff;
    if (length === 0) {
      const nextBits = this.bits >>> (32 - MAX_LENGTH);
      const packed = findLongWordPacked(
        this.buf,
        view.endOfShortWordsOffset,
        view.shortCodeBits,
        nextBits
      );
      length = packed >>> 16;
      byte = packed & 0xffff;
    }
    this.bits = (this.bits << length) >>> 0;
    this.numberOfBits -= length;
    return byte;
  }
}

export class CodedTextsDecoder {
  private readonly views: PrefixCodeView[];
  private readonly indexOffset: number;
  private readonly dataOffset: number;
  private readonly groupCache: Array<string[] | undefined>;
  private scratchBuf = Buffer.allocUnsafe(256);

  constructor(
    private readonly bytes: Buffer,
    public readonly count: number
  ) {
    this.views = [];
    for (let i = 0; i < NUMBER_OF_TEXT_CODES; i++) {
      this.views.push(getCodeView(bytes, i));
    }
    const endView = getCodeView(bytes, NUMBER_OF_TEXT_CODES);
    this.indexOffset = endView.shortWordsOffset;
    const groupCount = Math.ceil(count / TEXTS_IN_GROUP);
    this.dataOffset = this.indexOffset + groupCount * 4;
    this.groupCache = new Array<string[] | undefined>(groupCount);
  }

  private decodeGroup(group: number): string[] {
    const cached = this.groupCache[group];
    if (cached) return cached;
    const place = this.bytes.readUInt32LE(this.indexOffset + group * 4);
    const reader = new PrefixCodeReader(
      this.bytes,
      this.dataOffset + place,
      this.bytes.length
    );
    const startIdx = group * TEXTS_IN_GROUP;
    const groupSize = Math.min(TEXTS_IN_GROUP, this.count - startIdx);
    const out = new Array<string>(groupSize);
    let textLen = 0;
    for (let offset = 0; offset < groupSize; offset++) {
      if (offset === 0) {
        textLen = 0;
      } else {
        const prefixLen = reader.read(this.views[PREFIX_LENGTH_CODE]);
        if (prefixLen < textLen) {
          textLen = prefixLen;
        }
      }
      let prev = textLen === 0 ? 0 : this.scratchBuf[textLen - 1];
      for (;;) {
        const b = reader.read(this.views[CODE_BY_PREVIOUS_BYTE[prev]]);
        if (b === 0 || b === END_OF_STREAM) break;
        if (textLen >= this.scratchBuf.length) {
          const grown = Buffer.allocUnsafe(this.scratchBuf.length * 2);
          this.scratchBuf.copy(grown, 0, 0, textLen);
          this.scratchBuf = grown;
        }
        this.scratchBuf[textLen++] = b;
        prev = b;
      }
      out[offset] =
        textLen === 0 ? '' : this.scratchBuf.toString('latin1', 0, textLen);
    }
    this.groupCache[group] = out;
    return out;
  }

  at(index: number): string {
    if (index < 0 || index >= this.count) {
      throw new RangeError(`CodedTexts index out of bounds: ${index}`);
    }
    const group = index >>> 3;
    return this.decodeGroup(group)[index & 7];
  }
}
