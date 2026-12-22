import { describe, expect, it } from 'vitest';
import { findMovedApart } from './lib/layout.mjs';

const PAGE = 16384;
const original = {
  codeOffset: 100 * PAGE,
  dataOffset: 300 * PAGE,
  sections: Array.from({ length: 28 }, (_, i) => ({
    offset: 1000 + i * 5000,
    size: 4000,
  })),
};
const patched = (sectionShift, codeShift, dataShift = codeShift) => ({
  codeOffset: original.codeOffset + codeShift,
  dataOffset: original.dataOffset + dataShift,
  sections: original.sections.map(({ offset, size }, i) => ({
    offset: i > 15 ? offset + sectionShift : offset,
    size: i === 15 ? size + 100 : size,
  })),
});

describe('findMovedApart', () => {
  it('accepts sections that move together with the code', () => {
    expect(findMovedApart(original, original)).toEqual([]);
    expect(findMovedApart(original, patched(PAGE, PAGE))).toEqual([]);
  });

  it('reports sections that end up closer to or further from the code', () => {
    const problems = findMovedApart(
      original,
      patched(PAGE - 3136, PAGE, PAGE - 3136)
    );
    expect(problems[0]).toContain('point at the wrong data');
    expect(problems).toHaveLength(1 + 12);
  });
});
