import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AOT_BASELINES_FORMAT,
  buildAotBaselines,
} from './buildAotBaselines.mjs';
import {
  extractInlineAnchorLiterals,
  looksLikeEmbeddedCode,
  parseInlineAnchor,
  runAotBumpDiff,
  sha256Hex,
  verifyBaselineStrictInIndex,
} from './aotBumpDiff.mjs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  buildAotInventoryIndex,
  loadAotInventory,
} = require('./lib/aotInventory.cjs');
import { mergeWaveOutputs } from './mergeWaveOutput.mjs';

const tempDirs = [];
const makeTmp = prefix => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
};

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

const writeMd = (dir, id, body) => {
  fs.writeFileSync(
    path.join(dir, `${id}.md`),
    `<!--\nname: ${id}\ndescription: test\nccVersion: 2.1.340\n-->\n\n${body}\n`,
    'utf8'
  );
};

const writeInv = (
  filePath,
  {
    version = '2.1.341',
    platform = 'darwin',
    arch = 'arm64',
    strings = [],
    assets = [],
  }
) => {
  fs.writeFileSync(
    filePath,
    JSON.stringify({
      format: 'bunaot01-inventory-v1',
      version,
      platform,
      arch,
      patched: false,
      header: {
        formatVersion: 5,
        architecture: 0,
        imageForm: 1,
        functionCount: 10,
      },
      stringConstants: strings.map((text, idx) => ({
        cid: idx + 1,
        text,
        isAtom: false,
        hasIdentifierNumber: false,
        isPlaced: false,
      })),
      assets,
    }),
    'utf8'
  );
};

describe('buildAotBaselines + aotBumpDiff + mergeWaveOutputs', () => {
  it('builds compact baselines with platform-scoped unmodifiedClaims and identifies pristine stubs', () => {
    const dir = makeTmp('aot-baselines-');
    const sharedChunk = 'Shared instruction chunk present in two prompts.';
    const uniqueText = 'Original prompt text that user trimmed aggressively.';
    const untouchedText = 'Untouched prompt text that stays pristine.';

    writeMd(dir, 'p-mod', 'Trimmed.');
    writeMd(dir, 'p-pristine', untouchedText);
    writeMd(dir, 'p-shared-mod', 'Edited ${VAR_0}');

    const catalogPrompts = [
      {
        id: 'p-mod',
        name: 'Mod',
        pieces: [uniqueText],
        identifiers: [],
        identifierMap: {},
      },
      {
        id: 'p-pristine',
        name: 'Pristine',
        pieces: [untouchedText],
        identifiers: [],
        identifierMap: {},
      },
      {
        id: 'p-shared-mod',
        name: 'Shared Mod',
        pieces: [sharedChunk + ' ${', '}'],
        identifiers: [1],
        identifierMap: { 1: 'VAR_0' },
      },
      {
        id: 'p-shared-unmod',
        name: 'Shared Unmod',
        pieces: [sharedChunk + ' ${', '}'],
        identifiers: [1],
        identifierMap: { 1: 'VAR_0' },
        platforms: ['darwin'],
      },
    ];

    const { manifest, stats, pristineFilesToPrune } = buildAotBaselines({
      catalogPrompts,
      ccVersion: '2.1.340',
      setDir: dir,
    });
    expect(manifest.format).toBe(AOT_BASELINES_FORMAT);
    expect(stats.modifiedCount).toBe(2);
    expect(stats.pristineCount).toBe(1);
    expect(pristineFilesToPrune).toEqual(['p-pristine.md']);
    expect(
      manifest.unmodifiedClaims.some(
        c =>
          c.text.includes(sharedChunk) &&
          c.owners.some(
            o => o.id === 'p-shared-unmod' && o.platforms?.[0] === 'darwin'
          )
      )
    ).toBe(true);
  });

  it('catches changed asset body, changed unchanged template chunk, wire reopening, and merges wave outputs atomically', () => {
    const root = makeTmp('aot-diff-');
    const setDir = path.join(root, 'lcc');
    const ovDir = path.join(root, 'overlay');
    const wireOld = path.join(root, 'wire-old');
    const wireNew = path.join(root, 'wire-new');
    const waveDir = path.join(root, 'wave-out');
    fs.mkdirSync(setDir, { recursive: true });
    fs.mkdirSync(ovDir, { recursive: true });
    fs.mkdirSync(wireOld, { recursive: true });
    fs.mkdirSync(wireNew, { recursive: true });
    fs.mkdirSync(waveDir, { recursive: true });

    const unchangedPlain =
      'Plain unchanged prompt that survives intact across bumps.';
    const tplChunk0 = 'Template chunk zero modified by user override.';
    const tplChunk1 = 'Template chunk one kept intact by user override.';
    const assetOld =
      '# Skill Doc\nOld original body of embedded markdown asset.';
    const assetNew =
      '# Skill Doc\nUpstream changed body of embedded markdown asset.';
    const reopenedStr = 'Short reminder newly sent in messages block.';
    const newBloatStr =
      'IMPORTANT: Always verify every detail thoroughly and never skip this newly added model instruction.';
    const newMustDirectiveStr =
      'pages whole. For a longer one you MUST use the';

    writeMd(setDir, 'p-unchanged', 'Trimmed unchanged.');
    writeMd(setDir, 'p-tpl-drift', 'Trimmed chunk zero ${VAR_0}' + tplChunk1);
    writeMd(setDir, 'p-asset-drift', '# Skill Doc\nTrimmed asset.');
    writeMd(setDir, 'p-gone', 'Trimmed gone.');
    fs.writeFileSync(
      path.join(ovDir, '.base-hashes.json'),
      JSON.stringify({ 'p-unchanged.md': 'stale-hash' })
    );

    fs.writeFileSync(
      path.join(setDir, 'baselines.json'),
      JSON.stringify({
        format: AOT_BASELINES_FORMAT,
        ccVersion: '2.1.340',
        prompts: [
          {
            id: 'p-unchanged',
            name: 'Unchanged',
            pieces: [unchangedPlain],
            identifiers: [],
            identifierMap: {},
            version: '2.1.340',
          },
          {
            id: 'p-tpl-drift',
            name: 'Tpl Drift',
            pieces: [tplChunk0 + '${', '}' + tplChunk1],
            identifiers: [1],
            identifierMap: { 1: 'VAR_0' },
            version: '2.1.340',
          },
          {
            id: 'p-asset-drift',
            name: 'Asset Drift',
            pieces: [assetOld],
            identifiers: [],
            identifierMap: {},
            version: '2.1.340',
            asset: '/$bunfs/root/skill-doc.md.zst',
          },
          {
            id: 'p-gone',
            name: 'Gone',
            pieces: [
              'Completely deleted prompt text that no longer exists anywhere in binary.',
            ],
            identifiers: [],
            identifierMap: {},
            version: '2.1.340',
          },
        ],
        unmodifiedClaims: [],
      })
    );

    const skipsPath = path.join(root, 'reviewed-skips.json');
    fs.writeFileSync(
      skipsPath,
      JSON.stringify({
        [sha256Hex(reopenedStr)]: {
          observedContext: 'binary-only',
          ccVersion: '2.1.340',
          reason: 'unused-earlier',
        },
      })
    );

    const prevInv = path.join(root, 'prev.json');
    const newInv = path.join(root, 'new.json');
    writeInv(prevInv, {
      version: '2.1.340',
      strings: [unchangedPlain, tplChunk0, tplChunk1, reopenedStr],
      assets: [
        { name: '/$bunfs/root/skill-doc.md.zst', isZst: true, text: assetOld },
      ],
    });
    writeInv(newInv, {
      version: '2.1.341',
      strings: [
        unchangedPlain,
        tplChunk0,
        'Template chunk one upstream edited this tail!',
        reopenedStr,
        newBloatStr,
        newMustDirectiveStr,
      ],
      assets: [
        { name: '/$bunfs/root/skill-doc.md.zst', isZst: true, text: assetNew },
      ],
    });

    fs.writeFileSync(
      path.join(wireOld, 'req-001.json'),
      JSON.stringify({
        tools: [{ name: 'Read', description: 'Read a file from disk.' }],
        system: [{ type: 'text', text: 'Core system prompt.' }],
        messages: [],
      })
    );
    fs.writeFileSync(
      path.join(wireNew, 'req-001.json'),
      JSON.stringify({
        tools: [{ name: 'Read', description: 'Read a file from disk.' }],
        system: [{ type: 'text', text: 'Core system prompt.' }],
        messages: [
          {
            role: 'user',
            content: `<system-reminder>${reopenedStr}</system-reminder>`,
          },
        ],
      })
    );

    const report = runAotBumpDiff({
      setDir,
      inventoryPaths: [newInv],
      prevInventoryPaths: [prevInv],
      wireNewDir: wireNew,
      wireOldDir: wireOld,
      reviewedSkipsPath: skipsPath,
      overlayDir: ovDir,
    });

    expect(report.drift.unchangedCount).toBe(1);
    expect(report.drift.drifted.map(d => d.id).sort()).toEqual([
      'p-asset-drift',
      'p-tpl-drift',
    ]);
    expect(report.drift.gone.map(g => g.id)).toEqual(['p-gone']);
    expect(report.overlayDrift).toHaveLength(1);
    expect(report.overlayDrift[0].status).toBe('base-changed');

    const reopenedHit = report.newBloat.find(b => b.text === reopenedStr);
    expect(reopenedHit?.onWire).toBe(true);
    expect(reopenedHit?.wireContext).toBe('wire-messages');
    expect(reopenedHit?.reopenedFromSkip).toBe(true);
    expect(report.newBloat.some(b => b.text === newBloatStr)).toBe(true);
    expect(report.newBloat.some(b => b.text === newMustDirectiveStr)).toBe(
      true
    );

    fs.writeFileSync(
      path.join(waveDir, '01-archive.json'),
      JSON.stringify({ action: 'archive', id: 'p-gone' })
    );
    fs.writeFileSync(
      path.join(waveDir, '02-new-trim.json'),
      JSON.stringify({
        action: 'update',
        id: 'p-new-bloat',
        markdown:
          '<!--\nname: New Bloat\nccVersion: 2.1.341\n-->\n\nConcise.\n',
        baseline: {
          id: 'p-new-bloat',
          name: 'New Bloat',
          pieces: [newBloatStr],
          identifiers: [],
          identifierMap: {},
        },
      })
    );
    fs.writeFileSync(
      path.join(waveDir, '03-skip.json'),
      JSON.stringify({
        action: 'skip',
        hash: sha256Hex(reopenedStr),
        observedContext: 'wire-messages',
        reason: 'keep-as-is',
      })
    );

    const merged = mergeWaveOutputs({
      setDir,
      waveDir,
      reviewedSkipsPath: skipsPath,
      targetVersion: '2.1.341',
    });
    expect(merged.updated).toBe(1);
    expect(merged.archived).toBe(1);
    expect(merged.skippedRecorded).toBe(1);
    expect(fs.existsSync(path.join(setDir, 'p-gone.md'))).toBe(false);
    expect(fs.existsSync(path.join(setDir, 'p-new-bloat.md'))).toBe(true);
    const updatedBaselines = JSON.parse(
      fs.readFileSync(path.join(setDir, 'baselines.json'), 'utf8')
    );
    expect(updatedBaselines.ccVersion).toBe('2.1.341');
    expect(updatedBaselines.prompts.some(p => p.id === 'p-new-bloat')).toBe(
      true
    );
    expect(updatedBaselines.prompts.some(p => p.id === 'p-gone')).toBe(false);
    const updatedSkips = JSON.parse(fs.readFileSync(skipsPath, 'utf8'));
    expect(updatedSkips[sha256Hex(reopenedStr)].observedContext).toBe(
      'wire-messages'
    );
  });

  it('hands shared fragments back to the original when an edit is reverted', () => {
    const setDir = makeTmp('aot-revert-');
    const waveDir = makeTmp('aot-revert-wave-');
    const shared = 'Fragment that two prompts have in common.';
    const own = 'Fragment that only the reverted prompt uses.';
    const prompt = (id, pieces) => ({
      id,
      name: id,
      description: '',
      pieces,
      identifiers: [1],
      identifierMap: { 1: 'VAR_0' },
      version: '2.1.340',
    });
    writeMd(setDir, 'p-kept', 'Shorter ${VAR_0}');
    writeMd(setDir, 'p-reverted', '${VAR_0}');
    fs.writeFileSync(
      path.join(setDir, 'baselines.json'),
      JSON.stringify({
        format: 'aot-baselines-v1',
        ccVersion: '2.1.340',
        prompts: [
          prompt('p-kept', [`${shared}\${`, '}']),
          prompt('p-reverted', [`${shared}\${`, `}${own}`]),
        ],
        unmodifiedClaims: [],
      })
    );
    fs.writeFileSync(
      path.join(waveDir, 'r.json'),
      JSON.stringify([{ action: 'revert', id: 'p-reverted' }])
    );
    const merged = mergeWaveOutputs({ setDir, waveDir });
    expect(merged.reverted).toBe(1);
    expect(fs.existsSync(path.join(setDir, 'p-reverted.md'))).toBe(false);
    const next = JSON.parse(
      fs.readFileSync(path.join(setDir, 'baselines.json'), 'utf8')
    );
    expect(next.prompts.map(p => p.id)).toEqual(['p-kept']);
    expect(next.unmodifiedClaims.map(c => c.text)).toContain(shared);
    for (const claim of next.unmodifiedClaims) {
      expect(claim.text).not.toContain(own);
      expect(claim.owners).toEqual([{ id: 'p-reverted' }]);
    }
  });

  it('protects short shared prompts too when an edit is reverted', () => {
    const setDir = makeTmp('aot-revert-short-');
    const waveDir = makeTmp('aot-revert-short-wave-');
    const prompt = id => ({
      id,
      name: id,
      description: '',
      pieces: ['Use grep.'],
      identifiers: [],
      identifierMap: {},
      version: '2.1.340',
    });
    writeMd(setDir, 'p-kept', 'Use find.');
    writeMd(setDir, 'p-reverted', 'Grep.');
    fs.writeFileSync(
      path.join(setDir, 'baselines.json'),
      JSON.stringify({
        format: 'aot-baselines-v1',
        ccVersion: '2.1.340',
        prompts: [prompt('p-kept'), prompt('p-reverted')],
        unmodifiedClaims: [],
      })
    );
    fs.writeFileSync(
      path.join(waveDir, 'r.json'),
      JSON.stringify({ action: 'revert', id: 'p-reverted' })
    );
    mergeWaveOutputs({ setDir, waveDir });
    const next = JSON.parse(
      fs.readFileSync(path.join(setDir, 'baselines.json'), 'utf8')
    );
    expect(next.unmodifiedClaims).toEqual([
      { text: 'Use grep.', owners: [{ id: 'p-reverted' }] },
    ]);
  });

  it('rejects dense minified JS while keeping long prose containing return', () => {
    const prose =
      'When summarizing changes, return a concise summary of the files modified and highlight any breaking changes for the user without repeating raw diffs. '.repeat(
        4
      );
    const js =
      'function a(b){const c=1;let d=2;return typeof b==="object"?c+d:0}const e=()=>{try{a()}catch(x){return null}};module.exports={a,e};';
    expect(looksLikeEmbeddedCode(prose)).toBe(false);
    expect(looksLikeEmbeddedCode(js)).toBe(true);
  });

  it('parses inlineBlobAnchor YAML block scalars, embedded quotes, and escaped unicode identically to AOT apply', () => {
    const singleQuotedWithDouble = [
      '<!--',
      "name: 'Inline bullets'",
      "inlineBlobAnchor: '[$\\w]+=\\[\"All text you output outside of tool use is displayed to the user'",
      'inlineBlobKind: array',
      '-->',
      '',
      'body',
    ].join('\n');
    const anchor1 = parseInlineAnchor(singleQuotedWithDouble);
    expect(anchor1).toBe(
      '[$\\w]+=\\["All text you output outside of tool use is displayed to the user'
    );
    expect(extractInlineAnchorLiterals(anchor1)).toEqual([
      'All text you output outside of tool use is displayed to the user',
    ]);

    const doubleQuotedUnicode = [
      '<!--',
      "name: 'Inline subagent'",
      'inlineBlobAnchor: "`Do not duplicate this agent\\\\\'s work \\\\\\\\u2014 avoid working with the same files"',
      "inlineBlobKind: 'template'",
      '-->',
      '',
      'body',
    ].join('\n');
    const anchor2 = parseInlineAnchor(doubleQuotedUnicode);
    expect(extractInlineAnchorLiterals(anchor2)).toEqual([
      "Do not duplicate this agent's work \u2014 avoid working with the same files",
    ]);

    const foldedScalar = [
      '<!--',
      "name: 'Inline folded'",
      'inlineBlobAnchor: >-',
      '  `Long folded anchor prefix across',
      '  multiple lines in YAML frontmatter',
      "inlineBlobKind: 'template'",
      '-->',
      '',
      'body',
    ].join('\n');
    const anchor3 = parseInlineAnchor(foldedScalar);
    expect(anchor3).toBe(
      '`Long folded anchor prefix across multiple lines in YAML frontmatter'
    );
    expect(extractInlineAnchorLiterals(anchor3)).toEqual([
      'Long folded anchor prefix across multiple lines in YAML frontmatter',
    ]);

    const literalScalar = [
      '<!--',
      "name: 'Inline literal'",
      'inlineBlobAnchor: |-',
      '  `Literal block anchor value here',
      "inlineBlobKind: 'template'",
      '-->',
      '',
      'body',
    ].join('\n');
    const anchor4 = parseInlineAnchor(literalScalar);
    expect(extractInlineAnchorLiterals(anchor4)).toEqual([
      'Literal block anchor value here',
    ]);
  });

  it('handles escaped backslashes, short-chunk templates, AOT-folded chunks, and dead ternary branches while strictly catching real drift', () => {
    const dir = makeTmp('aot-strict-');
    const invPath = path.join(dir, 'inv.json');
    const escapedChunk =
      'Convert PS1 escapes: \\$ -> $ and \\n -> \\n in shell prompts.';
    const foldedPrefix = 'Folded chunk heading before constant interpolation.';
    const foldedContainer =
      foldedPrefix + ' Constant folded suffix compiled inline by Bun.';
    const exactAnchor = 'Exact standalone template anchor chunk in AOT pool.';
    const liveTernaryArm =
      'Live ternary arm kept in the AOT binary string constant pool.';
    const deadTernaryArm =
      'Dead compile-time feature branch eliminated by Bun AOT.';

    writeInv(invPath, {
      version: '2.1.340',
      strings: [
        escapedChunk,
        ' second chunk of status line setup prompt.',
        'USD budget: $',
        '/$',
        '; $',
        ' remaining',
        exactAnchor,
        foldedContainer,
        liveTernaryArm,
      ],
    });
    const index = buildAotInventoryIndex(loadAotInventory(invPath));

    const statusLinePrompt = {
      id: 'p-escaped',
      pieces: [
        'Convert PS1 escapes: \\\\$ -> $ and \\\\n -> \\\\n in shell prompts.${',
        '} second chunk of status line setup prompt.',
      ],
      identifiers: [0],
      identifierMap: { 0: 'VAR_0' },
    };
    expect(verifyBaselineStrictInIndex(statusLinePrompt, index).status).toBe(
      'unchanged'
    );

    const shortPrompt = {
      id: 'p-short',
      pieces: ['USD budget: $${', '}/$${', '}; $${', '} remaining'],
      identifiers: [0, 1, 2],
      identifierMap: { 0: 'A', 1: 'B', 2: 'C' },
    };
    expect(verifyBaselineStrictInIndex(shortPrompt, index).status).toBe(
      'unchanged'
    );
    const shortDrifted = {
      ...shortPrompt,
      pieces: ['Cost budget: $${', '}/$${', '}; $${', '} remaining'],
    };
    expect(verifyBaselineStrictInIndex(shortDrifted, index).status).toBe(
      'drifted'
    );

    const foldedPrompt = {
      id: 'p-folded',
      pieces: [exactAnchor + '${', '}' + foldedPrefix],
      identifiers: [0],
      identifierMap: { 0: 'VAR_0' },
    };
    expect(verifyBaselineStrictInIndex(foldedPrompt, index).status).toBe(
      'unchanged'
    );
    expect(
      verifyBaselineStrictInIndex(foldedPrompt, index, {
        prevInvExactStrings: new Set([exactAnchor, foldedContainer]),
      }).status
    ).toBe('unchanged');
    expect(
      verifyBaselineStrictInIndex(foldedPrompt, index, {
        prevInvExactStrings: new Set([exactAnchor, foldedPrefix]),
      }).status
    ).toBe('drifted');
    expect(
      verifyBaselineStrictInIndex(foldedPrompt, index, {
        prevInvExactStrings: new Set([
          exactAnchor,
          foldedPrefix + ' Different previous folded suffix.',
        ]),
      }).status
    ).toBe('drifted');

    const allFoldedNoAnchor = {
      id: 'p-all-folded',
      pieces: [foldedPrefix + '${', '}'],
      identifiers: [0],
      identifierMap: { 0: 'VAR_0' },
    };
    expect(verifyBaselineStrictInIndex(allFoldedNoAnchor, index).status).toBe(
      'drifted'
    );

    const ternaryPrompt = {
      id: 'p-ternary',
      pieces: [exactAnchor + '${', `?"${deadTernaryArm}":"${liveTernaryArm}"}`],
      identifiers: [0],
      identifierMap: { 0: 'FLAG' },
    };
    expect(verifyBaselineStrictInIndex(ternaryPrompt, index).status).toBe(
      'unchanged'
    );
    expect(
      verifyBaselineStrictInIndex(ternaryPrompt, index, {
        prevInvExactStrings: new Set([
          exactAnchor,
          liveTernaryArm,
          deadTernaryArm,
        ]),
      }).status
    ).toBe('drifted');
  });

  it('validates all wave files atomically before mutating disk, requires waveDir unless allowEmpty, and advances ccVersion on allowEmpty', () => {
    const root = makeTmp('aot-merge-atomic-');
    const setDir = path.join(root, 'lcc');
    const waveDir = path.join(root, 'wave-out');
    fs.mkdirSync(setDir, { recursive: true });
    fs.mkdirSync(waveDir, { recursive: true });

    const origBody = 'Original existing override body that must not change.';
    writeMd(setDir, 'p-existing', origBody);
    const origRaw = fs.readFileSync(path.join(setDir, 'p-existing.md'), 'utf8');
    const origBaselines = {
      format: AOT_BASELINES_FORMAT,
      ccVersion: '2.1.340',
      prompts: [
        {
          id: 'p-existing',
          name: 'Existing',
          pieces: ['Original pristine prompt text for existing override.'],
          identifiers: [],
          identifierMap: {},
          version: '2.1.340',
        },
      ],
      unmodifiedClaims: [],
    };
    fs.writeFileSync(
      path.join(setDir, 'baselines.json'),
      JSON.stringify(origBaselines)
    );

    fs.writeFileSync(
      path.join(waveDir, '01-good.json'),
      JSON.stringify({
        action: 'update',
        id: 'p-existing',
        markdown: '<!--\nname: Existing\nccVersion: 2.1.341\n-->\n\nMutated!\n',
        baseline: {
          id: 'p-existing',
          name: 'Existing',
          pieces: ['Updated pristine prompt text for existing override.'],
          identifiers: [],
          identifierMap: {},
        },
      })
    );
    fs.writeFileSync(
      path.join(waveDir, '02-bad.json'),
      JSON.stringify({ action: 'update', id: 'p-broken' })
    );

    expect(() =>
      mergeWaveOutputs({
        setDir,
        waveDir,
        targetVersion: '2.1.341',
      })
    ).toThrow(/Invalid update patch in 02-bad\.json/);
    expect(fs.readFileSync(path.join(setDir, 'p-existing.md'), 'utf8')).toBe(
      origRaw
    );
    expect(
      JSON.parse(fs.readFileSync(path.join(setDir, 'baselines.json'), 'utf8'))
        .ccVersion
    ).toBe('2.1.340');

    const missingWaveDir = path.join(root, 'missing-wave');
    expect(() =>
      mergeWaveOutputs({
        setDir,
        waveDir: missingWaveDir,
        targetVersion: '2.1.341',
      })
    ).toThrow(/Wave output directory not found/);

    const cleanRes = mergeWaveOutputs({
      setDir,
      waveDir: missingWaveDir,
      targetVersion: '2.1.341',
      allowEmpty: true,
    });
    expect(cleanRes.ccVersion).toBe('2.1.341');
    expect(cleanRes.updated).toBe(0);
    expect(
      JSON.parse(fs.readFileSync(path.join(setDir, 'baselines.json'), 'utf8'))
        .ccVersion
    ).toBe('2.1.341');
  });

  it('flags removed API facts in checkFactCoverage even when a pristine AOT inventory is passed', () => {
    const root = makeTmp('aot-fact-cov-');
    const setDir = path.join(root, 'lcc');
    fs.mkdirSync(setDir, { recursive: true });

    const trimmedPristine =
      'Call `client.beta.removed_endpoint.create` with `{ removed_field: true }` to submit.';
    const siblingPristine =
      'Call `client.beta.kept_endpoint.list` to inspect active records.';

    writeMd(setDir, 'p-trimmed', 'Submit the request concisely.');
    const baselinesPath = path.join(setDir, 'baselines.json');
    fs.writeFileSync(
      baselinesPath,
      JSON.stringify({
        format: AOT_BASELINES_FORMAT,
        ccVersion: '2.1.340',
        prompts: [
          {
            id: 'p-trimmed',
            name: 'Trimmed',
            pieces: [trimmedPristine],
            identifiers: [],
            identifierMap: {},
            version: '2.1.340',
          },
        ],
        unmodifiedClaims: [],
      })
    );

    const invPath = path.join(root, 'pristine-inv.json');
    writeInv(invPath, {
      version: '2.1.340',
      strings: [trimmedPristine, siblingPristine],
    });

    const cli = path.resolve(
      path.dirname(new URL(import.meta.url).pathname),
      'checkFactCoverage.mjs'
    );
    const run = spawnSync(
      process.execPath,
      [
        cli,
        baselinesPath,
        `--set=${setDir}`,
        '--ids=p-trimmed',
        '--inventory',
        invPath,
      ],
      { encoding: 'utf8' }
    );
    expect(run.status).toBe(1);
    expect(run.stdout).toContain('client.beta.removed_endpoint.create');
    expect(run.stdout).toContain('removed_field');
  });
});
