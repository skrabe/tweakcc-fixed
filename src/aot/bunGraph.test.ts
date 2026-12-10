import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  locateAotBunSection,
  PF_R,
  PF_X,
  PT_BUN_PAYLOAD,
  PT_LOAD,
  repackAotElf,
} from './binaryPack';
import {
  BUN_TRAILER,
  COMPILED_PROGRAM_FLAG,
  GRAPH_FLAG,
  MODULE_STRUCT_SIZE,
  TWEAKCC_PRELOAD_MODULE_PATH,
  buildAotSectionFromGraph,
  compressZstd,
  decompressZstd,
  hasZstdSupport,
  isGraphPatchedByTweakcc,
  parseAotGraphFromSection,
} from './bunGraph';
import {
  AOT_ARCHITECTURE,
  AOT_IMAGE_FORM,
  AOT_IMAGE_MAGIC,
  AOT_IMAGE_SECTION,
  AOT_STRING_FLAG,
} from './image';
import { assertAotBackupMatchesTarget, readAotBinaryIdentity } from './inspect';
import {
  computeWtfRapidHash24FromBytes,
  encodeAotStringBytes,
} from './rapidhash';
import { extractVersion } from '../installationDetection';

const makeMinimalImage = (
  pageAlign: number,
  opts?: { version?: string; architecture?: number; functionCount?: number }
): Buffer => {
  const strings = [opts?.version ? `${opts.version} (Claude Code)` : ''];
  const hasStrings = Boolean(opts?.version);
  const textChunks: Buffer[] = [Buffer.from([0])];
  let textLen = 1;
  const longWords: number[] = [];
  const scBuf = Buffer.alloc(hasStrings ? strings.length * 4 : 0);
  if (hasStrings) {
    const enc = encodeAotStringBytes(strings[0]);
    const off = textLen;
    textChunks.push(enc.bytes);
    textLen += enc.bytes.length;
    const hash = computeWtfRapidHash24FromBytes(enc.bytes);
    longWords.push(((off << 8) | enc.length) >>> 0, hash >>> 0);
    const word =
      (AOT_STRING_FLAG.HAS_TEXT |
        AOT_STRING_FLAG.HAS_NO_HEADER |
        AOT_STRING_FLAG.HAS_LISTED_HASH |
        0) >>>
      0;
    scBuf.writeUInt32LE(word, 0);
  }
  const lsBuf = Buffer.alloc(longWords.length * 4);
  for (let i = 0; i < longWords.length; i++) {
    lsBuf.writeUInt32LE(longWords[i], i * 4);
  }
  const textBuf = Buffer.concat(textChunks, textLen);

  const codeOff = pageAlign;
  const execSz = pageAlign;
  const total = pageAlign * 2;
  const buf = Buffer.alloc(total);
  AOT_IMAGE_MAGIC.copy(buf, 0);
  buf.writeBigUInt64LE(BigInt(total), 32);
  buf.writeBigUInt64LE(BigInt(codeOff), 40);
  buf.writeBigUInt64LE(BigInt(execSz), 48);
  buf.writeBigUInt64LE(BigInt(execSz), 64);
  buf.writeUInt32LE(5, 72);
  buf[90] = opts?.architecture ?? AOT_ARCHITECTURE.ARM64;
  buf[91] = 1;
  buf[93] = AOT_IMAGE_FORM.PositionIndependent;
  if (opts?.functionCount !== undefined) {
    buf.writeUInt32LE(opts.functionCount, 112 + 27 * 8);
  }
  if (hasStrings) {
    const secData: Array<[number, Buffer]> = [
      [AOT_IMAGE_SECTION.LongStrings, lsBuf],
      [AOT_IMAGE_SECTION.Text, textBuf],
      [AOT_IMAGE_SECTION.StringConstants, scBuf],
    ];
    let cursor = 576;
    for (const [secIdx, data] of secData) {
      cursor = Math.ceil(cursor / 16) * 16;
      data.copy(buf, cursor);
      buf.writeUInt32LE(cursor, 112 + secIdx * 8);
      buf.writeUInt32LE(data.length, 112 + secIdx * 8 + 4);
      cursor += data.length;
    }
  }
  return buf;
};

const buildSyntheticGraphSection = (
  pageAlign: number,
  imgOpts?: { version?: string; architecture?: number; functionCount?: number }
): Buffer => {
  const imageBytes = makeMinimalImage(pageAlign, imgOpts);
  const assetRaw = hasZstdSupport()
    ? compressZstd(Buffer.from('hello asset body', 'utf8'))
    : Buffer.from('hello asset body', 'utf8');
  const assetName = hasZstdSupport()
    ? '/$bunfs/root/README-12345678.md.zst'
    : '/$bunfs/root/README-12345678.md';

  const parts: Buffer[] = [];
  let cursor = 0;
  const push = (b: Buffer) => {
    const off = cursor;
    parts.push(b);
    cursor += b.length;
    return { offset: off, length: b.length };
  };
  const pushNul = (b: Buffer) => {
    const off = cursor;
    parts.push(b, Buffer.from([0]));
    cursor += b.length + 1;
    return { offset: off, length: b.length };
  };

  const pad = pageAlign - 8;
  parts.push(Buffer.alloc(pad));
  cursor += pad;
  const imgPtr = push(imageBytes);

  const assetContentsPtr = pushNul(assetRaw);
  const mod0NamePtr = pushNul(Buffer.from('/$bunfs/root/cli', 'utf8'));
  const mod1NamePtr = pushNul(Buffer.from(assetName, 'utf8'));
  const epSrcPtr = pushNul(Buffer.from('src/cli.ts', 'utf8'));
  const epModPtr = pushNul(Buffer.from('/$bunfs/root/cli', 'utf8'));

  const modTable = Buffer.alloc(2 * MODULE_STRUCT_SIZE);
  modTable.writeUInt32LE(mod0NamePtr.offset, 0);
  modTable.writeUInt32LE(mod0NamePtr.length, 4);
  modTable[48] = 1;
  modTable[49] = 1;
  modTable[50] = 1;
  modTable[51] = 0;

  modTable.writeUInt32LE(mod1NamePtr.offset, MODULE_STRUCT_SIZE);
  modTable.writeUInt32LE(mod1NamePtr.length, MODULE_STRUCT_SIZE + 4);
  modTable.writeUInt32LE(assetContentsPtr.offset, MODULE_STRUCT_SIZE + 8);
  modTable.writeUInt32LE(assetContentsPtr.length, MODULE_STRUCT_SIZE + 12);
  modTable[MODULE_STRUCT_SIZE + 48] = 0;
  modTable[MODULE_STRUCT_SIZE + 49] = 5;
  modTable[MODULE_STRUCT_SIZE + 50] = 0;
  modTable[MODULE_STRUCT_SIZE + 51] = 1;
  const modsPtr = push(modTable);

  push(Buffer.alloc(8));
  push(Buffer.alloc(4));
  push(Buffer.alloc(4));

  const cpHeader = Buffer.alloc(16 + 28);
  cpHeader.writeUInt32LE(imgPtr.offset, 0);
  cpHeader.writeUInt32LE(imgPtr.length, 4);
  cpHeader.writeUInt32LE(1, 8);
  cpHeader.writeUInt32LE(0, 12);
  cpHeader.writeUInt32LE(0, 16);
  cpHeader.writeUInt32LE(2, 20);
  cpHeader.writeUInt32LE(epSrcPtr.offset, 24);
  cpHeader.writeUInt32LE(epSrcPtr.length, 28);
  cpHeader.writeUInt32LE(0, 32);
  cpHeader.writeUInt32LE(epModPtr.offset, 36);
  cpHeader.writeUInt32LE(epModPtr.length, 40);
  push(cpHeader);
  push(Buffer.alloc(12));

  const argvPtr = pushNul(Buffer.from('--no-env-options', 'utf8'));
  const byteCount = cursor;
  const offsets = Buffer.alloc(32);
  offsets.writeBigUInt64LE(BigInt(byteCount), 0);
  offsets.writeUInt32LE(modsPtr.offset, 8);
  offsets.writeUInt32LE(modsPtr.length, 12);
  offsets.writeUInt32LE(0, 16);
  offsets.writeUInt32LE(argvPtr.offset, 20);
  offsets.writeUInt32LE(argvPtr.length, 24);
  offsets.writeUInt32LE(
    GRAPH_FLAG.SOURCE_TEXT_CONTIGUOUS |
      GRAPH_FLAG.HAS_SOURCE_HASHES |
      GRAPH_FLAG.HAS_BUILTIN_BYTECODE |
      GRAPH_FLAG.HAS_STARTUP_MODULE_COUNT |
      GRAPH_FLAG.HAS_COMPILED_PROGRAM,
    28
  );
  push(offsets);
  push(BUN_TRAILER);

  const lenBuf = Buffer.alloc(8);
  lenBuf.writeBigUInt64LE(BigInt(cursor), 0);
  return Buffer.concat([lenBuf, ...parts], 8 + cursor);
};

describe('AOT StandaloneModuleGraph round-trip', () => {
  it('parses, injects preload + asset replacement, and stays idempotent', () => {
    const origSec = buildSyntheticGraphSection(16384);

    const parsed = parseAotGraphFromSection(origSec);
    expect(isGraphPatchedByTweakcc(parsed)).toBe(false);
    expect(parsed.modules.length).toBe(2);
    expect(parsed.compiledProgram.entryPoints.length).toBe(1);

    const assetMod = parsed.modules[1];
    const replacementBuf = hasZstdSupport()
      ? compressZstd(Buffer.from('patched asset content', 'utf8'))
      : Buffer.from('patched asset content', 'utf8');

    const { sectionData: rebuilt, aotOffsetInSection } =
      buildAotSectionFromGraph(parsed, {
        preloadSource: 'console.log("preload");',
        assetReplacements: new Map([[assetMod.name, replacementBuf]]),
        pageAlign: 16384,
      });

    expect(aotOffsetInSection).toBe(16384);
    expect(rebuilt.subarray(16384, 16392).equals(AOT_IMAGE_MAGIC)).toBe(true);

    const reparsed = parseAotGraphFromSection(rebuilt);
    expect(isGraphPatchedByTweakcc(reparsed)).toBe(true);
    expect(
      (reparsed.compiledProgram.flags &
        COMPILED_PROGRAM_FLAG.ALLOWS_CODE_FROM_DISK) !==
        0
    ).toBe(true);
    expect(reparsed.compileExecArgv).toContain(
      `--preload ${TWEAKCC_PRELOAD_MODULE_PATH}`
    );
    const preloadMod = reparsed.modules.find(
      m => m.name === TWEAKCC_PRELOAD_MODULE_PATH
    );
    expect(preloadMod?.contents.toString('utf8')).toBe(
      'console.log("preload");'
    );
    const updatedAsset = reparsed.modules.find(m => m.name === assetMod.name);
    const decoded = hasZstdSupport()
      ? decompressZstd(updatedAsset!.contents).toString('utf8')
      : updatedAsset!.contents.toString('utf8');
    expect(decoded).toBe('patched asset content');
  });
});

const buildSyntheticElf = (opts: {
  origSec: Buffer;
  elfPageSize: number;
  aotPageAlign: number;
  bunOff: number;
  bunVaddr: bigint;
  machine?: number;
}): { elfBuf: Buffer; codeStart: number } => {
  const { origSec, elfPageSize, aotPageAlign, bunOff, bunVaddr, machine } =
    opts;
  const origAligned = Math.ceil(origSec.length / elfPageSize) * elfPageSize;
  const shstrtab = Buffer.from('\0.bun\0.shstrtab\0', 'latin1');
  const shstrOff = bunOff + origAligned;
  const shoff = shstrOff + 64;
  const shnum = 3;
  const phnum = 4;

  const elfBuf = Buffer.alloc(shoff + shnum * 64);
  elfBuf[0] = 0x7f;
  elfBuf[1] = 0x45;
  elfBuf[2] = 0x4c;
  elfBuf[3] = 0x46;
  elfBuf[4] = 2;
  elfBuf[5] = 1;
  if (machine !== undefined) elfBuf.writeUInt16LE(machine, 18);
  elfBuf.writeBigUInt64LE(64n, 32);
  elfBuf.writeBigUInt64LE(BigInt(shoff), 40);
  elfBuf.writeUInt16LE(56, 54);
  elfBuf.writeUInt16LE(phnum, 56);
  elfBuf.writeUInt16LE(64, 58);
  elfBuf.writeUInt16LE(shnum, 60);
  elfBuf.writeUInt16LE(2, 62);

  const writePh = (
    idx: number,
    type: number,
    flags: number,
    off: number,
    vaddr: bigint,
    sz: number
  ) => {
    const at = 64 + idx * 56;
    elfBuf.writeUInt32LE(type, at);
    elfBuf.writeUInt32LE(flags, at + 4);
    elfBuf.writeBigUInt64LE(BigInt(off), at + 8);
    elfBuf.writeBigUInt64LE(vaddr, at + 16);
    elfBuf.writeBigUInt64LE(vaddr, at + 24);
    elfBuf.writeBigUInt64LE(BigInt(sz), at + 32);
    elfBuf.writeBigUInt64LE(BigInt(sz), at + 40);
    elfBuf.writeBigUInt64LE(BigInt(elfPageSize), at + 48);
  };

  const codeStart = aotPageAlign * 2;
  const codeEnd = aotPageAlign * 3;
  writePh(0, PT_BUN_PAYLOAD, PF_R, bunOff, bunVaddr, origAligned);
  writePh(1, PT_LOAD, PF_R, bunOff, bunVaddr, codeStart);
  writePh(
    2,
    PT_LOAD,
    PF_R | PF_X,
    bunOff + codeStart,
    bunVaddr + BigInt(codeStart),
    aotPageAlign
  );
  writePh(
    3,
    PT_LOAD,
    PF_R,
    bunOff + codeEnd,
    bunVaddr + BigInt(codeEnd),
    origAligned - codeEnd
  );

  origSec.copy(elfBuf, bunOff);
  shstrtab.copy(elfBuf, shstrOff);

  const sh1 = shoff + 64;
  elfBuf.writeUInt32LE(1, sh1);
  elfBuf.writeUInt32LE(1, sh1 + 4);
  elfBuf.writeBigUInt64LE(bunVaddr, sh1 + 16);
  elfBuf.writeBigUInt64LE(BigInt(bunOff), sh1 + 24);
  elfBuf.writeBigUInt64LE(BigInt(origSec.length), sh1 + 32);

  const sh2 = shoff + 128;
  elfBuf.writeUInt32LE(6, sh2);
  elfBuf.writeUInt32LE(3, sh2 + 4);
  elfBuf.writeBigUInt64LE(BigInt(shstrOff), sh2 + 24);
  elfBuf.writeBigUInt64LE(BigInt(shstrtab.length), sh2 + 32);

  return { elfBuf, codeStart };
};

describe('AOT ELF64 3-segment repacker', () => {
  it('updates PT_BUN_PAYLOAD + 3 PT_LOAD pieces and shifts trailing section headers', () => {
    const pageAlign = 65536;
    const origSec = buildSyntheticGraphSection(pageAlign);
    const bunOff = pageAlign;
    const bunVaddr = 0x200000n;
    const { elfBuf } = buildSyntheticElf({
      origSec,
      elfPageSize: pageAlign,
      aotPageAlign: pageAlign,
      bunOff,
      bunVaddr,
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aot-elf-test-'));
    try {
      const inPath = path.join(tmpDir, 'in.elf');
      const outPath = path.join(tmpDir, 'out.elf');
      fs.writeFileSync(inPath, elfBuf);

      const biggerSec = Buffer.concat([origSec, Buffer.alloc(pageAlign)]);
      repackAotElf(inPath, biggerSec, pageAlign, pageAlign, pageAlign, outPath);

      const loc = locateAotBunSection(outPath);
      expect(loc).not.toBeNull();
      expect(loc!.format).toBe('ELF');
      expect(loc!.sectionOffset).toBe(bunOff);
      expect(loc!.sectionSize).toBe(biggerSec.length);
      expect(loc!.pageAlign).toBe(pageAlign);

      const outBuf = fs.readFileSync(outPath);
      const newAligned = Math.ceil(biggerSec.length / pageAlign) * pageAlign;
      expect(outBuf.readBigUInt64LE(64 + 32)).toBe(BigInt(newAligned));
      expect(outBuf.readUInt32LE(64 + 2 * 56 + 4)).toBe(PF_R | PF_X);
      expect(outBuf.readBigUInt64LE(64 + 2 * 56 + 8)).toBe(
        BigInt(bunOff + pageAlign * 2)
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports 4KB-aligned Linux x86_64 ELF64 PT_BUN_PAYLOAD with 16KB internal AOT image alignment', () => {
    const elfPageSize = 4096;
    const aotPageAlign = 16384;
    const origSec = buildSyntheticGraphSection(aotPageAlign);
    const bunOff = elfPageSize * 3;
    const bunVaddr = 0xa7c5000n;
    const { elfBuf, codeStart } = buildSyntheticElf({
      origSec,
      elfPageSize,
      aotPageAlign,
      bunOff,
      bunVaddr,
      machine: 62,
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aot-elf-x64-test-'));
    try {
      const inPath = path.join(tmpDir, 'in-x64.elf');
      const outPath = path.join(tmpDir, 'out-x64.elf');
      fs.writeFileSync(inPath, elfBuf);

      const biggerSec = Buffer.concat([origSec, Buffer.alloc(elfPageSize * 2)]);
      repackAotElf(
        inPath,
        biggerSec,
        aotPageAlign,
        aotPageAlign,
        aotPageAlign,
        outPath
      );

      const loc = locateAotBunSection(outPath);
      expect(loc).not.toBeNull();
      expect(loc!.format).toBe('ELF');
      expect(loc!.pageAlign).toBe(aotPageAlign);
      expect(loc!.sectionSize).toBe(biggerSec.length);

      const outBuf = fs.readFileSync(outPath);
      const newAligned =
        Math.ceil(biggerSec.length / elfPageSize) * elfPageSize;
      expect(outBuf.readBigUInt64LE(64 + 32)).toBe(BigInt(newAligned));
      expect(outBuf.readBigUInt64LE(64 + 48)).toBe(BigInt(elfPageSize));
      expect(outBuf.readBigUInt64LE(64 + 2 * 56 + 16)).toBe(
        bunVaddr + BigInt(codeStart)
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('extracts AOT binary version statically without executing and enforces backup identity matching', async () => {
    const elfPageSize = 4096;
    const aotPageAlign = 16384;
    const bunOff = elfPageSize * 3;
    const bunVaddr = 0xa7c5000n;

    const writeElf = (
      outPath: string,
      opts: { version: string; architecture: number; patched?: boolean }
    ) => {
      const baseSec = buildSyntheticGraphSection(aotPageAlign, {
        version: opts.version,
        architecture: opts.architecture,
        functionCount: 42,
      });
      const finalSec = opts.patched
        ? buildAotSectionFromGraph(parseAotGraphFromSection(baseSec), {
            preloadSource: 'export {};',
            pageAlign: aotPageAlign,
          }).sectionData
        : baseSec;
      const { elfBuf } = buildSyntheticElf({
        origSec: finalSec,
        elfPageSize,
        aotPageAlign,
        bunOff,
        bunVaddr,
        machine: opts.architecture === AOT_ARCHITECTURE.X86_64 ? 62 : 183,
      });
      fs.writeFileSync(outPath, elfBuf, { mode: 0o644 });
    };

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aot-id-test-'));
    try {
      const backupPath = path.join(tmpDir, 'backup.elf');
      const livePatched = path.join(tmpDir, 'live-patched.elf');
      const wrongVersion = path.join(tmpDir, 'wrong-ver.elf');
      const wrongArch = path.join(tmpDir, 'wrong-arch.elf');

      writeElf(backupPath, {
        version: '2.1.340',
        architecture: AOT_ARCHITECTURE.X86_64,
      });
      writeElf(livePatched, {
        version: '2.1.340',
        architecture: AOT_ARCHITECTURE.X86_64,
        patched: true,
      });
      writeElf(wrongVersion, {
        version: '2.1.339',
        architecture: AOT_ARCHITECTURE.X86_64,
      });
      writeElf(wrongArch, {
        version: '2.1.340',
        architecture: AOT_ARCHITECTURE.ARM64,
      });

      const staticVer = await extractVersion(backupPath, 'native-binary');
      expect(staticVer).toBe('2.1.340');

      const id = readAotBinaryIdentity(livePatched);
      expect(id.patched).toBe(true);
      expect(id.version).toBe('2.1.340');
      expect(
        assertAotBackupMatchesTarget(backupPath, livePatched, '2.1.340').version
      ).toBe('2.1.340');

      expect(() =>
        assertAotBackupMatchesTarget(wrongVersion, livePatched, '2.1.340')
      ).toThrow(/mismatched AOT backup/);
      expect(() =>
        assertAotBackupMatchesTarget(wrongArch, livePatched, '2.1.340')
      ).toThrow(/mismatched AOT backup/);
      expect(() =>
        assertAotBackupMatchesTarget(livePatched, livePatched, '2.1.340')
      ).toThrow(/already patched/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
