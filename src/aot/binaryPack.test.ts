import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFileSync: vi.fn() };
});

import { locateAotBunSection, repackAotBinary } from './binaryPack';

const PAGE = 16384;
const BASE_VM = 0x100000000n;
const LC_SEGMENT_64 = 0x19;
const LC_SYMTAB = 0x02;
const LC_CODE_SIGNATURE = 0x1d;

interface SegSpec {
  name: string;
  fileoff: number;
  filesize: number;
  vmsize?: number;
  sect?: { name: string; size: number };
}

const writeName = (buf: Buffer, at: number, name: string) => {
  buf.fill(0, at, at + 16);
  buf.write(name, at, 'latin1');
};

const buildMacho = (opts: {
  bunSegs: SegSpec[];
  section: Buffer;
  linkedit: Buffer;
}) => {
  const bunStart = opts.bunSegs[0].fileoff;
  const last = opts.bunSegs[opts.bunSegs.length - 1];
  const linkeditOff = last.fileoff + last.filesize;
  const segs: SegSpec[] = [
    { name: '__TEXT', fileoff: 0, filesize: bunStart },
    ...opts.bunSegs,
    {
      name: '__LINKEDIT',
      fileoff: linkeditOff,
      filesize: opts.linkedit.length,
    },
  ];
  const segCmdSize = (s: SegSpec) => 72 + (s.sect ? 80 : 0);
  const sizeofcmds = segs.reduce((n, s) => n + segCmdSize(s), 0) + 24 + 16;
  const buf = Buffer.alloc(linkeditOff + opts.linkedit.length);
  buf.writeUInt32LE(0xfeedfacf, 0);
  buf.writeUInt32LE(0x0100000c, 4);
  buf.writeUInt32LE(2, 12);
  buf.writeUInt32LE(segs.length + 2, 16);
  buf.writeUInt32LE(sizeofcmds, 20);
  let pos = 32;
  for (const s of segs) {
    const vmaddr = BASE_VM + BigInt(s.fileoff);
    buf.writeUInt32LE(LC_SEGMENT_64, pos);
    buf.writeUInt32LE(segCmdSize(s), pos + 4);
    writeName(buf, pos + 8, s.name);
    buf.writeBigUInt64LE(vmaddr, pos + 24);
    buf.writeBigUInt64LE(BigInt(s.vmsize ?? s.filesize), pos + 32);
    buf.writeBigUInt64LE(BigInt(s.fileoff), pos + 40);
    buf.writeBigUInt64LE(BigInt(s.filesize), pos + 48);
    buf.writeUInt32LE(s.name === '__BUN_CODE' ? 5 : 1, pos + 56);
    buf.writeUInt32LE(s.name === '__BUN_CODE' ? 5 : 1, pos + 60);
    buf.writeUInt32LE(s.sect ? 1 : 0, pos + 64);
    if (s.sect) {
      const sp = pos + 72;
      writeName(buf, sp, s.sect.name);
      writeName(buf, sp + 16, s.name);
      buf.writeBigUInt64LE(vmaddr, sp + 32);
      buf.writeBigUInt64LE(BigInt(s.sect.size), sp + 40);
      buf.writeUInt32LE(s.fileoff, sp + 48);
      buf.writeUInt32LE(14, sp + 52);
    }
    pos += segCmdSize(s);
  }
  buf.writeUInt32LE(LC_SYMTAB, pos);
  buf.writeUInt32LE(24, pos + 4);
  buf.writeUInt32LE(linkeditOff, pos + 8);
  buf.writeUInt32LE(0, pos + 12);
  buf.writeUInt32LE(linkeditOff + 16, pos + 16);
  buf.writeUInt32LE(16, pos + 20);
  pos += 24;
  buf.writeUInt32LE(LC_CODE_SIGNATURE, pos);
  buf.writeUInt32LE(16, pos + 4);
  buf.writeUInt32LE(linkeditOff + 32, pos + 8);
  buf.writeUInt32LE(32, pos + 12);
  opts.section.copy(buf, bunStart);
  opts.linkedit.copy(buf, linkeditOff);
  return buf;
};

const readSegments = (buf: Buffer) => {
  const ncmds = buf.readUInt32LE(16);
  const out = new Map<
    string,
    {
      vmaddr: bigint;
      vmsize: number;
      fileoff: number;
      filesize: number;
      sect?: { addr: bigint; size: number; offset: number };
    }
  >();
  let codeSigOff = -1;
  let pos = 32;
  for (let i = 0; i < ncmds; i++) {
    const cmd = buf.readUInt32LE(pos);
    const cmdsize = buf.readUInt32LE(pos + 4);
    if (cmd === LC_SEGMENT_64) {
      const name = buf
        .subarray(pos + 8, pos + 24)
        .toString('latin1')
        .replace(/\0+$/, '');
      const nsects = buf.readUInt32LE(pos + 64);
      out.set(name, {
        vmaddr: buf.readBigUInt64LE(pos + 24),
        vmsize: Number(buf.readBigUInt64LE(pos + 32)),
        fileoff: Number(buf.readBigUInt64LE(pos + 40)),
        filesize: Number(buf.readBigUInt64LE(pos + 48)),
        sect:
          nsects > 0
            ? {
                addr: buf.readBigUInt64LE(pos + 72 + 32),
                size: Number(buf.readBigUInt64LE(pos + 72 + 40)),
                offset: buf.readUInt32LE(pos + 72 + 48),
              }
            : undefined,
      });
    } else if (cmd === LC_CODE_SIGNATURE) {
      codeSigOff = buf.readUInt32LE(pos + 8);
    }
    pos += cmdsize;
  }
  return { segments: out, codeSigOff };
};

const patterned = (len: number, seed: number) => {
  const b = Buffer.alloc(len);
  for (let i = 0; i < len; i++) b[i] = (i * 31 + seed) & 0xff;
  return b;
};

describe('Mach-O __BUN repack', () => {
  let tmpDir: string;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aot-macho-test-'));
  });
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const splitInput = () => {
    const bunStart = PAGE;
    const codeStart = 2 * PAGE;
    const codeEnd = 3 * PAGE;
    const sectionLen = 4 * PAGE + 100;
    const section = patterned(sectionLen, 7);
    const linkedit = patterned(64, 99);
    const buf = buildMacho({
      section,
      linkedit,
      bunSegs: [
        {
          name: '__BUN',
          fileoff: bunStart,
          filesize: codeStart,
          sect: { name: '__bun_data', size: codeStart },
        },
        {
          name: '__BUN_CODE',
          fileoff: bunStart + codeStart,
          filesize: codeEnd - codeStart,
          sect: { name: '__bun_code', size: codeEnd - codeStart },
        },
        {
          name: '__BUN_DATA',
          fileoff: bunStart + codeEnd,
          filesize: 2 * PAGE,
          sect: { name: '__bun_data', size: sectionLen - codeEnd },
        },
      ],
    });
    return { buf, bunStart, sectionLen, section, linkedit };
  };

  it('locates the split __BUN/__BUN_CODE/__BUN_DATA layout as one logical section', () => {
    const { buf, bunStart, sectionLen } = splitInput();
    const inPath = path.join(tmpDir, 'in');
    fs.writeFileSync(inPath, buf);
    const loc = locateAotBunSection(inPath);
    expect(loc).toEqual({
      format: 'MachO',
      sectionOffset: bunStart,
      sectionSize: sectionLen,
      sectionVaddr: BASE_VM + BigInt(bunStart),
      pageAlign: PAGE,
    });
  });

  it('moves the split segments to the new code range and shifts __LINKEDIT', () => {
    const { buf, bunStart, linkedit } = splitInput();
    const inPath = path.join(tmpDir, 'in');
    const outPath = path.join(tmpDir, 'out');
    fs.writeFileSync(inPath, buf);

    const newLen = 6 * PAGE + 200;
    const newSection = patterned(newLen, 3);
    repackAotBinary({
      inputPath: inPath,
      format: 'MachO',
      newSectionData: newSection,
      aotOffsetInSection: PAGE,
      aotCodeOffset: 2 * PAGE,
      aotExecutableSize: PAGE,
      outputPath: outPath,
    });

    const out = fs.readFileSync(outPath);
    const { segments, codeSigOff } = readSegments(out);
    const vm = (off: number) => BASE_VM + BigInt(bunStart + off);

    expect(segments.get('__BUN')).toEqual({
      vmaddr: vm(0),
      vmsize: 3 * PAGE,
      fileoff: bunStart,
      filesize: 3 * PAGE,
      sect: { addr: vm(0), size: 3 * PAGE, offset: bunStart },
    });
    expect(segments.get('__BUN_CODE')).toEqual({
      vmaddr: vm(3 * PAGE),
      vmsize: PAGE,
      fileoff: bunStart + 3 * PAGE,
      filesize: PAGE,
      sect: { addr: vm(3 * PAGE), size: PAGE, offset: bunStart + 3 * PAGE },
    });
    expect(segments.get('__BUN_DATA')).toEqual({
      vmaddr: vm(4 * PAGE),
      vmsize: 3 * PAGE,
      fileoff: bunStart + 4 * PAGE,
      filesize: 3 * PAGE,
      sect: {
        addr: vm(4 * PAGE),
        size: newLen - 4 * PAGE,
        offset: bunStart + 4 * PAGE,
      },
    });

    const newLinkeditOff = bunStart + 7 * PAGE;
    expect(segments.get('__LINKEDIT')!.fileoff).toBe(newLinkeditOff);
    expect(segments.get('__LINKEDIT')!.vmaddr).toBe(vm(7 * PAGE));
    expect(codeSigOff).toBe(newLinkeditOff + 32);
    expect(out.length).toBe(newLinkeditOff + linkedit.length);
    expect(out.subarray(newLinkeditOff).equals(linkedit)).toBe(true);

    const loc = locateAotBunSection(outPath);
    expect(loc?.sectionOffset).toBe(bunStart);
    expect(loc?.sectionSize).toBe(newLen);
    expect(out.subarray(bunStart, bunStart + newLen).equals(newSection)).toBe(
      true
    );
  });

  it('refuses a split repack whose code range is not page-aligned', () => {
    const { buf } = splitInput();
    const inPath = path.join(tmpDir, 'in');
    fs.writeFileSync(inPath, buf);
    expect(() =>
      repackAotBinary({
        inputPath: inPath,
        format: 'MachO',
        newSectionData: patterned(6 * PAGE, 1),
        aotOffsetInSection: PAGE,
        aotCodeOffset: 2 * PAGE + 16,
        aotExecutableSize: PAGE,
        outputPath: path.join(tmpDir, 'out'),
      })
    ).toThrow(/split __BUN\/__BUN_CODE\/__BUN_DATA layout/);
  });

  it('refuses a split repack whose code size differs from __BUN_CODE', () => {
    const { buf } = splitInput();
    const inPath = path.join(tmpDir, 'in');
    fs.writeFileSync(inPath, buf);
    expect(() =>
      repackAotBinary({
        inputPath: inPath,
        format: 'MachO',
        newSectionData: patterned(6 * PAGE, 1),
        aotOffsetInSection: PAGE,
        aotCodeOffset: 2 * PAGE,
        aotExecutableSize: 2 * PAGE,
        outputPath: path.join(tmpDir, 'out'),
      })
    ).toThrow(/split __BUN\/__BUN_CODE\/__BUN_DATA layout/);
  });

  it('still grows the legacy single __BUN/__bun section', () => {
    const bunStart = PAGE;
    const sectionLen = 3 * PAGE + 10;
    const linkedit = patterned(64, 42);
    const buf = buildMacho({
      section: patterned(sectionLen, 5),
      linkedit,
      bunSegs: [
        {
          name: '__BUN',
          fileoff: bunStart,
          filesize: 4 * PAGE,
          sect: { name: '__bun', size: sectionLen },
        },
      ],
    });
    const inPath = path.join(tmpDir, 'in');
    const outPath = path.join(tmpDir, 'out');
    fs.writeFileSync(inPath, buf);

    const newLen = 5 * PAGE + 1;
    repackAotBinary({
      inputPath: inPath,
      format: 'MachO',
      newSectionData: patterned(newLen, 8),
      aotOffsetInSection: PAGE,
      aotCodeOffset: PAGE,
      aotExecutableSize: PAGE,
      outputPath: outPath,
    });

    const out = fs.readFileSync(outPath);
    const { segments, codeSigOff } = readSegments(out);
    expect(segments.get('__BUN')!.filesize).toBe(6 * PAGE);
    expect(segments.get('__BUN')!.vmsize).toBe(6 * PAGE);
    expect(segments.get('__BUN')!.sect!.size).toBe(newLen);
    expect(segments.get('__LINKEDIT')!.fileoff).toBe(bunStart + 6 * PAGE);
    expect(codeSigOff).toBe(bunStart + 6 * PAGE + 32);
    expect(locateAotBunSection(outPath)?.sectionSize).toBe(newLen);
  });
});
