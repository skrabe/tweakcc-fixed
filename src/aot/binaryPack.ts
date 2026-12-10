import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import LIEF from 'node-lief';

import { alignUp, AOT_IMAGE_MAGIC, AOT_MIN_PAGE_SIZE } from './image';
import { BUN_TRAILER, GRAPH_FLAG } from './bunGraph';

export const PT_LOAD = 1;
const PT_NULL = 0;
export const PT_BUN_PAYLOAD = 0x6fb00002;
export const PF_X = 1;
export const PF_R = 4;
const ELF_MIN_PAGE_SIZE = 4096;

const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
const MACHO_MAGIC_64_LE = 0xfeedfacf;
const LC_SEGMENT_64 = 0x19;

export type AotContainerFormat = 'MachO' | 'ELF' | 'PE';

export interface AotSectionLocation {
  format: AotContainerFormat;
  sectionOffset: number;
  sectionSize: number;
  sectionVaddr: bigint;
  pageAlign: number;
}

const findMachoBunSection = (fd: number): AotSectionLocation | null => {
  const hdr = Buffer.alloc(32);
  if (fs.readSync(fd, hdr, 0, 32, 0) < 32) return null;
  if (hdr.readUInt32LE(0) !== MACHO_MAGIC_64_LE) return null;
  const ncmds = hdr.readUInt32LE(16);
  const sizeofcmds = hdr.readUInt32LE(20);
  const cmds = Buffer.alloc(sizeofcmds);
  if (fs.readSync(fd, cmds, 0, sizeofcmds, 32) < sizeofcmds) return null;

  let pos = 0;
  for (let i = 0; i < ncmds && pos + 8 <= sizeofcmds; i++) {
    const cmd = cmds.readUInt32LE(pos);
    const cmdsize = cmds.readUInt32LE(pos + 4);
    if (cmdsize < 8 || pos + cmdsize > sizeofcmds) break;
    if (cmd === LC_SEGMENT_64 && cmdsize >= 72) {
      const segname = cmds
        .subarray(pos + 8, pos + 24)
        .toString('latin1')
        .replace(/\0+$/, '');
      if (segname === '__BUN') {
        const nsects = cmds.readUInt32LE(pos + 64);
        let sectPos = pos + 72;
        for (let s = 0; s < nsects && sectPos + 80 <= pos + cmdsize; s++) {
          const sectname = cmds
            .subarray(sectPos, sectPos + 16)
            .toString('latin1')
            .replace(/\0+$/, '');
          if (sectname === '__bun') {
            const addr = cmds.readBigUInt64LE(sectPos + 32);
            const size = Number(cmds.readBigUInt64LE(sectPos + 40));
            const offset = cmds.readUInt32LE(sectPos + 48);
            const alignPow = cmds.readUInt32LE(sectPos + 52);
            const pageAlign = Math.max(AOT_MIN_PAGE_SIZE, 1 << alignPow);
            return {
              format: 'MachO',
              sectionOffset: offset,
              sectionSize: size,
              sectionVaddr: addr,
              pageAlign,
            };
          }
          sectPos += 80;
        }
      }
    }
    pos += cmdsize;
  }
  return null;
};

interface ElfPhdr {
  index: number;
  fileOffset: number;
  type: number;
  flags: number;
  offset: bigint;
  vaddr: bigint;
  paddr: bigint;
  filesz: bigint;
  memsz: bigint;
  align: bigint;
}

interface ElfShdr {
  index: number;
  nameOffset: number;
  type: number;
  flags: bigint;
  addr: bigint;
  offset: bigint;
  size: bigint;
}

const parseElf64Headers = (
  fd: number,
  fileSize: number
): {
  phoff: number;
  shoff: number;
  phentsize: number;
  phnum: number;
  shentsize: number;
  shnum: number;
  shstrndx: number;
  phdrs: ElfPhdr[];
  shdrs: ElfShdr[];
  shstrtab: Buffer;
} | null => {
  const ehdr = Buffer.alloc(64);
  if (fs.readSync(fd, ehdr, 0, 64, 0) < 64) return null;
  if (!ehdr.subarray(0, 4).equals(ELF_MAGIC)) return null;
  if (ehdr[4] !== 2 || ehdr[5] !== 1) return null;

  const phoff = Number(ehdr.readBigUInt64LE(32));
  const shoff = Number(ehdr.readBigUInt64LE(40));
  const phentsize = ehdr.readUInt16LE(54);
  const phnum = ehdr.readUInt16LE(56);
  const shentsize = ehdr.readUInt16LE(58);
  const shnum = ehdr.readUInt16LE(60);
  const shstrndx = ehdr.readUInt16LE(62);

  if (
    phentsize < 56 ||
    shentsize < 64 ||
    shnum === 0 ||
    shstrndx >= shnum ||
    phoff + phnum * phentsize > fileSize ||
    shoff + shnum * shentsize > fileSize
  ) {
    return null;
  }

  const phBuf = Buffer.alloc(phnum * phentsize);
  fs.readSync(fd, phBuf, 0, phBuf.length, phoff);
  const phdrs: ElfPhdr[] = [];
  for (let i = 0; i < phnum; i++) {
    const o = i * phentsize;
    phdrs.push({
      index: i,
      fileOffset: phoff + o,
      type: phBuf.readUInt32LE(o),
      flags: phBuf.readUInt32LE(o + 4),
      offset: phBuf.readBigUInt64LE(o + 8),
      vaddr: phBuf.readBigUInt64LE(o + 16),
      paddr: phBuf.readBigUInt64LE(o + 24),
      filesz: phBuf.readBigUInt64LE(o + 32),
      memsz: phBuf.readBigUInt64LE(o + 40),
      align: phBuf.readBigUInt64LE(o + 48),
    });
  }

  const shBuf = Buffer.alloc(shnum * shentsize);
  fs.readSync(fd, shBuf, 0, shBuf.length, shoff);
  const shdrs: ElfShdr[] = [];
  for (let i = 0; i < shnum; i++) {
    const o = i * shentsize;
    shdrs.push({
      index: i,
      nameOffset: shBuf.readUInt32LE(o),
      type: shBuf.readUInt32LE(o + 4),
      flags: shBuf.readBigUInt64LE(o + 8),
      addr: shBuf.readBigUInt64LE(o + 16),
      offset: shBuf.readBigUInt64LE(o + 24),
      size: shBuf.readBigUInt64LE(o + 32),
    });
  }

  const strSh = shdrs[shstrndx];
  const shstrtab = Buffer.alloc(Number(strSh.size));
  fs.readSync(fd, shstrtab, 0, shstrtab.length, Number(strSh.offset));

  return {
    phoff,
    shoff,
    phentsize,
    phnum,
    shentsize,
    shnum,
    shstrndx,
    phdrs,
    shdrs,
    shstrtab,
  };
};

const readCString = (buf: Buffer, off: number): string => {
  const end = buf.indexOf(0, off);
  return buf.subarray(off, end >= 0 ? end : buf.length).toString('latin1');
};

const findElfBunSection = (
  fd: number,
  fileSize: number
): AotSectionLocation | null => {
  const elf = parseElf64Headers(fd, fileSize);
  if (!elf) return null;
  const bunSh = elf.shdrs.find(
    sh => readCString(elf.shstrtab, sh.nameOffset) === '.bun'
  );
  if (!bunSh) return null;
  const spanPhdr = elf.phdrs.find(p => p.type === PT_BUN_PAYLOAD);
  const pageAlign = spanPhdr
    ? Math.max(AOT_MIN_PAGE_SIZE, Number(spanPhdr.align))
    : 65536;
  return {
    format: 'ELF',
    sectionOffset: Number(bunSh.offset),
    sectionSize: Number(bunSh.size),
    sectionVaddr: bunSh.addr,
    pageAlign,
  };
};

const readExact = (
  fd: number,
  buf: Buffer,
  fileOffset: number,
  label: string
): void => {
  let pos = 0;
  while (pos < buf.length) {
    const n = fs.readSync(fd, buf, pos, buf.length - pos, fileOffset + pos);
    if (n <= 0) {
      throw new Error(`Unexpected EOF reading ${label}`);
    }
    pos += n;
  }
};

const locateAotBunSectionFromFd = (
  fd: number,
  fileSize: number
): AotSectionLocation | null => {
  if (fileSize < 64) return null;
  const magic = Buffer.alloc(4);
  if (fs.readSync(fd, magic, 0, 4, 0) < 4) return null;

  if (magic.readUInt32LE(0) === MACHO_MAGIC_64_LE) {
    return findMachoBunSection(fd);
  }
  if (magic.equals(ELF_MAGIC)) {
    return findElfBunSection(fd, fileSize);
  }
  return null;
};

export const locateAotBunSection = (
  binPath: string
): AotSectionLocation | null => {
  let fd: number | null = null;
  try {
    const stat = fs.statSync(binPath);
    if (!stat.isFile()) return null;
    fd = fs.openSync(binPath, 'r');
    return locateAotBunSectionFromFd(fd, stat.size);
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        void 0;
      }
    }
  }
};

export const isAotNativeBinary = (binPath: string): boolean => {
  let fd: number | null = null;
  try {
    const stat = fs.statSync(binPath);
    if (!stat.isFile()) return false;
    fd = fs.openSync(binPath, 'r');
    const loc = locateAotBunSectionFromFd(fd, stat.size);
    if (!loc || loc.sectionSize < 64) return false;

    const headLen = Math.min(
      loc.sectionSize,
      Math.max(loc.pageAlign + 80, 131072)
    );
    const head = Buffer.alloc(headLen);
    if (fs.readSync(fd, head, 0, headLen, loc.sectionOffset) < 64) return false;

    const payloadLen = Number(head.readBigUInt64LE(0));
    if (payloadLen < 48 || 8 + payloadLen > loc.sectionSize) return false;

    const tail = Buffer.alloc(48);
    if (
      fs.readSync(fd, tail, 0, 48, loc.sectionOffset + 8 + payloadLen - 48) < 48
    ) {
      return false;
    }
    if (!tail.subarray(32, 48).equals(BUN_TRAILER)) return false;
    const flags = tail.readUInt32LE(28);
    if ((flags & GRAPH_FLAG.HAS_COMPILED_PROGRAM) === 0) return false;

    return head.indexOf(AOT_IMAGE_MAGIC) >= 0;
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        void 0;
      }
    }
  }
};

export const readAotBunSection = (
  binPath: string
): { location: AotSectionLocation; sectionData: Buffer } => {
  const stat = fs.statSync(binPath);
  const fd = fs.openSync(binPath, 'r');
  try {
    const location = stat.isFile()
      ? locateAotBunSectionFromFd(fd, stat.size)
      : null;
    if (!location) {
      throw new Error(`Could not locate Bun section in binary: ${binPath}`);
    }
    const sectionData = Buffer.allocUnsafe(location.sectionSize);
    readExact(
      fd,
      sectionData,
      location.sectionOffset,
      `Bun section from ${binPath}`
    );
    return { location, sectionData };
  } finally {
    fs.closeSync(fd);
  }
};

const writePhdr = (
  buf: Buffer,
  at: number,
  phdr: {
    type: number;
    flags: number;
    offset: bigint;
    vaddr: bigint;
    paddr: bigint;
    filesz: bigint;
    memsz: bigint;
    align: bigint;
  }
): void => {
  buf.writeUInt32LE(phdr.type, at);
  buf.writeUInt32LE(phdr.flags, at + 4);
  buf.writeBigUInt64LE(phdr.offset, at + 8);
  buf.writeBigUInt64LE(phdr.vaddr, at + 16);
  buf.writeBigUInt64LE(phdr.paddr, at + 24);
  buf.writeBigUInt64LE(phdr.filesz, at + 32);
  buf.writeBigUInt64LE(phdr.memsz, at + 40);
  buf.writeBigUInt64LE(phdr.align, at + 48);
};

const readElfForRepack = (
  inputPath: string,
  fileSize: number,
  contentSize: number,
  aotOffsetInSection: number,
  aotCodeOffset: number,
  aotExecutableSize: number
) => {
  const fd = fs.openSync(inputPath, 'r');
  try {
    const elf = parseElf64Headers(fd, fileSize);
    if (!elf) {
      throw new Error(`Invalid ELF64 little-endian binary: ${inputPath}`);
    }

    const bunSh = elf.shdrs.find(
      sh => readCString(elf.shstrtab, sh.nameOffset) === '.bun'
    );
    if (!bunSh) {
      throw new Error(`ELF binary has no .bun section: ${inputPath}`);
    }

    const spanIdx = elf.phdrs.findIndex(p => p.type === PT_BUN_PAYLOAD);
    if (spanIdx < 0 || spanIdx + 3 >= elf.phdrs.length) {
      throw new Error(
        `ELF binary does not have Bun AOT PT_BUN_PAYLOAD + 3 piece program headers: ${inputPath}`
      );
    }
    const span = elf.phdrs[spanIdx];
    const pageSize = Number(span.align);
    if (pageSize < ELF_MIN_PAGE_SIZE || (pageSize & (pageSize - 1)) !== 0) {
      throw new Error(`Invalid PT_BUN_PAYLOAD alignment ${pageSize}`);
    }
    if (span.vaddr !== bunSh.addr || span.offset !== bunSh.offset) {
      throw new Error(
        `PT_BUN_PAYLOAD does not match .bun section (phdr=${span.vaddr.toString(16)}/${span.offset.toString(16)}, shdr=${bunSh.addr.toString(16)}/${bunSh.offset.toString(16)})`
      );
    }

    const bunFileOffset = Number(bunSh.offset);
    const bunVaddr = bunSh.addr;
    const oldAlignedSize = Number(span.filesz);
    const oldTailStart = bunFileOffset + oldAlignedSize;
    const alignedSize = alignUp(contentSize, pageSize);

    const codeStart = aotOffsetInSection + aotCodeOffset;
    const codeEnd = codeStart + aotExecutableSize;
    if (
      codeStart % pageSize !== 0 ||
      codeEnd % pageSize !== 0 ||
      codeStart <= 0 ||
      codeStart >= codeEnd ||
      codeEnd > alignedSize
    ) {
      throw new Error(
        `AOT ELF code range [${codeStart}, ${codeEnd}) violates page alignment ${pageSize} or section size ${alignedSize}`
      );
    }

    const newTailStart = bunFileOffset + alignedSize;
    const tailDelta = BigInt(newTailStart - oldTailStart);
    const tailLen = fileSize - oldTailStart;
    if (tailLen < 0) {
      throw new Error(
        `ELF tail starts past EOF (${oldTailStart} > ${fileSize})`
      );
    }

    const head = Buffer.allocUnsafe(bunFileOffset);
    const tail = Buffer.allocUnsafe(tailLen);
    readExact(fd, head, 0, 'ELF head');
    readExact(fd, tail, oldTailStart, 'ELF tail');

    return {
      elf,
      bunSh,
      spanIdx,
      pageSize,
      bunFileOffset,
      bunVaddr,
      oldTailStart,
      alignedSize,
      codeStart,
      codeEnd,
      tailDelta,
      head,
      tail,
    };
  } finally {
    fs.closeSync(fd);
  }
};

export const repackAotElf = (
  inputPath: string,
  newSectionData: Buffer,
  aotOffsetInSection: number,
  aotCodeOffset: number,
  aotExecutableSize: number,
  outputPath: string
): void => {
  const stat = fs.statSync(inputPath);
  const contentSize = newSectionData.length;
  const {
    elf,
    bunSh,
    spanIdx,
    pageSize,
    bunFileOffset,
    bunVaddr,
    oldTailStart,
    alignedSize,
    codeStart,
    codeEnd,
    tailDelta,
    head,
    tail,
  } = readElfForRepack(
    inputPath,
    stat.size,
    contentSize,
    aotOffsetInSection,
    aotCodeOffset,
    aotExecutableSize
  );

  const newShoff = BigInt(elf.shoff) + tailDelta;
  head.writeBigUInt64LE(newShoff, 40);

  const piece = (start: number, end: number, flags: number) =>
    end <= start
      ? {
          type: PT_NULL,
          flags: 0,
          offset: 0n,
          vaddr: 0n,
          paddr: 0n,
          filesz: 0n,
          memsz: 0n,
          align: 0n,
        }
      : {
          type: PT_LOAD,
          flags,
          offset: BigInt(bunFileOffset + start),
          vaddr: bunVaddr + BigInt(start),
          paddr: bunVaddr + BigInt(start),
          filesz: BigInt(end - start),
          memsz: BigInt(end - start),
          align: BigInt(pageSize),
        };

  const phdrWrites = [
    {
      type: PT_BUN_PAYLOAD,
      flags: PF_R,
      offset: BigInt(bunFileOffset),
      vaddr: bunVaddr,
      paddr: bunVaddr,
      filesz: BigInt(alignedSize),
      memsz: BigInt(alignedSize),
      align: BigInt(pageSize),
    },
    piece(0, codeStart, PF_R),
    piece(codeStart, codeEnd, PF_R | PF_X),
    piece(codeEnd, alignedSize, PF_R),
  ];

  for (let i = 0; i < phdrWrites.length; i++) {
    const phdrOff = elf.phdrs[spanIdx + i].fileOffset;
    if (phdrOff + 56 > head.length) {
      throw new Error('ELF program headers lie outside head region');
    }
    writePhdr(head, phdrOff, phdrWrites[i]);
  }

  const shTableInTail = elf.shoff - oldTailStart;
  if (
    shTableInTail < 0 ||
    shTableInTail + elf.shnum * elf.shentsize > tail.length
  ) {
    throw new Error('ELF section headers lie outside tail region');
  }

  for (let i = 0; i < elf.shnum; i++) {
    const shOffInTail = shTableInTail + i * elf.shentsize;
    if (i === bunSh.index) {
      tail.writeBigUInt64LE(BigInt(contentSize), shOffInTail + 32);
    } else {
      const curOffset = tail.readBigUInt64LE(shOffInTail + 24);
      if (curOffset >= BigInt(oldTailStart)) {
        tail.writeBigUInt64LE(curOffset + tailDelta, shOffInTail + 24);
      }
    }
  }

  const padLen = alignedSize - contentSize;
  const outFd = fs.openSync(outputPath, 'w', stat.mode & 0o777);
  try {
    const writeAll = (chunk: Buffer) => {
      let off = 0;
      while (off < chunk.length) {
        const n = fs.writeSync(outFd, chunk, off, chunk.length - off);
        off += n;
      }
    };
    writeAll(head);
    writeAll(newSectionData);
    if (padLen > 0) writeAll(Buffer.alloc(padLen));
    writeAll(tail);
  } finally {
    fs.closeSync(outFd);
  }
  fs.chmodSync(outputPath, stat.mode & 0o777);
};

const repackAotMachO = (
  inputPath: string,
  newSectionData: Buffer,
  aotOffsetInSection: number,
  outputPath: string
): void => {
  LIEF.logging.disable();
  const binary = LIEF.parse(inputPath);
  if (!binary || binary.format !== 'MachO') {
    throw new Error(`Expected Mach-O binary at ${inputPath}`);
  }
  const macho = binary as LIEF.MachO.Binary;
  const bunSeg = macho.getSegment('__BUN');
  if (!bunSeg) throw new Error('__BUN segment not found in Mach-O binary');
  const bunSec = bunSeg.getSection('__bun');
  if (!bunSec) throw new Error('__bun section not found in Mach-O binary');

  const sizeDiff = newSectionData.length - Number(bunSec.size);
  if (sizeDiff > 0) {
    const alignedDiff = alignUp(sizeDiff, AOT_MIN_PAGE_SIZE);
    const extended = macho.extendSegment(bunSeg, alignedDiff);
    if (!extended) {
      throw new Error('Failed to extend Mach-O __BUN segment for AOT payload');
    }
  }

  bunSec.content = newSectionData;
  bunSec.size = BigInt(newSectionData.length);

  const origMode = fs.statSync(inputPath).mode & 0o777;
  macho.write(outputPath);
  fs.chmodSync(outputPath, origMode);

  const locAfter = locateAotBunSection(outputPath);
  if (!locAfter) {
    throw new Error('Failed to verify __BUN/__bun after Mach-O repack');
  }
  if ((locAfter.sectionOffset + aotOffsetInSection) % AOT_MIN_PAGE_SIZE !== 0) {
    throw new Error(
      `Repacked Mach-O BUNAOT01 offset ${locAfter.sectionOffset + aotOffsetInSection} is not 16KB-aligned`
    );
  }
  if (
    (locAfter.sectionVaddr + BigInt(aotOffsetInSection)) %
      BigInt(AOT_MIN_PAGE_SIZE) !==
    0n
  ) {
    throw new Error(
      `Repacked Mach-O BUNAOT01 vmaddr ${(locAfter.sectionVaddr + BigInt(aotOffsetInSection)).toString(16)} is not 16KB-aligned`
    );
  }

  if (process.platform === 'darwin') {
    execFileSync('codesign', ['-s', '-', '-f', outputPath], {
      stdio: 'pipe',
    });
  }
};

export const repackAotBinary = (params: {
  inputPath: string;
  format: AotContainerFormat;
  newSectionData: Buffer;
  aotOffsetInSection: number;
  aotCodeOffset: number;
  aotExecutableSize: number;
  outputPath: string;
}): void => {
  if (params.format === 'MachO') {
    repackAotMachO(
      params.inputPath,
      params.newSectionData,
      params.aotOffsetInSection,
      params.outputPath
    );
    return;
  }
  if (params.format === 'ELF') {
    repackAotElf(
      params.inputPath,
      params.newSectionData,
      params.aotOffsetInSection,
      params.aotCodeOffset,
      params.aotExecutableSize,
      params.outputPath
    );
    return;
  }
  throw new Error(
    `Bun AOT repacking for ${params.format} binaries is not yet verified/supported`
  );
};

export const computeAotElfTargetAddress = (loc: AotSectionLocation): bigint =>
  loc.sectionVaddr + BigInt(loc.pageAlign);
