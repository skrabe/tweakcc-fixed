import fs from 'node:fs';
import { isAotNativeBinary, readAotBunSection } from '../../src/aot/binaryPack';
import {
  decompressZstd,
  hasZstdSupport,
  isGraphPatchedByTweakcc,
  parseAotGraphFromSection,
} from '../../src/aot/bunGraph';
import { AOT_ARCHITECTURE, AotImageView } from '../../src/aot/image';

const TEXT_ASSET_RE =
  /\.(md|txt|html|json|sh|py|ts|js|mjs|cjs|css|xml|yaml|yml|toml)$/i;

const extractVersionFromStrings = (
  strings: Array<[number, string, number]>
) => {
  let fallback: string | null = null;
  for (const [, text] of strings) {
    const exact = /^(\d+\.\d+\.\d+) \(Claude Code\)/.exec(text);
    if (exact) return exact[1];
    if (!fallback) {
      const ua = /^claude-code\/(\d+\.\d+\.\d+)$/.exec(text);
      if (ua) fallback = ua[1];
    }
  }
  return fallback;
};

const platformFromFormat = (
  format: string
): 'darwin' | 'linux' | 'win32' | 'unknown' => {
  if (format === 'MachO') return 'darwin';
  if (format === 'ELF') return 'linux';
  if (format === 'PE') return 'win32';
  return 'unknown';
};

const archFromHeader = (arch: number): 'arm64' | 'x64' | 'unknown' => {
  if (arch === AOT_ARCHITECTURE.ARM64) return 'arm64';
  if (arch === AOT_ARCHITECTURE.X86_64) return 'x64';
  return 'unknown';
};

const main = () => {
  const args = process.argv.slice(2);
  if (args[0] === '--is-aot') {
    const binPath = args[1];
    if (!binPath || !fs.existsSync(binPath)) {
      process.stdout.write('false\n');
      process.exit(1);
    }
    const ok = isAotNativeBinary(binPath);
    process.stdout.write(`${ok}\n`);
    process.exit(ok ? 0 : 1);
  }

  const [binPath, outPath] = args;
  if (!binPath || !fs.existsSync(binPath)) {
    process.stderr.write(
      'usage: aotExtractRunner.mts <binaryPath> [outPath] | --is-aot <binaryPath>\n'
    );
    process.exit(2);
  }

  const { location, sectionData } = readAotBunSection(binPath);
  const graph = parseAotGraphFromSection(sectionData);
  const view = new AotImageView(graph.compiledProgram.imageBytes);
  const patched = isGraphPatchedByTweakcc(graph);

  const strings: Array<[number, string, number]> = [];
  for (let cid = 0; cid < view.numberOfStringCells; cid++) {
    const meta = view.getStringConstantMeta(cid);
    const text = view.decodeStringConstant(cid);
    if (text === null) continue;
    const flags =
      (meta.isAtom ? 1 : 0) |
      (meta.hasIdentifierNumber ? 2 : 0) |
      (meta.isPlaced ? 4 : 0);
    strings.push([cid, text, flags]);
  }

  const assets: Array<{ name: string; isZst: boolean; text: string }> = [];
  const canZstd = hasZstdSupport();
  for (const mod of graph.modules) {
    if (mod.contents.length === 0) continue;
    const isZst = mod.name.endsWith('.zst');
    if (isZst && !canZstd) continue;
    if (!isZst && !TEXT_ASSET_RE.test(mod.name)) continue;
    try {
      const raw = isZst ? decompressZstd(mod.contents) : mod.contents;
      if (raw.includes(0)) continue;
      const text = raw.toString('utf8');
      if (text.length === 0) continue;
      assets.push({ name: mod.name, isZst, text });
    } catch {
      continue;
    }
  }

  const version = extractVersionFromStrings(strings);
  const inventory = {
    format: 'bunaot01-inventory-v1',
    version,
    platform: platformFromFormat(location.format),
    arch: archFromHeader(view.header.architecture),
    patched,
    header: {
      formatVersion: view.header.formatVersion,
      architecture: view.header.architecture,
      imageForm: view.header.imageForm,
      functionCount: view.header.functionCount,
    },
    strings,
    assets,
  };

  const payload = JSON.stringify(inventory);
  if (outPath) {
    fs.writeFileSync(outPath, payload);
    process.stdout.write(
      `aot-inventory ${version ?? 'unknown'} (${inventory.platform}-${inventory.arch}, patched=${patched}): ${strings.length} strings, ${assets.length} assets -> ${outPath}\n`
    );
  } else {
    process.stdout.write(payload);
  }
};

main();
