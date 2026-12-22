import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

const isolatedConfigDir = vi.hoisted(() => {
  const getMod = (
    process as unknown as {
      getBuiltinModule?: (id: string) => unknown;
    }
  ).getBuiltinModule;
  const nodeFs = getMod?.('node:fs') as typeof import('node:fs');
  const nodeOs = getMod?.('node:os') as typeof import('node:os');
  const nodePath = getMod?.('node:path') as typeof import('node:path');
  const dir = nodeFs.mkdtempSync(
    nodePath.join(nodeOs.tmpdir(), 'tweakcc-baselines-cfg-')
  );
  process.env.TWEAKCC_CONFIG_DIR = dir;
  return dir;
});

import {
  AOT_BASELINES_FILENAME,
  AOT_BASELINES_FORMAT,
  hasLocalBaselines,
  listLayeredBaselinePromptIds,
  loadLayeredAotBaselines,
} from './baselines';
import { encodeDataWordBuf } from './dataTable';
import { applyProxyPromptRule } from './preloadRuntime';
import {
  applyAotSystemPromptsAndReminders,
  validateAotSystemPrompts,
} from './prompts';
import {
  AOT_ARCHITECTURE,
  AOT_IMAGE_FORM,
  AOT_IMAGE_MAGIC,
  AOT_IMAGE_SECTION,
  AOT_STRING_FLAG,
  AotImageView,
} from './image';
import {
  computeWtfRapidHash24FromBytes,
  encodeAotStringBytes,
} from './rapidhash';
import type { ParsedAotGraph } from './bunGraph';
import {
  listLayeredPromptFiles,
  readLayeredPromptFile,
  readLayeredReminderFile,
  resolveOverlayDirs,
  setActiveConfigOverlayDirs,
  setCliOverlayDirs,
} from '../promptLayers';
import {
  computeMD5Hash,
  hasUnappliedSystemPromptChanges,
  replaceAppliedHashes,
} from '../systemPromptHashIndex';
import { clearShadowSetCache, loadShadowSet } from '../systemPromptSync';

const tempDirs: string[] = [];

const makeTempDir = async (prefix: string): Promise<string> => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

const makePromptMd = (
  name: string,
  body: string,
  extraFrontmatter = ''
): string =>
  `<!--\nname: ${name}\ndescription: test\nccVersion: 2.1.340\n${extraFrontmatter}-->\n\n${body}\n`;

const buildSyntheticAotImage = (
  strings: string[],
  programTables?: Buffer
): Buffer => {
  const pageAlign = 16384;
  const headerSize = 576;
  const textChunks: Buffer[] = [Buffer.from([0])];
  let textLen = 1;
  const longWords: number[] = [];
  const scBuf = Buffer.alloc(strings.length * 4);

  for (let i = 0; i < strings.length; i++) {
    const enc = encodeAotStringBytes(strings[i]);
    if (enc.is16Bit && textLen % 2 !== 0) {
      textChunks.push(Buffer.from([0]));
      textLen += 1;
    }
    const off = textLen;
    textChunks.push(enc.bytes);
    textLen += enc.bytes.length;
    const hash = computeWtfRapidHash24FromBytes(enc.bytes);
    const lsIdx = longWords.length;
    if (enc.length > 0 && enc.length <= 0xff && off >>> 24 === 0) {
      longWords.push(((off << 8) | enc.length) >>> 0, hash >>> 0);
    } else {
      longWords.push(0, off >>> 0, enc.length >>> 0, hash >>> 0);
    }
    const word =
      (AOT_STRING_FLAG.HAS_TEXT |
        AOT_STRING_FLAG.HAS_NO_HEADER |
        AOT_STRING_FLAG.HAS_LISTED_HASH |
        (enc.is16Bit ? AOT_STRING_FLAG.IS_16BIT : 0) |
        lsIdx) >>>
      0;
    scBuf.writeUInt32LE(word, i * 4);
  }

  const lsBuf = Buffer.alloc(longWords.length * 4);
  for (let i = 0; i < longWords.length; i++) {
    lsBuf.writeUInt32LE(longWords[i], i * 4);
  }
  const textBuf = Buffer.concat(textChunks, textLen);
  const secData: Buffer[] = Array.from({ length: 27 }, () => Buffer.alloc(0));
  secData[AOT_IMAGE_SECTION.LongStrings] = lsBuf;
  secData[AOT_IMAGE_SECTION.Text] = textBuf;
  secData[AOT_IMAGE_SECTION.StringConstants] = scBuf;
  if (programTables) {
    secData[AOT_IMAGE_SECTION.ProgramTables] = programTables;
  }

  let cursor = Math.ceil(headerSize / 16) * 16;
  const ranges: Array<{ offset: number; size: number }> = [];
  for (let i = 0; i < 27; i++) {
    cursor = Math.ceil(cursor / 16) * 16;
    ranges.push({ offset: cursor, size: secData[i].length });
    cursor += secData[i].length;
  }

  const codeOffset = Math.ceil(cursor / pageAlign) * pageAlign;
  const execSize = pageAlign;
  const totalSize = codeOffset + execSize;
  const out = Buffer.alloc(totalSize);

  AOT_IMAGE_MAGIC.copy(out, 0);
  out.writeBigUInt64LE(BigInt(totalSize), 32);
  out.writeBigUInt64LE(BigInt(codeOffset), 40);
  out.writeBigUInt64LE(BigInt(execSize), 48);
  out.writeBigUInt64LE(BigInt(execSize), 64);
  out.writeUInt32LE(5, 72);
  out[90] = AOT_ARCHITECTURE.ARM64;
  out[91] = 1;
  out[93] = AOT_IMAGE_FORM.PositionIndependent;

  const countsOffset = 112 + 27 * 8;
  const numbersOffset = countsOffset + 220;
  out.writeUInt32LE(1, countsOffset);
  out.writeUInt32LE(1, numbersOffset + 8);
  out.writeUInt32LE(1, numbersOffset + 12);
  for (let i = 0; i < 27; i++) {
    out.writeUInt32LE(ranges[i].offset, 112 + i * 8);
    out.writeUInt32LE(ranges[i].size, 112 + i * 8 + 4);
    if (secData[i].length > 0) {
      secData[i].copy(out, ranges[i].offset);
    }
  }
  return out;
};

const buildDataTableStringArray = (cids: number[]): Buffer => {
  const buf = Buffer.alloc(16 + cids.length * 8);
  buf.writeBigUInt64LE(BigInt(cids.length), 0);
  buf.writeBigUInt64LE((BigInt(cids.length) << 32n) | BigInt(cids.length), 8);
  for (let i = 0; i < cids.length; i++) {
    encodeDataWordBuf(cids[i]).copy(buf, 16 + i * 8);
  }
  return buf;
};

const makeDummyGraph = (imageBytes: Buffer): ParsedAotGraph => ({
  payloadLength: 0,
  entryPointId: 0,
  flags: 0,
  compileExecArgv: '',
  modules: [],
  hasSourceHashes: false,
  builtinBytecode: [],
  hasBuiltinBytecode: false,
  bytecodeStringTable: null,
  startupModuleCount: null,
  moduleInfoStringTable: null,
  prelinkedModuleGraph: null,
  runtimeOptions: null,
  linkedBytecodePayload: null,
  compiledProgram: {
    imageOffsetInPayload: 0,
    imageLength: imageBytes.length,
    imageBytes,
    flags: 0,
    entryPoints: [],
    sourcePathOrder: [],
    trailingMetadata: Buffer.alloc(0),
  },
});

afterEach(async () => {
  setCliOverlayDirs([]);
  setActiveConfigOverlayDirs([]);
  delete process.env.TWEAKCC_OVERLAY_DIRS;
  clearShadowSetCache();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

afterAll(async () => {
  await fs
    .rm(isolatedConfigDir, { recursive: true, force: true })
    .catch(() => {});
});

describe('promptLayers and overlayDirs', () => {
  it('resolves overlay precedence config < env < cli and deduplicates keeping highest', () => {
    const a = '/tmp/layer-a';
    const b = '/tmp/layer-b';
    const c = '/tmp/layer-c';
    process.env.TWEAKCC_OVERLAY_DIRS = `${b}${path.delimiter}${a}`;
    setCliOverlayDirs([c]);
    expect(resolveOverlayDirs([a, b])).toEqual([
      path.resolve(b),
      path.resolve(a),
      path.resolve(c),
    ]);
  });

  it('layers prompt files with last overlay winning and throws on unreadable dir when strict', async () => {
    const base = await makeTempDir('tweakcc-base-');
    const ov1 = await makeTempDir('tweakcc-ov1-');
    const ov2 = await makeTempDir('tweakcc-ov2-');

    await fs.writeFile(path.join(base, 'a.md'), makePromptMd('A', 'base-a'));
    await fs.writeFile(path.join(base, 'b.md'), makePromptMd('B', 'base-b'));
    await fs.writeFile(path.join(ov1, 'b.md'), makePromptMd('B', 'ov1-b'));
    await fs.writeFile(path.join(ov2, 'b.md'), makePromptMd('B', 'ov2-b'));
    await fs.writeFile(path.join(ov2, 'c.md'), makePromptMd('C', 'ov2-c'));

    const files = await listLayeredPromptFiles(base, [ov1, ov2], {
      strictDirs: true,
    });
    expect([...files.keys()].sort()).toEqual(['a.md', 'b.md', 'c.md']);
    expect(files.get('a.md')?.isOverlay).toBe(false);
    expect(files.get('b.md')?.sourceDir).toBe(ov2);
    expect(files.get('c.md')?.isOverlay).toBe(true);

    const readB = await readLayeredPromptFile(base, 'b.md', [ov1, ov2]);
    expect(readB?.content).toContain('ov2-b');

    await expect(
      listLayeredPromptFiles(base, [path.join(base, 'missing-overlay')], {
        strictDirs: true,
      })
    ).rejects.toThrow('Unable to read overlay directory');
  });

  it('allows an empty overlay reminder file to intentionally suppress a non-empty base reminder', async () => {
    const baseRem = await makeTempDir('tweakcc-rem-base-');
    const ov = await makeTempDir('tweakcc-rem-ov-');
    await fs.mkdir(path.join(ov, 'system-reminders'), { recursive: true });
    await fs.writeFile(
      path.join(baseRem, 'date-change.md'),
      makePromptMd('Date change', 'Today is {{DATE}}.')
    );
    await fs.writeFile(
      path.join(ov, 'system-reminders', 'date-change.md'),
      makePromptMd('Date change', '')
    );

    const hit = await readLayeredReminderFile(baseRem, 'date-change', [ov]);
    expect(hit?.isOverlay).toBe(true);
    expect(hit?.content).toContain('Date change');
    expect(hit?.content).not.toContain('Today is');
  });

  it('resolves winning files before collecting shadow declarations', async () => {
    const baseDir = path.join(isolatedConfigDir, 'system-prompts');
    const ovDir = await makeTempDir('tweakcc-shadow-ov-');
    await fs.mkdir(baseDir, { recursive: true });
    await fs.writeFile(
      path.join(baseDir, 'owner.md'),
      makePromptMd('Owner', 'base body', 'shadows:\n  - shadowed-prompt\n')
    );

    const baseShadows = await loadShadowSet([]);
    expect(baseShadows.has('shadowed-prompt')).toBe(true);

    await fs.writeFile(
      path.join(ovDir, 'owner.md'),
      makePromptMd('Owner', 'overlay body without shadow')
    );
    const ovShadows = await loadShadowSet([ovDir]);
    expect(ovShadows.has('shadowed-prompt')).toBe(false);
  });
});

describe('baselines.json and AOT prompt layering', () => {
  it('merges base and overlay baselines.json, respects platform-scoped unmodifiedClaims, and avoids double-counting promoted owners', async () => {
    const sharedText =
      'This shared warning text appears in two prompts on darwin only.';
    const uniqueText =
      'Original unique system prompt body that should be customized.';
    const promotedText =
      'Previously untouched prompt promoted by a personal overlay.';

    const image = buildSyntheticAotImage([
      uniqueText,
      sharedText,
      promotedText,
    ]);
    const view = new AotImageView(image);
    const graph = makeDummyGraph(image);

    const baseDir = await makeTempDir('tweakcc-aot-base-');
    const ovDir = await makeTempDir('tweakcc-aot-ov-');

    await fs.writeFile(
      path.join(baseDir, 'prompt-unique.md'),
      makePromptMd('Unique', 'Trimmed unique body.')
    );
    await fs.writeFile(
      path.join(baseDir, 'prompt-shared.md'),
      makePromptMd('Shared', 'Trimmed shared body.')
    );
    await fs.writeFile(
      path.join(baseDir, AOT_BASELINES_FILENAME),
      JSON.stringify({
        format: AOT_BASELINES_FORMAT,
        ccVersion: '2.1.340',
        prompts: [
          {
            id: 'prompt-unique',
            name: 'Unique',
            description: '',
            pieces: [uniqueText],
            identifiers: [],
            identifierMap: {},
            version: '2.1.340',
          },
          {
            id: 'prompt-shared',
            name: 'Shared',
            description: '',
            pieces: [sharedText],
            identifiers: [],
            identifierMap: {},
            version: '2.1.340',
          },
        ],
        unmodifiedClaims: [
          {
            text: sharedText,
            owners: [{ id: 'unmodified-darwin-twin', platforms: ['darwin'] }],
          },
          {
            text: promotedText,
            owners: [{ id: 'prompt-promoted' }],
          },
        ],
      })
    );

    await fs.writeFile(
      path.join(ovDir, 'prompt-unique.md'),
      makePromptMd('Unique', 'Woven personal overlay body.')
    );
    await fs.writeFile(
      path.join(ovDir, 'prompt-promoted.md'),
      makePromptMd('Promoted', 'Personal promoted override body.')
    );
    await fs.writeFile(
      path.join(ovDir, AOT_BASELINES_FILENAME),
      JSON.stringify({
        format: AOT_BASELINES_FORMAT,
        ccVersion: '2.1.340',
        prompts: [
          {
            id: 'prompt-promoted',
            name: 'Promoted',
            description: '',
            pieces: [promotedText],
            identifiers: [],
            identifierMap: {},
            version: '2.1.340',
          },
        ],
      })
    );

    expect(await hasLocalBaselines(baseDir, [ovDir])).toBe(true);
    const merged = await loadLayeredAotBaselines(baseDir, [ovDir]);
    expect(merged?.stringsFile.prompts.map(p => p.id).sort()).toEqual([
      'prompt-promoted',
      'prompt-shared',
      'prompt-unique',
    ]);
    const ids = await listLayeredBaselinePromptIds(baseDir, [ovDir]);
    expect(ids).toContain('prompt-promoted');

    const darwinRes = await applyAotSystemPromptsAndReminders({
      view,
      graph,
      ccVersion: '2.1.340',
      targetPlatform: 'darwin',
      promptsDir: baseDir,
      overlayDirs: [ovDir],
      skipReminders: true,
    });
    const darwinById = new Map(darwinRes.results.map(r => [r.id, r]));
    expect(darwinById.get('prompt-unique')?.applied).toBe(true);
    expect(darwinById.get('prompt-promoted')?.applied).toBe(true);
    expect(darwinById.get('prompt-shared')?.applied).toBe(false);
    expect(darwinById.get('prompt-shared')?.details).toContain('shared');
    expect(darwinRes.appliedPromptTexts.get('prompt-unique')).toBe(
      'Woven personal overlay body.'
    );
    const uniqueCid = view.getStringConstantsByText().get(uniqueText)?.[0];
    expect(uniqueCid).toBeDefined();
    expect(darwinRes.stringConstantReplacements.get(uniqueCid!)).toBe(
      'Woven personal overlay body.'
    );

    const linuxRes = await applyAotSystemPromptsAndReminders({
      view,
      graph,
      ccVersion: '2.1.340',
      targetPlatform: 'linux',
      promptsDir: baseDir,
      overlayDirs: [ovDir],
      skipReminders: true,
    });
    const linuxById = new Map(linuxRes.results.map(r => [r.id, r]));
    expect(linuxById.get('prompt-shared')?.applied).toBe(true);
    expect(linuxById.get('prompt-promoted')?.applied).toBe(true);
  });

  it('enforces strict version & missing-baseline checks in validation while allowing Day-0 apply', async () => {
    const unchangedText =
      'Unchanged prompt baseline that still exists on CC 2.1.341.';
    const image = buildSyntheticAotImage([unchangedText]);
    const view = new AotImageView(image);
    const graph = makeDummyGraph(image);

    const baseDir = await makeTempDir('tweakcc-day0-');
    await fs.writeFile(
      path.join(baseDir, 'prompt-ok.md'),
      makePromptMd('OK', 'Custom trimmed OK text.')
    );
    await fs.writeFile(
      path.join(baseDir, 'prompt-orphan.md'),
      makePromptMd('Orphan', 'Custom text without baseline.')
    );
    await fs.writeFile(
      path.join(baseDir, AOT_BASELINES_FILENAME),
      JSON.stringify({
        format: AOT_BASELINES_FORMAT,
        ccVersion: '2.1.340',
        prompts: [
          {
            id: 'prompt-ok',
            name: 'OK',
            description: '',
            pieces: [unchangedText],
            identifiers: [],
            identifierMap: {},
            version: '2.1.340',
          },
        ],
      })
    );

    const strictVal = await validateAotSystemPrompts({
      view,
      graph,
      ccVersion: '2.1.341',
      targetPlatform: 'darwin',
      promptsDir: baseDir,
      overlayDirs: [],
    });
    expect(
      strictVal.findings.some(
        f => f.severity === 'error' && f.message.includes('2.1.340')
      )
    ).toBe(true);

    const day0Res = await applyAotSystemPromptsAndReminders({
      view,
      graph,
      ccVersion: '2.1.341',
      targetPlatform: 'darwin',
      promptsDir: baseDir,
      overlayDirs: [],
      skipReminders: true,
    });
    const okRes = day0Res.results.find(r => r.id === 'prompt-ok');
    const orphanRes = day0Res.results.find(r => r.id === 'prompt-orphan');
    expect(okRes?.applied).toBe(true);
    expect(orphanRes?.applied).toBe(false);
    expect(orphanRes?.details).toContain('baseline missing');
  });

  it('refuses inline scalar writes on multi-claimant CIDs', async () => {
    const sharedInline =
      'Inline guidance paragraph shared with multiple catalog prompts.';
    const image = buildSyntheticAotImage([sharedInline]);
    const view = new AotImageView(image);
    const graph = makeDummyGraph(image);

    const baseDir = await makeTempDir('tweakcc-inline-shared-');
    await fs.writeFile(
      path.join(baseDir, 'inline-test-shared.md'),
      `<!--\nname: Inline Shared\ndescription: test\ninlineBlobAnchor: "Inline guidance paragraph shared"\ninlineBlobKind: string\ninjectionGate: always\nccVersion: 2.1.340\n-->\n\nShortened inline.\n`
    );
    await fs.writeFile(
      path.join(baseDir, AOT_BASELINES_FILENAME),
      JSON.stringify({
        format: AOT_BASELINES_FORMAT,
        ccVersion: '2.1.340',
        prompts: [],
        unmodifiedClaims: [
          {
            text: sharedInline,
            owners: [{ id: 'owner-one' }, { id: 'owner-two' }],
          },
        ],
      })
    );

    const res = await applyAotSystemPromptsAndReminders({
      view,
      graph,
      ccVersion: '2.1.340',
      targetPlatform: 'darwin',
      promptsDir: baseDir,
      overlayDirs: [],
      skipReminders: true,
    });
    const inlineRes = res.results.find(r => r.id === 'inline-test-shared');
    expect(inlineRes?.applied).toBe(false);
    expect(inlineRes?.details).toContain('already claimed');
    expect(res.stringConstantReplacements.size).toBe(0);
  });

  it('tracks overlay additions, edits, and deletions in hasUnappliedSystemPromptChanges', async () => {
    const baseDir = await makeTempDir('tweakcc-hash-base-');
    const ovDir = await makeTempDir('tweakcc-hash-ov-');

    const baseBody = 'Base prompt body.';
    const ovBody = 'Overlay prompt body.';
    await fs.writeFile(
      path.join(baseDir, 'p1.md'),
      makePromptMd('P1', baseBody)
    );
    await replaceAppliedHashes({
      p1: computeMD5Hash(baseBody),
    });

    expect(await hasUnappliedSystemPromptChanges(baseDir, [ovDir])).toBe(false);

    await fs.writeFile(path.join(ovDir, 'p1.md'), makePromptMd('P1', ovBody));
    expect(await hasUnappliedSystemPromptChanges(baseDir, [ovDir])).toBe(true);

    await replaceAppliedHashes({
      p1: computeMD5Hash(ovBody),
    });
    expect(await hasUnappliedSystemPromptChanges(baseDir, [ovDir])).toBe(false);

    await fs.writeFile(
      path.join(ovDir, 'p2.md'),
      makePromptMd('P2', 'Overlay only prompt.')
    );
    expect(await hasUnappliedSystemPromptChanges(baseDir, [ovDir])).toBe(true);

    await replaceAppliedHashes({
      p1: computeMD5Hash(ovBody),
      p2: computeMD5Hash('Overlay only prompt.'),
    });
    expect(await hasUnappliedSystemPromptChanges(baseDir, [ovDir])).toBe(false);

    await fs.rm(path.join(ovDir, 'p2.md'));
    expect(await hasUnappliedSystemPromptChanges(baseDir, [ovDir])).toBe(true);

    await replaceAppliedHashes({
      p1: computeMD5Hash(ovBody),
    });
    expect(await hasUnappliedSystemPromptChanges(baseDir, [ovDir])).toBe(false);
  });

  it('patches unique unowned constant-folded chunks/slots in place and errors on ambiguous folds and genuine drift', async () => {
    const chunkHead = 'Introductory section that remains standalone in AOT.';
    const foldedChunk =
      'Second template chunk verbatim folded into a larger Bun AOT string constant.';
    const ambiguousFoldedChunk =
      'Ambiguous folded template chunk appearing inside two distinct AOT strings.';
    const driftedChunk =
      'Second template chunk whose wording drifted in upstream Claude Code.';
    const foldedSlotLit =
      'git commit folded slot literal inside bash helper branch';
    const otherSlotLit =
      'git commit standalone fallback branch literal in AOT pool';
    const driftedSlotLit =
      'git commit drifted slot literal missing from AOT binary';

    const image = buildSyntheticAotImage([
      chunkHead,
      `PREFIX_INLINED_CONSTANT_${foldedChunk}_SUFFIX_INLINED`,
      `BASH_TEMPLATE_FOLDED_${foldedSlotLit}_PR_SUMMARY_TEMPLATE`,
      otherSlotLit,
      'Unrelated string constant that differs by words from drifted text.',
      `FIRST_HOST_${ambiguousFoldedChunk}_TAIL_A`,
      `SECOND_HOST_${ambiguousFoldedChunk}_TAIL_B`,
    ]);
    const view = new AotImageView(image);
    const graph = makeDummyGraph(image);

    const baseDir = await makeTempDir('tweakcc-folded-val-');
    await fs.writeFile(
      path.join(baseDir, 'prompt-folded-chunk.md'),
      makePromptMd(
        'Folded Chunk',
        `${chunkHead}\${VAR_A}Shortened \\\`folded\\\` /\\d+\\.log/ body.`
      )
    );
    await fs.writeFile(
      path.join(baseDir, 'prompt-ambiguous-folded-chunk.md'),
      makePromptMd(
        'Ambiguous Folded Chunk',
        `${chunkHead}\${VAR_A}Shortened ambiguous body.`
      )
    );
    await fs.writeFile(
      path.join(baseDir, 'prompt-drifted-chunk.md'),
      makePromptMd(
        'Drifted Chunk',
        `${chunkHead}\${VAR_A}Shortened drifted body.`
      )
    );
    await fs.writeFile(
      path.join(baseDir, 'prompt-folded-slot.md'),
      makePromptMd(
        'Folded Slot',
        `${chunkHead}\${COND?"Shortened folded slot literal, see \\\\\\\\server\\\\share":"${otherSlotLit}"}`
      )
    );
    await fs.writeFile(
      path.join(baseDir, 'prompt-drifted-slot.md'),
      makePromptMd(
        'Drifted Slot',
        `${chunkHead}\${COND?"Shortened drifted slot literal override text":"${otherSlotLit}"}`
      )
    );
    await fs.writeFile(
      path.join(baseDir, AOT_BASELINES_FILENAME),
      JSON.stringify({
        format: AOT_BASELINES_FORMAT,
        ccVersion: '2.1.340',
        prompts: [
          {
            id: 'prompt-folded-chunk',
            name: 'Folded Chunk',
            description: '',
            pieces: [`${chunkHead}\${`, `}${foldedChunk}`],
            identifiers: ['1'],
            identifierMap: { '1': 'VAR_A' },
            version: '2.1.340',
          },
          {
            id: 'prompt-ambiguous-folded-chunk',
            name: 'Ambiguous Folded Chunk',
            description: '',
            pieces: [`${chunkHead}\${`, `}${ambiguousFoldedChunk}`],
            identifiers: ['1'],
            identifierMap: { '1': 'VAR_A' },
            version: '2.1.340',
          },
          {
            id: 'prompt-drifted-chunk',
            name: 'Drifted Chunk',
            description: '',
            pieces: [`${chunkHead}\${`, `}${driftedChunk}`],
            identifiers: ['1'],
            identifierMap: { '1': 'VAR_A' },
            version: '2.1.340',
          },
          {
            id: 'prompt-folded-slot',
            name: 'Folded Slot',
            description: '',
            pieces: [`${chunkHead}\${`, '}'],
            identifiers: ['1'],
            identifierMap: {
              '1': `COND?"${foldedSlotLit}":"${otherSlotLit}"`,
            },
            version: '2.1.340',
          },
          {
            id: 'prompt-drifted-slot',
            name: 'Drifted Slot',
            description: '',
            pieces: [`${chunkHead}\${`, '}'],
            identifiers: ['1'],
            identifierMap: {
              '1': `COND?"${driftedSlotLit}":"${otherSlotLit}"`,
            },
            version: '2.1.340',
          },
        ],
      })
    );

    const applied = await applyAotSystemPromptsAndReminders({
      view,
      graph,
      ccVersion: '2.1.340',
      targetPlatform: 'darwin',
      promptsDir: baseDir,
      overlayDirs: [],
      skipReminders: true,
    });
    expect(applied.stringConstantReplacements.get(1)).toBe(
      'PREFIX_INLINED_CONSTANT_Shortened `folded` /\\d+\\.log/ body._SUFFIX_INLINED'
    );
    expect(applied.stringConstantReplacements.get(2)).toBe(
      'BASH_TEMPLATE_FOLDED_Shortened folded slot literal, see \\\\server\\share_PR_SUMMARY_TEMPLATE'
    );

    const val = await validateAotSystemPrompts({
      view,
      graph,
      ccVersion: '2.1.340',
      targetPlatform: 'darwin',
      promptsDir: baseDir,
      overlayDirs: [],
    });

    const byId = new Map(val.findings.map(f => [f.promptId, f]));
    expect(byId.has('prompt-folded-chunk')).toBe(false);
    expect(byId.has('prompt-folded-slot')).toBe(false);
    expect(byId.get('prompt-ambiguous-folded-chunk')?.severity).toBe('error');
    expect(byId.get('prompt-ambiguous-folded-chunk')?.message).toContain(
      'constant-folded into a larger AOT string constant'
    );
    expect(byId.get('prompt-drifted-chunk')?.severity).toBe('error');
    expect(byId.get('prompt-drifted-chunk')?.message).toContain(
      'not uniquely present in AOT string pool'
    );
    expect(byId.get('prompt-drifted-slot')?.severity).toBe('error');
    expect(byId.get('prompt-drifted-slot')?.message).toContain(
      'not uniquely present in AOT string pool'
    );
  });

  it('aborts early with baselinesLoadError on malformed baselines.json even outside strict mode and checks every layer ccVersion', async () => {
    const baseText = 'Base layer prompt string constant present in AOT image.';
    const overlayText =
      'Overlay layer prompt string constant present in AOT image.';
    const image = buildSyntheticAotImage([baseText, overlayText]);
    const view = new AotImageView(image);
    const graph = makeDummyGraph(image);

    const malformedDir = await makeTempDir('tweakcc-malformed-bl-');
    await fs.writeFile(
      path.join(malformedDir, 'prompt-base.md'),
      makePromptMd('Base', 'Trimmed base.')
    );
    await fs.writeFile(
      path.join(malformedDir, AOT_BASELINES_FILENAME),
      '{ broken json'
    );

    const malformedRes = await applyAotSystemPromptsAndReminders({
      view,
      graph,
      ccVersion: '2.1.340',
      targetPlatform: 'darwin',
      promptsDir: malformedDir,
      overlayDirs: [],
      strictCatalogue: false,
      skipReminders: true,
    });
    expect(malformedRes.baselinesLoadError).toContain('Invalid JSON');
    expect(malformedRes.catalogueError).toContain('Invalid JSON');
    expect(malformedRes.stringConstantReplacements.size).toBe(0);
    expect(malformedRes.results).toHaveLength(0);

    const baseDir = await makeTempDir('tweakcc-layer-ver-base-');
    const ovDir = await makeTempDir('tweakcc-layer-ver-ov-');
    await fs.writeFile(
      path.join(baseDir, 'prompt-base.md'),
      makePromptMd('Base', 'Trimmed base body.')
    );
    await fs.writeFile(
      path.join(baseDir, AOT_BASELINES_FILENAME),
      JSON.stringify({
        format: AOT_BASELINES_FORMAT,
        ccVersion: '2.1.340',
        prompts: [
          {
            id: 'prompt-base',
            name: 'Base',
            description: '',
            pieces: [baseText],
            identifiers: [],
            identifierMap: {},
            version: '2.1.340',
          },
        ],
      })
    );
    await fs.writeFile(
      path.join(ovDir, 'prompt-ov.md'),
      makePromptMd('Overlay', 'Trimmed overlay body.')
    );
    await fs.writeFile(
      path.join(ovDir, AOT_BASELINES_FILENAME),
      JSON.stringify({
        format: AOT_BASELINES_FORMAT,
        ccVersion: '2.1.339',
        prompts: [
          {
            id: 'prompt-ov',
            name: 'Overlay',
            description: '',
            pieces: [overlayText],
            identifiers: [],
            identifierMap: {},
            version: '2.1.339',
          },
        ],
      })
    );

    const merged = await loadLayeredAotBaselines(baseDir, [ovDir]);
    expect(merged?.layerVersions).toEqual([
      {
        filePath: path.join(baseDir, AOT_BASELINES_FILENAME),
        ccVersion: '2.1.340',
      },
      {
        filePath: path.join(ovDir, AOT_BASELINES_FILENAME),
        ccVersion: '2.1.339',
      },
    ]);

    const strictVal = await validateAotSystemPrompts({
      view,
      graph,
      ccVersion: '2.1.340',
      targetPlatform: 'darwin',
      promptsDir: baseDir,
      overlayDirs: [ovDir],
    });
    expect(
      strictVal.findings.some(
        f =>
          f.promptId === '_catalogue' &&
          f.severity === 'error' &&
          f.message.includes('2.1.339') &&
          f.message.includes(ovDir)
      )
    ).toBe(true);

    const warnSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const day0Res = await applyAotSystemPromptsAndReminders({
        view,
        graph,
        ccVersion: '2.1.340',
        targetPlatform: 'darwin',
        promptsDir: baseDir,
        overlayDirs: [ovDir],
        strictCatalogue: false,
        skipReminders: true,
      });
      expect(day0Res.baselinesLoadError).toBeNull();
      expect(day0Res.results.filter(r => r.applied)).toHaveLength(2);
      expect(
        warnSpy.mock.calls.some(args => String(args[0]).includes('2.1.339'))
      ).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('skips inline scalar and DataTable array overrides when a 2-claimant CID still has 1 unshadowed owner', async () => {
    const sharedScalar =
      'Shared inline scalar instruction owned by two catalog entries.';
    const sharedArrHead = '## Shared Inline Array Header Owned By Two Entries';
    const sharedArrTail =
      'Second element of shared inline array owned by unshadowed entry.';
    const ownedArrHead = '## Exclusively Shadowed Inline Array Header';
    const ownedArrTail = 'Second element of exclusively shadowed inline array.';

    const pt = Buffer.concat([
      buildDataTableStringArray([1, 2]),
      buildDataTableStringArray([3, 4]),
    ]);
    const image = buildSyntheticAotImage(
      [sharedScalar, sharedArrHead, sharedArrTail, ownedArrHead, ownedArrTail],
      pt
    );
    const view = new AotImageView(image);
    const graph = makeDummyGraph(image);

    const baseDir = await makeTempDir('tweakcc-inline-unshadowed-');
    await fs.writeFile(
      path.join(baseDir, 'inline-scalar-partial-shadow.md'),
      `<!--\nname: Inline Scalar Partial Shadow\ndescription: test\ninlineBlobAnchor: "Shared inline scalar instruction owned"\ninlineBlobKind: string\ninjectionGate: always\nccVersion: 2.1.340\nshadows:\n  - owner-one\n-->\n\nShortened scalar.\n`
    );
    await fs.writeFile(
      path.join(baseDir, 'inline-array-partial-shadow.md'),
      `<!--\nname: Inline Array Partial Shadow\ndescription: test\ninlineBlobAnchor: "Shared Inline Array Header Owned By Two"\ninlineBlobKind: array\ninjectionGate: always\nccVersion: 2.1.340\nshadows:\n  - arr-owner-one\n-->\n\nShortened array.\n`
    );
    await fs.writeFile(
      path.join(baseDir, 'inline-array-full-shadow.md'),
      `<!--\nname: Inline Array Full Shadow\ndescription: test\ninlineBlobAnchor: "Exclusively Shadowed Inline Array Header"\ninlineBlobKind: array\ninjectionGate: always\nccVersion: 2.1.340\nshadows:\n  - sole-owner\n-->\n\nTrimmed shadowed array.\n`
    );
    await fs.writeFile(
      path.join(baseDir, AOT_BASELINES_FILENAME),
      JSON.stringify({
        format: AOT_BASELINES_FORMAT,
        ccVersion: '2.1.340',
        prompts: [],
        unmodifiedClaims: [
          {
            text: sharedScalar,
            owners: [{ id: 'owner-one' }, { id: 'owner-two' }],
          },
          {
            text: sharedArrHead,
            owners: [{ id: 'arr-owner-one' }, { id: 'arr-owner-two' }],
          },
          {
            text: sharedArrTail,
            owners: [{ id: 'arr-owner-two' }],
          },
          {
            text: ownedArrHead,
            owners: [{ id: 'sole-owner' }],
          },
          {
            text: ownedArrTail,
            owners: [{ id: 'sole-owner' }],
          },
        ],
      })
    );

    const res = await applyAotSystemPromptsAndReminders({
      view,
      graph,
      ccVersion: '2.1.340',
      targetPlatform: 'darwin',
      promptsDir: baseDir,
      overlayDirs: [],
      skipReminders: true,
    });
    const byId = new Map(res.results.map(r => [r.id, r]));
    expect(byId.get('inline-scalar-partial-shadow')?.applied).toBe(false);
    expect(byId.get('inline-scalar-partial-shadow')?.details).toContain(
      'already claimed'
    );
    expect(byId.get('inline-array-partial-shadow')?.applied).toBe(false);
    expect(byId.get('inline-array-partial-shadow')?.details).toContain(
      'already claimed'
    );
    expect(byId.get('inline-array-full-shadow')?.applied).toBe(true);
    expect(res.stringConstantReplacements.has(0)).toBe(false);
    expect(res.stringConstantReplacements.has(1)).toBe(false);
    expect(res.stringConstantReplacements.has(2)).toBe(false);
    expect(res.stringConstantReplacements.get(3)).toBe(
      'Trimmed shadowed array.'
    );
    expect(res.programTablesPatches).toHaveLength(1);
  });

  it('reports edits that change nothing instead of passing over them', async () => {
    const editedText = 'Original wording that the edit really shortens.';
    const sameText = 'Run `git status` first and report what you find.';
    const image = buildSyntheticAotImage([editedText, sameText]);
    const view = new AotImageView(image);
    const graph = makeDummyGraph(image);
    const baseDir = await makeTempDir('tweakcc-verdicts-');
    await fs.writeFile(
      path.join(baseDir, 'prompt-edited.md'),
      makePromptMd('Edited', 'Shorter wording.')
    );
    await fs.writeFile(
      path.join(baseDir, 'prompt-same.md'),
      makePromptMd('Same', sameText)
    );
    const entry = (id: string, piece: string) => ({
      id,
      name: id,
      description: '',
      pieces: [piece],
      identifiers: [],
      identifierMap: {},
      version: '2.1.340',
    });
    await fs.writeFile(
      path.join(baseDir, AOT_BASELINES_FILENAME),
      JSON.stringify({
        format: AOT_BASELINES_FORMAT,
        ccVersion: '2.1.340',
        prompts: [
          entry('prompt-edited', editedText),
          entry('prompt-same', sameText.replaceAll('`', '\\`')),
        ],
      })
    );
    const val = await validateAotSystemPrompts({
      view,
      graph,
      ccVersion: '2.1.340',
      targetPlatform: 'darwin',
      promptsDir: baseDir,
      overlayDirs: [],
    });
    expect(val.checked).toBe(2);
    expect(val.matched).toBe(1);
    expect(val.findings).toEqual([
      {
        promptId: 'prompt-same',
        name: 'Same',
        severity: 'error',
        message: 'same text as the original',
      },
    ]);
  });

  it('keeps real backslashes in templated edits and sees them as a change', async () => {
    const head = 'Match the prompt line with /s+/ inside the file ';
    const tail = ' and report every hit that you find there.';
    const plain = 'Split on /s+/ and trim.';
    const image = buildSyntheticAotImage([head, tail, plain]);
    const view = new AotImageView(image);
    const graph = makeDummyGraph(image);
    const baseDir = await makeTempDir('tweakcc-backslash-');
    await fs.writeFile(
      path.join(baseDir, 'system-prompt-wire.md'),
      makePromptMd('Wire', 'Match /\\s+/ in C:\\temp\\new.')
    );
    await fs.writeFile(
      path.join(baseDir, 'prompt-plain.md'),
      makePromptMd('Plain', 'Split on /\\s+/ and trim.')
    );
    await fs.writeFile(
      path.join(baseDir, 'inline-broken.md'),
      'No comment header here.'
    );
    const entry = (id: string, pieces: string[], slots: string[]) => ({
      id,
      name: id,
      description: '',
      pieces,
      identifiers: slots.map((_, i) => String(i)),
      identifierMap: Object.fromEntries(slots.map((s, i) => [String(i), s])),
      version: '2.1.340',
    });
    await fs.writeFile(
      path.join(baseDir, AOT_BASELINES_FILENAME),
      JSON.stringify({
        format: AOT_BASELINES_FORMAT,
        ccVersion: '2.1.340',
        prompts: [
          entry('system-prompt-wire', [`${head}\${`, `}${tail}`], ['FILE']),
          entry('prompt-plain', [plain], []),
        ],
      })
    );
    const res = await applyAotSystemPromptsAndReminders({
      view,
      graph,
      ccVersion: '2.1.340',
      targetPlatform: 'darwin',
      promptsDir: baseDir,
      overlayDirs: [],
      skipReminders: true,
    });
    expect(res.proxyPromptRules[0]?.outChunks).toEqual([
      'Match /\\s+/ in C:\\temp\\new.',
    ]);
    const byId = new Map(res.results.map(r => [r.id, r]));
    expect(byId.get('prompt-plain')?.applied).toBe(true);
    expect([...res.stringConstantReplacements.values()]).toContain(
      'Split on /\\s+/ and trim.'
    );
    expect(byId.get('inline-broken')).toMatchObject({
      applied: false,
      skipped: true,
    });
  });

  it('refuses a proxy rule that could cut a slot value in half', async () => {
    const head = 'End every commit message with the attribution line ';
    const image = buildSyntheticAotImage([head, '.']);
    const view = new AotImageView(image);
    const graph = makeDummyGraph(image);
    const baseDir = await makeTempDir('tweakcc-ambiguous-');
    await fs.writeFile(
      path.join(baseDir, 'system-prompt-drops-slot.md'),
      makePromptMd('Drops', 'Follow the project rules for commits.')
    );
    await fs.writeFile(
      path.join(baseDir, 'system-prompt-keeps-slot.md'),
      makePromptMd('Keeps', 'Sign commits as ${WHO}.')
    );
    const entry = (id: string) => ({
      id,
      name: id,
      description: '',
      pieces: [`${head}\${`, '}.'],
      identifiers: ['1'],
      identifierMap: { '1': 'WHO' },
      version: '2.1.340',
    });
    const resultFor = async (id: string) => {
      await fs.writeFile(
        path.join(baseDir, AOT_BASELINES_FILENAME),
        JSON.stringify({
          format: AOT_BASELINES_FORMAT,
          ccVersion: '2.1.340',
          prompts: [entry(id)],
        })
      );
      const res = await applyAotSystemPromptsAndReminders({
        view,
        graph,
        ccVersion: '2.1.340',
        targetPlatform: 'darwin',
        promptsDir: baseDir,
        overlayDirs: [],
        skipReminders: true,
      });
      return {
        verdict: res.results.find(r => r.id === id),
        rule: res.proxyPromptRules.find(r => r.id === id),
      };
    };
    const dropped = await resultFor('system-prompt-drops-slot');
    expect(dropped.rule).toBeUndefined();
    expect(dropped.verdict).toMatchObject({ applied: false, skipped: true });
    await fs.writeFile(
      path.join(baseDir, 'system-prompt-adds-after-slot.md'),
      makePromptMd('Adds', 'Sign commits as ${WHO}. Nothing else.')
    );
    const added = await resultFor('system-prompt-adds-after-slot');
    expect(added.rule).toBeUndefined();
    const kept = await resultFor('system-prompt-keeps-slot');
    expect(kept.verdict?.applied).toBe(true);
    if (kept.rule) {
      expect(
        applyProxyPromptRule(`${head}J. Smith <j@example.com>.`, kept.rule)
      ).toBe('Sign commits as J. Smith <j@example.com>.');
    }
  });

  it('compiles strictly bounded proxyPromptRules for system/tools overrides while enforcing drift and multi-consumer guards', async () => {
    const fastHead = 'Fast mode switches output speed to ';
    const fastTail = '. Toggle with /fast whenever needed.';
    const coordHead = 'Coordinator orchestrates worker tasks cleanly. ';
    const coordMid = ' End of notes. Extra verbose tutorial using ';
    const coordTail = ' that gets trimmed away.';
    const sharedTail =
      ' Never fabricate pending results while subagents are running.';
    const forkHead =
      'A fork runs in the background and keeps output out of context.';
    const collidedHead =
      'Collided prompt head shared verbatim by an untouched prompt.';
    const collidedTail =
      ' Collided prompt tail shared verbatim by the same untouched prompt.';
    const toolResHead = 'Tool execution failed because the target ';
    const toolResTail = ' was missing on disk.';
    const unboundedHead = 'Unbounded trailing template note with dynamic ';
    const driftedHead = 'This wording no longer exists in the newer binary ';
    const driftedTail = ' and must fail strict validation cleanly.';

    const image = buildSyntheticAotImage([
      fastHead,
      fastTail,
      coordHead,
      coordMid,
      coordTail,
      forkHead,
      sharedTail,
      collidedHead,
      collidedTail,
      toolResHead,
      toolResTail,
      unboundedHead,
      driftedTail,
    ]);
    const view = new AotImageView(image);
    const graph = makeDummyGraph(image);

    const baseDir = await makeTempDir('tweakcc-proxy-rules-');
    await fs.writeFile(
      path.join(baseDir, 'system-prompt-fast-wipe.md'),
      makePromptMd('Fast Wipe', '')
    );
    await fs.writeFile(
      path.join(baseDir, 'system-prompt-coordinator-trim.md'),
      makePromptMd(
        'Coordinator Trim',
        'Coordinator active. ${WORKFLOW_NOTE}${SKILL_NOTE} Done.'
      )
    );
    await fs.writeFile(
      path.join(baseDir, 'tool-description-fork-shared-tail.md'),
      makePromptMd('Fork Shared Tail', 'Fork runs in background.${EXTRA_NOTE}')
    );
    await fs.writeFile(
      path.join(baseDir, 'system-prompt-full-collision.md'),
      makePromptMd('Full Collision', '')
    );
    await fs.writeFile(
      path.join(baseDir, 'tool-result-must-not-wire.md'),
      makePromptMd('Tool Result', '')
    );
    await fs.writeFile(
      path.join(baseDir, 'system-prompt-unbounded-tail.md'),
      makePromptMd('Unbounded', '')
    );
    await fs.writeFile(
      path.join(baseDir, 'system-prompt-drifted-wire.md'),
      makePromptMd('Drifted Wire', '')
    );

    await fs.writeFile(
      path.join(baseDir, AOT_BASELINES_FILENAME),
      JSON.stringify({
        format: AOT_BASELINES_FORMAT,
        ccVersion: '2.1.340',
        prompts: [
          {
            id: 'system-prompt-fast-wipe',
            name: 'Fast Wipe',
            description: '',
            pieces: [`${fastHead}\${`, `}${fastTail}`],
            identifiers: ['1'],
            identifierMap: { '1': 'FAST_MODEL' },
            version: '2.1.340',
          },
          {
            id: 'system-prompt-coordinator-trim',
            name: 'Coordinator Trim',
            description: '',
            pieces: [
              `${coordHead}\${`,
              '}${',
              '}${',
              `}${coordMid}\${`,
              `}${coordTail}`,
            ],
            identifiers: ['1', '2', '3', '4'],
            identifierMap: {
              '1': 'WORKFLOW_NOTE',
              '2': 'SKILL_NOTE',
              '3': '""',
              '4': 'DROPPED_VAR',
            },
            version: '2.1.340',
          },
          {
            id: 'tool-description-fork-shared-tail',
            name: 'Fork Shared Tail',
            description: '',
            pieces: [`${forkHead}\${`, `}${sharedTail}`],
            identifiers: ['1'],
            identifierMap: { '1': 'EXTRA_NOTE' },
            version: '2.1.340',
          },
          {
            id: 'system-prompt-full-collision',
            name: 'Full Collision',
            description: '',
            pieces: [`${collidedHead}\${`, `}${collidedTail}`],
            identifiers: ['1'],
            identifierMap: { '1': 'COLL_VAR' },
            version: '2.1.340',
          },
          {
            id: 'tool-result-must-not-wire',
            name: 'Tool Result',
            description: '',
            pieces: [`${toolResHead}\${`, `}${toolResTail}`],
            identifiers: ['1'],
            identifierMap: { '1': 'RES_VAR' },
            version: '2.1.340',
          },
          {
            id: 'system-prompt-unbounded-tail',
            name: 'Unbounded',
            description: '',
            pieces: [`${unboundedHead}\${`, '}'],
            identifiers: ['1'],
            identifierMap: { '1': 'TAIL_VAR' },
            version: '2.1.340',
          },
          {
            id: 'system-prompt-drifted-wire',
            name: 'Drifted Wire',
            description: '',
            pieces: [`${driftedHead}\${`, `}${driftedTail}`],
            identifiers: ['1'],
            identifierMap: { '1': 'DRIFT_VAR' },
            version: '2.1.340',
          },
        ],
        unmodifiedClaims: [
          {
            text: sharedTail,
            owners: [{ id: 'tool-description-other-subagent-note' }],
          },
          {
            text: collidedHead,
            owners: [{ id: 'system-prompt-untouched-twin' }],
          },
          {
            text: collidedTail,
            owners: [{ id: 'system-prompt-untouched-twin' }],
          },
        ],
      })
    );

    const res = await applyAotSystemPromptsAndReminders({
      view,
      graph,
      ccVersion: '2.1.340',
      targetPlatform: 'darwin',
      promptsDir: baseDir,
      overlayDirs: [],
      skipReminders: true,
    });
    const rulesById = new Map(res.proxyPromptRules.map(r => [r.id, r]));
    expect(rulesById.get('system-prompt-fast-wipe')).toMatchObject({
      trimBulletOnEmpty: true,
      outChunks: [''],
      outSlotIndices: [],
    });
    expect(rulesById.get('system-prompt-coordinator-trim')).toMatchObject({
      trimBulletOnEmpty: false,
      outChunks: ['Coordinator active. ', ' Done.'],
      outSlotIndices: [0],
    });
    expect(rulesById.get('tool-description-fork-shared-tail')).toMatchObject({
      trimBulletOnEmpty: false,
      outChunks: ['Fork runs in background.', ''],
      outSlotIndices: [0],
    });
    expect(rulesById.has('system-prompt-full-collision')).toBe(false);
    expect(rulesById.has('tool-result-must-not-wire')).toBe(false);
    expect(rulesById.has('system-prompt-unbounded-tail')).toBe(false);
    expect(rulesById.has('system-prompt-drifted-wire')).toBe(false);

    const val = await validateAotSystemPrompts({
      view,
      graph,
      ccVersion: '2.1.340',
      targetPlatform: 'darwin',
      promptsDir: baseDir,
      overlayDirs: [],
    });
    const findingsById = new Map(val.findings.map(f => [f.promptId, f]));
    expect(findingsById.has('system-prompt-fast-wipe')).toBe(false);
    expect(findingsById.has('system-prompt-coordinator-trim')).toBe(false);
    expect(findingsById.has('tool-description-fork-shared-tail')).toBe(false);
    expect(findingsById.get('system-prompt-drifted-wire')?.severity).toBe(
      'error'
    );
    expect(findingsById.get('system-prompt-drifted-wire')?.message).toContain(
      'drifted'
    );
  });
});
