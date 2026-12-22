import { describe, expect, it } from 'vitest';
import {
  findBrokenPatches,
  readStatuses,
  readUnsupportedList,
} from './everyPatch.mjs';

const patches = [
  { id: 'themes', name: 'Themes' },
  { id: 'shimmer', name: 'Shimmer style' },
  { id: 'dream', name: 'Dream mode' },
];
const readme =
  "<details>\n<summary>1 patches don't work on X yet</summary>\n\n`shimmer`\n\n</details>\n\n`dream`";
const problemsFor = log =>
  findBrokenPatches({
    patches,
    statuses: readStatuses(log, patches),
    unsupported: readUnsupportedList(readme),
  });

describe('findBrokenPatches', () => {
  it('accepts working patches and the ones the README lists', () => {
    expect(
      problemsFor(
        '    ✓ Themes: 3 colors\n    ⊘ Shimmer style: not yet\n    ✓ Dream mode — flag'
      )
    ).toEqual(['dream: missing from the report']);
    expect(
      problemsFor(
        '    ✓ Themes: 3 colors\n    ⊘ Shimmer style: not yet\n    ✓ Dream mode: flag'
      )
    ).toEqual([]);
  });

  it('reports a patch that stopped working or is not mentioned at all', () => {
    expect(
      problemsFor('    ⊘ Themes: gone\n    ⊘ Shimmer style: not yet')
    ).toEqual([
      'themes: does not work: Themes: gone',
      'dream: missing from the report',
    ]);
  });

  it('reports a README entry that is out of date', () => {
    expect(
      problemsFor(
        '    ✓ Themes: a\n    ✓ Shimmer style: a\n    ✓ Dream mode: a'
      )
    ).toEqual([
      "shimmer: the README says it doesn't work, but: Shimmer style: a",
    ]);
  });

  it('reports a supported patch that is off, failed or only partly applied', () => {
    for (const mark of ['○', '✗', '⚠']) {
      expect(
        problemsFor(
          `    ${mark} Themes: x\n    ⊘ Shimmer style: a\n    ✓ Dream mode: a`
        )
      ).toEqual(['themes: does not work: Themes: x']);
    }
  });
});
