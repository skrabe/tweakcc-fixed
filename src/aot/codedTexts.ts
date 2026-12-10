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
  shift: number;
  endOfShortWordsOffset: number;
}

const getCodeView = (buf: Buffer, codeIndex: number): PrefixCodeView => {
  const place = buf.readUInt32LE(codeIndex * 4);
  const shortWordsOffset = place >>> BITS_OF_SHIFT;
  const shift = place & SHIFT_MASK;
  const shortCodeBits = 64 - shift;
  const endOfShortWordsOffset = shortWordsOffset + (2 << shortCodeBits);
  return { shortWordsOffset, shift, endOfShortWordsOffset };
};

const findLongWord = (
  buf: Buffer,
  endOfShortWordsOffset: number,
  shortCodeBits: number,
  nextBits: number
): { length: number; byte: number } => {
  let firstWord = buf.readUInt16LE(endOfShortWordsOffset);
  const shortWords = buf.readUInt16LE(endOfShortWordsOffset + 2);
  const numbersOfWordsOffset = endOfShortWordsOffset + 4;
  let bytesOffset = numbersOfWordsOffset + MAX_LENGTH + shortWords;
  for (let length = shortCodeBits + 1; length <= MAX_LENGTH; length++) {
    const word = nextBits >>> (MAX_LENGTH - length);
    const number = buf[numbersOfWordsOffset + length - 1];
    const diff = (word - firstWord) >>> 0;
    if (diff < number) {
      return { length, byte: buf[bytesOffset + diff] };
    }
    bytesOffset += number;
    firstWord = ((firstWord + number) << 1) >>> 0;
  }
  return { length: 0, byte: END_OF_STREAM };
};

class PrefixCodeReader {
  private cursor: number;
  private readonly end: number;
  private bits = 0n;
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
    let next: number;
    if (this.end - this.cursor >= 4) {
      next = this.buf.readUInt32BE(this.cursor);
      this.cursor += 4;
    } else {
      next = 0xffffffff;
      let shift = 24;
      while (this.cursor < this.end) {
        const inv = ~this.buf[this.cursor++] & 0xff;
        next = (next ^ (inv << shift)) >>> 0;
        shift -= 8;
      }
    }
    this.bits =
      (this.bits | (BigInt(next) << BigInt(32 - this.numberOfBits))) &
      0xffffffffffffffffn;
    this.numberOfBits += 32;
  }

  read(view: PrefixCodeView): number {
    if (this.numberOfBits < MAX_LENGTH) {
      this.fill();
    }
    const shortIdx = Number(this.bits >> BigInt(view.shift));
    const shortWord = this.buf.readUInt16LE(
      view.shortWordsOffset + shortIdx * 2
    );
    let length = shortWord >>> 8;
    let byte = shortWord & 0xff;
    if (length === 0) {
      const nextBits = Number(this.bits >> BigInt(64 - MAX_LENGTH));
      const found = findLongWord(
        this.buf,
        view.endOfShortWordsOffset,
        64 - view.shift,
        nextBits
      );
      length = found.length;
      byte = found.byte;
    }
    this.bits = (this.bits << BigInt(length)) & 0xffffffffffffffffn;
    this.numberOfBits -= length;
    return byte;
  }
}

export class CodedTextsDecoder {
  private readonly views: PrefixCodeView[];
  private readonly indexOffset: number;
  private readonly dataOffset: number;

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
    const indexSize = Math.ceil(count / TEXTS_IN_GROUP) * 4;
    this.dataOffset = this.indexOffset + indexSize;
  }

  at(index: number): string {
    if (index < 0 || index >= this.count) {
      throw new RangeError(`CodedTexts index out of bounds: ${index}`);
    }
    const group = Math.floor(index / TEXTS_IN_GROUP);
    const place = this.bytes.readUInt32LE(this.indexOffset + group * 4);
    const reader = new PrefixCodeReader(
      this.bytes,
      this.dataOffset + place,
      this.bytes.length
    );
    const startIdx = group * TEXTS_IN_GROUP;
    const textBytes: number[] = [];
    for (let cur = startIdx; cur <= index; cur++) {
      if (cur % TEXTS_IN_GROUP === 0) {
        textBytes.length = 0;
      } else {
        const prefixLen = reader.read(this.views[PREFIX_LENGTH_CODE]);
        if (prefixLen < textBytes.length) {
          textBytes.length = prefixLen;
        }
      }
      let prev = textBytes.length === 0 ? 0 : textBytes[textBytes.length - 1];
      for (;;) {
        const b = reader.read(this.views[CODE_BY_PREVIOUS_BYTE[prev]]);
        if (b === 0 || b === END_OF_STREAM) break;
        textBytes.push(b);
        prev = b;
      }
    }
    return Buffer.from(textBytes).toString('latin1');
  }
}
