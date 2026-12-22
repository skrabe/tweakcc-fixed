const MAGIC = Buffer.from('BUNAOT01', 'latin1');
const SECTION_COUNT = 28;
const PROGRAM_TABLES = 22;
const DATA_DISTANCE_FIELD = 132;

const readAt = (binary, at) => {
  const codeOffset = Number(binary.readBigUInt64LE(at + 40));
  const sections = Array.from({ length: SECTION_COUNT }, (_, i) => ({
    offset: binary.readUInt32LE(at + 112 + i * 8),
    size: binary.readUInt32LE(at + 116 + i * 8),
  }));
  const isOrdered = sections.every(
    ({ offset, size }, i) =>
      offset > 0 && offset + size <= (sections[i + 1]?.offset ?? codeOffset)
  );
  if (!isOrdered || at + codeOffset > binary.length) return null;
  const tables = sections[PROGRAM_TABLES].offset;
  return {
    codeOffset,
    sections,
    dataOffset: tables + binary.readUInt32LE(at + tables + DATA_DISTANCE_FIELD),
  };
};

export const readLayout = binary => {
  for (
    let at = binary.indexOf(MAGIC);
    at !== -1;
    at = binary.indexOf(MAGIC, at + 1)
  ) {
    const layout = readAt(binary, at);
    if (layout) return layout;
  }
  throw new Error('the compiled program was not found');
};

export const findMovedApart = (original, patched) => {
  const problems = [];
  const distance = (layout, offset) => layout.codeOffset - offset;
  if (
    distance(original, original.dataOffset) !==
    distance(patched, patched.dataOffset)
  ) {
    problems.push('the program tables point at the wrong data');
  }
  for (let i = SECTION_COUNT - 1; i >= 0; i--) {
    const [before, now] = [original.sections[i], patched.sections[i]];
    if (before.size !== now.size) break;
    if (distance(original, before.offset) !== distance(patched, now.offset)) {
      problems.push(`section ${i} moved by a different distance than the code`);
    }
  }
  return problems;
};
