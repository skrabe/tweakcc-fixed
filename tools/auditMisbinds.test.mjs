import { beforeAll, describe, expect, it } from 'vitest';
import { alignedSlots, alignFoldedSlots } from './auditMisbinds.mjs';
import { loadMatcherCore } from './checkBakedIdentifiers.mjs';

let core;

beforeAll(async () => {
  core = await loadMatcherCore();
});

describe('auditMisbinds: alignedSlots and alignFoldedSlots', () => {
  it('aligns surviving slots when Bun AOT constant-folds a middle slot', () => {
    const upstream = {
      pieces: ['Intro ${', '} middle ${', '} guidance.${', '}\nOutro tail.'],
      identifiers: [0, 1, 2],
    };
    const ours = {
      pieces: [
        'Intro ${',
        '} middle ${',
        '} guidance.\nFolded constant prose here.\nOutro tail.',
      ],
      identifiers: [0, 1],
    };
    expect(alignedSlots(core, ours, upstream, '2.1.340')).toEqual({
      slots: { 0: '0', 1: '1' },
      how: 'folded',
    });
  });

  it('maps renumbered surviving slots so a mis-bind is still caught', () => {
    const upstream = {
      pieces: ['Header ${', '} middle ${', '} end ${', '} done.'],
      identifiers: [0, 1, 2],
    };
    const ours = {
      pieces: ['Header Constant text middle ${', '} end ${', '} done.'],
      identifiers: [5, 7],
    };
    expect(alignedSlots(core, ours, upstream, '2.1.340')).toEqual({
      slots: { 1: '5', 2: '7' },
      how: 'folded',
    });
  });

  it('rejects folded alignment when a live slot in ours would be dropped', () => {
    const upstream = {
      pieces: ['Start ${', '}\n', 'end'],
      identifiers: [0],
    };
    const ours = {
      pieces: ['Start folded\n${', '} end'],
      identifiers: [0],
    };
    expect(alignFoldedSlots(core, ours, upstream, '2.1.340')).toBeNull();
  });

  it('rejects folded alignment when adjacent folded slots have no separating text', () => {
    const upstream = {
      pieces: ['Start ${', '}${', '} tail ${', '} done'],
      identifiers: [0, 1, 2],
    };
    const ours = {
      pieces: ['Start folded text tail ${', '} done'],
      identifiers: [2],
    };
    expect(alignFoldedSlots(core, ours, upstream, '2.1.340')).toBeNull();
  });
});
