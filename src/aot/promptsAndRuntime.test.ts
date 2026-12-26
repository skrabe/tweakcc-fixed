import { execFile, execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { transformSync } from 'esbuild';
import { describe, expect, it } from 'vitest';

import {
  buildAnthropicProxyRedirectPatch,
  buildSummarizeFromHerePatch,
} from './codePatches';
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
import {
  generateAotPreloadSource,
  type AotPreloadRuntimeConfig,
  applyProxyPromptRule,
} from './preloadRuntime';
import {
  buildResentPromptRules,
  toReliableProxyRule,
  decodeTemplateSource,
  toTemplateSource,
  applyAotSystemPromptsAndReminders,
  splitByMustachePlaceholders,
  splitTemplateByInterpolations,
  unescapeJsTemplatePiece,
  validateAotSystemPrompts,
} from './prompts';
import type { ParsedAotGraph } from './bunGraph';
import {
  EXPLORE_PROMPT,
  PLAN_PROMPT,
  RECENT_COMPACTION_PROMPT,
  createRequestMatcher,
} from './requestTriggers';
import type { StringsFile } from '../systemPromptSync';
import {
  decodeDataWordStringConstant,
  encodeDataWordStringConstant,
  patchAotMaxEffortDefault,
  patchAotVersionIndication,
} from './dataTable';

const RESENT_POLICY =
  'Do build things from your own designs. Do not build a copy of a specific existing thing.';
const RESENT_NOTE =
  ' included measures that change how it works in a narrow area. Read the documentation there.';

describe('buildResentPromptRules', () => {
  const text = (n: number) => `Original wording number ${n}. `.repeat(4).trim();
  const originals = (edited: Array<[string, string, string]>) =>
    buildResentPromptRules(
      edited.map(([id, original]) => ({ id, pieces: [original] })),
      new Map(edited.map(([id, , now]) => [id, now]))
    ).map(rule => [rule.id, rule.outChunks[0]]);

  it('covers edited system prompts without slots and nothing else', () => {
    expect(
      originals([
        ['system-prompt-a', text(1), ''],
        ['system-prompt-short', 'Too short to be sure.', ''],
        ['tool-description-b', text(2), ''],
      ])
    ).toEqual([['system-prompt-a', '']]);
    expect(
      buildResentPromptRules(
        [
          { id: 'system-prompt-slots', pieces: [text(1), text(2)] },
          { id: 'system-prompt-stock', pieces: [text(3)] },
        ],
        new Map([['system-prompt-slots', '']])
      )
    ).toEqual([]);
  });

  it('leaves out originals that an edit keeps or that two prompts edit differently', () => {
    expect(
      originals([
        ['system-prompt-longer', text(1), `${text(1)} And more.`],
        ['system-prompt-one', text(2), 'One.'],
        ['system-prompt-two', text(2), 'Two.'],
        ['system-prompt-same-a', text(3), 'Same.'],
        ['system-prompt-same-b', text(3), 'Same.'],
      ])
    ).toEqual([['system-prompt-same-a', 'Same.']]);
  });
});

const buildSyntheticCodePatchImage = (opts: {
  architecture: number;
  strings: string[];
  identifiers?: string[];
  code: Buffer;
  fn0Start: number;
  fn0End: number;
  programTables?: Buffer;
}): Buffer => {
  const pageAlign = 16384;
  const headerSize = 576;
  const textChunks: Buffer[] = [Buffer.from([0])];
  let textLen = 1;
  const longWords: number[] = [];
  const scBuf = Buffer.alloc(opts.strings.length * 4);

  for (let i = 0; i < opts.strings.length; i++) {
    const enc = encodeAotStringBytes(opts.strings[i]);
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

  const identifiers = opts.identifiers ?? [];
  const endOfIdentifiers = 1 + identifiers.length;
  const shBuf = Buffer.alloc(endOfIdentifiers * 8);
  for (let i = 0; i < identifiers.length; i++) {
    const sid = i + 1;
    const enc = encodeAotStringBytes(identifiers[i]);
    if (enc.is16Bit && textLen % 2 !== 0) {
      textChunks.push(Buffer.from([0]));
      textLen += 1;
    }
    const off = textLen;
    textChunks.push(enc.bytes);
    textLen += enc.bytes.length;
    const hash = computeWtfRapidHash24FromBytes(enc.bytes);
    shBuf.writeUInt32LE(((off << 8) | enc.length) >>> 0, sid * 8);
    shBuf.writeUInt32LE(
      (hash |
        AOT_STRING_FLAG.HAS_TEXT |
        AOT_STRING_FLAG.IS_ATOM |
        (enc.is16Bit ? AOT_STRING_FLAG.IS_16BIT : 0)) >>>
        0,
      sid * 8 + 4
    );
  }

  const lsBuf = Buffer.alloc(longWords.length * 4);
  for (let i = 0; i < longWords.length; i++) {
    lsBuf.writeUInt32LE(longWords[i], i * 4);
  }
  const textBuf = Buffer.concat(textChunks, textLen);

  const unit = opts.architecture === AOT_ARCHITECTURE.ARM64 ? 4 : 1;
  const fsBuf = Buffer.alloc(16);
  fsBuf.writeUInt16LE(opts.fn0Start / unit, 0);
  fsBuf.writeUInt16LE(opts.fn0End / unit, 2);
  fsBuf.writeUInt32LE(0, 4);

  const secData: Buffer[] = Array.from({ length: 27 }, () => Buffer.alloc(0));
  secData[AOT_IMAGE_SECTION.FunctionStarts] = fsBuf;
  secData[AOT_IMAGE_SECTION.LongStrings] = lsBuf;
  secData[AOT_IMAGE_SECTION.Text] = textBuf;
  secData[AOT_IMAGE_SECTION.StringConstants] = scBuf;
  secData[AOT_IMAGE_SECTION.StringHeaders] = shBuf;
  if (opts.programTables) {
    secData[AOT_IMAGE_SECTION.ProgramTables] = opts.programTables;
  }

  let cursor = Math.ceil(headerSize / 16) * 16;
  const ranges: Array<{ offset: number; size: number }> = [];
  for (let i = 0; i < 27; i++) {
    cursor = Math.ceil(cursor / 16) * 16;
    ranges.push({ offset: cursor, size: secData[i].length });
    cursor += secData[i].length;
  }

  const codeOffset = Math.ceil(cursor / pageAlign) * pageAlign;
  const execSize = Math.ceil(opts.code.length / pageAlign) * pageAlign;
  const totalSize = codeOffset + execSize;
  const out = Buffer.alloc(totalSize);

  AOT_IMAGE_MAGIC.copy(out, 0);
  out.writeBigUInt64LE(BigInt(totalSize), 32);
  out.writeBigUInt64LE(BigInt(codeOffset), 40);
  out.writeBigUInt64LE(BigInt(execSize), 48);
  out.writeBigUInt64LE(BigInt(execSize), 64);
  out.writeUInt32LE(5, 72);
  out[90] = opts.architecture;
  out[91] = 1;
  out[93] = AOT_IMAGE_FORM.PositionIndependent;

  const countsOffset = 112 + 27 * 8;
  const numbersOffset = countsOffset + 220;
  out.writeUInt32LE(2, countsOffset);
  out.writeUInt32LE(endOfIdentifiers, numbersOffset + 8);
  out.writeUInt32LE(endOfIdentifiers, numbersOffset + 12);
  for (let i = 0; i < 27; i++) {
    out.writeUInt32LE(ranges[i].offset, 112 + i * 8);
    out.writeUInt32LE(ranges[i].size, 112 + i * 8 + 4);
    secData[i].copy(out, ranges[i].offset);
  }
  opts.code.copy(out, codeOffset);
  return out;
};

describe('AOT prompt template helpers', () => {
  it('unescapes JS template literal escape sequences', () => {
    expect(
      unescapeJsTemplatePiece('line1\\nline2\\t\\`tick\\`\\${var}\\\\end')
    ).toBe('line1\nline2\t`tick`${var}\\end');
    expect(unescapeJsTemplatePiece('\\u2014\\u{2605}\\x41')).toBe('—★A');
  });

  it('splits balanced template interpolations including nested braces and quotes', () => {
    const res = splitTemplateByInterpolations(
      'prefix ${FOO ? {a: 1} : bar} middle ${BAZ} suffix'
    );
    expect(res).toEqual({
      chunks: ['prefix ', ' middle ', ' suffix'],
      slots: ['FOO ? {a: 1} : bar', 'BAZ'],
    });
    const nested = splitTemplateByInterpolations(
      'head ${COND ? "unbalanced } brace" : `nested ${INNER} with { brace`} tail'
    );
    expect(nested).toEqual({
      chunks: ['head ', ' tail'],
      slots: ['COND ? "unbalanced } brace" : `nested ${INNER} with { brace`'],
    });
    expect(splitTemplateByInterpolations('broken ${UNCLOSED')).toBeNull();

    const escaped = splitTemplateByInterpolations(
      'regex \\$ -> $ and \\${LITERAL} and \\\\${REAL_SLOT} with \\`tick\\`'
    );
    expect(escaped).toEqual({
      chunks: ['regex \\$ -> $ and ${LITERAL} and \\\\', ' with `tick`'],
      slots: ['REAL_SLOT'],
    });
  });

  it('splits mustache reminder placeholders', () => {
    expect(
      splitByMustachePlaceholders('File {{filename}} has {{count}} lines.')
    ).toEqual({
      chunks: ['File ', ' has ', ' lines.'],
      slots: ['filename', 'count'],
    });
  });
});

describe('DataTable DataWord & version indication', () => {
  it('round-trips StringConstant cids with 1-based << 3 shift', () => {
    for (const cid of [0, 1, 175150, 193876]) {
      const w = encodeDataWordStringConstant(cid);
      expect(w & 7n).toBe(0n);
      expect(decodeDataWordStringConstant(w)).toBe(cid);
    }
    expect(decodeDataWordStringConstant(0n)).toBeNull();
    expect(decodeDataWordStringConstant(0x12345n)).toBeNull();
  });

  it('patches version display StringConstant with (tweakcc-fixed) suffix', () => {
    const raw = buildSyntheticCodePatchImage({
      architecture: AOT_ARCHITECTURE.ARM64,
      strings: ['2.1.340 (Claude Code)', 'other'],
      code: Buffer.alloc(64),
      fn0Start: 0,
      fn0End: 32,
    });
    const view = new AotImageView(raw);
    const res = patchAotVersionIndication(view, '2.9.45', '2.1.340');
    expect(res.applied).toBe(true);
    expect(res.stringConstantReplacements.get(0)).toBe(
      '2.1.340 (Claude Code)\n2.9.45 (tweakcc-fixed)'
    );
  });

  it('patches Opus default_effort slots in ProgramTables via child pointers without touching Sonnet', () => {
    const strings = [
      'effort',
      'effort_and_mode',
      'medium',
      'xhigh',
      'high',
      'max',
      'opus',
      'sonnet',
      'claude-opus-5-5',
      'claude-opus-4-7',
      'claude-sonnet-5-5',
      'auto',
    ];
    const cid = (s: string) => strings.indexOf(s);
    const wStr = (s: string) => encodeDataWordStringConstant(cid(s));
    const pt = Buffer.alloc(640);
    const base = 64;

    pt.writeBigUInt64LE(wStr('effort'), 8);

    const writePair = (
      off: number,
      kind: string,
      level: string,
      model: string
    ) => {
      pt.writeBigUInt64LE(0xd8e400000004n, off);
      pt.writeBigUInt64LE(wStr(kind), off + 16);
      pt.writeBigUInt64LE(wStr(level), off + 24);
      if (kind === 'effort_and_mode') {
        pt.writeBigUInt64LE(wStr('auto'), off + 32);
      }
      const parentOff = off + 40;
      pt.writeBigUInt64LE(0xdc5c00000004n, parentOff);
      pt.writeBigUInt64LE(wStr(model), parentOff + 16);
      pt.writeBigUInt64LE(BigInt((off - base) | 4), parentOff + 24);
    };

    writePair(80, 'effort', 'medium', 'claude-opus-5-5');
    writePair(160, 'effort', 'medium', 'claude-sonnet-5-5');
    writePair(240, 'effort_and_mode', 'xhigh', 'claude-opus-4-7');

    const capOff = 360;
    pt.writeBigUInt64LE(0xd47c00000008n, capOff);
    pt.writeBigUInt64LE(0xfffe0000000f4240n, capOff + 16);
    pt.writeBigUInt64LE(0xfffe00000001f400n, capOff + 24);
    pt.writeBigUInt64LE(wStr('opus'), capOff + 48);
    pt.writeBigUInt64LE(wStr('medium'), capOff + 64);

    const parentCapOff = capOff + 144;
    pt.writeBigUInt64LE(0xe2dc0000000en, parentCapOff);
    pt.writeBigUInt64LE(wStr('claude-opus-5-5'), parentCapOff + 16);
    pt.writeBigUInt64LE(BigInt((capOff - base) | 4), parentCapOff + 64);

    const raw = buildSyntheticCodePatchImage({
      architecture: AOT_ARCHITECTURE.ARM64,
      strings,
      code: Buffer.alloc(64),
      fn0Start: 0,
      fn0End: 32,
      programTables: pt,
    });
    const view = new AotImageView(raw);
    const res = patchAotMaxEffortDefault(view);
    expect(res.applied).toBe(true);
    const patchedOffsets = res.programTablesPatches
      .map(p => p.offset)
      .sort((a, b) => a - b);
    expect(patchedOffsets).toEqual([104, 264, 424]);
    for (const p of res.programTablesPatches) {
      expect(decodeDataWordStringConstant(p.data.readBigUInt64LE(0))).toBe(
        cid('max')
      );
    }
  });
});

const seededRandom = (seed: number) => () => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 2 ** 32;
};

describe('toTemplateSource', () => {
  const sent = (file: string, escapedLike?: string) => {
    const split = splitTemplateByInterpolations(
      toTemplateSource(file, escapedLike)
    )!;
    return split.chunks
      .map((c, i) => decodeTemplateSource(c) + (split.slots[i] ?? ''))
      .join('');
  };

  it('sends a file as it is written', () => {
    for (const text of [
      '{"message":"PR /123\\\\nresult: status","pattern":"\\\\.(ts|js)$"}',
      'Match /\\s+PS1\\s*=/ and `use Foo\\Bar`.',
      'Write `x` as \\`x\\` inside a template.',
      'Share \\\\server\\x, price \\$5, or C:\\',
    ]) {
      expect(sent(text)).toBe(text);
    }
  });

  it('reads slots, and literal text that looks like one', () => {
    expect(sent('Use ${TOOL} in \\${HOME}.')).toBe('Use TOOL in ${HOME}.');
    expect(sent('`C:\\\\${DIR}\\x` and \\\\\\${DIR}')).toBe(
      '`C:\\DIR\\x` and \\${DIR}'
    );
    expect(sent('${A?`\\`a\\``:""} costs `$5`')).toBe(
      'A?`\\`a\\``:"" costs `$5`'
    );
  });

  it('treats an opening without an end as text', () => {
    for (const text of [
      'Write {"path":"C:\\\\temp"} and start the variable with ${',
      '`${` opens a slot, ',
    ]) {
      expect(sent(text)).toBe(text);
      expect(sent(text + ' then \\${X}')).toBe(text + ' then ${X}');
    }
    expect(sent('Open with ${ and use ${TOOL}.')).toBe(
      'Open with ${ and use TOOL.'
    );
  });

  describe('in a set that does not declare plain text', () => {
    const source =
      'Paths: \\`HKLM:\\\\SOFTWARE\\\\...\\`. Match \\`last\\\\|trace\\` with \\`grep\\`.';

    it('reads a fully escaped file like source code', () => {
      expect(
        sent('Use \\`HKCU:\\\\...\\` in ${DIR}, like \\`ls\\`.', source)
      ).toBe('Use `HKCU:\\...` in DIR, like `ls`.');
    });

    it('reads a partly escaped file by what was copied from the original', () => {
      expect(
        sent('Match \\`last\\\\|trace\\` or `x`, not \\d or \\\\.js.', source)
      ).toBe('Match `last\\|trace` or `x`, not \\d or \\\\.js.');
    });

    it('sends a file without escaped backticks as it is written', () => {
      const json = '{"path":"C:\\\\temp","keys":"HKLM:\\\\SOFTWARE\\\\..."}';
      expect(sent(json, source)).toBe(json);
      expect(sent(`Use \`ls\`. ${json}`, source)).toBe(`Use \`ls\`. ${json}`);
    });

    it('keeps a lone backslash in code formatting', () => {
      const text = 'Write each `\\` as `/`, like the `ls` tool.';
      expect(sent(text, 'Replace each `\\` with `/`.')).toBe(text);
    });

    it('keeps escaped backticks that the original has as text', () => {
      const text = 'Run `echo "\\`date\\`"` first.';
      expect(sent(text, 'Run \\`echo "\\\\\\`date\\\\\\`"\\` now.')).toBe(text);
    });
  });

  it('keeps any text intact', () => {
    const random = seededRandom(5);
    const atoms = ['\\', '\\\\', '`', '${', '"', '\n', ' ', 'n', 'a.b', '$'];
    for (let round = 0; round < 5000; round++) {
      const text = Array.from(
        { length: 1 + Math.floor(random() * 12) },
        () => atoms[Math.floor(random() * atoms.length)]
      ).join('');
      const file = text.replace(/(\\*)\$\{/g, '$1$1\\${');
      expect(sent(file)).toBe(text);
    }
  });
});

describe('createRequestMatcher', () => {
  const explore = 'You are a file search specialist for Claude Code. Search.';
  const plan =
    'You are a software architect and planning specialist for Claude Code.';
  const stock = [
    explore,
    plan,
    ' cc_is_subagent=true;',
    '# Working as a subagent\nReport back.',
  ];
  const matcher = (
    edits: Record<string, string> = {},
    proxied: Record<string, string> = {},
    strings = stock
  ) => {
    const idOf = (text: string) =>
      text === explore ? EXPLORE_PROMPT : PLAN_PROMPT;
    return createRequestMatcher({
      view: {
        getStringConstantLookup: () => new Map(strings.map((t, i) => [t, i])),
      },
      replacements: new Map(
        Object.entries(edits).map(([t, now]) => [strings.indexOf(t), now])
      ),
      editedPrompts: new Map(
        Object.entries({ ...edits, ...proxied }).map(([t, now]) => [
          idOf(t),
          now,
        ])
      ),
      editedCids: new Map(
        Object.keys(edits).map(t => [idOf(t), new Set([strings.indexOf(t)])])
      ),
      proxyRules: Object.entries(proxied).map(([t, now]) => ({
        id: idOf(t),
        outChunks: [now],
      })),
    });
  };
  const shared = 'You are a read-only agent working in this repository.';
  const find = 'Find code fast and report where each match is.';
  const design = 'Design the change and list the files it touches.';

  it('accepts a program that still sends every text the patch looks for', () => {
    expect(matcher().problemOf('subagent-models')).toBeNull();
  });

  it('names the text that is gone from the program', () => {
    expect(
      matcher({}, {}, [explore, ...stock.slice(2)]).problemOf('subagent-models')
    ).toContain('software architect');
  });

  it('skips lines that two edited prompts share', () => {
    const { markerOf, problemOf } = matcher(
      { [explore]: `${shared}\n${find}` },
      { [plan]: `${shared}\n${design}` }
    );
    expect(markerOf('subagent-models', EXPLORE_PROMPT)).toBe(find);
    expect(markerOf('subagent-models', PLAN_PROMPT)).toBe(design);
    expect(problemOf('subagent-models')).toBeNull();
  });

  it('skips a line that Claude Code itself sends in other requests', () => {
    const identity =
      "You are Claude Code, Anthropic's official CLI for Claude.";
    const strings = [...stock, identity];
    const edited = `${identity}\n${find}`;
    for (const { markerOf } of [
      matcher({ [explore]: edited }, {}, strings),
      matcher({}, { [explore]: edited }, strings),
    ]) {
      expect(markerOf('subagent-models', EXPLORE_PROMPT)).toBe(find);
    }
    expect(
      matcher({ [explore]: identity }, {}, strings).problemOf('subagent-models')
    ).toContain('a line that no other prompt has');
  });

  it('only counts what the rewind code can see', () => {
    const recent =
      'Your task is to create a detailed summary of the RECENT portion of the conversation in <summary>.';
    const strings = [
      'This session is being continued from a previous conversation that ran out of context.',
      'Your task is to create a detailed summary of the conversation so far. <summary>',
      'This summary will be placed at the start of a continuing session. <summary>',
      recent,
    ];
    const problemWith = (edited: string) =>
      createRequestMatcher({
        view: {
          getStringConstantLookup: () => new Map(strings.map((t, i) => [t, i])),
        },
        replacements: new Map([[3, edited]]),
        editedPrompts: new Map([[RECENT_COMPACTION_PROMPT, edited]]),
        editedCids: new Map([[RECENT_COMPACTION_PROMPT, new Set([3])]]),
        proxyRules: [],
      }).problemOf('fix-rewind-summary-header');
    const line = 'You are summarizing after the user chose to rewind.';
    expect(problemWith(`${line}\nUse <summary>.`)).toBeNull();
    expect(problemWith(line)).toContain('<summary>');
    expect(
      problemWith(`Rewind\n\nAdditional instructions:\n${line}\n<summary>`)
    ).toContain('near its start');
  });

  it('reports edited prompts that cannot be told apart', () => {
    expect(
      matcher({ [explore]: shared, [plan]: shared }).problemOf(
        'subagent-models'
      )
    ).toContain('a line that no other prompt has');
    expect(
      matcher({ [plan]: `${explore} ${design}` }).problemOf('subagent-models')
    ).toContain("can't be told apart");
  });
});

describe('toReliableProxyRule', () => {
  const rule = (
    chunks: string[],
    outChunks: string[],
    outSlotIndices: number[]
  ) => ({
    id: 'system-prompt-x',
    chunks,
    anchorIndex: chunks.reduce(
      (best, c, i) => (c.length > chunks[best].length ? i : best),
      0
    ),
    outChunks,
    outSlotIndices,
    trimBulletOnEmpty: false,
  });
  const render = (chunks: string[], values: string[]) =>
    chunks.map((c, i) => c + (values[i] ?? '')).join('');

  it('refuses a rule that changes nothing', () => {
    const chunks = ['The failing line is at ', '. Look there first.'];
    expect(toReliableProxyRule(rule(chunks, chunks, [0]))).toBeNull();
  });

  it('leaves a prompt alone when a value makes its slots uncertain', () => {
    const chunks = ['The failing line is at ', ':', '. Look there first.'];
    const checked = toReliableProxyRule(
      rule(chunks, ['At ', ':', '. Open ', '.'], [0, 1, 0])
    )!;
    const sent = (file: string) =>
      applyProxyPromptRule(render(chunks, [file, '42']), checked);
    expect(sent('src/main.ts')).toBe('At src/main.ts:42. Open src/main.ts.');
    expect(sent('C:\\src\\main.ts')).toBe(
      render(chunks, ['C:\\src\\main.ts', '42'])
    );
    const kept = toReliableProxyRule(
      rule(chunks, ['At ', ':', '. Look.'], [0, 1])
    )!;
    expect(kept.uncertainChunks).toBeUndefined();
    expect(applyProxyPromptRule(render(chunks, ['C:\\a', '4']), kept)).toBe(
      'At C:\\a:4. Look.'
    );
  });

  it('refuses a rule whose end can be mistaken', () => {
    expect(
      toReliableProxyRule(
        rule(
          ['The failing line is at ', '.'],
          ['At ', ', that is ', '.'],
          [0, 0]
        )
      )
    ).toBeNull();
  });

  it('leaves a prompt alone when a slot repeats its opening', () => {
    const chunks = ['The task you were given is ', '. That is all of it.'];
    const candidate = rule(chunks, ['Task: ', '.'], [0]);
    const plain = render(chunks, ['fix it']);
    const nested = render(chunks, [`to quote "${chunks[0]}"`]);
    expect(applyProxyPromptRule(`${nested}\n${plain}`, candidate)).toBe(
      `${nested}\nTask: fix it.`
    );
  });

  it('rewrites a prompt exactly even when slots contain its short fragments', () => {
    const random = seededRandom(11);
    const pick = <T>(items: readonly T[]): T =>
      items[Math.floor(random() * items.length)];
    const texts = [
      ...[':', ' ', '. ', ' (', ')', '\n', ' in ', '/', ', '],
      ...[' and then continue with ', '\n\nWhen it is done, report '],
    ];
    const values = [
      ...['', 'x', 'C:\\src\\main.ts:42', 'a: b (c). d/e, f', '\n\n', '$&'],
    ];
    let accepted = 0;
    let rewritten = 0;
    for (let round = 0; round < 20000; round++) {
      const slotCount = 1 + Math.floor(random() * 4);
      const chunks = [
        'The task you were given is ',
        ...Array.from({ length: slotCount - 1 }, () => pick(texts)),
        pick(['. That is all of it.', '.', ' end']),
      ];
      const outSlotIndices =
        random() < 0.5
          ? Array.from({ length: slotCount }, (_, i) => i)
          : Array.from({ length: Math.floor(random() * 4) }, () =>
              Math.floor(random() * slotCount)
            );
      const outChunks = Array.from(
        { length: outSlotIndices.length + 1 },
        (_, i) => (random() < 0.6 ? (chunks[i] ?? '!') : pick(texts))
      );
      const candidate = toReliableProxyRule(
        rule(chunks, outChunks, outSlotIndices)
      );
      if (candidate === null) continue;
      accepted++;
      const slots = chunks.slice(1).map(() => pick(values) + pick(values));
      const before = `Intro.\n${render(chunks, slots)}\nOutro.`;
      const after = applyProxyPromptRule(before, candidate);
      const wanted = render(
        outChunks,
        outSlotIndices.map(i => slots[i])
      );
      const exact = `Intro.\n${wanted}\nOutro.`;
      if (candidate.uncertainChunks) expect([before, exact]).toContain(after);
      else expect(after).toBe(exact);
      if (after === exact) rewritten++;
    }
    expect(accepted).toBeGreaterThan(3000);
    expect(rewritten).toBeGreaterThan(2000);
  });
});

describe('AOT preload runtime generation & safety invariants', () => {
  const sampleConfig: AotPreloadRuntimeConfig = {
    tweakccVersion: '2.9.44',
    proxyEnabled: true,
    proxyEnvKey: 'APIConnectionTimeoutError',
    growthBookFlags: { tengu_quiet_ember: true, tengu_onyx_plover: true },
    modelCapabilities: ['fable_5_mitigations', 'finishing_work_guidance'],
    apiTransforms: {
      noGlobalCacheScope: true,
      stripEmptySystemReminders: true,
      emptyEnvironment: true,
      suppressDeferredTools: true,
      suppressLineNumbers: true,
      outputStyleTurnReminder: true,
      compactionHighEffort: true,
      compactionNeedles: ['Custom overridden compaction lead-in'],
      fixRewindSummaryHeader: {
        enabled: true,
        fromNeedles: ['Custom rewind from needle'],
        upToNeedles: ['Custom rewind up-to needle'],
      },
      maxEffortDefault: false,
      disableAgentSummaries: true,
      autoModeClassifierModel: 'claude-haiku-4-5',
      subagentModels: {
        plan: 'claude-opus-4-8',
        explore: 'claude-haiku-4-5',
        generalPurpose: 'claude-sonnet-4-6',
        exploreNeedle: 'Custom overridden explore persona',
        planNeedle: 'Edited plan prompt with its own line.',
      },
      refusalFallback: {
        enabled: true,
        routes: { opus: ['claude-sonnet-4-6'] },
      },
      fffInstructionHygiene: {
        bashGuidance: "Use fff files '<query>' for fuzzy discovery.",
        ownedToolSuffixes: {
          Bash: ['\n\nLegacy Bash suffix'],
          Grep: ['\n\nLegacy Grep suffix'],
        },
        ownedProjectGuidance: ['Legacy project guidance'],
        injectBashGuidance: true,
      },
      resentPromptRules: buildResentPromptRules(
        [
          { id: 'system-prompt-resent-policy', pieces: [RESENT_POLICY] },
          { id: 'system-prompt-resent-note', pieces: [RESENT_NOTE] },
        ],
        new Map([
          ['system-prompt-resent-policy', ''],
          ['system-prompt-resent-note', ' left gaps. Look things up.'],
        ])
      ),
      proxyPromptRules: [
        {
          id: 'system-prompt-fast-mode-environment-note',
          chunks: [
            'Fast mode for Claude Code switches the session to ',
            '. Toggle with /fast.',
          ],
          anchorIndex: 0,
          outChunks: [''],
          outSlotIndices: [],
          trimBulletOnEmpty: true,
        },
        {
          id: 'system-prompt-coordinator-mode',
          chunks: [
            'Coordinator orchestrates engineering tasks cleanly. ',
            ' Long verbose examples mentioning ',
            ' end here.',
          ],
          anchorIndex: 0,
          outChunks: ['Coordinator active. ', ' Ready.'],
          outSlotIndices: [0],
          trimBulletOnEmpty: false,
        },
        {
          id: 'tool-description-snooze-delay',
          chunks: [
            'Schedule resume in dynamic mode using ',
            ' with default verbose guidance ',
            ' omitted cleanly.',
          ],
          anchorIndex: 0,
          outChunks: ['Resume via ', '.'],
          outSlotIndices: [0],
          trimBulletOnEmpty: false,
        },
        {
          id: 'tool-parameter-snooze-delay',
          chunks: [
            'Delay in seconds before next autonomous wakeup tick (max ',
            ' seconds).',
          ],
          anchorIndex: 0,
          outChunks: ['Delay in seconds (max ', 's).'],
          outSlotIndices: [0],
          trimBulletOnEmpty: false,
        },
        {
          id: 'system-prompt-emdash-models',
          chunks: [
            'The most recent Claude models are the Claude 5 family. Model IDs — ',
            '. Default to the latest models.',
          ],
          anchorIndex: 0,
          outChunks: [''],
          outSlotIndices: [],
          trimBulletOnEmpty: true,
        },
      ],
    },
    webFetchUserAgent: 'CustomUA/1.0',
    processHooks: {
      rgFffWrapperPath: '/bin/echo',
      fffViewerDirectory: '/tmp/fake-fff-viewers',
      fffViewerSetupSnippet:
        'export RG_FFF_VIEWER_DIR=/tmp/fake-fff-viewers/7; export PATH="/tmp/fake-fff-viewers/7:$PATH"',
      claudeMdAltNames: ['AGENTS.md'],
    },
    ttyHooks: {
      tmuxGraphicsPassthrough: true,
      filterScrollEscapeSequences: true,
      disableCtrlZ: true,
    },
  };

  it('generates syntactically valid ESM with per-process random token auth and strict reminder provenance', () => {
    const src = generateAotPreloadSource(sampleConfig);
    const parsed = transformSync(src, { loader: 'js', format: 'esm' });
    expect(parsed.code.length).toBeGreaterThan(1000);
    expect(src).toContain('crypto.randomBytes(32)');
    expect(src).toContain('status: 403');
    expect(src).toContain('isStandaloneSystemReminderBlock');
    expect(src).toContain('sentAnyVisibleDelta');
    expect(src).toContain('inspectSseFrame');
    expect(src).toContain('ORIG_ANTHROPIC_BASE_URL');
    expect(src).toContain('TWEAKCC_PRELOAD_SELFTEST');
    expect(src).not.toContain("Object.defineProperty(Bun, 'spawn'");
    expect(src).toContain('Bun.spawn = function tweakccBunSpawn');
    expect([...src].every(ch => ch.charCodeAt(0) <= 0x7f)).toBe(true);
  });

  it('enforces proxy auth, scrubs child env via Bun.spawnSync, preserves standalone user reminder prompts, and transforms role=system/tools under live Bun', async () => {
    let hasBun = false;
    try {
      execFileSync('bun', ['--version'], { stdio: 'ignore' });
      hasBun = true;
    } catch {
      hasBun = false;
    }
    if (!hasBun) return;

    const tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'aot-preload-live-')
    );
    const upstreamRequests: Array<Record<string, unknown>> = [];
    const mockUpstream = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        upstreamRequests.push(body);
        if (
          body.stream === true &&
          body.metadata?.sseMode === 'refusal-after-heartbeats'
        ) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          if (body.model === 'claude-opus-5-5') {
            for (let i = 0; i < 20; i++) {
              res.write(': heartbeat ' + i + '\n\n');
            }
            res.write(
              'event: message_start\ndata: {\ndata:   "type": "message_start",\ndata:   "message": { "id": "m1", "model": "claude-opus-5-5" }\ndata: }\n\n'
            );
            res.write(
              'event: message_delta\ndata: {\ndata:   "type": "message_delta",\ndata:   "delta": { "stop_reason": "refusal" }\ndata: }\n\n'
            );
            res.write(
              'event: message_stop\ndata: {"type": "message_stop"}\n\n'
            );
            res.end();
            return;
          }
          res.write(
            'event: content_block_delta\ndata: {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "FALLBACK_OK"}}\n\n'
          );
          res.write('event: message_stop\ndata: {"type": "message_stop"}\n\n');
          res.end();
          return;
        }
        if (
          body.stream === true &&
          body.metadata?.sseMode === 'refusal-after-delta'
        ) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(
            'event: content_block_delta\ndata: {\ndata:   "type": "content_block_delta",\ndata:   "delta": { "type": "text_delta", "text": "PARTIAL_OK" }\ndata: }\n\n'
          );
          res.write(
            'event: message_delta\ndata: {\ndata:   "type": "message_delta",\ndata:   "delta": { "stop_reason": "refusal" }\ndata: }\n\n'
          );
          res.write('event: message_stop\ndata: {"type": "message_stop"}\n\n');
          res.end();
          return;
        }
        if (
          body.stream === true &&
          body.metadata?.sseMode === 'rewind-split-summary'
        ) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(
            'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n'
          );
          for (const part of [
            '<analysis>Plan <summary>inner</summary></analysis>\n\n<summary>Captured later work.',
            '</sum',
            'mary',
            '>',
          ]) {
            res.write(
              'event: content_block_delta\ndata: ' +
                JSON.stringify({
                  type: 'content_block_delta',
                  index: 0,
                  delta: { type: 'text_delta', text: part },
                }) +
                '\n\n'
            );
          }
          res.write(
            'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n'
          );
          res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
          res.end();
          return;
        }
        if (
          body.stream === true &&
          body.metadata?.sseMode === 'rewind-already-noted'
        ) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(
            'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n'
          );
          res.write(
            'event: content_block_delta\ndata: ' +
              JSON.stringify({
                type: 'content_block_delta',
                index: 0,
                delta: {
                  type: 'text_delta',
                  text: '<summary>Body\n\nThis summary comes from a rewind already.</summary>',
                },
              }) +
              '\n\n'
          );
          res.write(
            'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n'
          );
          res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
          res.end();
          return;
        }
        if (
          body.stream === true &&
          body.metadata?.sseMode === 'rewind-trailing-partial'
        ) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(
            'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n'
          );
          res.write(
            'event: content_block_delta\ndata: ' +
              JSON.stringify({
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'text_delta', text: 'ended-with</sum' },
              }) +
              '\n\n'
          );
          res.write(
            'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n'
          );
          res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
          res.end();
          return;
        }
        if (
          body.stream === true &&
          body.metadata?.sseMode === 'rewind-refusal-then-summary'
        ) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          if (body.model === 'claude-opus-5-5') {
            res.write(
              'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"refusal"}}\n\n'
            );
            res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
            res.end();
            return;
          }
          res.write(
            'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n'
          );
          for (const part of ['<summary>Fallback summary', '</su', 'mmary>']) {
            res.write(
              'event: content_block_delta\ndata: ' +
                JSON.stringify({
                  type: 'content_block_delta',
                  index: 0,
                  delta: { type: 'text_delta', text: part },
                }) +
                '\n\n'
            );
          }
          res.write(
            'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n'
          );
          res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
          res.end();
          return;
        }
        if (
          body.stream === true &&
          body.metadata?.sseMode === 'rewind-start-split-and-analysis-marker'
        ) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(
            'event: content_block_start\ndata: ' +
              JSON.stringify({
                type: 'content_block_start',
                index: 0,
                content_block: {
                  type: 'text',
                  text: '<analysis>Quoted: This summary comes from a rewind.</analysis>\n<summary>Start text</sum',
                },
              }) +
              '\n\n'
          );
          res.write(
            'event: content_block_delta\ndata: ' +
              JSON.stringify({
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'text_delta', text: 'mary>' },
              }) +
              '\n\n'
          );
          res.write(
            'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n'
          );
          res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
          res.end();
          return;
        }
        if (body.metadata?.jsonMode === 'rewind-up-to') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'msg_rw_up_to',
              type: 'message',
              role: 'assistant',
              content: [
                {
                  type: 'text',
                  text: '<analysis>Note: This summary comes from a rewind</analysis>\n<summary>Earlier work.</summary> trailing example: </summary>',
                },
              ],
            })
          );
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ received: body }));
      });
    });
    await new Promise<void>(resolve =>
      mockUpstream.listen(0, '127.0.0.1', resolve)
    );
    const upstreamPort = (mockUpstream.address() as { port: number }).port;
    const upstreamUrl = `http://127.0.0.1:${upstreamPort}`;
    try {
      const stylesDir = path.join(tmpDir, '.claude', 'output-styles');
      await fs.mkdir(stylesDir, { recursive: true });
      await fs.writeFile(
        path.join(stylesDir, 'custom-terse.md'),
        `---
name: Custom Terse
turn-reminder: >
  Reply in 3 bullets max.
  Skip preamble.
---
Body.
`,
        'utf8'
      );
      await fs.writeFile(
        path.join(stylesDir, 'plain-style.md'),
        `---
name: Plain Style
---
Body.
`,
        'utf8'
      );
      const preloadFile = path.join(tmpDir, 'preload.mjs');
      await fs.writeFile(
        preloadFile,
        generateAotPreloadSource(sampleConfig),
        'utf8'
      );
      const runnerFile = path.join(tmpDir, 'runner.mjs');
      await fs.writeFile(
        runnerFile,
        `
const proxyUrl = process.env.APIConnectionTimeoutError;
if (!proxyUrl || !proxyUrl.startsWith('http://127.0.0.1:')) throw new Error('proxy not bound');
const parsed = new URL(proxyUrl);
const tokenHex = parsed.pathname.slice(1);
if (!/^[0-9a-f]{64}$/.test(tokenHex)) throw new Error('expected 256-bit hex token, got len=' + tokenHex.length);
const unauth = await fetch(parsed.origin + '/v1/messages', { method: 'POST', body: '{}' });
if (unauth.status !== 403) throw new Error('expected 403 unauth, got ' + unauth.status);
if (!process.env.CLAUDE_CODE_MODEL_CAPABILITIES?.includes('fable_5_mitigations')) {
  throw new Error('model capabilities not injected');
}

const child = Bun.spawnSync(['node', '-e', 'console.log(JSON.stringify({p:process.env.APIConnectionTimeoutError||null,b:process.env.ANTHROPIC_BASE_URL||null,c:process.env.CLAUDE_CODE_MODEL_CAPABILITIES||null}))']);
const childEnv = JSON.parse(child.stdout.toString('utf8'));
if (childEnv.p !== null || childEnv.b !== ${JSON.stringify(upstreamUrl)} || childEnv.c !== null) {
  throw new Error('child env leaked or base url not restored: ' + JSON.stringify(childEnv));
}
const customEnvChild = Bun.spawnSync(
  ['node', '-e', 'console.log(JSON.stringify({b:process.env.ANTHROPIC_BASE_URL||null}))'],
  { env: { PATH: process.env.PATH, ANTHROPIC_BASE_URL: 'https://caller-custom.example' } }
);
const customEnvOut = JSON.parse(customEnvChild.stdout.toString('utf8'));
if (customEnvOut.b !== 'https://caller-custom.example') {
  throw new Error('caller-supplied ANTHROPIC_BASE_URL was overwritten: ' + JSON.stringify(customEnvOut));
}
const omittedEnvChild = Bun.spawnSync(
  ['node', '-e', 'console.log(JSON.stringify({b:process.env.ANTHROPIC_BASE_URL||null}))'],
  { env: { PATH: process.env.PATH } }
);
const omittedEnvOut = JSON.parse(omittedEnvChild.stdout.toString('utf8'));
if (omittedEnvOut.b !== null) {
  throw new Error('explicitly omitted ANTHROPIC_BASE_URL was injected from parent: ' + JSON.stringify(omittedEnvOut));
}
const bashChild = Bun.spawnSync(['/bin/sh', '-c', "export PATH=/usr/bin:/bin && eval 'type fff && echo VIEWER=$RG_FFF_VIEWER_DIR && echo PATH=$PATH' && pwd -P >| /dev/null"]);
const bashOut = bashChild.stdout.toString('utf8');
if (!bashOut.includes('VIEWER=/tmp/fake-fff-viewers/7') || !bashOut.includes('PATH=/tmp/fake-fff-viewers/7:') || !/fff/.test(bashOut)) {
  throw new Error('fff bash shell injection failed: ' + bashOut + ' stderr: ' + bashChild.stderr.toString('utf8'));
}

const proxyResp = await fetch(proxyUrl + '/v1/messages', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    model: 'claude-opus-5-5',
    system: [
      {
        type: 'text',
        text: 'Core prompt Legacy project guidance\\n\\n\\nPreserved triple newline block.\\n\\n# Environment\\n - \\n - The most recent Claude models are the Claude 5 family. Model IDs — Opus 5.5. Default to the latest models.\\n - Fast mode for Claude Code switches the session to Claude Opus. Toggle with /fast.\\n\\nQuoted opening: Coordinator orchestrates engineering tasks cleanly. \\nUnrelated middle instruction.\\nCoordinator orchestrates engineering tasks cleanly. [AMBIGUOUS] Long verbose examples mentioning extra text end here.\\nCoordinator orchestrates engineering tasks cleanly. [WORKFLOW+SKILL] Long verbose examples mentioning extra text end here.',
        cache_control: { type: 'ephemeral', scope: 'global' },
      },
      { type: 'text', text: 'The training of Opus${RESENT_NOTE}\\n\\nServer text without an edit.\\n\\n${RESENT_POLICY}' },
    ],
    tools: [
      { name: 'Bash', description: 'Run bash\\n\\nLegacy Bash suffix' },
      { name: 'Agent', description: 'Agent tool.\\n\\nCoordinator orchestrates engineering tasks cleanly. X Long verbose examples mentioning Y end here.' },
      {
        name: 'ScheduleWakeup',
        description: 'Schedule resume in dynamic mode using <tick> with default verbose guidance blah blah omitted cleanly.',
        input_schema: {
          type: 'object',
          properties: {
            delay: {
              type: 'number',
              description: 'Delay in seconds before next autonomous wakeup tick (max 3600 seconds).',
            },
            literalConst: {
              const: {
                description: 'Delay in seconds before next autonomous wakeup tick (max 99 seconds).',
              },
            },
            literalEnum: {
              enum: [
                {
                  description: 'Delay in seconds before next autonomous wakeup tick (max 88 seconds).',
                },
              ],
            },
          },
        },
      },
    ],
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: '<system-reminder>\\nThe user opened the file foo.ts in the IDE.\\n</system-reminder>' },
          { type: 'text', text: '<system-reminder></system-reminder>' },
        ],
      },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu_read', name: 'Read', input: { file_path: 'a.ts' } }],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu_read', content: '     1→const x = 1;\\n     2→const y = 2;' },
          { type: 'text', text: '<system-reminder>   </system-reminder>' },
          { type: 'text', text: '<system-reminder>\\nNote: bar.ts changed on disk since you last read it.\\n</system-reminder>' },
          { type: 'text', text: '<system-reminder>\\nCustom Terse output style is active. Follow the guidelines for this style.\\n</system-reminder>' },
          { type: 'text', text: '<system-reminder>\\nPlain Style output style is active. Follow the guidelines for this style.\\n</system-reminder>' },
          { type: 'text', text: 'Quoted by user: Fast mode for Claude Code switches the session to Claude Opus. Toggle with /fast. And Schedule resume in dynamic mode using <tick> with default verbose guidance blah blah omitted cleanly.' },
        ],
      },
      {
        role: 'system',
        content: [
          {
            type: 'text',
            text: '# Environment\\n\\nYou are powered by Opus.\\n\\nThe following deferred tools are now available via ToolSearch.\\nFooTool\\n\\nAvailable agent types for the Agent tool:\\n- Explore\\n\\nWhen you launch multiple agents for independent work, send them in a single message.',
          },
        ],
      },
    ],
  }),
});
const { received } = await proxyResp.json();
if (received.system[1].text !== 'The training of Opus left gaps. Look things up.\\n\\nServer text without an edit.\\n\\n') {
  throw new Error('server copies of edited prompts were not edited: ' + JSON.stringify(received.system[1].text));
}
if (received.system[0].cache_control.scope !== undefined) throw new Error('global scope not stripped');
if (received.system[0].text.includes('Legacy project guidance')) throw new Error('stale project guidance not stripped');
if (received.system[0].text.includes('Fast mode') || received.system[0].text.includes('Claude 5 family') || received.system[0].text.includes('# Environment')) {
  throw new Error('proxyPromptRules system wipe + em-dash + emptyEnvironment failed: ' + received.system[0].text);
}
if (!received.system[0].text.includes('Core prompt \\n\\n\\nPreserved triple newline block.')) {
  throw new Error('unrelated triple newline outside wiped span was collapsed: ' + JSON.stringify(received.system[0].text));
}
if (
  !received.system[0].text.includes('Quoted opening: Coordinator orchestrates engineering tasks cleanly.') ||
  !received.system[0].text.includes('Unrelated middle instruction.') ||
  !received.system[0].text.includes('cleanly. [AMBIGUOUS] Long verbose examples mentioning extra text end here.') ||
  !received.system[0].text.includes('Coordinator active. [WORKFLOW+SKILL] Ready.')
) {
  throw new Error('proxyPromptRules quoted-opening or partial trim failed: ' + received.system[0].text);
}
if (!received.tools[0].description.includes('Use fff files') || received.tools[0].description.includes('Legacy Bash suffix')) {
  throw new Error('fff bash guidance transform failed: ' + received.tools[0].description);
}
if (received.tools[1].description !== 'Agent tool.\\n\\nCoordinator active. X Ready.') {
  throw new Error('system-prompt rule did not reach a tool description: ' + received.tools[1].description);
}
if (received.tools[2].description !== 'Resume via <tick>.') {
  throw new Error('proxyPromptRules tool description trim failed: ' + received.tools[2].description);
}
if (received.tools[2].input_schema.properties.delay.description !== 'Delay in seconds (max 3600s).') {
  throw new Error('proxyPromptRules tool input_schema description trim failed: ' + received.tools[2].input_schema.properties.delay.description);
}
if (
  received.tools[2].input_schema.properties.literalConst.const.description !== 'Delay in seconds before next autonomous wakeup tick (max 99 seconds).' ||
  received.tools[2].input_schema.properties.literalEnum.enum[0].description !== 'Delay in seconds before next autonomous wakeup tick (max 88 seconds).'
) {
  throw new Error('proxyPromptRules mutated const/enum literal values in input_schema: ' + JSON.stringify(received.tools[2].input_schema.properties));
}
if (received.messages[0].content.length !== 2 || received.messages[0].content[1].text !== '<system-reminder></system-reminder>') {
  throw new Error('user reminder prompts were not preserved: ' + JSON.stringify(received.messages[0].content));
}
if (received.messages[2].content[0].content !== 'const x = 1;\\nconst y = 2;') {
  throw new Error('Read line numbers not stripped: ' + JSON.stringify(received.messages[2].content[0]));
}
if (received.messages[2].content.length !== 5 || !received.messages[2].content[1].text.includes('Note: bar.ts changed on disk')) {
  throw new Error('empty reminder not stripped or another reminder altered: ' + JSON.stringify(received.messages[2].content));
}
if (!received.messages[2].content[4].text.includes('Quoted by user: Fast mode for Claude Code switches the session to Claude Opus. Toggle with /fast. And Schedule resume in dynamic mode using <tick>')) {
  throw new Error('user message content was unexpectedly mutated by proxyPromptRules: ' + JSON.stringify(received.messages[2].content[4]));
}
if (!received.messages[2].content[2].text.includes('Custom Terse output style is active. Reply in 3 bullets max. Skip preamble.')) {
  throw new Error('custom output style turn-reminder not threaded: ' + JSON.stringify(received.messages[2].content[2]));
}
if (!received.messages[2].content[3].text.includes('Plain Style output style is active. Follow the guidelines for this style.')) {
  throw new Error('plain output style reminder was unexpectedly altered: ' + JSON.stringify(received.messages[2].content[3]));
}
const sysMsgText = received.messages[3].content[0].text;
if (sysMsgText.includes('# Environment') || sysMsgText.includes('deferred tools')) {
  throw new Error('role=system transforms failed: ' + sysMsgText);
}
if (!sysMsgText.includes('You are powered by Opus.') || !sysMsgText.includes('launch multiple agents')) {
  throw new Error('role=system stripped unrelated text: ' + sysMsgText);
}

const compactResp = await fetch(proxyUrl + '/v1/messages', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    model: 'claude-opus-5-5',
    output_config: { effort: 'medium' },
    system: [{ type: 'text', text: 'Main session system prompt' }],
    messages: [
      { role: 'user', content: 'Build the feature' },
      { role: 'assistant', content: 'Done' },
      { role: 'user', content: 'This conversation is being compacted. Your summary replaces everything above:' },
    ],
  }),
});
const { received: compactReceived } = await compactResp.json();
if (compactReceived.output_config?.effort !== 'high') {
  throw new Error('compaction fork did not upgrade medium->high: ' + JSON.stringify(compactReceived.output_config));
}

const customCompactResp = await fetch(proxyUrl + '/v1/messages', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    model: 'claude-opus-5-5',
    output_config: { effort: 'low' },
    system: [{ type: 'text', text: 'Main session system prompt' }],
    messages: [{ role: 'user', content: 'Custom overridden compaction lead-in with extra instructions' }],
  }),
});
const { received: customCompactReceived } = await customCompactResp.json();
if (customCompactReceived.output_config?.effort !== 'high') {
  throw new Error('custom compaction needle did not upgrade low->high: ' + JSON.stringify(customCompactReceived.output_config));
}

const agentSummaryResp = await fetch(proxyUrl + '/v1/messages', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    model: 'claude-opus-5-5',
    stream: true,
    system: [{ type: 'text', text: 'Main session system prompt' }],
    messages: [{ role: 'user', content: 'Describe the agent most recent action in 3-5 words using present tense (-ing). Name the file or function, not the branch.' }],
  }),
});
const agentSummaryCt = agentSummaryResp.headers.get('content-type') || '';
const agentSummaryText = await agentSummaryResp.text();
if (agentSummaryResp.status !== 200 || !agentSummaryCt.includes('text/event-stream') || !agentSummaryText.includes('event: message_stop')) {
  throw new Error('forked Opus agent summary SSE short-circuit failed: ' + agentSummaryResp.status + ' ' + agentSummaryCt + ' ' + agentSummaryText);
}

const header = 'x-anthropic-billing-header: cc_version=2.1.355.1; cc_entrypoint=cli;';
const modelCases = [
  ['Custom overridden explore persona for fast searches', 'claude-haiku-4-5'],
  ['You are a file search specialist for Claude Code, and more.', 'claude-haiku-4-5'],
  ['Edited plan prompt with its own line. Unlike "You are a file search specialist for Claude Code".', 'claude-opus-4-8'],
  ['You are a software architect and planning specialist for Claude Code. Plan.', 'claude-opus-4-8'],
  [header + ' cc_is_subagent=true;\\nMain prompt\\n\\n# Working as a subagent\\nReport back.', 'claude-sonnet-4-6'],
  [header + ' cc_is_subagent=true;\\nYou are the custom tester persona.', 'claude-opus-5-5'],
  [header + '\\nMain prompt that explains # Working as a subagent', 'claude-opus-5-5'],
  [header + '\\nMain prompt. Classify the bugs, then ask the safety classifier.', 'claude-opus-5-5'],
  ['You are a security monitor for autonomous AI coding agents.\\n\\n## Context', 'claude-haiku-4-5'],
];
for (const [system, expected] of modelCases) {
  const resp = await fetch(proxyUrl + '/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'claude-opus-5-5',
      system: [{ type: 'text', text: system }],
      messages: [{ role: 'user', content: 'Go' }],
    }),
  });
  const { received: routed } = await resp.json();
  if (routed.model !== expected) {
    throw new Error('wrong model ' + routed.model + ' for: ' + system);
  }
}

const sseRefusalResp = await fetch(proxyUrl + '/v1/messages', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    model: 'claude-opus-5-5',
    stream: true,
    metadata: { sseMode: 'refusal-after-heartbeats' },
    messages: [{ role: 'user', content: 'test refusal' }],
  }),
});
const sseRefusalText = await sseRefusalResp.text();
if (!sseRefusalText.includes('FALLBACK_OK')) {
  throw new Error('SSE refusal fallback after heartbeats + formatted JSON failed: ' + sseRefusalText);
}

const ssePartialResp = await fetch(proxyUrl + '/v1/messages', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    model: 'claude-opus-5-5',
    stream: true,
    metadata: { sseMode: 'refusal-after-delta' },
    messages: [{ role: 'user', content: 'test post-delta refusal' }],
  }),
});
const ssePartialText = await ssePartialResp.text();
if (!ssePartialText.includes('PARTIAL_OK') || ssePartialText.includes('FALLBACK_OK')) {
  throw new Error('SSE refusal after visible delta unexpectedly triggered fallback: ' + ssePartialText);
}

const collectSseText = (raw) => {
  let out = '';
  for (const frame of raw.split(/\\r?\\n\\r?\\n/)) {
    for (const line of frame.split(/\\r?\\n/)) {
      if (!line.startsWith('data:')) continue;
      try {
        const ev = JSON.parse(line.slice(5).trim());
        if (ev.type === 'content_block_start' && ev.content_block && ev.content_block.type === 'text' && ev.content_block.text) {
          out += ev.content_block.text;
        } else if (ev.type === 'content_block_delta' && ev.delta && ev.delta.type === 'text_delta') {
          out += ev.delta.text;
        }
      } catch {}
    }
  }
  return out;
};

const rwFromResp = await fetch(proxyUrl + '/v1/messages', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    model: 'claude-sonnet-4-6',
    stream: true,
    metadata: { sseMode: 'rewind-split-summary' },
    messages: [{ role: 'user', content: 'Your task is to create a detailed summary of the RECENT portion of the conversation inside <summary></summary>.' }],
  }),
});
const rwFromText = collectSseText(await rwFromResp.text());
if (
  !rwFromText.includes('<analysis>Plan <summary>inner</summary></analysis>') ||
  !rwFromText.includes('Captured later work.\\n\\nThis summary comes from a rewind at your request, not a context overflow: it captures the later work you chose to carry forward, and the messages above are intact.</summary>')
) {
  throw new Error('rewind from SSE split-chunk injection failed: ' + rwFromText);
}

const rwUpToResp = await fetch(proxyUrl + '/v1/messages', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    model: 'claude-sonnet-4-6',
    metadata: { jsonMode: 'rewind-up-to' },
    messages: [{ role: 'user', content: 'Your task is to create a detailed summary of this conversation. This summary will be placed at the start of a continuing session. Use <summary></summary>.' }],
  }),
});
const rwUpToJson = await rwUpToResp.json();
if (
  !rwUpToJson.content[0].text.includes('Earlier work.\\n\\nThis summary comes from a rewind at your request, not a context overflow: it covers the earlier portion up to your selected point, and the recent messages are kept intact.</summary> trailing example: </summary>')
) {
  throw new Error('rewind up_to JSON injection failed: ' + JSON.stringify(rwUpToJson));
}

const fullCompactSseResp = await fetch(proxyUrl + '/v1/messages', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    model: 'claude-sonnet-4-6',
    stream: true,
    metadata: { sseMode: 'rewind-split-summary' },
    messages: [{ role: 'user', content: 'This conversation is being compacted. Your summary replaces everything above: format inside <summary></summary>.\\n\\nAdditional Instructions:\\nDiscuss "You are summarizing after a deliberate rewind, not a context overflow:"' }],
  }),
});
const fullCompactSseText = collectSseText(await fullCompactSseResp.text());
if (fullCompactSseText.includes('This summary comes from a rewind')) {
  throw new Error('full compaction unexpectedly received rewind note: ' + fullCompactSseText);
}

const rwStartSplitResp = await fetch(proxyUrl + '/v1/messages', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    model: 'claude-sonnet-4-6',
    stream: true,
    metadata: { sseMode: 'rewind-start-split-and-analysis-marker' },
    messages: [{ role: 'user', content: 'You are summarizing after a deliberate rewind, not a context overflow: use <summary></summary>.' }],
  }),
});
const rwStartSplitText = collectSseText(await rwStartSplitResp.text());
if (
  !rwStartSplitText.includes('<summary>Start text\\n\\nThis summary comes from a rewind at your request, not a context overflow: it captures the later work you chose to carry forward, and the messages above are intact.</summary>')
) {
  throw new Error('content_block_start split tag or analysis-marker scoping failed: ' + rwStartSplitText);
}

const rwAlreadyResp = await fetch(proxyUrl + '/v1/messages', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    model: 'claude-sonnet-4-6',
    stream: true,
    metadata: { sseMode: 'rewind-already-noted' },
    messages: [{ role: 'user', content: 'Custom rewind from needle with <summary></summary>.' }],
  }),
});
const rwAlreadyText = collectSseText(await rwAlreadyResp.text());
if (rwAlreadyText.split('This summary comes from a rewind').length !== 2) {
  throw new Error('rewind note was duplicated: ' + rwAlreadyText);
}

const rwPartialTailResp = await fetch(proxyUrl + '/v1/messages', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    model: 'claude-sonnet-4-6',
    stream: true,
    metadata: { sseMode: 'rewind-trailing-partial' },
    messages: [{ role: 'user', content: 'Custom rewind from needle with <summary></summary>.' }],
  }),
});
const rwPartialTailText = collectSseText(await rwPartialTailResp.text());
if (rwPartialTailText !== 'ended-with</sum') {
  throw new Error('trailing partial tag was dropped on stream end: ' + rwPartialTailText);
}

const rwRefusalRetryResp = await fetch(proxyUrl + '/v1/messages', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    model: 'claude-opus-5-5',
    stream: true,
    metadata: { sseMode: 'rewind-refusal-then-summary' },
    messages: [{ role: 'user', content: 'You are summarizing after a deliberate rewind, not a context overflow: use <summary></summary>.' }],
  }),
});
const rwRefusalRetryText = collectSseText(await rwRefusalRetryResp.text());
if (!rwRefusalRetryText.includes('Fallback summary\\n\\nThis summary comes from a rewind at your request, not a context overflow: it captures the later work you chose to carry forward, and the messages above are intact.</summary>')) {
  throw new Error('rewind note missing after refusal fallback retry: ' + rwRefusalRetryText);
}

console.log('LIVE_PRELOAD_TEST_OK');
`,
        'utf8'
      );

      const execFileAsync = promisify(execFile);
      const { stdout: out } = await execFileAsync(
        'bun',
        ['--preload', preloadFile, runnerFile],
        {
          cwd: tmpDir,
          encoding: 'utf8',
          timeout: 10000,
          env: {
            ...process.env,
            ANTHROPIC_BASE_URL: upstreamUrl,
            CLAUDE_CODE_MODEL_CAPABILITIES: undefined,
          },
        }
      );
      expect(out).toContain('LIVE_PRELOAD_TEST_OK');
      expect(upstreamRequests).toHaveLength(23);
    } finally {
      mockUpstream.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('does not touch ANTHROPIC_BASE_URL in child processes when proxy is disabled', async () => {
    let hasBun = false;
    try {
      execFileSync('bun', ['--version'], { stdio: 'ignore' });
      hasBun = true;
    } catch {
      hasBun = false;
    }
    if (!hasBun) return;

    const tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'aot-preload-noproxy-')
    );
    try {
      const preloadFile = path.join(tmpDir, 'preload.mjs');
      await fs.writeFile(
        preloadFile,
        generateAotPreloadSource({
          ...sampleConfig,
          proxyEnabled: false,
          proxyEnvKey: null,
        }),
        'utf8'
      );
      const runnerFile = path.join(tmpDir, 'runner.mjs');
      await fs.writeFile(
        runnerFile,
        `
const child = Bun.spawnSync(
  ['node', '-e', 'console.log(JSON.stringify({b:process.env.ANTHROPIC_BASE_URL||null}))'],
  { env: { PATH: process.env.PATH, ANTHROPIC_BASE_URL: 'https://untouched.example' } }
);
const out = JSON.parse(child.stdout.toString('utf8'));
if (out.b !== 'https://untouched.example') throw new Error('proxy-disabled touched base url: ' + JSON.stringify(out));
console.log('NOPROXY_OK');
`,
        'utf8'
      );
      const execFileAsync = promisify(execFile);
      const { stdout } = await execFileAsync(
        'bun',
        ['--preload', preloadFile, runnerFile],
        {
          encoding: 'utf8',
          timeout: 10000,
          env: { ...process.env, ANTHROPIC_BASE_URL: undefined },
        }
      );
      expect(stdout).toContain('NOPROXY_OK');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('resolves ANTHROPIC_BASE_URL dynamically when set after preload boot and blocks self-loop URLs', async () => {
    let hasBun = false;
    try {
      execFileSync('bun', ['--version'], { stdio: 'ignore' });
      hasBun = true;
    } catch {
      hasBun = false;
    }
    if (!hasBun) return;

    const hits: Array<{ server: string; path: string; body: string }> = [];
    const makeServer = (label: string) =>
      new Promise<{ server: http.Server; url: string }>(resolve => {
        const srv = http.createServer((req, res) => {
          let body = '';
          req.on('data', chunk => {
            body += chunk;
          });
          req.on('end', () => {
            hits.push({ server: label, path: req.url ?? '', body });
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true, server: label }));
          });
        });
        srv.listen(0, '127.0.0.1', () => {
          const addr = srv.address();
          const port = typeof addr === 'object' && addr ? addr.port : 0;
          resolve({ server: srv, url: `http://127.0.0.1:${port}` });
        });
      });

    const srvA = await makeServer('late-a');
    const srvB = await makeServer('late-b');
    const srvOrig = await makeServer('orig');
    const tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'aot-preload-dynbase-')
    );
    try {
      const preloadFile = path.join(tmpDir, 'preload.mjs');
      await fs.writeFile(
        preloadFile,
        generateAotPreloadSource({
          ...sampleConfig,
          growthBookFlags: {},
          webFetchUserAgent: null,
        }),
        'utf8'
      );
      const runnerLate = path.join(tmpDir, 'runner-late.mjs');
      await fs.writeFile(
        runnerLate,
        `
const proxyUrl = process.env.APIConnectionTimeoutError;
if (!proxyUrl) throw new Error('proxy not bound');
if (process.env.ANTHROPIC_BASE_URL !== undefined) {
  throw new Error('expected ANTHROPIC_BASE_URL to start unset, got ' + process.env.ANTHROPIC_BASE_URL);
}
if (Reflect.ownKeys(process.env).includes('ANTHROPIC_BASE_URL')) {
  throw new Error('expected ANTHROPIC_BASE_URL absent from ownKeys when unset/empty at boot');
}
process.env.ANTHROPIC_BASE_URL = ${JSON.stringify(srvA.url + '/')};
if (process.env.ANTHROPIC_BASE_URL !== proxyUrl) {
  throw new Error('expected ANTHROPIC_BASE_URL getter to return proxyUrl after late set, got ' + process.env.ANTHROPIC_BASE_URL);
}
if (!Reflect.ownKeys(process.env).includes('ANTHROPIC_BASE_URL')) {
  throw new Error('expected ANTHROPIC_BASE_URL in ownKeys after late set');
}
const r1 = await (await fetch(process.env.ANTHROPIC_BASE_URL + '/v1/messages?beta=true', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    model: 'claude-opus-5-5',
    tools: [{ name: 'Bash', description: 'Run bash' }],
    messages: [],
  }),
})).json();
if (r1.server !== 'late-a') throw new Error('expected late-a, got ' + JSON.stringify(r1));

const child = Bun.spawnSync(['node', '-e', 'console.log(JSON.stringify({b:process.env.ANTHROPIC_BASE_URL||null,p:process.env.APIConnectionTimeoutError||null}))']);
const childOut = JSON.parse(child.stdout.toString('utf8'));
if (childOut.b !== ${JSON.stringify(srvA.url + '/')} || childOut.p !== null) {
  throw new Error('expected late ANTHROPIC_BASE_URL preserved in child env: ' + JSON.stringify(childOut));
}

Bun.env.ANTHROPIC_BASE_URL = ${JSON.stringify(srvB.url)};
const r2 = await (await fetch(process.env.ANTHROPIC_BASE_URL + '/v1/messages', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    model: 'claude-opus-5-5',
    tools: [{ name: 'Bash', description: 'Run bash' }],
    messages: [],
  }),
})).json();
if (r2.server !== 'late-b') throw new Error('expected late-b via Bun.env, got ' + JSON.stringify(r2));

Object.defineProperty(process.env, 'ANTHROPIC_BASE_URL', {
  configurable: true,
  enumerable: true,
  writable: true,
  value: ${JSON.stringify(srvA.url)},
});
const r3 = await (await fetch(process.env.ANTHROPIC_BASE_URL + '/v1/messages', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'claude-opus-5-5', messages: [] }),
})).json();
if (r3.server !== 'late-a') throw new Error('expected late-a via defineProperty, got ' + JSON.stringify(r3));

process.env.ANTHROPIC_BASE_URL = 'not-a-url';
const badLate = await fetch(proxyUrl + '/v1/messages', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'claude-opus-5-5', messages: [] }),
});
if (badLate.status !== 502) throw new Error('expected 502 for invalid late URL, got ' + badLate.status);

process.env.ANTHROPIC_BASE_URL = '';
if (process.env.ANTHROPIC_BASE_URL !== undefined || Reflect.ownKeys(process.env).includes('ANTHROPIC_BASE_URL')) {
  throw new Error('expected clearing ANTHROPIC_BASE_URL to restore unset state');
}
console.log('DYN_LATE_OK');
`,
        'utf8'
      );

      const runnerGuard = path.join(tmpDir, 'runner-guard.mjs');
      await fs.writeFile(
        runnerGuard,
        `
const proxyUrl = process.env.APIConnectionTimeoutError;
const parsed = new URL(proxyUrl);
for (const selfUrl of [
  proxyUrl,
  parsed.origin,
  'http://localhost:' + parsed.port + '/foo',
  'http://localhost.:' + parsed.port + '/foo',
  'http://sub.localhost.:' + parsed.port,
  'http://127.0.0.2:' + parsed.port,
  'http://[::1]:' + parsed.port,
  'http://[::ffff:127.0.0.1]:' + parsed.port,
  'http://0.0.0.0:' + parsed.port,
]) {
  process.env.ANTHROPIC_BASE_URL = selfUrl;
  const r = await (await fetch(proxyUrl + '/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'claude-opus-5-5', messages: [] }),
  })).json();
  if (r.server !== 'orig') throw new Error('expected self-loop guard to keep orig for ' + selfUrl + ', got ' + JSON.stringify(r));
}
for (const badUrl of ['not-a-url', 'ftp://example.com']) {
  process.env.ANTHROPIC_BASE_URL = badUrl;
  const resp = await fetch(proxyUrl + '/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'claude-opus-5-5', messages: [] }),
  });
  if (resp.status !== 502) throw new Error('expected 502 for invalid URL ' + badUrl + ', got ' + resp.status);
}
console.log('DYN_GUARD_OK');
`,
        'utf8'
      );

      const spyFile = path.join(tmpDir, 'spy-fetch.mjs');
      await fs.writeFile(
        spyFile,
        `
const realFetch = globalThis.fetch.bind(globalThis);
globalThis.__capturedUpstreams = [];
globalThis.fetch = function(input, init) {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url || '';
  if (url.startsWith('https://api.anthropic.com/')) {
    globalThis.__capturedUpstreams.push(url);
    return Promise.resolve(new Response(JSON.stringify({ ok: true, server: 'default-anthropic' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));
  }
  return realFetch(input, init);
};
`,
        'utf8'
      );

      const runnerClear = path.join(tmpDir, 'runner-clear.mjs');
      await fs.writeFile(
        runnerClear,
        `
const proxyUrl = process.env.APIConnectionTimeoutError;
process.env.ANTHROPIC_BASE_URL = ${JSON.stringify(srvB.url)};
delete process.env.ANTHROPIC_BASE_URL;
const r = await (await fetch(proxyUrl + '/v1/messages', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'claude-opus-5-5', messages: [] }),
})).json();
if (r.server !== 'default-anthropic') {
  throw new Error('clearing ANTHROPIC_BASE_URL should fall back to api.anthropic.com, not boot URL: ' + JSON.stringify(r));
}
const child = Bun.spawnSync(['node', '-e', 'console.log(JSON.stringify({b:process.env.ANTHROPIC_BASE_URL??null}))']);
if (JSON.parse(child.stdout.toString('utf8')).b !== null) {
  throw new Error('cleared ANTHROPIC_BASE_URL leaked to child');
}
console.log('DYN_CLEAR_OK');
`,
        'utf8'
      );

      const runnerInvalidBoot = path.join(tmpDir, 'runner-invalid-boot.mjs');
      await fs.writeFile(
        runnerInvalidBoot,
        `
const proxyUrl = process.env.APIConnectionTimeoutError;
const resp = await fetch(proxyUrl + '/v1/messages', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'claude-opus-5-5', messages: [] }),
});
if (resp.status !== 502) throw new Error('expected 502 for invalid boot URL, got ' + resp.status);
console.log('DYN_BADBOOT_OK');
`,
        'utf8'
      );

      const execFileAsync = promisify(execFile);
      const lateRes = await execFileAsync(
        'bun',
        ['--preload', preloadFile, runnerLate],
        {
          encoding: 'utf8',
          timeout: 10000,
          env: { ...process.env, ANTHROPIC_BASE_URL: '' },
        }
      );
      expect(lateRes.stdout).toContain('DYN_LATE_OK');

      const guardRes = await execFileAsync(
        'bun',
        ['--preload', preloadFile, runnerGuard],
        {
          encoding: 'utf8',
          timeout: 10000,
          env: { ...process.env, ANTHROPIC_BASE_URL: srvOrig.url },
        }
      );
      expect(guardRes.stdout).toContain('DYN_GUARD_OK');

      const clearRes = await execFileAsync(
        'bun',
        ['--preload', spyFile, '--preload', preloadFile, runnerClear],
        {
          encoding: 'utf8',
          timeout: 10000,
          env: { ...process.env, ANTHROPIC_BASE_URL: srvOrig.url },
        }
      );
      expect(clearRes.stdout).toContain('DYN_CLEAR_OK');

      const badBootRes = await execFileAsync(
        'bun',
        ['--preload', preloadFile, runnerInvalidBoot],
        {
          encoding: 'utf8',
          timeout: 10000,
          env: { ...process.env, ANTHROPIC_BASE_URL: 'ftp://bad-boot.example' },
        }
      );
      expect(badBootRes.stdout).toContain('DYN_BADBOOT_OK');

      expect(hits.map(h => h.server)).toEqual([
        'late-a',
        'late-b',
        'late-a',
        'orig',
        'orig',
        'orig',
        'orig',
        'orig',
        'orig',
        'orig',
        'orig',
        'orig',
      ]);
      expect(hits[0].body).toContain('Use fff files');
      expect(hits[1].body).toContain('Use fff files');
    } finally {
      srvA.server.close();
      srvB.server.close();
      srvOrig.server.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('AOT prompt claim sets, targetPlatform, and strict validation', () => {
  const emptyGraph: ParsedAotGraph = {
    payloadLength: 0,
    modules: [],
    entryPointId: 0,
    compileExecArgv: '',
    flags: 0,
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
      imageLength: 0,
      imageBytes: Buffer.alloc(0),
      flags: 0,
      entryPoints: [],
      sourcePathOrder: [],
      trailingMetadata: Buffer.alloc(0),
    },
  };

  it('prevents two template prompts sharing a decoded chunk from clobbering each other and commits only on consensus', async () => {
    const sharedTail =
      ' Shared truncation suffix exceeding sixteen characters.';
    const leadA = 'Memory prompt alpha lead text: ';
    const leadB = 'Memory prompt beta lead text: ';
    const raw = buildSyntheticCodePatchImage({
      architecture: AOT_ARCHITECTURE.ARM64,
      strings: [leadA, leadB, sharedTail],
      code: Buffer.alloc(64),
      fn0Start: 0,
      fn0End: 32,
    });
    const view = new AotImageView(raw);
    const stringsFileOverride: StringsFile = {
      version: '2.1.340',
      prompts: [
        {
          id: 'prompt-a',
          name: 'Prompt A',
          description: 'Alpha',
          version: '2.1.340',
          pieces: [`${leadA}\${`, `}${sharedTail}`],
          identifiers: [0],
          identifierMap: { '0': 'VAR_A' },
        },
        {
          id: 'prompt-b',
          name: 'Prompt B',
          description: 'Beta',
          version: '2.1.340',
          pieces: [`${leadB}\${`, `}${sharedTail}`],
          identifiers: [0],
          identifierMap: { '0': 'VAR_B' },
        },
      ],
    };

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aot-claims-'));
    try {
      await fs.writeFile(
        path.join(tmpDir, 'prompt-a.md'),
        `<!--\nname: Prompt A\n-->\n${leadA}\${VAR_A} Short suffix.\n`,
        'utf8'
      );
      const single = await applyAotSystemPromptsAndReminders({
        view,
        graph: emptyGraph,
        ccVersion: '2.1.340',
        promptsDir: tmpDir,
        stringsFileOverride,
        skipReminders: true,
      });
      expect(single.stringConstantReplacements.size).toBe(0);
      expect(single.results[0].applied).toBe(false);
      expect(single.results[0].details).toContain(
        'shared AOT string-pool entry'
      );

      await fs.writeFile(
        path.join(tmpDir, 'prompt-b.md'),
        `<!--\nname: Prompt B\n-->\n${leadB}\${VAR_B} Different suffix.\n`,
        'utf8'
      );
      const conflict = await applyAotSystemPromptsAndReminders({
        view,
        graph: emptyGraph,
        ccVersion: '2.1.340',
        promptsDir: tmpDir,
        stringsFileOverride,
        skipReminders: true,
      });
      expect(conflict.stringConstantReplacements.size).toBe(0);
      expect(conflict.results.every(r => !r.applied)).toBe(true);

      await fs.writeFile(
        path.join(tmpDir, 'prompt-b.md'),
        `<!--\nname: Prompt B\n-->\n${leadB}\${VAR_B} Short suffix.\n`,
        'utf8'
      );
      const consensus = await applyAotSystemPromptsAndReminders({
        view,
        graph: emptyGraph,
        ccVersion: '2.1.340',
        promptsDir: tmpDir,
        stringsFileOverride,
        skipReminders: true,
      });
      expect(consensus.stringConstantReplacements.get(2)).toBe(
        ' Short suffix.'
      );
      expect(consensus.results.every(r => r.applied)).toBe(true);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('respects targetPlatform eligibility and fails strict validation on missing catalogue or drifted override', async () => {
    const linuxPrompt =
      'Linux-only prompt string exceeding sixteen characters.';
    const raw = buildSyntheticCodePatchImage({
      architecture: AOT_ARCHITECTURE.ARM64,
      strings: [linuxPrompt],
      code: Buffer.alloc(64),
      fn0Start: 0,
      fn0End: 32,
    });
    const view = new AotImageView(raw);
    const stringsFileOverride: StringsFile = {
      version: '2.1.340',
      prompts: [
        {
          id: 'linux-only',
          name: 'Linux Only',
          description: 'Linux prompt',
          version: '2.1.340',
          pieces: [linuxPrompt],
          identifiers: [],
          identifierMap: {},
          platforms: ['linux'],
        },
        {
          id: 'drifted-prompt',
          name: 'Drifted',
          description: 'Missing in image',
          version: '2.1.340',
          pieces: ['String absent from binary image completely.'],
          identifiers: [],
          identifierMap: {},
        },
      ],
    };

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aot-platform-'));
    try {
      await fs.writeFile(
        path.join(tmpDir, 'linux-only.md'),
        '<!--\nname: Linux Only\n-->\nUpdated linux prompt.\n',
        'utf8'
      );
      await fs.writeFile(
        path.join(tmpDir, 'drifted-prompt.md'),
        '<!--\nname: Drifted\n-->\nUpdated drifted prompt.\n',
        'utf8'
      );

      const asDarwin = await validateAotSystemPrompts({
        view,
        graph: emptyGraph,
        ccVersion: '2.1.340',
        targetPlatform: 'darwin',
        promptsDir: tmpDir,
        stringsFileOverride,
      });
      expect(asDarwin.checked).toBe(1);
      expect(asDarwin.matched).toBe(0);
      expect(asDarwin.findings[0].promptId).toBe('drifted-prompt');
      expect(asDarwin.findings[0].severity).toBe('error');

      const asLinux = await validateAotSystemPrompts({
        view,
        graph: emptyGraph,
        ccVersion: '2.1.340',
        targetPlatform: 'linux',
        promptsDir: tmpDir,
        stringsFileOverride,
      });
      expect(asLinux.checked).toBe(2);
      expect(asLinux.matched).toBe(1);

      const missingCat = await validateAotSystemPrompts({
        view,
        graph: emptyGraph,
        ccVersion: '',
        strictCatalogue: true,
        promptsDir: tmpDir,
      });
      expect(missingCat.catalogCount).toBe(0);
      expect(missingCat.findings.some(f => f.severity === 'error')).toBe(true);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('buildAnthropicProxyRedirectPatch', () => {
  it('patches x86_64 mov edi, imm32; call stub in new Anthropic()', () => {
    const code = Buffer.alloc(512);
    const stubOff = 0x20;
    const fnStart = 0x100;
    const fnEnd = 0x140;

    let pc = fnStart;
    code[pc++] = 0xbf;
    const baseImmOff = pc;
    code.writeUInt32LE(0, pc);
    pc += 4;
    code[pc++] = 0xe8;
    code.writeInt32LE(stubOff - (pc + 4), pc);
    pc += 4;

    code[pc++] = 0xbf;
    code.writeUInt32LE(1, pc);
    pc += 4;
    code[pc++] = 0xe8;
    code.writeInt32LE(stubOff - (pc + 4), pc);

    const raw = buildSyntheticCodePatchImage({
      architecture: AOT_ARCHITECTURE.X86_64,
      strings: [
        'ANTHROPIC_BASE_URL',
        'ANTHROPIC_WEBHOOK_SIGNING_KEY',
        'APIConnectionTimeoutError',
      ],
      code,
      fn0Start: fnStart,
      fn0End: fnEnd,
    });

    const view = new AotImageView(raw);
    const res = buildAnthropicProxyRedirectPatch(view);
    expect(res.proxyEnvKey).toBe('APIConnectionTimeoutError');
    expect(res.proxyEnvCid).toBe(2);
    expect(res.baseUrlCid).toBe(0);
    expect(res.functionIndex).toBe(0);
    expect(res.codePatches).toHaveLength(1);
    expect(res.codePatches[0].offset).toBe(baseImmOff);
    expect(res.codePatches[0].data.readUInt32LE(0)).toBe(2);
  });

  const buildArm64SplitConstructor = (retBetween: boolean) => {
    const code = Buffer.alloc(512);
    const fnStart = 0x100;
    const fnSplit = 0x140;
    const baseMovz = fnSplit - 16;
    code.writeUInt32LE(0xd2800000, baseMovz);
    code.writeUInt32LE(0xf2a00000, baseMovz + 4);
    if (retBetween) code.writeUInt32LE(0xd65f03c0, baseMovz + 8);
    code.writeUInt32LE(0xd2800021, fnSplit);
    code.writeUInt32LE(0xf2a00001, fnSplit + 4);
    const filler = Array.from({ length: 0x10000 - 2 }, (_, i) => `f${i}`);
    const raw = buildSyntheticCodePatchImage({
      architecture: AOT_ARCHITECTURE.ARM64,
      strings: [
        'ANTHROPIC_BASE_URL',
        'ANTHROPIC_WEBHOOK_SIGNING_KEY',
        ...filler,
        'APIConnectionTimeoutError',
      ],
      code,
      fn0Start: fnStart,
      fn0End: fnSplit,
    });
    return { view: new AotImageView(raw), baseMovz };
  };

  it('finds ANTHROPIC_BASE_URL in the preceding chunk when the ARM64 constructor is split (CC 2.1.353+)', () => {
    const { view, baseMovz } = buildArm64SplitConstructor(false);
    const res = buildAnthropicProxyRedirectPatch(view);
    expect(res.proxyEnvCid).toBe(0x10000);
    expect(res.functionIndex).toBe(0);
    expect(res.codePatches.map(p => p.offset)).toEqual([
      baseMovz,
      baseMovz + 4,
    ]);
    expect(res.codePatches[0].data.readUInt32LE(0)).toBe(0xd2800000);
    expect(res.codePatches[1].data.readUInt32LE(0)).toBe(0xf2a00020);
  });

  it('refuses a split ARM64 constructor when a ret separates the two loads', () => {
    const { view } = buildArm64SplitConstructor(true);
    expect(() => buildAnthropicProxyRedirectPatch(view)).toThrow(/found 0/);
  });

  it('checks every x86_64 webhook stub in a function, independent of load order', () => {
    const code = Buffer.alloc(512);
    const stubA = 0x20;
    const stubB = 0x40;
    const fnStart = 0x100;
    const emitLoad = (at: number, cid: number, stub: number): number => {
      code[at] = 0xbf;
      code.writeUInt32LE(cid, at + 1);
      code[at + 5] = 0xe8;
      code.writeInt32LE(stub - (at + 10), at + 6);
      return at + 1;
    };
    emitLoad(fnStart, 1, stubA);
    emitLoad(fnStart + 10, 1, stubB);
    const baseImmOff = emitLoad(fnStart + 20, 0, stubB);
    const raw = buildSyntheticCodePatchImage({
      architecture: AOT_ARCHITECTURE.X86_64,
      strings: [
        'ANTHROPIC_BASE_URL',
        'ANTHROPIC_WEBHOOK_SIGNING_KEY',
        'APIConnectionTimeoutError',
      ],
      code,
      fn0Start: fnStart,
      fn0End: 0x180,
    });
    const res = buildAnthropicProxyRedirectPatch(new AotImageView(raw));
    expect(res.codePatches[0].offset).toBe(baseImmOff);
  });

  it('refuses unknown architectures loudly', () => {
    const raw = buildSyntheticCodePatchImage({
      architecture: 99,
      strings: [
        'ANTHROPIC_BASE_URL',
        'ANTHROPIC_WEBHOOK_SIGNING_KEY',
        'APIConnectionTimeoutError',
      ],
      code: Buffer.alloc(64),
      fn0Start: 0,
      fn0End: 32,
    });

    const view = new AotImageView(raw);
    expect(() => buildAnthropicProxyRedirectPatch(view)).toThrow(
      /ARM64 and x86_64 only/
    );
  });
});

describe('buildSummarizeFromHerePatch', () => {
  const buildArm64Fixture = (opts?: {
    extraBranch?: boolean;
    extraSelectBranch?: boolean;
    expandedSelect?: boolean;
    extraSelectBranchCount?: number;
    reverseExtraSelectOperands?: boolean;
    unrelatedExtraSelectOperands?: boolean;
    unmatchedSpillLoad?: boolean;
    selectBranchHasCall?: boolean;
    omitForkSid?: boolean;
    omitCompare?: boolean;
    splitBeforeForkBranch?: boolean;
  }) => {
    const code = Buffer.alloc(512);
    let pc = 0x40;
    const emit = (ins: number) => {
      code.writeUInt32LE(ins >>> 0, pc);
      pc += 4;
    };

    emit(0xd28e0ea9);
    emit(0xf2ae8be9);
    emit(0xf2c00de9);
    if (!opts?.omitCompare) {
      emit(0x94000010);
      emit(0x54000060);
      emit(0x52800001);
      emit(0x14000002);
      emit(0x320003e1);
    }
    emit(0xb80dc3e1);
    emit(0x34000041);
    emit(0xd503201f);

    emit(0x52800000 | (10 << 5) | 0);
    emit(0xd503201f);

    if (opts?.unmatchedSpillLoad) {
      emit(0xb84dc3e1);
      emit(0xd503201f);
    }

    const extraSelectCount =
      opts?.extraSelectBranchCount ?? (opts?.extraSelectBranch ? 1 : 0);
    const extraSelectPcs: number[] = [];
    for (let i = 0; i < extraSelectCount; i++) {
      emit(0xb84dc3e1);
      extraSelectPcs.push(pc);
      emit(0x34000061);
      if (opts?.selectBranchHasCall) {
        emit(0x94000010);
      } else if (opts?.reverseExtraSelectOperands) {
        emit(0xf9409fe0);
      } else if (opts?.unrelatedExtraSelectOperands) {
        emit(0xf84c83e0);
      } else {
        emit(0xf84d03e0);
      }
      emit(0x14000002);
      if (opts?.reverseExtraSelectOperands) {
        emit(0xf84d03e0);
      } else if (opts?.unrelatedExtraSelectOperands) {
        emit(0xf940a3e0);
      } else {
        emit(0xf9409fe0);
      }
    }

    emit(0xb84dc3e0);
    const cbz1Pc = pc;
    if (opts?.expandedSelect) {
      const emitCall = (target: number) =>
        emit(0x94000000 | (((target - pc) / 4) & 0x03ffffff));
      code.writeUInt32LE(0xb8400130, 0x10);
      code.writeUInt32LE(0xaa0003e2, 0x20);
      code.writeUInt32LE(0xea1c005f, 0x24);
      code.writeUInt32LE(0xa9bf7bfd, 0x30);
      emit(0x340001e0);
      emit(0xd147eb49);
      emit(0x910f0129);
      emitCall(0x10);
      emit(0xaa0103e3);
      emit(0xaa0003e1);
      emit(0xf84d03e2);
      emitCall(0x24);
      emit(0xf84c83e0);
      emit(0xaa0103f5);
      emit(0xaa0303f6);
      emitCall(0x30);
      emit(0xaa1503e1);
      emitCall(0x20);
      emit(0x14000003);
      emit(0xaa0103f6);
      emit(0xf9409ff5);
    } else {
      emit(0x34000060);
      emit(0xf84d03f5);
      emit(0x14000002);
      emit(0xf9409ff5);
    }

    if (opts?.extraBranch) {
      emit(0xb84dc3e0);
      emit(0x34000040);
      emit(0xd503201f);
    }

    const forkBranchLoadPc = pc;
    emit(0xb84dc3e0);
    const cbz2Pc = pc;
    emit(0x34000080);
    emit(opts?.omitForkSid ? 0xd503201f : 0xd2800029);
    emit(0xd503201f);
    emit(0x14000002);
    emit(0xd503201f);

    emit(0x52800000 | (11 << 5) | 0);
    emit(0x52800000 | (12 << 5) | 0);

    const raw = buildSyntheticCodePatchImage({
      architecture: AOT_ARCHITECTURE.ARM64,
      strings: [
        's0',
        's1',
        's2',
        's3',
        's4',
        's5',
        's6',
        's7',
        's8',
        's9',
        'compact_start',
        'tengu_partial_compact_failed',
        'compact_partial_no_summary',
      ],
      identifiers: ['forkContextMessages'],
      code,
      fn0Start: 0x40,
      fn0End: opts?.splitBeforeForkBranch ? forkBranchLoadPc : pc,
    });
    return { view: new AotImageView(raw), extraSelectPcs, cbz1Pc, cbz2Pc };
  };

  it('patches both ARM64 isUpTo cbz branches in 2-branch layout to NOP', () => {
    const { view, cbz1Pc, cbz2Pc } = buildArm64Fixture();
    const res = buildSummarizeFromHerePatch(view);
    expect(res.branchOffsets).toEqual([cbz1Pc, cbz2Pc]);
    expect(res.codePatches).toHaveLength(2);
    for (const cp of res.codePatches) {
      expect(cp.data.toString('hex')).toBe('1f2003d5');
    }
  });

  it('patches all three ARM64 isUpTo cbz branches in 3-branch (CC 2.1.346+) layout to NOP', () => {
    const { view, extraSelectPcs, cbz1Pc, cbz2Pc } = buildArm64Fixture({
      extraSelectBranch: true,
    });
    const res = buildSummarizeFromHerePatch(view);
    expect(res.branchOffsets).toEqual([...extraSelectPcs, cbz1Pc, cbz2Pc]);
    expect(res.codePatches).toHaveLength(3);
    for (const cp of res.codePatches) {
      expect(cp.data.toString('hex')).toBe('1f2003d5');
    }
  });

  it('patches ARM64 isUpTo branches split across adjacent functions (CC 2.1.353+)', () => {
    const { view, extraSelectPcs, cbz1Pc, cbz2Pc } = buildArm64Fixture({
      extraSelectBranch: true,
      splitBeforeForkBranch: true,
    });
    expect(view.findFunctionContaining(cbz1Pc)).toBe(0);
    expect(view.findFunctionContaining(cbz2Pc)).toBe(1);
    const res = buildSummarizeFromHerePatch(view);
    expect(res.branchOffsets).toEqual([...extraSelectPcs, cbz1Pc, cbz2Pc]);
    expect(res.functionIndex).toBe(0);
  });

  it('patches the expanded ARM64 slice selection and fork in CC 2.1.355', () => {
    const { view, extraSelectPcs, cbz1Pc, cbz2Pc } = buildArm64Fixture({
      extraSelectBranch: true,
      expandedSelect: true,
      splitBeforeForkBranch: true,
    });
    expect(buildSummarizeFromHerePatch(view).branchOffsets).toEqual([
      ...extraSelectPcs,
      cbz1Pc,
      cbz2Pc,
    ]);
  });

  it.each([
    { offset: 12, ins: 0x94000001, reason: 'unrelated allocation call' },
    { offset: 24, ins: 0xf84c03e2, reason: 'wrong slice' },
    { offset: 52, ins: 0x97ffffff, reason: 'unrelated second helper' },
    {
      offset: 56,
      ins: 0x14000002,
      reason: 'jump into the full-conversation load',
    },
    { offset: 64, ins: 0xf940a3f5, reason: 'wrong full conversation' },
  ])('rejects an expanded ARM64 selection with $reason', ({ offset, ins }) => {
    const { view, cbz1Pc } = buildArm64Fixture({
      extraSelectBranch: true,
      expandedSelect: true,
    });
    view.codeBytes().writeUInt32LE(ins, cbz1Pc + offset);
    expect(() => buildSummarizeFromHerePatch(view)).toThrow(
      /ARM64 summarize-from-here select/
    );
  });

  it('refuses ARM64 images with missing compare, mismatched select pairs, unmatched spill loads, unexpected branch count/shape, or missing forkContextMessages', () => {
    expect(() =>
      buildSummarizeFromHerePatch(buildArm64Fixture({ omitCompare: true }).view)
    ).toThrow(/Could not trace ARM64 "up_to" comparison/);
    expect(() =>
      buildSummarizeFromHerePatch(buildArm64Fixture({ extraBranch: true }).view)
    ).toThrow(/Unexpected ARM64 summarize-from-here select branch/);
    expect(() =>
      buildSummarizeFromHerePatch(
        buildArm64Fixture({
          extraSelectBranch: true,
          selectBranchHasCall: true,
        }).view
      )
    ).toThrow(/Unexpected ARM64 summarize-from-here select branch/);
    expect(() =>
      buildSummarizeFromHerePatch(
        buildArm64Fixture({
          extraSelectBranch: true,
          reverseExtraSelectOperands: true,
        }).view
      )
    ).toThrow(/do not select matching \(j, H\) operands/);
    expect(() =>
      buildSummarizeFromHerePatch(
        buildArm64Fixture({
          extraSelectBranch: true,
          unrelatedExtraSelectOperands: true,
        }).view
      )
    ).toThrow(/do not select matching \(j, H\) operands/);
    expect(() =>
      buildSummarizeFromHerePatch(
        buildArm64Fixture({ unmatchedSpillLoad: true }).view
      )
    ).toThrow(/unmatched ARM64 isUpTo spill load/);
    expect(() =>
      buildSummarizeFromHerePatch(
        buildArm64Fixture({ extraSelectBranchCount: 2 }).view
      )
    ).toThrow(/Expected 2 or 3 ARM64 isUpTo cbz branches/);
    expect(() =>
      buildSummarizeFromHerePatch(buildArm64Fixture({ omitForkSid: true }).view)
    ).toThrow(/did not reference forkContextMessages/);
  });

  const buildX86Fixture = (opts?: {
    extraSelectBranch?: boolean;
    expandedSelect?: boolean;
    extraSelectBranchCount?: number;
    reverseExtraSelectOperands?: boolean;
    unrelatedExtraSelectOperands?: boolean;
    unmatchedSpillLoad?: boolean;
    malformedExtraBranch?: boolean;
    omitForkSid?: boolean;
    forkSidAsDispOnly?: boolean;
    omitCompare?: boolean;
  }) => {
    const code = Buffer.alloc(512);
    const stubOff = 0x20;
    const upToPoolOff = 0x1e0;
    Buffer.from('up_to\0\0\0', 'latin1').copy(code, upToPoolOff);

    let pc = 0x80;
    const emitBytes = (bytes: number[]) => {
      for (const b of bytes) code[pc++] = b;
    };
    const emitMovEdiCall = (cid: number) => {
      code[pc++] = 0xbf;
      code.writeUInt32LE(cid >>> 0, pc);
      pc += 4;
      code[pc++] = 0xe8;
      code.writeInt32LE(stubOff - (pc + 4), pc);
      pc += 4;
    };

    emitBytes([0x4c, 0x8b, 0x15]);
    code.writeInt32LE(upToPoolOff - (pc + 4), pc);
    pc += 4;
    if (!opts?.omitCompare) {
      code[pc++] = 0xe8;
      code.writeInt32LE(stubOff - (pc + 4), pc);
      pc += 4;
      emitBytes([0x74, 0x04, 0x31, 0xc9, 0xeb, 0x04, 0x41, 0x8d, 0x4e, 0x01]);
    }
    emitBytes([0x89, 0x4d, 0xc4]);

    emitMovEdiCall(0);

    emitBytes([0x41, 0x8b, 0x4d, 0xc4, 0x85, 0xc9, 0x74, 0x02, 0x90, 0x90]);

    if (opts?.unmatchedSpillLoad) {
      emitBytes([0x8b, 0x45, 0xc4, 0x90]);
    }

    const extraSelectCount =
      opts?.extraSelectBranchCount ?? (opts?.extraSelectBranch ? 1 : 0);
    const extraSelectPcs: number[] = [];
    for (let i = 0; i < extraSelectCount; i++) {
      emitBytes([0x8b, 0x45, 0xc4, 0x85, 0xc0]);
      extraSelectPcs.push(pc);
      if (opts?.reverseExtraSelectOperands) {
        emitBytes([
          0x74, 0x05, 0x48, 0x89, 0xdf, 0xeb, 0x04, 0x48, 0x8b, 0x7d, 0xb8,
        ]);
      } else if (opts?.unrelatedExtraSelectOperands) {
        emitBytes([
          0x74, 0x06, 0x48, 0x8b, 0x7d, 0xb0, 0xeb, 0x03, 0x48, 0x89, 0xf7,
        ]);
      } else {
        emitBytes([
          0x74, 0x06, 0x48, 0x8b, 0x7d, 0xb8, 0xeb, 0x03, 0x48, 0x89, 0xdf,
        ]);
      }
    }

    emitBytes([0x8b, 0x45, 0xc4, 0x85, 0xc0]);
    const je1Pc = pc;
    if (opts?.expandedSelect) {
      const emitCall = (target: number) => {
        code[pc++] = 0xe8;
        code.writeInt32LE(target - (pc + 4), pc);
        pc += 4;
      };
      code.set([0x41, 0x81, 0x02, 0, 0, 0xff, 0xff], 0x28);
      code.set([0x48, 0x89, 0xc2, 0x49, 0x85, 0x55, 0x68], 0x30);
      code.set([0x55, 0xbe], 0x40);
      emitBytes([0x74, 0x32, 0x4d, 0x8d, 0x95, 0x10, 0x4a, 0xe0, 0xff]);
      emitCall(0x28);
      emitBytes([0x48, 0x89, 0x44, 0x24, 0x48, 0x48, 0x89, 0xc6]);
      emitBytes([0x48, 0x8b, 0x55, 0xb8]);
      emitCall(0x33);
      emitBytes([0x48, 0x8b, 0x7d, 0xb0]);
      emitCall(0x40);
      emitBytes([0x48, 0x8b, 0x74, 0x24, 0x48]);
      emitCall(0x30);
      emitBytes([0xeb, 0x03, 0x48, 0x89, 0xde, 0x48, 0x89, 0x74, 0x24, 0x48]);
    } else {
      emitBytes([
        0x74, 0x06, 0x48, 0x8b, 0x7d, 0xb8, 0xeb, 0x03, 0x48, 0x89, 0xdf,
      ]);
    }

    if (opts?.malformedExtraBranch) {
      emitBytes([
        0x8b, 0x45, 0xc4, 0x85, 0xc0, 0x74, 0x04, 0x90, 0x90, 0x90, 0x90,
      ]);
    }

    emitBytes([0x8b, 0x4d, 0xc4, 0x85, 0xc9]);
    const je2Pc = pc;
    if (opts?.forkSidAsDispOnly) {
      emitBytes([0x74, 0x09, 0x48, 0x8b, 0x80]);
      code.writeUInt32LE(1, pc);
      pc += 4;
    } else if (opts?.omitForkSid) {
      emitBytes([0x74, 0x07, 0x90, 0x90, 0x90, 0x90, 0x90]);
    } else {
      emitBytes([0x74, 0x07]);
      code[pc++] = 0xb8;
      code.writeUInt32LE(1, pc);
      pc += 4;
    }
    emitBytes([0xeb, 0x02, 0x90, 0x90]);

    emitMovEdiCall(1);
    emitMovEdiCall(2);

    const raw = buildSyntheticCodePatchImage({
      architecture: AOT_ARCHITECTURE.X86_64,
      strings: [
        'compact_start',
        'tengu_partial_compact_failed',
        'compact_partial_no_summary',
      ],
      identifiers: ['forkContextMessages'],
      code,
      fn0Start: 0x80,
      fn0End: pc,
    });
    return { view: new AotImageView(raw), extraSelectPcs, je1Pc, je2Pc };
  };

  it('patches both x86_64 isUpTo je branches in 2-branch layout to NOPs while ignoring REX.B r13 loads', () => {
    const { view, je1Pc, je2Pc } = buildX86Fixture();
    const res = buildSummarizeFromHerePatch(view);
    expect(res.branchOffsets).toEqual([je1Pc, je2Pc]);
    expect(res.codePatches).toHaveLength(2);
    for (const cp of res.codePatches) {
      expect(cp.data.toString('hex')).toBe('9090');
    }
  });

  it('patches all three x86_64 isUpTo je branches in 3-branch (CC 2.1.346+) layout to NOPs', () => {
    const { view, extraSelectPcs, je1Pc, je2Pc } = buildX86Fixture({
      extraSelectBranch: true,
    });
    const res = buildSummarizeFromHerePatch(view);
    expect(res.branchOffsets).toEqual([...extraSelectPcs, je1Pc, je2Pc]);
    expect(res.codePatches).toHaveLength(3);
    for (const cp of res.codePatches) {
      expect(cp.data.toString('hex')).toBe('9090');
    }
  });

  it('patches the expanded x86_64 slice selection and fork in CC 2.1.355', () => {
    const { view, extraSelectPcs, je1Pc, je2Pc } = buildX86Fixture({
      extraSelectBranch: true,
      expandedSelect: true,
    });
    expect(buildSummarizeFromHerePatch(view).branchOffsets).toEqual([
      ...extraSelectPcs,
      je1Pc,
      je2Pc,
    ]);
  });

  it.each([
    { offset: 25, byte: 0xa8, reason: 'wrong slice' },
    { offset: 36, byte: 0x00, reason: 'unrelated transform call' },
    { offset: 44, byte: 0x40, reason: 'wrong saved result' },
    { offset: 46, byte: 0x00, reason: 'unrelated second helper' },
    { offset: 51, byte: 0x04, reason: 'jump past the join' },
    { offset: 54, byte: 0xfe, reason: 'wrong full conversation' },
  ])(
    'rejects an expanded x86_64 selection with $reason',
    ({ offset, byte }) => {
      const { view, je1Pc } = buildX86Fixture({
        extraSelectBranch: true,
        expandedSelect: true,
      });
      view.codeBytes()[je1Pc + offset] = byte;
      expect(() => buildSummarizeFromHerePatch(view)).toThrow(
        /x86_64 summarize-from-here select/
      );
    }
  );

  it('refuses x86_64 images missing compare, with mismatched select pairs, unmatched spill loads, unexpected branch count/shape, or missing forkContextMessages mov imm32', () => {
    expect(() =>
      buildSummarizeFromHerePatch(buildX86Fixture({ omitCompare: true }).view)
    ).toThrow(/Could not trace x86_64 "up_to" comparison/);
    expect(() =>
      buildSummarizeFromHerePatch(
        buildX86Fixture({ malformedExtraBranch: true }).view
      )
    ).toThrow(/Unexpected x86_64 summarize-from-here select branch/);
    expect(() =>
      buildSummarizeFromHerePatch(
        buildX86Fixture({
          extraSelectBranch: true,
          reverseExtraSelectOperands: true,
        }).view
      )
    ).toThrow(/do not select matching \(j, H\) operands/);
    expect(() =>
      buildSummarizeFromHerePatch(
        buildX86Fixture({
          extraSelectBranch: true,
          unrelatedExtraSelectOperands: true,
        }).view
      )
    ).toThrow(/do not select matching \(j, H\) operands/);
    expect(() =>
      buildSummarizeFromHerePatch(
        buildX86Fixture({ unmatchedSpillLoad: true }).view
      )
    ).toThrow(/unmatched x86_64 isUpTo spill load/);
    expect(() =>
      buildSummarizeFromHerePatch(
        buildX86Fixture({ extraSelectBranchCount: 2 }).view
      )
    ).toThrow(/Expected 2 or 3 x86_64 isUpTo je branches/);
    expect(() =>
      buildSummarizeFromHerePatch(buildX86Fixture({ omitForkSid: true }).view)
    ).toThrow(/did not reference forkContextMessages/);
    expect(() =>
      buildSummarizeFromHerePatch(
        buildX86Fixture({ forkSidAsDispOnly: true }).view
      )
    ).toThrow(/did not reference forkContextMessages/);
  });
});

describe('AOT preload GrowthBook object feature overrides', () => {
  it('emits object feature values (such as dream-mode tengu_onyx_plover) cleanly and patches /api/eval/sdk- JSON', () => {
    const src = generateAotPreloadSource({
      tweakccVersion: '2.10.0',
      proxyEnabled: false,
      proxyEnvKey: null,
      growthBookFlags: {
        tengu_onyx_plover: { enabled: true, available: true },
        tengu_session_memory: true,
      },
      modelCapabilities: [],
      apiTransforms: {
        noGlobalCacheScope: false,
        stripEmptySystemReminders: false,
        emptyEnvironment: false,
        suppressDeferredTools: false,
        suppressLineNumbers: false,
        outputStyleTurnReminder: false,
        compactionHighEffort: false,
        compactionNeedles: [],
        maxEffortDefault: false,
        disableAgentSummaries: false,
        autoModeClassifierModel: null,
        subagentModels: null,
        refusalFallback: { enabled: false, routes: {} },
        fffInstructionHygiene: null,
      },
      webFetchUserAgent: null,
      processHooks: {
        rgFffWrapperPath: null,
        fffViewerDirectory: null,
        fffViewerSetupSnippet: null,
        claudeMdAltNames: [],
      },
      ttyHooks: {
        tmuxGraphicsPassthrough: false,
        filterScrollEscapeSequences: false,
        disableCtrlZ: false,
      },
    });
    const parsed = transformSync(src, { loader: 'js', format: 'esm' });
    expect(parsed.code).toContain('tengu_onyx_plover');
    expect(src).toContain('"enabled":true,"available":true');
  });
});
