const MAGIC = Buffer.from('BUNAOT01', 'latin1');
const SECTION_COUNTS = new Map([
  [5, 27],
  [6, 28],
]);
const FIRST_SECTION = 112;
const TABLES = 22;
const TABLES_MAGIC = 0x44505943;
const PAGE = 16384;
const MAY_CHANGE_SIZE = new Set([12, 13, 15]);
const FIRST_FIXED_SECTION = 16;

const readAt = (binary, at) => {
  const size = binary.length - at;
  const isInside = (offset, length) => offset >= 0 && offset + length <= size;
  if (!isInside(0, 1024)) return null;
  const u32 = offset => binary.readUInt32LE(at + offset);
  const u64 = offset => Number(binary.readBigUInt64LE(at + offset));
  const version = u32(72);
  const count = SECTION_COUNTS.get(version);
  if (count === undefined) return null;
  const codeOffset = u64(40);
  const codeSize = u64(48);
  const sections = Array.from({ length: count }, (_, i) => ({
    offset: u32(FIRST_SECTION + i * 8),
    size: u32(FIRST_SECTION + 4 + i * 8),
  }));
  const isInOrder = sections.every(
    ({ offset, size: length }, i) =>
      offset >= FIRST_SECTION + count * 8 &&
      offset % 16 === 0 &&
      offset + length <= (sections[i + 1]?.offset ?? codeOffset)
  );
  if (!isInOrder || !isInside(codeOffset, codeSize)) return null;
  const tables = sections[TABLES];
  if (tables.size < 256 || u32(tables.offset) !== TABLES_MAGIC) return null;
  const counts = FIRST_SECTION + count * 8;
  return {
    version,
    codeOffset,
    codeSize,
    sections,
    dataFromTables: tables.offset + u32(tables.offset + 132),
    dataFromCode: codeOffset + u32(counts + 40),
    dataSize: u32(counts + 44),
  };
};

export const readLayout = binary => {
  const found = [];
  for (
    let at = binary.indexOf(MAGIC);
    at !== -1;
    at = binary.indexOf(MAGIC, at + 1)
  ) {
    const layout = readAt(binary, at);
    if (layout) found.push(layout);
  }
  if (found.length !== 1) {
    throw new Error(
      `expected one compiled program in a known format, found ${found.length}`
    );
  }
  return found[0];
};

const findOwnProblems = (name, layout) => {
  const { codeOffset, codeSize, dataFromTables, dataFromCode, dataSize } =
    layout;
  return [
    dataFromTables !== dataFromCode &&
      `${name}: the program tables point at the wrong data`,
    dataFromCode + dataSize > codeOffset + codeSize &&
      `${name}: the data does not fit in the program`,
  ].filter(Boolean);
};

export const findLayoutProblems = (original, patched) => {
  const problems = [
    ...findOwnProblems('original', original),
    ...findOwnProblems('patched', patched),
  ];
  if (original.version !== patched.version) {
    return [...problems, 'the format version changed'];
  }
  const shift = patched.codeOffset - original.codeOffset;
  if (shift % PAGE !== 0) problems.push('the code moved by part of a page');
  for (const [i, before] of original.sections.entries()) {
    const now = patched.sections[i];
    if (before.size !== now.size && !MAY_CHANGE_SIZE.has(i)) {
      problems.push(`section ${i} changed size`);
    }
    if (i >= FIRST_FIXED_SECTION && now.offset - before.offset !== shift) {
      problems.push(`section ${i} moved by a different distance than the code`);
    }
  }
  return problems;
};
