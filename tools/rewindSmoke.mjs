#!/usr/bin/env node
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const REPO = path.resolve(new URL('..', import.meta.url).pathname);

const loadAotInternals = async () => {
  const aotUrl = name =>
    JSON.stringify(pathToFileURL(path.join(REPO, 'src', 'aot', name)).href);
  const script = `
    import fs from 'node:fs';
    import { readAotBunSection } from ${aotUrl('binaryPack.ts')};
    import { parseAotGraphFromSection, TWEAKCC_PRELOAD_MODULE_PATH } from ${aotUrl('bunGraph.ts')};
    import { AotImageView, AOT_ARCHITECTURE } from ${aotUrl('image.ts')};
    import { extractVersionFromAotImage } from ${aotUrl('inspect.ts')};
    import { buildSummarizeFromHerePatch } from ${aotUrl('codePatches.ts')};

    const binPath = process.argv[2];
    const pristinePath = process.argv[3] || '';
    const outPath = process.argv[4];

    const { sectionData } = readAotBunSection(binPath);
    const graph = parseAotGraphFromSection(sectionData);
    const view = new AotImageView(graph.compiledProgram.imageBytes);
    const preloadMod = graph.modules.find(m => m.name === TWEAKCC_PRELOAD_MODULE_PATH);
    if (!preloadMod) throw new Error('Patched binary missing embedded preload module');

    let branchPatched = null;
    if (pristinePath && fs.existsSync(pristinePath)) {
      const pSec = readAotBunSection(pristinePath).sectionData;
      const pGraph = parseAotGraphFromSection(pSec);
      const pView = new AotImageView(pGraph.compiledProgram.imageBytes);
      const pVersion = extractVersionFromAotImage(pView);
      const expected = buildSummarizeFromHerePatch(pView);
      const patchedCode = view.codeBytes();
      const allNopped = expected.codePatches.every(cp =>
        patchedCode.subarray(cp.offset, cp.offset + cp.data.length).equals(cp.data)
      );
      branchPatched = {
        architecture: view.header.architecture === AOT_ARCHITECTURE.ARM64 ? 'arm64' : 'x64',
        version: pVersion,
        branchOffsets: expected.branchOffsets,
        allNopped,
      };
    }

    fs.writeFileSync(outPath, JSON.stringify({
      preloadSource: preloadMod.contents.toString('utf8'),
      branchPatched,
    }));
  `;
  const tmpScript = path.join(os.tmpdir(), `rewind-extract-${process.pid}.ts`);
  const tmpOut = path.join(os.tmpdir(), `rewind-extract-${process.pid}.json`);
  const localTsx = path.join(REPO, 'node_modules', '.bin', 'tsx');
  fs.writeFileSync(tmpScript, script, 'utf8');
  return {
    run: (binPath, pristinePath) => {
      try {
        if (fs.existsSync(localTsx)) {
          execFileSync(
            localTsx,
            [tmpScript, binPath, pristinePath || '', tmpOut],
            { cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
          );
        } else {
          execFileSync(
            'npx',
            ['tsx', tmpScript, binPath, pristinePath || '', tmpOut],
            { cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
          );
        }
        return JSON.parse(fs.readFileSync(tmpOut, 'utf8'));
      } finally {
        fs.rmSync(tmpScript, { force: true });
        fs.rmSync(tmpOut, { force: true });
      }
    },
  };
};

const extractPromptBody = filePath => {
  if (!fs.existsSync(filePath)) return null;
  const raw = fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
  const m = /^<!--[\s\S]*?-->\n?/.exec(raw);
  return (m ? raw.slice(m[0].length) : raw).trim();
};

const runRewindSmoke = async () => {
  const args = process.argv.slice(2);
  const argOf = f => {
    const i = args.indexOf(f);
    return i >= 0 ? args[i + 1] : null;
  };
  const binPath =
    argOf('--binary') ??
    fs.realpathSync(path.join(os.homedir(), '.local', 'bin', 'claude'));
  const pristinePath =
    argOf('--pristine') ??
    path.join(os.homedir(), '.tweakcc', 'native-binary.backup');
  const promptsDir =
    argOf('--set') ??
    fs.realpathSync(path.join(os.homedir(), '.tweakcc', 'system-prompts'));

  const extractor = await loadAotInternals();
  const { preloadSource, branchPatched } = extractor.run(binPath, pristinePath);

  if (branchPatched && !branchPatched.allNopped) {
    console.error(
      `rewindSmoke: FAIL — fix-summarize-from-here branches were NOT patched in ${binPath}`
    );
    process.exit(1);
  }
  if (branchPatched) {
    const verParts =
      typeof branchPatched.version === 'string'
        ? branchPatched.version.split('.').map(Number)
        : null;
    const expectsThree =
      verParts &&
      verParts.length === 3 &&
      verParts.every(Number.isFinite) &&
      (verParts[0] > 2 ||
        (verParts[0] === 2 &&
          (verParts[1] > 1 || (verParts[1] === 1 && verParts[2] >= 346))));
    const minBranches = expectsThree ? 3 : 2;
    if (branchPatched.branchOffsets.length < minBranches) {
      console.error(
        `rewindSmoke: FAIL — expected at least ${minBranches} summarize-from-here branches for CC ${branchPatched.version ?? 'unknown'}, got ${branchPatched.branchOffsets.length}`
      );
      process.exit(1);
    }
    console.log(
      `rewindSmoke: native branch patch verified (${branchPatched.architecture}, cc=${branchPatched.version ?? 'unknown'}, count=${branchPatched.branchOffsets.length}, offsets=${branchPatched.branchOffsets.join(',')})`
    );
  }

  const fromText =
    extractPromptBody(
      path.join(promptsDir, 'agent-prompt-recent-message-summarization.md')
    ) || 'Summarize the recent portion of the conversation from this point.';
  const upToText =
    extractPromptBody(
      path.join(promptsDir, 'system-prompt-partial-compaction-instructions.md')
    ) || 'Summarize the conversation up to this point.';
  const fullText =
    extractPromptBody(
      path.join(promptsDir, 'agent-prompt-conversation-summarization.md')
    ) ||
    'Your task is to create a detailed summary of the conversation so far.';

  const modeByReq = new Map();
  let reqSeq = 0;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const seq = ++reqSeq;
      const isStream = body.stream === true;
      modeByReq.set(seq, isStream ? 'sse' : 'json');
      if (!isStream) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: `msg_${seq}`,
            type: 'message',
            role: 'assistant',
            content: [
              {
                type: 'text',
                text: '<analysis>Notes about </summary></analysis>\n<summary>Core summary text.</summary>',
              },
            ],
          })
        );
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const events = [
        `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '<summary>Split start</sum' } })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'mary>' } })}\n\n`,
        `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
      ];
      for (const ev of events) res.write(ev);
      res.end();
    });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const tmpDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'tweakcc-rewind-smoke-')
  );
  try {
    const preloadPath = path.join(tmpDir, 'preload.js');
    fs.writeFileSync(preloadPath, preloadSource, 'utf8');
    const driverPath = path.join(tmpDir, 'driver.js');
    fs.writeFileSync(
      driverPath,
      `
      const fromText = ${JSON.stringify(fromText)};
      const upToText = ${JSON.stringify(upToText)};
      const fullText = ${JSON.stringify(fullText)};
      const proxyUrl = process.env.APIConnectionTimeoutError || process.env.APIConnectionError || process.env.ANTHROPIC_WEBHOOK_SIGNING_KEY;
      if (!proxyUrl) throw new Error('Preload proxy env var not set');

      const post = async (payload) => {
        const r = await fetch(proxyUrl + '/v1/messages', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
        return r.text();
      };

      const fromJson = await post({
        model: 'claude-opus-5-5',
        stream: false,
        system: [{ type: 'text', text: 'You are a helpful AI assistant tasked with summarizing conversations.' }],
        messages: [{ role: 'user', content: fromText }],
      });
      const fromSse = await post({
        model: 'claude-opus-5-5',
        stream: true,
        system: [{ type: 'text', text: 'You are a helpful AI assistant tasked with summarizing conversations.' }],
        messages: [{ role: 'user', content: fromText }],
      });
      const upToJson = await post({
        model: 'claude-opus-5-5',
        stream: false,
        system: [{ type: 'text', text: 'You are a helpful AI assistant tasked with summarizing conversations.' }],
        messages: [{ role: 'user', content: upToText }],
      });
      const fullWithQuoted = await post({
        model: 'claude-opus-5-5',
        stream: false,
        system: [{ type: 'text', text: 'You are a helpful AI assistant tasked with summarizing conversations.' }],
        messages: [
          { role: 'user', content: 'Earlier user quoted: ' + fromText },
          { role: 'assistant', content: 'Understood.' },
          { role: 'user', content: fullText },
        ],
      });
      console.log(JSON.stringify({ fromJson, fromSse, upToJson, fullWithQuoted }));
      process.exit(0);
      `,
      'utf8'
    );

    const bunCheck = spawnSync('bun', ['--version'], { encoding: 'utf8' });
    const runtime = bunCheck.status === 0 ? 'bun' : null;
    if (!runtime) {
      console.error('rewindSmoke: bun not found on PATH');
      process.exit(2);
    }

    const run = await new Promise(resolve => {
      const child = spawn(runtime, ['--preload', preloadPath, driverPath], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
        },
      });
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        child.kill('SIGTERM');
      }, 15000);
      child.stdout.on('data', d => {
        stdout += d.toString('utf8');
      });
      child.stderr.on('data', d => {
        stderr += d.toString('utf8');
      });
      child.on('error', err => {
        clearTimeout(timer);
        resolve({ status: 1, stdout, stderr: `${stderr}\n${err.message}` });
      });
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        resolve({ status: code ?? 1, signal, stdout, stderr });
      });
    });
    if (run.status !== 0) {
      console.error(
        'rewindSmoke: preload driver failed:',
        run.stderr || run.stdout || `exit=${run.status} signal=${run.signal}`
      );
      process.exit(1);
    }
    const out = JSON.parse(run.stdout.trim());

    const countNote = text =>
      (text.match(/This summary comes from a rewind/g) || []).length;

    const checks = [
      {
        name: 'from-json has exact single rewind note inside <summary>',
        ok:
          countNote(out.fromJson) === 1 &&
          out.fromJson.includes('messages above are intact') &&
          out.fromJson.includes('Core summary text.'),
      },
      {
        name: 'from-sse handles split </sum + mary> tag across block_start and delta',
        ok:
          countNote(out.fromSse) === 1 &&
          out.fromSse.includes('messages above are intact'),
      },
      {
        name: 'up_to-json has exact single up_to rewind note',
        ok:
          countNote(out.upToJson) === 1 &&
          out.upToJson.includes('recent messages are kept intact'),
      },
      {
        name: 'full /compact with quoted rewind prompt gets 0 rewind notes',
        ok: countNote(out.fullWithQuoted) === 0,
      },
    ];

    let failed = 0;
    for (const c of checks) {
      console.log(`rewindSmoke: ${c.ok ? 'PASS' : 'FAIL'} — ${c.name}`);
      if (!c.ok) failed++;
    }
    if (failed > 0) {
      console.error('rewindSmoke outputs:', out);
      process.exit(1);
    }
    console.log('rewindSmoke: ALL CHECKS PASSED');
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
};

runRewindSmoke().catch(err => {
  console.error('rewindSmoke:', err);
  process.exit(1);
});
