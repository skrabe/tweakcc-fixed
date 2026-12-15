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
const LC_SYMTAB = 0x02;
const LC_DYSYMTAB = 0x0b;
const LC_LOAD_DYLIB = 0x0c;
const LC_ID_DYLIB = 0x0d;
const LC_LOAD_DYLINKER = 0x0e;
const LC_UUID = 0x1b;
const LC_CODE_SIGNATURE = 0x1d;
const LC_SEGMENT_SPLIT_INFO = 0x1e;
const LC_DYLD_INFO = 0x22;
const LC_DYLD_INFO_ONLY = 0x80000022;
const LC_VERSION_MIN_MACOSX = 0x24;
const LC_FUNCTION_STARTS = 0x26;
const LC_DATA_IN_CODE = 0x29;
const LC_SOURCE_VERSION = 0x2a;
const LC_DYLIB_CODE_SIGN_DRS = 0x2b;
const LC_LINKER_OPTIMIZATION_HINT = 0x2e;
const LC_BUILD_VERSION = 0x32;
const LC_LOAD_WEAK_DYLIB = 0x80000018;
const LC_RPATH = 0x8000001c;
const LC_REEXPORT_DYLIB = 0x8000001f;
const LC_MAIN = 0x80000028;
const LC_DYLD_EXPORTS_TRIE = 0x80000033;
const LC_DYLD_CHAINED_FIXUPS = 0x80000034;

const MACHO_LINKEDIT_DATA_CMDS = new Set([
  LC_CODE_SIGNATURE,
  LC_SEGMENT_SPLIT_INFO,
  LC_FUNCTION_STARTS,
  LC_DATA_IN_CODE,
  LC_DYLIB_CODE_SIGN_DRS,
  LC_LINKER_OPTIMIZATION_HINT,
  LC_DYLD_EXPORTS_TRIE,
  LC_DYLD_CHAINED_FIXUPS,
]);

const MACHO_SAFE_NO_OFFSET_CMDS = new Set([
  LC_LOAD_DYLIB,
  LC_ID_DYLIB,
  LC_LOAD_DYLINKER,
  LC_UUID,
  LC_VERSION_MIN_MACOSX,
  LC_SOURCE_VERSION,
  LC_BUILD_VERSION,
  LC_LOAD_WEAK_DYLIB,
  LC_RPATH,
  LC_REEXPORT_DYLIB,
  LC_MAIN,
]);

export type AotContainerFormat = 'MachO' | 'ELF' | 'PE';

export interface AotSectionLocation {
  format: AotContainerFormat;
  sectionOffset: number;
  sectionSize: number;
  sectionVaddr: bigint;
  pageAlign: number;
}

interface MachoSectionCmd {
  pos: number;
  name: string;
  addr: bigint;
  size: number;
  offset: number;
  alignPow: number;
}

interface MachoSegmentCmd {
  pos: number;
  cmdsize: number;
  name: string;
  vmaddr: bigint;
  vmsize: bigint;
  fileoff: number;
  filesize: number;
  sections: MachoSectionCmd[];
}

interface MachoBunPiece {
  seg: MachoSegmentCmd;
  sec: MachoSectionCmd;
}

type MachoBunLayout =
  | { kind: 'single'; pieces: [MachoBunPiece] }
  | { kind: 'split'; pieces: [MachoBunPiece, MachoBunPiece, MachoBunPiece] };

const MACHO_SPLIT_BUN_PIECES = [
  ['__BUN', '__bun_data'],
  ['__BUN_CODE', '__bun_code'],
  ['__BUN_DATA', '__bun_data'],
] as const;

const readFixedName = (buf: Buffer, at: number): string =>
  buf
    .subarray(at, at + 16)
    .toString('latin1')
    .replace(/\0+$/, '');

const readMachoSegmentCmds = (
  cmds: Buffer,
  ncmds: number
): MachoSegmentCmd[] => {
  const segments: MachoSegmentCmd[] = [];
  let pos = 0;
  for (let i = 0; i < ncmds && pos + 8 <= cmds.length; i++) {
    const cmd = cmds.readUInt32LE(pos);
    const cmdsize = cmds.readUInt32LE(pos + 4);
    if (cmdsize < 8 || pos + cmdsize > cmds.length) break;
    if (cmd === LC_SEGMENT_64 && cmdsize >= 72) {
      const nsects = cmds.readUInt32LE(pos + 64);
      const sections: MachoSectionCmd[] = [];
      for (let s = 0; s < nsects; s++) {
        const sp = pos + 72 + s * 80;
        if (sp + 80 > pos + cmdsize) break;
        sections.push({
          pos: sp,
          name: readFixedName(cmds, sp),
          addr: cmds.readBigUInt64LE(sp + 32),
          size: Number(cmds.readBigUInt64LE(sp + 40)),
          offset: cmds.readUInt32LE(sp + 48),
          alignPow: cmds.readUInt32LE(sp + 52),
        });
      }
      segments.push({
        pos,
        cmdsize,
        name: readFixedName(cmds, pos + 8),
        vmaddr: cmds.readBigUInt64LE(pos + 24),
        vmsize: cmds.readBigUInt64LE(pos + 32),
        fileoff: Number(cmds.readBigUInt64LE(pos + 40)),
        filesize: Number(cmds.readBigUInt64LE(pos + 48)),
        sections,
      });
    }
    pos += cmdsize;
  }
  return segments;
};

const findMachoBunLayout = (
  segments: readonly MachoSegmentCmd[]
): MachoBunLayout | null => {
  const bunSeg = segments.find(s => s.name === '__BUN');
  if (!bunSeg) return null;
  const single = bunSeg.sections.find(s => s.name === '__bun');
  if (single) return { kind: 'single', pieces: [{ seg: bunSeg, sec: single }] };

  const pieces: MachoBunPiece[] = [];
  for (const [segName, sectName] of MACHO_SPLIT_BUN_PIECES) {
    const seg = segments.find(s => s.name === segName);
    if (!seg || seg.sections.length !== 1) return null;
    const sec = seg.sections[0];
    if (sec.name !== sectName) return null;
    if (sec.offset !== seg.fileoff || sec.addr !== seg.vmaddr) return null;
    if (seg.vmsize !== BigInt(seg.filesize)) return null;
    if (sec.size > seg.filesize) return null;
    const prev = pieces[pieces.length - 1];
    if (prev) {
      if (prev.sec.size !== prev.seg.filesize) return null;
      if (seg.fileoff !== prev.seg.fileoff + prev.seg.filesize) return null;
      if (seg.vmaddr !== prev.seg.vmaddr + prev.seg.vmsize) return null;
    }
    pieces.push({ seg, sec });
  }
  return {
    kind: 'split',
    pieces: [pieces[0], pieces[1], pieces[2]],
  };
};

const machoBunLocation = (layout: MachoBunLayout): AotSectionLocation => {
  const first = layout.pieces[0].sec;
  const last = layout.pieces[layout.pieces.length - 1].sec;
  return {
    format: 'MachO',
    sectionOffset: first.offset,
    sectionSize: last.offset + last.size - first.offset,
    sectionVaddr: first.addr,
    pageAlign: Math.max(AOT_MIN_PAGE_SIZE, 1 << first.alignPow),
  };
};

const findMachoBunSectionInCmds = (
  cmds: Buffer,
  ncmds: number
): AotSectionLocation | null => {
  const layout = findMachoBunLayout(readMachoSegmentCmds(cmds, ncmds));
  return layout ? machoBunLocation(layout) : null;
};

const findMachoBunSection = (fd: number): AotSectionLocation | null => {
  const hdr = Buffer.alloc(32);
  if (fs.readSync(fd, hdr, 0, 32, 0) < 32) return null;
  if (hdr.readUInt32LE(0) !== MACHO_MAGIC_64_LE) return null;
  const ncmds = hdr.readUInt32LE(16);
  const sizeofcmds = hdr.readUInt32LE(20);
  const cmds = Buffer.alloc(sizeofcmds);
  if (fs.readSync(fd, cmds, 0, sizeofcmds, 32) < sizeofcmds) return null;
  return findMachoBunSectionInCmds(cmds, ncmds);
};

const findMachoBunSectionFromBuffer = (
  buf: Buffer
): AotSectionLocation | null => {
  if (buf.length < 32) return null;
  if (buf.readUInt32LE(0) !== MACHO_MAGIC_64_LE) return null;
  const ncmds = buf.readUInt32LE(16);
  const sizeofcmds = buf.readUInt32LE(20);
  if (32 + sizeofcmds > buf.length) return null;
  return findMachoBunSectionInCmds(buf.subarray(32, 32 + sizeofcmds), ncmds);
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

const parseElf64HeadersFromBuffer = (
  buf: Buffer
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
  const fileSize = buf.length;
  if (fileSize < 64) return null;
  if (!buf.subarray(0, 4).equals(ELF_MAGIC)) return null;
  if (buf[4] !== 2 || buf[5] !== 1) return null;

  const phoff = Number(buf.readBigUInt64LE(32));
  const shoff = Number(buf.readBigUInt64LE(40));
  const phentsize = buf.readUInt16LE(54);
  const phnum = buf.readUInt16LE(56);
  const shentsize = buf.readUInt16LE(58);
  const shnum = buf.readUInt16LE(60);
  const shstrndx = buf.readUInt16LE(62);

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

  const phdrs: ElfPhdr[] = [];
  for (let i = 0; i < phnum; i++) {
    const o = phoff + i * phentsize;
    phdrs.push({
      index: i,
      fileOffset: o,
      type: buf.readUInt32LE(o),
      flags: buf.readUInt32LE(o + 4),
      offset: buf.readBigUInt64LE(o + 8),
      vaddr: buf.readBigUInt64LE(o + 16),
      paddr: buf.readBigUInt64LE(o + 24),
      filesz: buf.readBigUInt64LE(o + 32),
      memsz: buf.readBigUInt64LE(o + 40),
      align: buf.readBigUInt64LE(o + 48),
    });
  }

  const shdrs: ElfShdr[] = [];
  for (let i = 0; i < shnum; i++) {
    const o = shoff + i * shentsize;
    shdrs.push({
      index: i,
      nameOffset: buf.readUInt32LE(o),
      type: buf.readUInt32LE(o + 4),
      flags: buf.readBigUInt64LE(o + 8),
      addr: buf.readBigUInt64LE(o + 16),
      offset: buf.readBigUInt64LE(o + 24),
      size: buf.readBigUInt64LE(o + 32),
    });
  }

  const strSh = shdrs[shstrndx];
  const strOff = Number(strSh.offset);
  const strSize = Number(strSh.size);
  if (strOff + strSize > fileSize) return null;
  const shstrtab = buf.subarray(strOff, strOff + strSize);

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

const findElfBunSectionFromParsed = (
  elf: NonNullable<ReturnType<typeof parseElf64Headers>>
): AotSectionLocation | null => {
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

const findElfBunSection = (
  fd: number,
  fileSize: number
): AotSectionLocation | null => {
  const elf = parseElf64Headers(fd, fileSize);
  if (!elf) return null;
  return findElfBunSectionFromParsed(elf);
};

const findElfBunSectionFromBuffer = (
  buf: Buffer
): AotSectionLocation | null => {
  const elf = parseElf64HeadersFromBuffer(buf);
  if (!elf) return null;
  return findElfBunSectionFromParsed(elf);
};

export const readExact = (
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

export const locateAotBunSectionFromFd = (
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

export const locateAotBunSectionFromBuffer = (
  buf: Buffer
): AotSectionLocation | null => {
  if (buf.length < 64) return null;
  if (buf.readUInt32LE(0) === MACHO_MAGIC_64_LE) {
    return findMachoBunSectionFromBuffer(buf);
  }
  if (buf.subarray(0, 4).equals(ELF_MAGIC)) {
    return findElfBunSectionFromBuffer(buf);
  }
  return null;
};

export const isAotNativeBinaryFromBuffer = (buf: Buffer): boolean => {
  const loc = locateAotBunSectionFromBuffer(buf);
  if (!loc || loc.sectionSize < 64) return false;
  if (loc.sectionOffset + loc.sectionSize > buf.length) return false;

  const headLen = Math.min(
    loc.sectionSize,
    Math.max(loc.pageAlign + 80, 131072)
  );
  const head = buf.subarray(loc.sectionOffset, loc.sectionOffset + headLen);
  if (head.length < 64) return false;

  const payloadLen = Number(head.readBigUInt64LE(0));
  if (payloadLen < 48 || 8 + payloadLen > loc.sectionSize) return false;

  const tailStart = loc.sectionOffset + 8 + payloadLen - 48;
  const tail = buf.subarray(tailStart, tailStart + 48);
  if (tail.length < 48) return false;
  if (!tail.subarray(32, 48).equals(BUN_TRAILER)) return false;
  const flags = tail.readUInt32LE(28);
  if ((flags & GRAPH_FLAG.HAS_COMPILED_PROGRAM) === 0) return false;

  return head.indexOf(AOT_IMAGE_MAGIC) >= 0;
};

export const readAotBunSectionFromBuffer = (
  buf: Buffer,
  binPath: string
): { location: AotSectionLocation; sectionData: Buffer } => {
  const location = locateAotBunSectionFromBuffer(buf);
  if (!location || location.sectionOffset + location.sectionSize > buf.length) {
    throw new Error(`Could not locate Bun section in binary: ${binPath}`);
  }
  return {
    location,
    sectionData: buf.subarray(
      location.sectionOffset,
      location.sectionOffset + location.sectionSize
    ),
  };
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

const writevAllSync = (fd: number, chunks: readonly Buffer[]): void => {
  const nonEmpty: Buffer[] = [];
  for (const c of chunks) {
    if (c.length > 0) nonEmpty.push(c);
  }
  const MAX_IOV = 256;
  let idx = 0;
  let off = 0;
  while (idx < nonEmpty.length) {
    const end = Math.min(nonEmpty.length, idx + MAX_IOV);
    const batch: Uint8Array[] = new Array<Uint8Array>(end - idx);
    batch[0] = off > 0 ? nonEmpty[idx].subarray(off) : nonEmpty[idx];
    for (let i = idx + 1; i < end; i++) {
      batch[i - idx] = nonEmpty[i];
    }
    let written = fs.writevSync(fd, batch);
    while (written > 0 && idx < nonEmpty.length) {
      const rem = nonEmpty[idx].length - off;
      if (written >= rem) {
        written -= rem;
        idx++;
        off = 0;
      } else {
        off += written;
        written = 0;
      }
    }
  }
};

const readElfForRepack = (
  inputPath: string,
  fileSize: number,
  contentSize: number,
  aotOffsetInSection: number,
  aotCodeOffset: number,
  aotExecutableSize: number,
  preloadedInput?: Buffer
) => {
  const parseAndExtract = (
    elf: ReturnType<typeof parseElf64Headers>,
    fd: number | null
  ) => {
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

    let headPrefix: Buffer;
    let headRest: Buffer;
    let tail: Buffer;
    if (preloadedInput) {
      let maxPatchEnd = 64;
      for (let i = 0; i < 4; i++) {
        const end = elf.phdrs[spanIdx + i].fileOffset + 56;
        if (end > maxPatchEnd) maxPatchEnd = end;
      }
      if (maxPatchEnd > bunFileOffset) {
        throw new Error('ELF program headers lie outside head region');
      }
      headPrefix = Buffer.from(preloadedInput.subarray(0, maxPatchEnd));
      headRest = preloadedInput.subarray(maxPatchEnd, bunFileOffset);
      tail = Buffer.from(
        preloadedInput.subarray(oldTailStart, oldTailStart + tailLen)
      );
    } else {
      headPrefix = Buffer.allocUnsafe(bunFileOffset);
      headRest = Buffer.alloc(0);
      tail = Buffer.allocUnsafe(tailLen);
      readExact(fd!, headPrefix, 0, 'ELF head');
      readExact(fd!, tail, oldTailStart, 'ELF tail');
    }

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
      headPrefix,
      headRest,
      tail,
    };
  };

  if (preloadedInput) {
    return parseAndExtract(parseElf64HeadersFromBuffer(preloadedInput), null);
  }
  const fd = fs.openSync(inputPath, 'r');
  try {
    return parseAndExtract(parseElf64Headers(fd, fileSize), fd);
  } finally {
    fs.closeSync(fd);
  }
};

const repackAotElfChunks = (
  inputPath: string,
  sectionChunks: readonly Buffer[],
  contentSize: number,
  aotOffsetInSection: number,
  aotCodeOffset: number,
  aotExecutableSize: number,
  outputPath: string,
  preloadedInput?: Buffer
): void => {
  const stat = fs.statSync(inputPath);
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
    headPrefix,
    headRest,
    tail,
  } = readElfForRepack(
    inputPath,
    preloadedInput ? preloadedInput.length : stat.size,
    contentSize,
    aotOffsetInSection,
    aotCodeOffset,
    aotExecutableSize,
    preloadedInput
  );

  const newShoff = BigInt(elf.shoff) + tailDelta;
  headPrefix.writeBigUInt64LE(newShoff, 40);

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
    if (phdrOff + 56 > headPrefix.length) {
      throw new Error('ELF program headers lie outside head region');
    }
    writePhdr(headPrefix, phdrOff, phdrWrites[i]);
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
    const writeChunks: Buffer[] = [headPrefix];
    if (headRest.length > 0) writeChunks.push(headRest);
    for (const c of sectionChunks) writeChunks.push(c);
    if (padLen > 0) writeChunks.push(Buffer.alloc(padLen));
    writeChunks.push(tail);
    writevAllSync(outFd, writeChunks);
  } finally {
    fs.closeSync(outFd);
  }
  fs.chmodSync(outputPath, stat.mode & 0o777);
};

export const repackAotElf = (
  inputPath: string,
  newSectionData: Buffer,
  aotOffsetInSection: number,
  aotCodeOffset: number,
  aotExecutableSize: number,
  outputPath: string
): void => {
  repackAotElfChunks(
    inputPath,
    [newSectionData],
    newSectionData.length,
    aotOffsetInSection,
    aotCodeOffset,
    aotExecutableSize,
    outputPath
  );
};

const tryRepackAotMachOFast = (
  inputPath: string,
  sectionChunks: readonly Buffer[],
  sectionLength: number,
  aotOffsetInSection: number,
  aotCodeOffset: number,
  aotExecutableSize: number,
  outputPath: string,
  preloadedInput?: Buffer
): boolean => {
  const stat = fs.statSync(inputPath);
  const fileSize = preloadedInput ? preloadedInput.length : stat.size;
  if (fileSize < 64) return false;

  const fd = preloadedInput ? null : fs.openSync(inputPath, 'r');
  let headPrefix: Buffer;
  let headRest: Buffer;
  let linkedit: Buffer;
  let padLen = 0;
  let bunSegOff = 0;
  let bunSegVmaddr = 0n;
  try {
    let hdr: Buffer;
    if (preloadedInput) {
      hdr = preloadedInput.subarray(0, 32);
    } else {
      hdr = Buffer.alloc(32);
      if (fs.readSync(fd!, hdr, 0, 32, 0) < 32) return false;
    }
    if (hdr.readUInt32LE(0) !== MACHO_MAGIC_64_LE) return false;
    const ncmds = hdr.readUInt32LE(16);
    const sizeofcmds = hdr.readUInt32LE(20);
    if (32 + sizeofcmds > fileSize) return false;

    let cmds: Buffer;
    if (preloadedInput) {
      cmds = preloadedInput.subarray(32, 32 + sizeofcmds);
    } else {
      cmds = Buffer.alloc(sizeofcmds);
      readExact(fd!, cmds, 32, 'Mach-O load commands');
    }

    let symtabPos = -1;
    let symoff = 0;
    let nsyms = 0;
    let stroff = 0;
    let dysymtabPos = -1;
    const linkeditDataCmdPositions: number[] = [];
    let chainedFixupsPos = -1;
    const dyldInfoPositions: number[] = [];

    let hasSectionRelocs = false;
    let pos = 0;
    for (let i = 0; i < ncmds && pos + 8 <= sizeofcmds; i++) {
      const cmd = cmds.readUInt32LE(pos);
      const cmdsize = cmds.readUInt32LE(pos + 4);
      if (cmdsize < 8 || pos + cmdsize > sizeofcmds) return false;

      if (cmd === LC_SEGMENT_64) {
        if (cmdsize < 72) return false;
        const nsects = cmds.readUInt32LE(pos + 64);
        if (72 + nsects * 80 > cmdsize) return false;
        for (let s = 0; s < nsects; s++) {
          const sp = pos + 72 + s * 80;
          const reloff = cmds.readUInt32LE(sp + 56);
          const nreloc = cmds.readUInt32LE(sp + 60);
          if (nreloc > 0 || reloff > 0) hasSectionRelocs = true;
        }
      } else if (cmd === LC_SYMTAB) {
        if (cmdsize < 24) return false;
        symtabPos = pos;
        symoff = cmds.readUInt32LE(pos + 8);
        nsyms = cmds.readUInt32LE(pos + 12);
        stroff = cmds.readUInt32LE(pos + 16);
      } else if (cmd === LC_DYSYMTAB) {
        if (cmdsize < 80) return false;
        dysymtabPos = pos;
      } else if (MACHO_LINKEDIT_DATA_CMDS.has(cmd)) {
        if (cmdsize < 16) return false;
        linkeditDataCmdPositions.push(pos);
        if (cmd === LC_DYLD_CHAINED_FIXUPS) chainedFixupsPos = pos;
      } else if (cmd === LC_DYLD_INFO || cmd === LC_DYLD_INFO_ONLY) {
        if (cmdsize < 48) return false;
        dyldInfoPositions.push(pos);
      } else if (!MACHO_SAFE_NO_OFFSET_CMDS.has(cmd)) {
        return false;
      }

      pos += cmdsize;
    }

    const segments = readMachoSegmentCmds(cmds, ncmds);
    const layout = findMachoBunLayout(segments);
    const linkeditSeg = segments.find(s => s.name === '__LINKEDIT');
    if (!layout || !linkeditSeg) return false;

    const firstPiece = layout.pieces[0];
    const lastPiece = layout.pieces[layout.pieces.length - 1];
    if (layout.kind === 'single') {
      if (firstPiece.seg.sections.length !== 1) return false;
      if (
        firstPiece.sec.offset !== firstPiece.seg.fileoff ||
        firstPiece.sec.addr !== firstPiece.seg.vmaddr
      ) {
        return false;
      }
    }
    const spanFileoff = firstPiece.seg.fileoff;
    const spanVmaddr = firstPiece.seg.vmaddr;

    const oldBunEnd = lastPiece.seg.fileoff + lastPiece.seg.filesize;
    const oldLinkeditOff = linkeditSeg.fileoff;
    const oldLinkeditEnd = oldLinkeditOff + linkeditSeg.filesize;
    if (oldLinkeditOff !== oldBunEnd || oldLinkeditEnd !== fileSize) {
      return false;
    }
    if (linkeditSeg.vmaddr !== lastPiece.seg.vmaddr + lastPiece.seg.vmsize) {
      return false;
    }

    const bunSegs = new Set(layout.pieces.map(p => p.seg));
    for (const seg of segments) {
      if (bunSegs.has(seg) || seg === linkeditSeg) continue;
      if (seg.filesize > 0 && seg.fileoff + seg.filesize > spanFileoff) {
        return false;
      }
      if (seg.vmsize > 0n && seg.vmaddr + seg.vmsize > spanVmaddr) {
        return false;
      }
    }

    const pageAlign = Math.max(AOT_MIN_PAGE_SIZE, 1 << firstPiece.sec.alignPow);
    if ((spanFileoff + aotOffsetInSection) % AOT_MIN_PAGE_SIZE !== 0) {
      return false;
    }
    if (
      (spanVmaddr + BigInt(aotOffsetInSection)) % BigInt(AOT_MIN_PAGE_SIZE) !==
      0n
    ) {
      return false;
    }

    const oldSpanFilesize = oldBunEnd - spanFileoff;
    const minAligned = alignUp(sectionLength, pageAlign);
    const newSpanFilesize = Math.max(oldSpanFilesize, minAligned);
    const delta = newSpanFilesize - oldSpanFilesize;
    if (delta > 0 && hasSectionRelocs) return false;
    const newLinkeditOff = oldLinkeditOff + delta;
    if (delta < 0 || newLinkeditOff + linkeditSeg.filesize > 0xffffffff) {
      return false;
    }

    const codeStart = aotOffsetInSection + aotCodeOffset;
    const codeEnd = codeStart + aotExecutableSize;
    if (layout.kind === 'split') {
      if (
        codeStart % pageAlign !== 0 ||
        codeEnd % pageAlign !== 0 ||
        codeStart <= 0 ||
        codeStart >= codeEnd ||
        codeEnd >= sectionLength ||
        aotExecutableSize !== layout.pieces[1].seg.filesize ||
        layout.pieces.some(p => 1 << p.sec.alignPow > pageAlign)
      ) {
        return false;
      }
    }

    padLen = newSpanFilesize - sectionLength;
    bunSegOff = spanFileoff;
    bunSegVmaddr = spanVmaddr;

    if (preloadedInput) {
      const prefixLen = Math.min(bunSegOff, 32 + sizeofcmds);
      if (prefixLen < 32 + sizeofcmds) return false;
      headPrefix = Buffer.from(preloadedInput.subarray(0, prefixLen));
      headRest = preloadedInput.subarray(prefixLen, bunSegOff);
      linkedit = preloadedInput.subarray(oldLinkeditOff, oldLinkeditEnd);
    } else {
      headPrefix = Buffer.allocUnsafe(bunSegOff);
      headRest = Buffer.alloc(0);
      readExact(fd!, headPrefix, 0, 'Mach-O head');
      linkedit = Buffer.allocUnsafe(linkeditSeg.filesize);
      readExact(fd!, linkedit, oldLinkeditOff, 'Mach-O __LINKEDIT');
    }

    if (layout.kind === 'split' && chainedFixupsPos >= 0) {
      const dataoff = cmds.readUInt32LE(chainedFixupsPos + 8);
      const datasize = cmds.readUInt32LE(chainedFixupsPos + 12);
      const rel = dataoff - oldLinkeditOff;
      if (rel < 0 || datasize < 28 || rel + datasize > linkedit.length) {
        return false;
      }
      const startsAt = rel + linkedit.readUInt32LE(rel + 4);
      if (startsAt + 4 > rel + datasize) return false;
      const segCount = linkedit.readUInt32LE(startsAt);
      if (startsAt + 4 + segCount * 4 > rel + datasize) return false;
      for (const piece of layout.pieces) {
        const idx = segments.indexOf(piece.seg);
        if (idx < segCount && linkedit.readUInt32LE(startsAt + 4 + idx * 4)) {
          return false;
        }
      }
    }

    if (delta > 0 && symtabPos >= 0 && nsyms > 0 && symoff >= oldLinkeditOff) {
      const relSym = symoff - oldLinkeditOff;
      if (relSym + nsyms * 16 > linkedit.length) return false;
      for (let s = 0; s < nsyms; s++) {
        const nValue = linkedit.readBigUInt64LE(relSym + s * 16 + 8);
        if (nValue >= linkeditSeg.vmaddr) return false;
      }
    }

    const shiftU32At = (bufPos: number): boolean => {
      const v = headPrefix.readUInt32LE(32 + bufPos);
      if (v === 0) return true;
      if (v < oldLinkeditOff) return true;
      const next = v + delta;
      if (next > 0xffffffff) return false;
      headPrefix.writeUInt32LE(next, 32 + bufPos);
      return true;
    };

    const writePiece = (
      piece: MachoBunPiece,
      start: number,
      end: number,
      sectEnd: number
    ): void => {
      const segAt = 32 + piece.seg.pos;
      const sectAt = 32 + piece.sec.pos;
      const vmaddr = spanVmaddr + BigInt(start);
      headPrefix.writeBigUInt64LE(vmaddr, segAt + 24);
      headPrefix.writeBigUInt64LE(BigInt(end - start), segAt + 32);
      headPrefix.writeBigUInt64LE(BigInt(spanFileoff + start), segAt + 40);
      headPrefix.writeBigUInt64LE(BigInt(end - start), segAt + 48);
      headPrefix.writeBigUInt64LE(vmaddr, sectAt + 32);
      headPrefix.writeBigUInt64LE(BigInt(sectEnd - start), sectAt + 40);
      headPrefix.writeUInt32LE(spanFileoff + start, sectAt + 48);
    };

    if (layout.kind === 'split') {
      const [dataHead, code, dataTail] = layout.pieces;
      writePiece(dataHead, 0, codeStart, codeStart);
      writePiece(code, codeStart, codeEnd, codeEnd);
      writePiece(dataTail, codeEnd, newSpanFilesize, sectionLength);
    } else {
      headPrefix.writeBigUInt64LE(
        BigInt(sectionLength),
        32 + firstPiece.sec.pos + 40
      );
      if (delta > 0) {
        headPrefix.writeBigUInt64LE(
          firstPiece.seg.vmsize + BigInt(delta),
          32 + firstPiece.seg.pos + 32
        );
        headPrefix.writeBigUInt64LE(
          BigInt(newSpanFilesize),
          32 + firstPiece.seg.pos + 48
        );
      }
    }

    if (delta > 0) {
      const deltaBig = BigInt(delta);
      headPrefix.writeBigUInt64LE(
        linkeditSeg.vmaddr + deltaBig,
        32 + linkeditSeg.pos + 24
      );
      headPrefix.writeBigUInt64LE(
        BigInt(newLinkeditOff),
        32 + linkeditSeg.pos + 40
      );

      for (const lp of linkeditDataCmdPositions) {
        if (!shiftU32At(lp + 8)) return false;
      }
      if (symtabPos >= 0) {
        if (symoff > 0 && !shiftU32At(symtabPos + 8)) return false;
        if (stroff > 0 && !shiftU32At(symtabPos + 16)) return false;
      }
      if (dysymtabPos >= 0) {
        for (const off of [32, 40, 48, 56, 64, 72]) {
          if (!shiftU32At(dysymtabPos + off)) return false;
        }
      }
      for (const dp of dyldInfoPositions) {
        for (const off of [8, 16, 24, 32, 40]) {
          if (!shiftU32At(dp + off)) return false;
        }
      }
    }
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }

  const origMode = stat.mode & 0o777;
  const outFd = fs.openSync(outputPath, 'w', origMode);
  try {
    const writeChunks: Buffer[] = [headPrefix];
    if (headRest.length > 0) writeChunks.push(headRest);
    for (const c of sectionChunks) writeChunks.push(c);
    if (padLen > 0) writeChunks.push(Buffer.alloc(padLen));
    writeChunks.push(linkedit);
    writevAllSync(outFd, writeChunks);
  } finally {
    fs.closeSync(outFd);
  }
  fs.chmodSync(outputPath, origMode);

  if (
    (bunSegOff + aotOffsetInSection) % AOT_MIN_PAGE_SIZE !== 0 ||
    (bunSegVmaddr + BigInt(aotOffsetInSection)) % BigInt(AOT_MIN_PAGE_SIZE) !==
      0n
  ) {
    throw new Error('Repacked Mach-O BUNAOT01 alignment verification failed');
  }

  if (process.platform === 'darwin') {
    execFileSync('codesign', ['-s', '-', '-f', outputPath], {
      stdio: 'pipe',
    });
  }
  return true;
};

const repackAotMachOLief = (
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
  if (!bunSec) {
    throw new Error(
      macho.getSegment('__BUN_CODE')
        ? 'Mach-O split __BUN/__BUN_CODE/__BUN_DATA layout failed fast repack preconditions'
        : '__bun section not found in Mach-O binary'
    );
  }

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

const repackAotMachO = (
  inputPath: string,
  sectionChunks: readonly Buffer[],
  sectionLength: number,
  aotOffsetInSection: number,
  aotCodeOffset: number,
  aotExecutableSize: number,
  outputPath: string,
  preloadedInput?: Buffer
): void => {
  if (
    tryRepackAotMachOFast(
      inputPath,
      sectionChunks,
      sectionLength,
      aotOffsetInSection,
      aotCodeOffset,
      aotExecutableSize,
      outputPath,
      preloadedInput
    )
  ) {
    return;
  }
  const newSectionData =
    sectionChunks.length === 1
      ? sectionChunks[0]
      : Buffer.concat(sectionChunks, sectionLength);
  repackAotMachOLief(inputPath, newSectionData, aotOffsetInSection, outputPath);
};

export const repackAotBinary = (params: {
  inputPath: string;
  format: AotContainerFormat;
  newSectionData?: Buffer;
  newSectionChunks?: { chunks: readonly Buffer[]; totalLength: number };
  preloadedInput?: Buffer;
  aotOffsetInSection: number;
  aotCodeOffset: number;
  aotExecutableSize: number;
  outputPath: string;
}): void => {
  const sectionChunks = params.newSectionChunks
    ? params.newSectionChunks.chunks
    : params.newSectionData
      ? [params.newSectionData]
      : null;
  const sectionLength = params.newSectionChunks
    ? params.newSectionChunks.totalLength
    : params.newSectionData?.length;
  if (!sectionChunks || sectionLength === undefined) {
    throw new Error(
      'repackAotBinary requires newSectionData or newSectionChunks'
    );
  }
  if (params.format === 'MachO') {
    repackAotMachO(
      params.inputPath,
      sectionChunks,
      sectionLength,
      params.aotOffsetInSection,
      params.aotCodeOffset,
      params.aotExecutableSize,
      params.outputPath,
      params.preloadedInput
    );
    return;
  }
  if (params.format === 'ELF') {
    repackAotElfChunks(
      params.inputPath,
      sectionChunks,
      sectionLength,
      params.aotOffsetInSection,
      params.aotCodeOffset,
      params.aotExecutableSize,
      params.outputPath,
      params.preloadedInput
    );
    return;
  }
  throw new Error(
    `Bun AOT repacking for ${params.format} binaries is not yet verified/supported`
  );
};

export const computeAotElfTargetAddress = (loc: AotSectionLocation): bigint =>
  loc.sectionVaddr + BigInt(loc.pageAlign);
