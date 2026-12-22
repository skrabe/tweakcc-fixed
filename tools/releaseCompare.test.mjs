import { describe, expect, it } from 'vitest';
import { compareTexts } from './releaseCompare.mjs';

describe('compareTexts', () => {
  const compare = (stock, released, current) =>
    compareTexts([{ where: 'x', stock, released, current }]);

  it('reports an edit that no longer takes effect', () => {
    expect(compare('Original.', 'Edited.', 'Original.').lost).toHaveLength(1);
  });

  it('ignores texts that both versions send alike', () => {
    expect(compare('Original.', 'Edited.', 'Edited.')).toEqual({
      lost: [],
      different: [],
    });
  });

  it('lists other changes without calling them lost', () => {
    expect(compare('Run `ls`.', 'Run \\`ls\\`.', 'Run `ls`.')).toMatchObject({
      lost: [],
      different: [{ where: 'x' }],
    });
    expect(compare('Original.', 'Edited.', 'Edited again.').lost).toEqual([]);
    expect(compare('Original.', 'Original.', 'Edited.').lost).toEqual([]);
  });
});
