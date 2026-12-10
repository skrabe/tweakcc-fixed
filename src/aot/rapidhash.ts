const SECRET0 = 0x2d358dccaa6c78a5n;
const SECRET1 = 0x8bb84b93962eacc9n;
const SECRET2 = 0x4b33a62ed433d4a3n;
const MASK64 = 0xffffffffffffffffn;
const HASH_MASK = 0xffffff;

const rapidMix = (a: bigint, b: bigint): bigint => {
  const prod = (a & MASK64) * (b & MASK64);
  return ((prod & MASK64) ^ ((prod >> 64n) & MASK64)) & MASK64;
};

const avoidZero = (hash: number): number => {
  if (hash !== 0) return hash;
  return 0x800000;
};

const rapidhashBytes = (bytes: Uint8Array): bigint => {
  const len = bytes.length;
  const lenBig = BigInt(len);
  let seed = rapidMix(SECRET0, SECRET1) ^ lenBig;

  const read64 = (off: number): bigint => {
    let r = 0n;
    for (let i = 0; i < 8; i++) {
      r |= BigInt(bytes[off + i]) << BigInt(i * 8);
    }
    return r;
  };

  const read32 = (off: number): bigint =>
    BigInt(
      (bytes[off] |
        (bytes[off + 1] << 8) |
        (bytes[off + 2] << 16) |
        (bytes[off + 3] << 24)) >>>
        0
    );

  const readSmall = (off: number, k: number): bigint =>
    (BigInt(bytes[off]) << 56n) |
    (BigInt(bytes[off + (k >> 1)]) << 32n) |
    BigInt(bytes[off + k - 1]);

  let a: bigint;
  let b: bigint;

  if (len <= 16) {
    if (len >= 4) {
      const delta = len >= 8 ? 4 : 0;
      a = (read32(0) << 32n) | read32(len - 4);
      b = (read32(delta) << 32n) | read32(len - 4 - delta);
    } else if (len > 0) {
      a = readSmall(0, len);
      b = 0n;
    } else {
      a = 0n;
      b = 0n;
    }
  } else {
    let remaining = len;
    let off = 0;
    if (remaining > 48) {
      let see1 = seed;
      let see2 = seed;
      do {
        seed = rapidMix(read64(off) ^ SECRET0, read64(off + 8) ^ seed);
        see1 = rapidMix(read64(off + 16) ^ SECRET1, read64(off + 24) ^ see1);
        see2 = rapidMix(read64(off + 32) ^ SECRET2, read64(off + 40) ^ see2);
        off += 48;
        remaining -= 48;
      } while (remaining >= 48);
      seed ^= see1 ^ see2;
    }
    if (remaining > 16) {
      seed = rapidMix(read64(off) ^ SECRET2, read64(off + 8) ^ seed ^ SECRET1);
      if (remaining > 32) {
        seed = rapidMix(read64(off + 16) ^ SECRET2, read64(off + 24) ^ seed);
      }
    }
    a = read64(off + remaining - 16);
    b = read64(off + remaining - 8);
  }

  a ^= SECRET1;
  b ^= seed;
  const prod = (a & MASK64) * (b & MASK64);
  const aLo = prod & MASK64;
  const aHi = (prod >> 64n) & MASK64;
  return rapidMix(aLo ^ SECRET0 ^ lenBig, aHi ^ SECRET1);
};

export const isAllLatin1 = (text: string): boolean => {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 0xff) return false;
  }
  return true;
};

export const encodeAotStringBytes = (
  text: string
): { bytes: Buffer; is16Bit: boolean; length: number } => {
  if (isAllLatin1(text)) {
    const bytes = Buffer.allocUnsafe(text.length);
    for (let i = 0; i < text.length; i++) {
      bytes[i] = text.charCodeAt(i);
    }
    return { bytes, is16Bit: false, length: text.length };
  }
  const bytes = Buffer.allocUnsafe(text.length * 2);
  for (let i = 0; i < text.length; i++) {
    bytes.writeUInt16LE(text.charCodeAt(i), i * 2);
  }
  return { bytes, is16Bit: true, length: text.length };
};

export const computeWtfRapidHash24FromBytes = (bytes: Uint8Array): number =>
  avoidZero(Number(rapidhashBytes(bytes) & BigInt(HASH_MASK)));

export const computeWtfRapidHash24 = (text: string): number => {
  const { bytes } = encodeAotStringBytes(text);
  return computeWtfRapidHash24FromBytes(bytes);
};
