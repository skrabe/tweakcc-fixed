import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const aotInv = require('./aotInventory.cjs');
const aotEx = require('./aotExtractor.cjs');
const promptExtractor = require('../promptExtractor.js');

const tmpDirs = [];
const mkTmpDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tweakcc-aot-test-'));
  tmpDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
  }
});

const makeInventory = ({
  version = '2.1.340',
  patched = false,
  strings = [],
  assets = [],
} = {}) => ({
  format: aotInv.AOT_INVENTORY_FORMAT,
  version,
  platform: 'darwin',
  arch: 'arm64',
  patched,
  header: { formatVersion: 5, architecture: 0, imageForm: 1, functionCount: 1 },
  strings: strings.map((s, i) => (Array.isArray(s) ? s : [i, s, 0])),
  assets,
});

const testHelpers = () => ({
  classifyByCache: () => null,
  isHardExcluded: promptExtractor.isHardExcluded,
  looksLikeEnglishProse: promptExtractor.looksLikeEnglishProse,
  contentIsModelFacingShortPrompt:
    promptExtractor.contentIsModelFacingShortPrompt,
  lookupNewPromptAssignment: () => null,
  slotLiteralVerdict: () => null,
  ADMIT_FLOOR: promptExtractor.ADMIT_FLOOR,
  sha1Hex: promptExtractor.sha1Hex,
});

describe('aotInventory helpers', () => {
  it('detects compact bunaot01-inventory-v1 files synchronously', () => {
    const dir = mkTmpDir();
    const invPath = path.join(dir, 'aot-2.1.340.json');
    const jsPath = path.join(dir, 'cli-2.1.340.js');
    fs.writeFileSync(invPath, JSON.stringify(makeInventory()));
    fs.writeFileSync(jsPath, 'var x = "hello";\n');

    expect(aotInv.isAotInventoryFile(invPath)).toBe(true);
    expect(aotInv.isAotSourceFile(invPath)).toBe(true);
    expect(aotInv.isAotInventoryFile(jsPath)).toBe(false);
    expect(aotInv.isAotSourceFile(jsPath)).toBe(false);
  });

  it('splits templates containing nested template literals and quotes inside interpolations', () => {
    const text =
      'Prefix ${COND ? "alpha } beta" : `nested ${INNER || "default"}.`} Suffix';
    const sp = aotInv.splitTemplateByInterpolations(text);
    expect(sp).not.toBeNull();
    expect(sp.chunks).toEqual(['Prefix ', ' Suffix']);
    expect(sp.slots).toEqual([
      'COND ? "alpha } beta" : `nested ${INNER || "default"}.`',
    ]);
  });

  it('replaces template chunks across multi-piece interpolations without shifting slots', () => {
    const pieces = [
      'Old lead chunk is quite long here ${',
      '? "a" : "b"} Middle text stays ${',
      '} Old tail chunk gets updated cleanly.',
    ];
    const identifiers = ['0', '1'];
    const identifierMap = { 0: 'FLAG', 1: 'TARGET' };
    const updated = aotEx.applyTemplateEdits(
      pieces,
      identifiers,
      identifierMap,
      [
        {
          startChunk: 0,
          endChunk: 0,
          text: 'New lead chunk is quite long here ',
        },
        {
          startChunk: 2,
          endChunk: 2,
          text: ' New tail chunk got updated cleanly.',
        },
      ]
    );
    expect(updated).not.toBeNull();
    expect(updated.pieces).toEqual([
      'New lead chunk is quite long here ${',
      '? "a" : "b"} Middle text stays ${',
      '} New tail chunk got updated cleanly.',
    ]);
    expect(updated.identifiers).toEqual(identifiers);
    expect(updated.identifierMap).toEqual(identifierMap);
  });
});

describe('extractStringsFromAot', () => {
  it('refuses patched AOT inventories by default', () => {
    const inv = aotInv.loadAotInventory(
      (() => {
        const p = path.join(mkTmpDir(), 'aot.json');
        fs.writeFileSync(p, JSON.stringify(makeInventory({ patched: true })));
        return p;
      })()
    );
    expect(() =>
      aotEx.extractStringsFromAot(inv, {
        version: '2.1.340',
        helpers: testHelpers(),
      })
    ).toThrow(/patched Bun AOT/);
  });

  it('carries over exact prompts, detects edited plain prompts, folded templates, edited assets, and filters prev-bundle strings', () => {
    const dir = mkTmpDir();
    const prevInvPath = path.join(dir, 'aot-2.1.339.json');
    const curInvPath = path.join(dir, 'aot-2.1.340.json');

    const unchangedPlain =
      'Always read the target file before proposing any edits to its implementation.';
    const editedPlainOld =
      'Review the classification process and follow it carefully as described in the manual.';
    const editedPlainNew =
      'Review the classification process and follow it carefully, making sure you deny blocked actions, as described in the manual.';
    const foldedChunk0 =
      'Some tool results above were left out whole because they did not fit, and a line starting with "';
    const foldedChunk1 = '" stands in their place for the model to read.';
    const foldedNew = `${foldedChunk0}[Tool result left out:${foldedChunk1}`;
    const existingUi =
      'Press Ctrl+C twice to exit the interactive terminal session immediately.';
    const brandNewProse =
      'This session started in autonomous verification mode and every outgoing message must cite verified evidence from tool outputs rather than assumptions about prior turns. '.repeat(
        4
      );
    const oldAssetText =
      '# Artifact Design Guide\n\nUse crisp typography and balanced visual hierarchy.\nKeep layout proportions consistent across viewports.\n';
    const newAssetText =
      '# Artifact Design Guide\n\nUse crisp typography and balanced visual hierarchy.\nKeep layout proportions consistent across viewports.\nPrefer high contrast.\n';
    const movedAssetText =
      'Short markdown guide compiled straight into string constants by Bun AOT.';

    fs.writeFileSync(
      prevInvPath,
      JSON.stringify(
        makeInventory({
          version: '2.1.339',
          strings: [unchangedPlain, editedPlainOld, existingUi],
        })
      )
    );
    fs.writeFileSync(
      curInvPath,
      JSON.stringify(
        makeInventory({
          version: '2.1.340',
          strings: [
            unchangedPlain,
            editedPlainNew,
            foldedNew,
            movedAssetText,
            existingUi,
            brandNewProse,
          ],
          assets: [
            {
              name: '/$bunfs/root/SKILL-deadbeef.md.zst',
              isZst: true,
              text: newAssetText,
            },
          ],
        })
      )
    );

    const existingData = {
      version: '2.1.339',
      prompts: [
        {
          id: 'plain-unchanged',
          name: 'Plain Unchanged',
          description: '',
          pieces: [unchangedPlain],
          identifiers: [],
          identifierMap: {},
          version: '2.1.300',
        },
        {
          id: 'plain-edited',
          name: 'Plain Edited',
          description: '',
          pieces: [editedPlainOld],
          identifiers: [],
          identifierMap: {},
          version: '2.1.310',
        },
        {
          id: 'template-folded',
          name: 'Template Folded',
          description: '',
          pieces: [`${foldedChunk0}\${`, `}${foldedChunk1}`],
          identifiers: ['0'],
          identifierMap: { 0: 'MARKER' },
          version: '2.1.320',
        },
        {
          id: 'skill-design-guide',
          name: 'Skill Design Guide',
          description: '',
          pieces: [oldAssetText],
          identifiers: [],
          identifierMap: {},
          asset: '/$bunfs/root/SKILL-12345678.md.zst',
          version: '2.1.325',
        },
        {
          id: 'skill-inlined-asset',
          name: 'Skill Inlined Asset',
          description: '',
          pieces: [movedAssetText],
          identifiers: [],
          identifierMap: {},
          asset: '/$bunfs/root/guide-abcdef12.md',
          version: '2.1.325',
        },
        {
          id: 'removed-prompt',
          name: 'Removed Prompt',
          description: '',
          pieces: [
            'This entire prompt was completely deleted by Anthropic in the newer release.',
          ],
          identifiers: [],
          identifierMap: {},
          version: '2.1.300',
        },
      ],
    };

    const res = promptExtractor(curInvPath, 500, {
      existingData,
      version: '2.1.340',
      prevBundlePath: prevInvPath,
    });

    const byId = new Map(res.prompts.map(p => [p.id, p]));
    expect(byId.get('plain-unchanged')?.version).toBe('2.1.300');
    expect(byId.get('plain-edited')?.version).toBe('2.1.340');
    expect(byId.get('plain-edited')?.pieces).toEqual([editedPlainNew]);

    expect(byId.get('template-folded')?.version).toBe('2.1.340');
    expect(byId.get('template-folded')?.identifiers).toEqual([]);
    expect(byId.get('template-folded')?.pieces).toEqual([foldedNew]);

    expect(byId.get('skill-design-guide')?.version).toBe('2.1.340');
    expect(byId.get('skill-design-guide')?.asset).toBe(
      '/$bunfs/root/SKILL-deadbeef.md.zst'
    );
    expect(byId.get('skill-design-guide')?.pieces).toEqual([newAssetText]);

    expect(byId.get('skill-inlined-asset')?.version).toBe('2.1.325');
    expect(byId.get('skill-inlined-asset')?.asset).toBeUndefined();

    expect(byId.has('removed-prompt')).toBe(false);

    const anon = res.prompts.filter(p => !p.id);
    expect(anon.some(p => p.pieces[0] === brandNewProse)).toBe(true);
    expect(res.prompts.some(p => p.pieces[0] === existingUi)).toBe(false);
  });

  it('matches edited assets best-pair-first without cross-heading theft', () => {
    const dir = mkTmpDir();
    const curInvPath = path.join(dir, 'aot-2.1.340.json');

    const sharedLines = [
      '## When to offer Managed Agents',
      'Use tool definitions with strict schemas whenever possible.',
      'Prefer concise descriptions and explicit error recovery guidance.',
      'Always validate tool inputs before forwarding them to external services.',
    ].join('\n');
    const rubyOld = `# Tool Use - Ruby\n\n${sharedLines}\nUse the official Ruby SDK client.\n`;
    const rubyNewSc = `# Tool Use - Ruby\n\n${sharedLines}\nUse the official Ruby SDK v2 client.\n`;
    const tsOld = `# Tool Use - TypeScript\n\n${sharedLines}\nUse the official TypeScript SDK client.\n`;
    const tsNewAsset = `# Tool Use - TypeScript\n\n${sharedLines}\nUse the official TypeScript SDK v2 client.\n`;

    fs.writeFileSync(
      curInvPath,
      JSON.stringify(
        makeInventory({
          version: '2.1.340',
          strings: [rubyNewSc],
          assets: [
            {
              name: '/$bunfs/root/tool-use-a5448832.md.zst',
              isZst: true,
              text: tsNewAsset,
            },
          ],
        })
      )
    );

    const existingData = {
      version: '2.1.336',
      prompts: [
        {
          id: 'data-tool-use-reference-ruby',
          name: 'Tool Use Ruby',
          description: '',
          pieces: [rubyOld],
          identifiers: [],
          identifierMap: {},
          asset: '/$bunfs/root/tool-use-11111111.md.zst',
          version: '2.1.336',
        },
        {
          id: 'data-tool-use-reference-typescript',
          name: 'Tool Use TypeScript',
          description: '',
          pieces: [tsOld],
          identifiers: [],
          identifierMap: {},
          asset: '/$bunfs/root/tool-use-22222222.md.zst',
          version: '2.1.336',
        },
      ],
    };

    const res = promptExtractor(curInvPath, 500, {
      existingData,
      version: '2.1.340',
    });
    const byId = new Map(res.prompts.map(p => [p.id, p]));
    expect(byId.get('data-tool-use-reference-typescript')?.asset).toBe(
      '/$bunfs/root/tool-use-a5448832.md.zst'
    );
    expect(byId.get('data-tool-use-reference-typescript')?.pieces[0]).toContain(
      '# Tool Use - TypeScript'
    );
    expect(byId.get('data-tool-use-reference-ruby')?.asset).toBeUndefined();
    expect(byId.get('data-tool-use-reference-ruby')?.pieces[0]).toContain(
      '# Tool Use - Ruby'
    );
  });

  it('preserves template slots when only one chunk is edited instead of falsely folding', () => {
    const dir = mkTmpDir();
    const curInvPath = path.join(dir, 'aot-2.1.340.json');

    const editedChunk =
      ' and its own writes may have failed with "No space left on device" recently.';
    fs.writeFileSync(
      curInvPath,
      JSON.stringify(
        makeInventory({
          version: '2.1.340',
          strings: ['so ', editedChunk],
        })
      )
    );

    const existingData = {
      version: '2.1.336',
      prompts: [
        {
          id: 'tool-result-bash-output-no-space-clause',
          name: 'No space clause',
          description: '',
          pieces: [
            'so ${',
            '} and its own writes may have failed with "No space left on device".',
          ],
          identifiers: ['0'],
          identifierMap: { 0: 'DISK_DETAIL' },
          version: '2.1.336',
        },
      ],
    };

    const res = promptExtractor(curInvPath, 500, {
      existingData,
      version: '2.1.340',
    });
    const out = res.prompts.find(
      p => p.id === 'tool-result-bash-output-no-space-clause'
    );
    expect(out).toBeDefined();
    expect(out.identifiers).toEqual(['0']);
    expect(out.identifierMap).toEqual({ 0: 'DISK_DETAIL' });
    expect(out.pieces).toEqual(['so ${', `}${editedChunk}`]);
  });

  it('merges absorbed slots cleanly and splits divided chunks into fresh slots', () => {
    const dir = mkTmpDir();
    const curInvPath = path.join(dir, 'aot-2.1.340.json');

    const ch0 = 'Performs exact string replacements in files.\n\nUsage:';
    const foldedCh1Ch2 =
      'Follow the exact formatting rules carefully. Never add emojis unless asked.\n- Use `replace_all` for renaming strings across the file cleanly.';
    const splitHead =
      'Call once with all proposals (max 3). Use it whenever the user asks to turn a procedure into a skill. The prefix `';
    const splitTail =
      ':` does not say who owns a skill: both user and built-in skills appear under it, and the description decides which one is used.';

    fs.writeFileSync(
      curInvPath,
      JSON.stringify(
        makeInventory({
          version: '2.1.340',
          strings: [
            ch0,
            foldedCh1Ch2,
            'Header prose before split chunk.\n\n',
            splitHead,
            splitTail,
          ],
        })
      )
    );

    const existingData = {
      version: '2.1.336',
      prompts: [
        {
          id: 'tool-description-edit-sample',
          name: 'Edit sample',
          description: '',
          pieces: [
            `${ch0}\${`,
            '}Follow the exact formatting rules carefully. Never add emojis unless asked.${',
            '}\n- Use \\`replace_all\\` for renaming strings across the file cleanly.',
          ],
          identifiers: [0, 1],
          identifierMap: { 0: 'READ_BEFORE_EDIT_FN', 1: 'EXTRA_NOTE' },
          version: '2.1.336',
        },
        {
          id: 'tool-description-split-sample',
          name: 'Split sample',
          description: '',
          pieces: [
            'Header prose before split chunk.\n\n${',
            `}${splitHead}user${splitTail}`,
          ],
          identifiers: [0],
          identifierMap: { 0: 'CONDITIONAL_LEAD' },
          version: '2.1.336',
        },
      ],
    };

    const res = promptExtractor(curInvPath, 500, {
      existingData,
      version: '2.1.340',
    });

    const editOut = res.prompts.find(
      p => p.id === 'tool-description-edit-sample'
    );
    expect(editOut).toBeDefined();
    expect(editOut.identifiers).toEqual([0]);
    expect(editOut.identifierMap).toEqual({ 0: 'READ_BEFORE_EDIT_FN' });
    expect(editOut.pieces.join('')).not.toContain('EXTRA_NOTE');

    const splitOut = res.prompts.find(
      p => p.id === 'tool-description-split-sample'
    );
    expect(splitOut).toBeDefined();
    expect(splitOut.identifiers).toEqual([0, 1]);
    expect(splitOut.identifierMap).toEqual({
      0: 'CONDITIONAL_LEAD',
      1: 'TOOL_DESCRIPTION_SPLIT_SAMPLE_VAR_1',
    });
    expect(splitOut.pieces.join('')).toContain('The prefix \\`${');
    expect(splitOut.pieces.join('')).toContain('decides which one is used.');
  });

  it('finds exact matches past offset 8192, across saturated buckets, and for needles under 31 chars', () => {
    const needle = 'UNIQUE_MARKER_PAST_OFFSET_NINE_THOUSAND_XYZ_1234';
    const longText = `${'a'.repeat(9000)}${needle}${'b'.repeat(200)}`;
    const repeatedPrefix = '                ';
    const saturated = Array.from({ length: 45 }, (_, i) => ({
      cid: i + 10,
      text: `${repeatedPrefix}bucket item ${i} ${i === 42 ? 'TARGET_OVERFLOW_ENTRY_42_EXACT_MATCH' : 'other'}`,
    }));
    const entries = [
      { cid: 1, text: longText },
      { cid: 2, text: 'prefix 1234567short_twenty_char_hit suffix' },
      ...saturated,
    ];
    const idx = aotEx.buildSubstringIndex(entries);

    expect(aotEx.findSuperstrings(needle, idx).map(e => e.cid)).toEqual([1]);
    expect(
      aotEx
        .findSuperstrings(
          `${repeatedPrefix}bucket item 42 TARGET_OVERFLOW_ENTRY_42_EXACT_MATCH`,
          idx
        )
        .map(e => e.cid)
    ).toEqual([52]);
    expect(
      aotEx.findSuperstrings('short_twenty_char_hit', idx).map(e => e.cid)
    ).toEqual([2]);
  });

  it('does not suppress modified new prose sharing a 32-char prefix with a previous string and skips non-prompt assets', () => {
    const dir = mkTmpDir();
    const prevInvPath = path.join(dir, 'aot-2.1.339.json');
    const curInvPath = path.join(dir, 'aot-2.1.340.json');

    const sharedPrefix =
      'When handling tool output in this mode, always preserve verbatim errors';
    const oldProse = `${sharedPrefix} and stop immediately without retrying the command.`;
    const newProse =
      `${sharedPrefix} and summarize the root cause clearly for the user. `.repeat(
        6
      );
    const umdBundle = `(function(root,factory){if(typeof module==="object"){module.exports=factory()}})(this,function(){return ${'"x"'.repeat(800)}});`;
    const longSingleLineProse = `${'Always inspect the host environment and return an accurate explanation before taking irreversible actions on user repositories. '.repeat(20)}`;

    fs.writeFileSync(
      prevInvPath,
      JSON.stringify(
        makeInventory({
          version: '2.1.339',
          strings: [oldProse],
        })
      )
    );
    fs.writeFileSync(
      curInvPath,
      JSON.stringify(
        makeInventory({
          version: '2.1.340',
          strings: [newProse, umdBundle, longSingleLineProse],
          assets: [
            {
              name: '/$bunfs/root/profile_check-deadbeef.py.zst',
              isZst: true,
              text: 'import sys\nprint("helper script")\n',
            },
            {
              name: '/$bunfs/root/CHANGELOG-deadbeef.md.zst',
              isZst: true,
              text: '# Changelog\n\n## 2.1.340\n- fixed\n\n## 2.1.339\n- added\n\n## 2.1.338\n- changed\n',
            },
            {
              name: '/$bunfs/root/SKILL-deadbeef.md.zst',
              isZst: true,
              text: '# New Skill\n\nAlways verify outputs before reporting completion.\n',
            },
          ],
        })
      )
    );

    const res = promptExtractor(curInvPath, 500, {
      existingData: { version: '2.1.339', prompts: [] },
      version: '2.1.340',
      prevBundlePath: prevInvPath,
    });
    expect(res.prompts.some(p => p.pieces[0] === newProse)).toBe(true);
    expect(res.prompts.some(p => p.pieces[0] === longSingleLineProse)).toBe(
      true
    );
    expect(res.prompts.some(p => p.pieces[0] === umdBundle)).toBe(false);
    expect(
      res.prompts.some(p => p.asset?.includes('profile_check-deadbeef.py.zst'))
    ).toBe(false);
    expect(
      res.prompts.some(p => p.asset?.includes('CHANGELOG-deadbeef.md.zst'))
    ).toBe(false);
    expect(
      res.prompts.some(p => p.asset?.includes('SKILL-deadbeef.md.zst'))
    ).toBe(true);
  });
});
