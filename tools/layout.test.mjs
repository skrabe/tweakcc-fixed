import { describe, expect, it } from 'vitest';
import { findLayoutProblems, readLayout } from './lib/layout.mjs';

const PAGE = 16384;
const COUNTS = { 5: 27, 6: 28 };
const DATA = 5000;

const build = ({
  version = 6,
  textSize = 5000,
  padding = 0,
  shiftTables = 0,
  dataInHeader = DATA,
  sizes = {},
} = {}) => {
  const count = COUNTS[version] ?? 28;
  const sections = [];
  let cursor = 640;
  for (let i = 0; i < count; i++) {
    if (i === 16) cursor += padding;
    if (i === 25) cursor = Math.ceil(cursor / PAGE) * PAGE;
    const size = sizes[i] ?? (i === 13 ? textSize : i === 22 ? 512 : 160);
    sections.push({ offset: cursor, size });
    cursor = Math.ceil((cursor + size) / 16) * 16;
  }
  const codeOffset = Math.ceil(cursor / PAGE) * PAGE;
  const image = Buffer.alloc(codeOffset + PAGE);
  image.write('BUNAOT01', 0, 'latin1');
  image.writeBigUInt64LE(BigInt(codeOffset), 40);
  image.writeBigUInt64LE(BigInt(PAGE), 48);
  image.writeUInt32LE(version, 72);
  for (const [i, { offset, size }] of sections.entries()) {
    image.writeUInt32LE(offset, 112 + i * 8);
    image.writeUInt32LE(size, 116 + i * 8);
  }
  const counts = 112 + count * 8;
  image.writeUInt32LE(dataInHeader, counts + 40);
  image.writeUInt32LE(64, counts + 44);
  const tables = sections[22].offset;
  image.writeUInt32LE(0x44505943, tables);
  image.writeUInt32LE(codeOffset + DATA - tables + shiftTables, tables + 132);
  return image;
};

const compare = (original, patched) =>
  findLayoutProblems(readLayout(original), readLayout(patched));

describe('readLayout', () => {
  it('reads both known formats', () => {
    expect(readLayout(build({ version: 5 })).sections).toHaveLength(27);
    expect(readLayout(build({ version: 6 })).sections).toHaveLength(28);
  });

  it('skips lookalikes before and after the program', () => {
    const lookalike = Buffer.alloc(2048);
    lookalike.write('BUNAOT01', 100, 'latin1');
    const binary = Buffer.concat([
      lookalike,
      build(),
      Buffer.from('some text BUNAOT01'),
    ]);
    expect(readLayout(binary)).toEqual(readLayout(build()));
  });

  it('refuses formats it does not know and more than one program', () => {
    expect(() => readLayout(build({ version: 7 }))).toThrow('found 0');
    expect(() => readLayout(Buffer.concat([build(), build()]))).toThrow(
      'found 2'
    );
  });
});

describe('findLayoutProblems', () => {
  const original = build();
  const roomy = build({ textSize: 5000, padding: 0 });

  it('accepts a program whose parts kept their distances', () => {
    expect(compare(original, roomy)).toEqual([]);
    const grown = PAGE * 2;
    expect(compare(original, build({ textSize: 5000 + grown }))).toEqual([]);
  });

  it('reports parts that moved by a different distance than the code', () => {
    const problems = compare(original, build({ textSize: 5000 + 0xc40 }));
    expect(problems).toContain(
      'section 22 moved by a different distance than the code'
    );
    expect(problems).toHaveLength(25 - 16);
  });

  it('checks the data address inside each program', () => {
    expect(compare(original, build({ shiftTables: -0xc40 }))).toEqual([
      'patched: the program tables point at the wrong data',
    ]);
    expect(compare(original, build({ dataInHeader: DATA + 16 }))).toEqual([
      'patched: the program tables point at the wrong data',
    ]);
    expect(compare(build({ shiftTables: 16 }), original)).toEqual([
      'original: the program tables point at the wrong data',
    ]);
  });

  it('reports a section that should not change size', () => {
    expect(compare(original, build({ sizes: { 27: 176 } }))).toEqual([
      'section 27 changed size',
    ]);
  });
});
