import { describe, expect, it, vi } from 'vitest';
import { writeCompactionTranscriptAnchor } from './compactionTranscriptAnchor';

const STOCK =
  'If you need specific details from before compaction (like exact code snippets, error messages, or content you generated), read the full transcript at: ';
const STOCK_NOTE = `\`\n\n${STOCK}\``;

const sentinel = (i: number, name: string) =>
  `\n/*@@TWEAKCC_MODULE:${i}:/$bunfs/root/${name}.js@@*/\n`;

const emitterModule = (noteLiteral: string) =>
  `var dA="Continue the conversation from where it left off",cA=${noteLiteral},uA=\`\n\nOf the tools listed above\`;function V(){return!1}function $emit(r,g){if(r?.transcriptPath&&!V())g+=\`\${cA}\${r.transcriptPath}\`;if(r?.headTruncated)g+=\`\n\nNote: part of the earlier conversation was too large\`;return g}`;

const lookupModule = (extra = '') =>
  `K();K();var lA=${JSON.stringify(STOCK)},dPo=null;${extra}function $find(c,m){let p=c?.lastIndexOf(\`\n\${lA}\`)??-1;if(c===null||p===-1)return{uuid:m.uuid,summary:{transcriptPath:void 0}};let h=p+1+lA.length,w=c.indexOf(\`\n\`,h);return{uuid:m.uuid,summary:{transcriptPath:c.slice(h,w===-1?void 0:w)}}}`;

const bundle = (noteLiteral: string, extra = '') =>
  'var __ccVirtualBundleModules = 3;\n' +
  sentinel(0, 'chunk-decoy') +
  'var lA="unrelated",cA="unrelated";' +
  sentinel(1, 'chunk-emit') +
  emitterModule(noteLiteral) +
  sentinel(2, 'chunk-lookup') +
  'function K(){}' +
  lookupModule(extra);

const modules = (file: string) =>
  file.split(/\n\/\*@@TWEAKCC_MODULE:\d+:[^@]*@@\*\/\n/);

type Emit = (
  r: { transcriptPath: string; headTruncated?: boolean },
  g: string
) => string;
type Find = (
  c: string,
  m: { uuid: string }
) => { summary: { transcriptPath?: string } };

const emitterOf = (file: string) =>
  new Function(`${modules(file)[2]};return $emit;`)() as Emit;
const lookupOf = (file: string) =>
  new Function(`${modules(file)[3]};return $find;`)() as Find;

const PATH = '/home/u/.claude/projects/p/s.jsonl';

const found = (emitFrom: string, findIn: string, headTruncated = false) =>
  lookupOf(findIn)(
    emitterOf(emitFrom)(
      { transcriptPath: PATH, headTruncated },
      'Summary:\nwork done'
    ),
    { uuid: 'u' }
  ).summary.transcriptPath;

describe('compaction transcript anchor', () => {
  it('leaves a stock note untouched and the lookup working', () => {
    const file = bundle(STOCK_NOTE);
    expect(writeCompactionTranscriptAnchor(file)).toBe(file);
    expect(found(file, file)).toBe(PATH);
  });

  it.each([
    [
      'a reworded single line',
      "`\n\nThe summary above leaves out detail. Search the full transcript before you say you don't know. The transcript is at: `",
    ],
    [
      'a note spanning several lines',
      '`\n\nThe summary above leaves out detail.\nSearch it first.\nThe transcript is at: `',
    ],
    ['escaped newlines', '"\\n\\nSearch the transcript first: "'],
    ['no leading newline', '" Transcript: "'],
    ['non-ASCII text', '`\n\nSearch the transcript — it is at: `'],
    ['an escaped substitution', '`\n\nSee \\${HOME} for the transcript: `'],
  ])('finds the path again for %s', (_label, noteLiteral) => {
    const file = bundle(noteLiteral);
    expect(found(file, file)).not.toBe(PATH);
    const patched = writeCompactionTranscriptAnchor(file)!;
    expect(patched).not.toBe(file);
    expect(found(patched, patched)).toBe(PATH);
    expect(found(patched, patched, true)).toBe(PATH);
    expect(found(bundle(STOCK_NOTE), patched)).toBe(PATH);
    expect(found(bundle(STOCK_NOTE), patched, true)).toBe(PATH);
    expect(writeCompactionTranscriptAnchor(patched)).toBe(patched);
    expect([...modules(patched)[3]].every(c => c.charCodeAt(0) < 128)).toBe(
      true
    );
    expect(modules(patched).slice(0, 3)).toEqual(modules(file).slice(0, 3));
  });

  it('patches safely when the stock literal is declared twice in its module', () => {
    const shadow = 'function $other(){var lA="something else";return lA}';
    const file = bundle(STOCK_NOTE, shadow);
    const patched = writeCompactionTranscriptAnchor(file)!;
    expect(patched).not.toBeNull();
    expect(patched).toContain(shadow);
    expect(found(patched, patched)).toBe(PATH);
  });

  it('leaves the lookup alone when the note is empty', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      for (const literal of ['``', '"\\n\\n"']) {
        const file = bundle(literal);
        expect(writeCompactionTranscriptAnchor(file)).toBe(file);
      }
    } finally {
      log.mockRestore();
    }
  });

  it('fails when a shape or the note literal cannot be read', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const file = bundle(STOCK_NOTE);
      expect(
        writeCompactionTranscriptAnchor(
          file.replace('?.lastIndexOf', '.lastIndexOf')
        )
      ).toBeNull();
      expect(
        writeCompactionTranscriptAnchor(file.replace('&&!V())', '&&V())'))
      ).toBeNull();
      expect(
        writeCompactionTranscriptAnchor(bundle('`\n\nAt ${dA}: `'))
      ).toBeNull();
      expect(error).toHaveBeenCalledTimes(3);
    } finally {
      error.mockRestore();
    }
  });
});
