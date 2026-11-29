import { readFileSync } from 'node:fs';
import { parseExpressionAt } from 'acorn';
import { describe, expect, it } from 'vitest';
import { writeEmptyEnvironment } from './emptyEnvironment';
import {
  writeFffInstructionHygiene,
  writeFffInstructions,
} from './fffInstructions';

const pristinePath = process.env.TWEAKCC_PLACEMENT_PRISTINE;

describe.skipIf(!pristinePath)(
  'FFF placement on the selected pristine bundle',
  () => {
    it('matches the real API, context, serializer, and environment boundaries idempotently', () => {
      const original = readFileSync(pristinePath!, 'utf8');
      const clean = writeFffInstructionHygiene(original);
      expect(clean).not.toBeNull();
      expect(writeFffInstructionHygiene(clean!)).toBe(clean);
      const instructed = writeFffInstructions(clean!);
      expect(instructed).not.toBeNull();
      expect(writeFffInstructions(instructed!)).toBe(instructed);
      expect(writeFffInstructionHygiene(instructed!)).toBe(instructed);
      const patched = writeEmptyEnvironment(instructed!);
      expect(patched).not.toBeNull();
      expect(writeEmptyEnvironment(patched!)).toBe(patched);
      expect(
        patched!.match(/description:\(function __tweakccFffDescription\(/g)
      ).toHaveLength(1);
      expect(
        patched!.match(/function __tweakccRecordedPrompt\(/g)
      ).toHaveLength(2);
    });

    it('runs the real environment composer with blank overrides and preserves its nonempty branches', () => {
      const original = readFileSync(pristinePath!, 'utf8');
      const sites = [
        ...original.matchAll(
          /;return\[([$\w]+),\.\.\.([$\w]+)\(([$\w]+)\)\]\.join\(`\n`\)/g
        ),
      ].filter(match =>
        new RegExp(
          `(?:var |[,;])${match[1].replace(/\$/g, '\\$')}="# Environment"[,;]`
        ).test(original)
      );
      expect(sites).toHaveLength(1);
      const site = sites[0];
      const start = original.lastIndexOf('function ', site.index);
      const node = parseExpressionAt(original, start, {
        ecmaVersion: 'latest',
      });
      const composer = original.slice(start, node.end);
      const header =
        /function ([$\w]+)\(([$\w,]+)\)\{let ([$\w]+)=\[([$\w]+)\(/.exec(
          composer
        )!;
      expect(header).not.toBeNull();
      const flagCount = header[2].split(',').length - 1;
      const flagSets: boolean[][] = Array.from(
        { length: 2 ** flagCount },
        (_, n) => Array.from({ length: flagCount }, (_, i) => !!(n & (1 << i)))
      );
      const version = /\/\/ Version: (\d+\.\d+\.\d+)/.exec(original)?.[1];
      expect(version, 'the bundle names its version').toBeDefined();
      const catalog = JSON.parse(
        readFileSync(
          new URL(
            `../../data/prompts/prompts-${version}.json`,
            import.meta.url
          ),
          'utf8'
        )
      ) as {
        prompts: { id: string; pieces: string[] }[];
      };
      let blank = composer;
      for (const id of [
        'system-prompt-claude-code-cli-availability',
        'system-prompt-fast-mode-environment-note',
      ]) {
        const { pieces } = catalog.prompts.find(prompt => prompt.id === id)!;
        const open = blank.indexOf(pieces[0]);
        expect(open).toBeGreaterThan(0);
        const last = pieces[pieces.length - 1];
        const close = blank.indexOf(last, open) + last.length;
        expect(close).toBeGreaterThanOrEqual(open + pieces[0].length);
        expect(blank[open - 1]).toBe(blank[close]);
        blank = blank.slice(0, open - 1) + '""' + blank.slice(close + 1);
      }
      const declaration = `var ${site[1]}="# Environment";`;
      const freeNames: string[] = [];
      const make = (source: string, roster: string) =>
        new Function(
          site[2],
          header[4],
          ...freeNames,
          declaration + source + `;return ${header[1]};`
        )(
          (parts: string[]) => parts.map(part => ' - ' + part),
          () => roster,
          ...freeNames.map(() => () => '')
        ) as (models: unknown[], ...flags: boolean[]) => string;
      for (const flags of flagSets) {
        for (;;) {
          try {
            make(composer, '')([], ...flags);
            break;
          } catch (error) {
            const name = /^([$\w]+) is not defined$/.exec(
              (error as Error).message
            )?.[1];
            if (!(error instanceof ReferenceError) || !name) throw error;
            freeNames.push(name);
          }
        }
      }
      const patchedBlank = writeEmptyEnvironment(declaration + blank)!;
      expect(patchedBlank).not.toBeNull();
      expect(make(blank, '')([], ...flagSets[0])).toMatch(
        /^# Environment(\n - )+$/
      );
      for (const flags of flagSets) {
        expect(make(patchedBlank, '')([], ...flags)).toBe('');
        for (const source of [composer, blank]) {
          const patched = writeEmptyEnvironment(declaration + source)!;
          expect(make(patched, 'Real model roster.')([], ...flags)).toBe(
            make(source, 'Real model roster.')([], ...flags)
          );
        }
      }
    });
  }
);
