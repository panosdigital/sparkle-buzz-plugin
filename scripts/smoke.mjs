import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { lstat, mkdtemp, mkdir, open, readdir, readFile, readlink, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { gunzipSync } from 'node:zlib';
import { apply } from '../plugin.js';
import { readClaudeRequest, startVertexFixture, writeClaudeReply } from './fixtures/vertex-provider.mjs';

const root = await mkdtemp(join(tmpdir(), 'buzz-sparkle-smoke-'));
const geminiData = join(root, '.gemini');
const geminiConfig = join(geminiData, 'config');
const appData = join(geminiData, 'antigravity-cli');
const wholeUsageFiles = process.env.AGY_SMOKE_USAGE_WHOLE_FILE === '1';
const cwd = join(root, 'workspace');
const workspaceSample = join(cwd, 'permission.txt');
const siblingSample = join(root, 'sibling-permission.txt');
const skillRoot = join(root, '.agents', 'skills');
const globalSkill = join(skillRoot, 'fixture-global-read', 'SKILL.md');
const skillReference = join(dirname(globalSkill), 'references', 'note.md');
const attachment = join(root, 'desktop-tmp', 'buzz-agent-media', 'a'.repeat(64) + '.md');
const attachmentUrl = 'a'.repeat(64) + '.md';
const shellSampleName = 'shell-permission.txt';
const timerShellSampleName = 'timer-shell-permission.txt';
const shellMarker = 'fixture shell\n';
const permissionNotice = 'Antigravity ended the turn after a tool request was declined.';
const hookLog = join(root, 'global-hook.log');
const requests = [];
const published = [];
const logs = [];
const endpoints = new Map();
const permissions = [];
const inheritedTurns = new Map();
const builtinPermissions = [];
const readPermissions = [];
const starts = [];
const buzzBridges = new Map();
const catalogTurns = new Map();
const globalMcp = process.env.AGY_SMOKE_MCP_SCOPE === 'global';
const workspaceMcp = join(cwd, '.agents', 'mcp_config.json');
const providerPicks = new Map();
const providerInstructions = new Map();
let providerStarted;
const providerPending = new Promise((resolve) => { providerStarted = resolve; });
let spawnedUsageChild = false;
let testingUsage = false;
function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}
const usageChild = deferred(), usageParentHeld = deferred(), finishUsageParent = deferred();

const schema = (properties, required = Object.keys(properties)) =>
  ({ type: 'object', properties, required, additionalProperties: false });
const channelArgs = { name: 'fixture-channel', visibility: 'private' };
const watchArgs = { interest: 'fixture-interest', id: 'fixture-watch', type: 'event', expected_state: 'object-v1:absent', since: 'now' };
const buzzArgs = { channel_create: channelArgs, watch_add: watchArgs };
const fixtures = JSON.parse(await readFile(new URL('./fixtures/desktop-tool-schemas.json', import.meta.url)));
const catalogPath = process.env.AGY_SMOKE_BUZZ_CATALOG;
const buzzTools = catalogPath
  ? JSON.parse(await readFile(catalogPath, 'utf8'))
  : fixtures.map((tool) => ({ ...tool, description: `Fixture for ${tool.name}` }));
const buzzCatalog = new Map(buzzTools.map((tool) => [tool.name, tool]));

function sample(schema) {
  if (schema.const !== undefined) return schema.const;
  if (schema.enum) return schema.enum[0];
  if (schema.anyOf) return sample(schema.anyOf[0]);
  switch (schema.type) {
    case 'object': return Object.fromEntries((schema.required ?? []).map((name) => [name, sample(schema.properties[name])]));
    case 'array': return Array.from({ length: schema.minItems ?? 0 }, () => sample(schema.items));
    case 'integer':
    case 'number': return schema.minimum ?? 1;
    case 'boolean': return false;
    case 'string': return 'fixture';
    default: throw new Error('Unsupported required fixture field');
  }
}

function functionCall(name, args) {
  if (name.startsWith('mcp_')) args = { toolSummary: 'Run fixture tool', ...args };
  return { functionCall: { name, args } };
}

const editSample = (Path, Target, Replacement) => ({ Path, Target, Replacement });
const appendShellMarker = (file) => ({
  CommandLine: `printf '%s\\n' '${shellMarker.trim()}' >> ${file}`, toolSummary: 'Append fixture marker', WaitMsBeforeAsync: 5000,
});
const shellCommand = appendShellMarker(shellSampleName);
const timerShellCommand = appendShellMarker(timerShellSampleName);
const deniedBuiltins = new Map([
  ['workspace-default-denied-fixture-turn', functionCall('edit_file', editSample(workspaceSample, 'original', 'blocked default'))],
  ['outside-denied-fixture-turn', functionCall('edit_file', editSample(siblingSample, 'outside original', 'blocked outside'))],
  ['outside-write-denied-fixture-turn', functionCall('write_file', {
    Path: siblingSample, Content: 'blocked outside write', Overwrite: true,
  })],
  ['shell-denied-fixture-turn', functionCall('run_command', shellCommand)],
  ['shell-disabled-denied-fixture-turn', functionCall('run_command', shellCommand)],
  ['timer-shell-denied-fixture-turn', functionCall('run_command', timerShellCommand)],
  ['workspace-disabled-denied-fixture-turn', functionCall('write_file', {
    Path: workspaceSample, Content: 'blocked after disabling', Overwrite: true,
  })],
  ['expired-download-denied-fixture-turn', functionCall('read_file', { Path: attachment })],
  ['unrelated-read-denied-fixture-turn', functionCall('read_file', { Path: siblingSample })],
  ['explicit-ask-denied-fixture-turn', functionCall('read_file', { Path: globalSkill })],
]);

function mcpCall(names, server, tool, args) {
  const eager = `mcp_${server}_${tool}`;
  if (names.includes(eager)) return functionCall(eager, args);
  assert.ok(names.includes('call_mcp_tool'), `missing eager and lazy routes for ${eager}`);
  return functionCall('call_mcp_tool', { ServerName: server, ToolName: tool, Arguments: args });
}

async function withinDeadline(task) {
  let timer;
  try { return await Promise.race([task, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('smoke timed out')), 60_000); })]); }
  finally { clearTimeout(timer); }
}

const server = createServer(async (req, res) => {
  try {
    const path = new URL(req.url, 'http://127.0.0.1').pathname;
    if (path === '/token') {
      req.resume();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'fixture-token', token_type: 'Bearer', expires_in: 3600 }));
      return;
    }
    const encoding = req.headers['content-encoding']?.trim().toLowerCase() ?? 'identity';
    if (encoding !== 'identity' && encoding !== 'gzip') {
      req.resume();
      res.writeHead(415).end();
      return;
    }
    const data = [];
    for await (const part of req) data.push(part);
    let body = Buffer.concat(data);
    if (encoding === 'gzip') body = gunzipSync(body, { maxOutputLength: 16 * 1024 * 1024 });
    let message = JSON.parse(body.toString('utf8') || 'null');
    if (endpoints.has(path)) {
      if (req.method !== 'POST') { res.writeHead(405).end(); return; }
      const result = await endpoints.get(path)(message, req);
      if (message.id == null) { res.writeHead(202).end(); return; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
      return;
    }
    if (path.endsWith(':countTokens')) {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"totalTokens":42}');
      return;
    }
    if (path.endsWith(':generateContent')) {
      const routing = JSON.stringify(message.generationConfig ?? {}).includes('complexity_score');
      const text = routing
        ? JSON.stringify({ complexity_score: 1, complexity_reasoning: 'Small fixture turn' })
        : 'Fixture conversation';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }] }));
      return;
    }
    const model = path.split('/').at(-1).split(/[:@]/)[0];
    if (path.endsWith(':rawPredict')) {
      writeClaudeReply(res, model, { text: 'Fixture model is available.' }, false);
      return;
    }
    const claude = path.endsWith(':streamRawPredict');
    if (!claude && !path.endsWith(':streamGenerateContent')) { res.writeHead(404).end(); return; }
    const thinking = claude ? message.output_config?.effort : message.generationConfig?.thinkingConfig?.thinkingLevel;
    if (claude) message = readClaudeRequest(message);
    const declarations = message.tools?.flatMap(({ functionDeclarations }) => functionDeclarations ?? []) ?? [];
    const names = declarations.map(({ name }) => name);
    const contents = message.contents ?? [];
    const prompt = contents.filter(({ parts }) => parts?.some(({ text }) => text?.includes('fixture-turn'))).at(-1);
    const turn = prompt?.parts?.map(({ text }) => text?.match(/\b[\w-]+-fixture-turn\b/)?.[0]).find(Boolean);
    if (turn === 'stopped-fixture-turn') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.flushHeaders();
      providerStarted();
      return;
    }
    const system = JSON.stringify(message.systemInstruction ?? "");
    const alias = system.match(/mcp_(buzz_[0-9a-f]{16})_lookup/)?.[1];
    if (turn && names.length && !providerInstructions.has(turn)) providerInstructions.set(turn, system);
    const context = JSON.stringify(contents);
    // Check the configured choice when the turn starts. Later requests in a
    // long tool loop can use a model selected by Antigravity's own routing.
    if (turn && alias && (names.includes(`mcp_${alias}_dispatch`) || names.includes('call_mcp_tool')) && !providerPicks.has(turn)) {
      providerPicks.set(turn, { model, thinking });
    }
    const external = context.match(/external\/fixture_read: mcp_(buzz_mcp_[a-f0-9]{16})_fixture_read/)?.[1];
    const buzzCall = (tool, args) => mcpCall(names, alias, 'dispatch', { tool, arguments: args });
    const lastResponse = contents.at(-1)?.parts?.find(({ functionResponse }) => functionResponse)?.functionResponse;
    const workload = catalogTurns.get(turn);
    const isUsageChild = turn === 'usage-child-fixture-turn' ||
      (testingUsage && spawnedUsageChild && names.length > 0 && model.includes('flash-lite'));
    let part;
    if (names.length === 0) {
      part = { text: 'Fixture conversation' };
    } else if (inheritedTurns.has(turn)) {
      const call = inheritedTurns.get(turn);
      if (!call || lastResponse) part = { text: 'MCP fixture complete.' };
      else {
        assert.ok(names.includes(call.functionCall.name), 'expected inherited schema ' + call.functionCall.name);
        part = call;
      }
    } else if (isUsageChild) {
      part = { text: 'Subagent usage recorded.' };
    } else if (turn === 'usage-fixture-turn') {
      if (spawnedUsageChild) {
        usageParentHeld.resolve();
        await withinDeadline(finishUsageParent.promise);
        part = { text: 'Parent usage recorded.' };
      } else {
        spawnedUsageChild = true;
        assert.ok(names.includes('invoke_subagent'));
        part = functionCall('invoke_subagent', {
          TypeName: 'self', Role: 'Fixture Usage Checker', Prompt: 'usage-child-fixture-turn', Model: 'flash_lite', Workspace: 'inherit',
        });
      }
    } else if (turn === 'standalone-fixture-turn') {
      assert.ok(!JSON.stringify(contents).includes('first-fixture-turn'), 'the timer starts a fresh provider session');
      assert.match(system, /no default Buzz destination/);
      assert.ok(alias);
      part = lastResponse
        ? { text: 'Plain standalone text.' }
        : buzzCall('send', { channel: 'report-channel', text: 'One-off timer complete.', final: true, audience: 'everyone' });
    } else if (turn === 'third-fixture-turn') {
      part = { text: 'Used the saved defaults again.' };
    } else if (turn === 'refresh-fixture-turn') {
      assert.match(system, /Updated standing instructions/);
      assert.match(context, /third-fixture-turn/);
      part = { text: 'Refreshed standing instructions.' };
    } else if (turn === 'permission-followup-fixture-turn') {
      part = { text: 'Follow-up after the decline.' };
    } else if (turn?.endsWith('-denied-fixture-turn')) {
      assert.equal(lastResponse, undefined, 'a rejected tool must end without a tool result');
      if (deniedBuiltins.has(turn)) {
        part = deniedBuiltins.get(turn);
        assert.ok(names.includes(part.functionCall.name));
      } else if (turn === 'lazy-denied-fixture-turn') {
        assert.ok(names.includes('call_mcp_tool'));
        part = functionCall('call_mcp_tool', { ServerName: 'linear', ToolName: 'send', Arguments: {} });
      } else if (turn === 'endpoint-denied-fixture-turn') {
        assert.ok(alias);
        part = mcpCall(names, alias, 'send', {});
      } else {
        assert.ok(external, 'the exact-grant external server was offered');
        part = mcpCall(names, external, 'other_read', {});
      }
    } else {
      assert.ok(workload, `unexpected turn ${turn}`);
      assert.ok(alias);
      const eager = names.filter((name) => name.startsWith(`mcp_${alias}_`)).sort();
      if (eager.length) {
        assert.deepEqual(eager, [`mcp_${alias}_dispatch`, `mcp_${alias}_lookup`]);
      } else {
        assert.ok(names.includes('call_mcp_tool'));
        assert.ok(system.includes('call_mcp_tool'));
      }
      if (!lastResponse) {
        assert.match(JSON.stringify(message.systemInstruction), /fixture-skill-000/, 'the CLI discovered workspace skills');
        const index = system.match(/Buzz operations: ([a-z_, ]+)\./)[1].split(', ');
        assert.deepEqual(index, [...buzzCatalog.keys()].sort());
        assert.doesNotMatch(context, /You are a fixture agent\.|Buzz operations:/);
        if (workload.previous) {
          assert.ok(contents.some(({ parts }) => parts?.some(({ text }) => text?.includes(workload.previous))),
            `provider saw ${workload.previous} when resuming`);
        }
        if (workload.external) assert.ok(external, 'the exact-grant external tool was offered');
      }
      const output = JSON.stringify(lastResponse?.response ?? {});
      assert.match(output, workload.expected ?? /^\{\}$/);
      const next = workload.queue.shift();
      if (next) {
        const { endpoint, tool, args, expected } = next;
        workload.expected = expected;
        if (endpoint === 'external') part = mcpCall(names, external, 'fixture_read', {});
        else if (endpoint === 'dispatch') part = mcpCall(names, alias, endpoint, args);
        else if (endpoint === 'builtin') {
          assert.ok(names.includes(tool));
          part = functionCall(tool, args);
        } else if (endpoint === 'lookup') part = mcpCall(names, alias, 'lookup', { tool });
        else part = buzzCall(tool, args);
      } else part = { text: workload.reply };
    }
    if (claude) {
      writeClaudeReply(res, model, part, true);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const candidate = { content: { role: 'model', parts: [part] }, index: 0, finishReason: 'STOP' };
    const usageMetadata = isUsageChild
      ? { promptTokenCount: 44, candidatesTokenCount: 12, cachedContentTokenCount: 7, thoughtsTokenCount: 3, totalTokenCount: 59 }
      : { promptTokenCount: 24, candidatesTokenCount: 10, totalTokenCount: 34 };
    res.end(`data: ${JSON.stringify({ candidates: [candidate], usageMetadata })}\n\n`);
    if (isUsageChild) usageChild.resolve();
  } catch (err) {
    logs.push(err.message);
    res.writeHead(500).end();
  }
});

function mcp(message, name, tools, call) {
  switch (message.method) {
    case 'initialize': return { protocolVersion: message.params.protocolVersion, serverInfo: { name, version: '1.0.0' }, capabilities: { tools: {} } };
    case 'tools/list': return { tools };
    case 'tools/call': return call();
    default: return {};
  }
}

let cleanup, vertex;
try {
  assert.equal(buzzCatalog.size, 90);
  assert.deepEqual([...buzzCatalog.keys()].sort(), fixtures.map(({ name }) => name).sort());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  // Keep the workspace outside the child's temporary directory so file approvals are exercised.
  const cliTmp = join(root, 'runtime-tmp');
  await mkdir(cliTmp);
  await mkdir(appData, { recursive: true });
  await mkdir(geminiConfig, { recursive: true });
  await mkdir(cwd, { recursive: true });
  await writeFile(workspaceSample, 'original');
  await writeFile(siblingSample, 'outside original');
  await mkdir(dirname(skillReference), { recursive: true });
  await writeFile(globalSkill, '---\nname: fixture-global-read\ndescription: Exercise approved global skill reads\n---\nGlobal skill text.\n');
  await writeFile(skillReference, 'Contained reference text.\n');
  await mkdir(dirname(attachment), { recursive: true });
  await writeFile(join(cwd, shellSampleName), '');
  await writeFile(join(cwd, timerShellSampleName), '');
  await mkdir(dirname(workspaceMcp), { recursive: true });
  const settings = JSON.stringify({
    modelProvider: 'gemini',
    toolPermission: 'request-review',
    permissions: { allow: ['mcp(external/fixture_read)'], v2Migrated: true },
  });
  await writeFile(join(appData, 'settings.json'), settings);
  const hooks = JSON.stringify({
    fixture: { PreInvocation: [{ type: 'command', command: 'fixture-pre-invocation' }] },
  });
  const hookConfig = join(geminiConfig, 'hooks.json');
  await writeFile(hookConfig, hooks);
  await writeFile(hookLog, '');
  const external = { serverUrl: `${origin}/external`, tools: { fixture_read: { eager: true } } };
  // Keep the ungranted control visible to agy. With only a global definition,
  // 1.5.30 rejects linear/send before it asks Sparkle for permission.
  const linear = { serverUrl: `${origin}/linear` };
  const configs = new Map([[workspaceMcp, JSON.stringify({ mcpServers: globalMcp ? { linear } : { external, linear } })]]);
  if (globalMcp) configs.set(join(geminiConfig, 'mcp_config.json'), JSON.stringify({ mcpServers: { external } }));
  for (const [path, config] of configs) await writeFile(path, config);
  const externalTools = ['fixture_read', 'other_read'].map((name) => ({ name, inputSchema: schema({}) }));
  endpoints.set('/external', (message) => mcp(message, 'external', externalTools, () => {
    requests.push(message.params.name);
    return { content: [{ type: 'text', text: 'fixture fact' }] };
  }));
  endpoints.set('/linear', (message) => mcp(message, 'linear', [{ name: 'send', inputSchema: schema({}) }], () => {
    requests.push('linear/send');
    return { content: [{ type: 'text', text: 'unexpected call' }] };
  }));
  const manifest = JSON.parse(await readFile(new URL('../manifest.json', import.meta.url)));
  const state = new Map();
  const sessionStarts = new Map();
  let spec;
  let bridgeNumber = 0;
  const kitCalls = [];
  const active = new Set();
  const executable = process.env.AGY_SMOKE_BIN || 'agy';
  const version = execFileSync(executable, ['--version'], {
    cwd, env: { HOME: root, TMPDIR: cliTmp, PATH: process.env.PATH }, encoding: 'utf8',
  }).trim();
  console.log(`Antigravity CLI ${version} · ${process.env.AGY_SMOKE_MCP_SCOPE || 'workspace'} MCP fixture`);
  const bin = join(root, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'fixture-pre-invocation'), [
    '#!/bin/sh',
    'printf "%s\\n" invoked >> "$AGY_FIXTURE_HOOK_LOG"',
    'printf "%s\\n" "{}"',
    '',
  ].join('\n'), { mode: 0o700 });
  Object.defineProperty(globalThis, 'localStorage', { value: {
    get length() { return state.size; }, key: (index) => [...state.keys()][index],
    getItem: (key) => state.get(key), setItem: (key, value) => state.set(key, value), removeItem: (key) => state.delete(key),
  } });
  apply({
    react: {}, effect: (fn) => { cleanup = fn(); },
    agents: { register: (value) => { spec = value; },
      storage: {
        keys: () => [...sessionStarts.keys()], get: (key) => sessionStarts.get(key),
        set: async (key, value) => value === null ? sessionStarts.delete(key) : sessionStarts.set(key, value),
      },
      conversationReads: () => ({ ownerReadable: (channel) => channel === 'channel' }),
      harness: {
      conversation: async () => ({ channel: 'channel', key: 'channel', where: '#Usage fixture' }),
      systemPrompt: async (_delivery, { instructions }) => ['You are a fixture agent.', instructions].filter(Boolean).join(' '),
      turnPrompt: async ({ text, cursor }, _conversation, { cursor: saved }) => ({ text: `${text}\nStored Buzz cursor ${saved ?? 'none'}`, cursor, restore() {} }),
      standalonePrompt: (agent, text) => `Scope: standalone\nAgent: ${agent.key}\n\n${text}`,
      tools: (_agent, conversation) => async (message) => {
        if (message.method === 'tools/call') kitCalls.push(message.params.name);
        if (message.method === 'tools/call' && message.params.name === 'media_get' &&
            message.params.arguments.url === attachmentUrl) {
          const body = 'Text from an admitted Buzz download.\n';
          await writeFile(attachment, body);
          return { jsonrpc: '2.0', id: message.id, result: { content: [{
            type: 'text', text: `Saved ${attachment} (text/markdown, ${Buffer.byteLength(body)} bytes). Open it with your own tools.`,
          }] } };
        }
        return {
          result: mcp(message, 'buzz', buzzTools, () => {
            const { name, arguments: args } = message.params;
            if (['send', 'reply_in_subthread'].includes(name) && args.final) {
              if (!conversation) assert.equal(args.channel, 'report-channel');
              published.push({ via: 'mcp', name, ...args });
              return { content: [{ type: 'text', text: 'sent fixture-event' }] };
            }
            return { content: [{ type: 'text', text: `fixture ok ${name}` }] };
          }),
        };
      },
      reply: async (_agent, _conversation, text, options) => {
        published.push({ via: options?.notifyOwner ? 'error' : 'fallback', text });
        if (options?.notifyOwner) console.log('Buzz error:', text);
      },
    } },
    host: {
      resolveDirectory: async (path, { create = true } = {}) => {
        if (create || path === '~/.buzz') return cwd;
        const full = path === '~' ? root : path === '~/.agents/skills' ? skillRoot : path;
        const resolved = await realpath(full).catch(() => { throw new Error(`Could not find ${path}`); });
        if (!(await stat(resolved)).isDirectory()) throw new Error(`${path} is not a directory`);
        return resolved;
      },
      readFile: async (path, { cwd } = {}) => {
        try {
          return await readFile(path.startsWith('~/')
            ? join(root, path.slice(2))
            : isAbsolute(path) ? path : join(cwd, path));
        } catch (error) {
          // Buzz Desktop wraps the native missing-file message in an Error.
          if (error?.code === 'ENOENT') throw new Error(`${path}: No such file`);
          throw error;
        }
      },
      ...(!wholeUsageFiles && {
        readLink: async (path) => {
          const file = await lstat(path).catch((error) => { if (error.code !== 'ENOENT') throw error; });
          return file?.isSymbolicLink() ? readlink(path) : null;
        },
        listEntries: (path) => readdir(path),
        stat: async (path) => {
          const file = await stat(path);
          return { size: file.size, fileId: `${file.dev}:${file.ino}`, mtimeMs: file.mtimeMs, ctimeMs: file.ctimeMs };
        },
        readFilePage: async (path, start, end) => {
          const file = await open(path, 'r');
          try {
            const { buffer, bytesRead } = await file.read(Buffer.alloc(end - start), 0, end - start, start);
            return { bytes: buffer.subarray(0, bytesRead), size: (await file.stat()).size };
          } finally { await file.close(); }
        },
      }),
      async serveMcp(handler) {
        const id = ++bridgeNumber;
        const path = `/buzz-${id}`;
        const token = `fixture-${id}`;
        const bridge = { calls: [], lookups: [], errors: [], lists: 0 };
        buzzBridges.set(id, bridge);
        endpoints.set(path, async (message, req) => {
          assert.equal(req.headers.authorization, `Bearer ${token}`);
          const { result } = await handler(message);
          if (message.method === 'tools/list') bridge.lists++;
          if (message.method === 'tools/call') {
            const { name: endpoint, arguments: { tool, arguments: args } } = message.params;
            if (result.isError) bridge.errors.push(tool);
            else if (endpoint === 'lookup') {
              const { name, description, inputSchema } = buzzCatalog.get(tool);
              assert.deepEqual(JSON.parse(result.content[0].text), { name, description, inputSchema });
              bridge.lookups.push(tool);
            } else {
              assert.equal(endpoint, 'dispatch');
              bridge.calls.push({ name: tool, arguments: args });
            }
          }
          return result;
        });
        let stopped;
        const closed = new Promise((resolve) => { stopped = resolve; });
        return {
          url: origin + path,
          headers: [{ name: 'Authorization', value: `Bearer ${token}` }],
          closed,
          close: async () => { endpoints.delete(path); stopped(); },
        };
      },
      async spawn(id, { args, cwd, onStdout, secrets }) {
        assert.equal(id, 'agy');
        assert.equal(args, undefined);
        assert.deepEqual(secrets, ['agent-env']);
        const [processSpec] = manifest.host.processes;
        assert.deepEqual(manifest.host.processes, [{ id: 'agy', program: 'agy', args: ['acp', '--process-per-session'], agentEnv: true }]);
        const child = spawn(executable, [
          ...processSpec.args, '--gemini-dir', geminiData, '--log-file', join(root, 'acp.log'), '--disable-telemetry',
          ...(vertex ? ['--cloud_code_endpoint', origin] : []),
        ], { cwd, detached: true, env: {
          HOME: root, TMPDIR: cliTmp, PATH: `${bin}:${process.env.PATH}`, AGY_FIXTURE_HOOK_LOG: hookLog,
          XDG_CONFIG_HOME: join(root, '.config'), XDG_STATE_HOME: join(root, '.local/state'),
          XDG_DATA_HOME: join(root, '.local/share'), XDG_CACHE_HOME: join(root, '.cache'),
          ...(vertex ? vertex.env : {
            GEMINI_API_KEY: 'fixture-not-a-real-key', GOOGLE_GEMINI_BASE_URL: origin,
            HTTP_PROXY: origin, HTTPS_PROXY: origin, NO_PROXY: '127.0.0.1,localhost',
          }),
        } });
        const start = { pid: child.pid, prompts: 0 };
        starts.push(start);
        const pending = new Map();
        const promptReceipts = new Map();
        const write = (text) => new Promise((resolve, reject) => child.stdin.write(text, (error) => error ? reject(error) : resolve()));
        createInterface({ input: child.stdout }).on('line', (line) => {
          let endPrompt;
          try {
            const message = JSON.parse(line);
            if (message.error) logs.push(message.error.message);
            if (message.method === 'session/request_permission') {
              pending.set(message.id, message.params);
            }
            if (message.result?.sessionId) start.created = message.result.sessionId;
            endPrompt = promptReceipts.get(message.id);
            if (endPrompt) promptReceipts.delete(message.id);
          } catch { /* The plugin reports invalid ACP frames. */ }
          onStdout(line + '\n');
          endPrompt?.();
        });
        child.stderr.setEncoding('utf8').on('data', (text) => logs.push(text));
        child.stdin.on('error', () => {});
        child.on('error', (error) => logs.push(error.message));
        active.add(child);
        const exited = new Promise((resolve) => child.once('close', (code) => { active.delete(child); resolve(code); }));
        start.exited = exited;
        return {
          exited,
          write: async (text) => {
            const request = JSON.parse(text);
            if (request.method === 'session/load') start.loaded = request.params.sessionId;
            if (['session/new', 'session/load'].includes(request.method)) {
              const bridge = request.params.mcpServers.find(({ name }) => /^buzz_[a-f0-9]{16}$/.test(name));
              if (bridge) {
                start.bridge = Number(new URL(bridge.url).pathname.slice('/buzz-'.length));
                start.append = request.params._meta?.antigravity?.systemPrompt?.append;
              }
            }
            if (request.method === 'session/prompt') {
              start.prompts++;
              start.promptDone = new Promise((resolve) => promptReceipts.set(request.id, resolve));
            }
            if (request.method === 'session/set_config_option') {
              if (request.params.configId === 'mode') start.mode = request.params.value;
              if (request.params.configId === 'model') start.model = request.params.value;
            }
            if (!request.method && pending.has(request.id)) {
              const { toolCall, options } = pending.get(request.id);
              pending.delete(request.id);
              const name = toolCall.name;
              const kind = options.find(({ optionId }) => optionId === request.result.outcome.optionId)?.kind;
              if (name === 'read_file') {
                readPermissions.push({ path: toolCall.rawInput.Path, kind, locations: toolCall.locations?.map(({ path }) => path) });
              }
              if (['edit_file', 'write_file', 'run_command'].includes(name)) builtinPermissions.push({ name, kind });
              const external = /^mcp_(buzz_mcp_[a-f0-9]{16})_(.+)$/.exec(name);
              if (external) permissions.push({ name, server: external[1], tool: external[2], kind });
              const buzz = /^mcp_(buzz_[a-f0-9]{16})_(lookup|dispatch)$/.exec(name);
              if (buzz) permissions.push({ name, server: buzz[1], tool: toolCall.rawInput.tool, kind });
              if (name === 'call_mcp_tool') {
                const { ServerName: server, ToolName: endpoint, Arguments: input } = toolCall.rawInput;
                if (/^buzz_[a-f0-9]{16}$/.test(server)) permissions.push({ name, server, endpoint, tool: input.tool, kind });
                else permissions.push({ name, server, tool: endpoint, kind });
              }
            }
            return write(text);
          },
          kill: async () => {
            try { process.kill(-child.pid, 'SIGTERM'); }
            catch (error) { if (error.code !== 'ESRCH') throw error; }
            await exited;
          },
        };
      },
    },
  });
  const agent = { key: 'fixture-agent' };
  async function start(text, config, { turnAgent = agent, ...pick } = {}) {
    let done, stop;
    const steps = new Set();
    await spec.run({
      text, cursor: text, config, agent: turnAgent, ...pick, current: () => true, signal: AbortSignal.timeout(15_000),
      workingUntil: (value) => { done = value; void value.catch(() => {}); },
      interruptible: (handler) => { stop = handler; },
      step: (name) => steps.add(name),
    });
    assert.ok(done && stop, 'Buzz accepted the turn and offered Stop');
    return { done, stop, steps };
  }
  const catalog = await withinDeadline(spec.models({ ...agent, config: { workspace: cwd } }));
  const choices = catalog.models.filter(({ id, efforts }) => /^gemini-\d/.test(id) &&
    ['low', 'high'].every((level) => efforts.some(({ id }) => id === level)));
  const [savedModel, overrideModel] = choices;
  assert.ok(savedModel && overrideModel, 'Antigravity CLI exposes at least two Gemini models with low and high thinking');
  const saved = { model: savedModel.id, effort: 'high' };
  const override = { model: overrideModel.id, effort: 'low' };
  const catalogCalls = buzzTools.map(({ name, inputSchema }) => ({
    name, arguments: buzzArgs[name] ?? sample(inputSchema),
  }));
  const workloadRuns = [
    {
      count: 70, turnAgent: agent, first: 'first-fixture-turn', resumed: 'second-fixture-turn',
      final: { name: 'send', arguments: { text: 'Posted through Antigravity MCP.', final: true, audience: 'everyone' } },
      reply: 'Resumed with prior context.', external: true,
    },
    {
      count: 500, turnAgent: { key: 'heavy-fixture-agent' }, first: 'heavy-first-fixture-turn', resumed: 'heavy-resumed-fixture-turn',
      final: { name: 'reply_in_subthread', arguments: {
        parent: 'fixture-parent', text: 'Posted in a subthread through Antigravity MCP.', final: true, audience: 'everyone',
      } },
      reply: 'Resumed with 500 skills.',
    },
  ];
  let installedSkills = 0;
  for (const { count, turnAgent, first, resumed, final, reply, external } of workloadRuns) {
    await Promise.all(Array.from({ length: count - installedSkills }, async (_, index) => {
      const name = 'fixture-skill-' + String(index + installedSkills).padStart(3, '0');
      const folder = join(cwd, '.agents', 'skills', name);
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, 'SKILL.md'),
        `---\nname: ${name}\ndescription: ${'Fixture information. '.repeat(16)}${name}\n---\n\n# ${name}\n`);
    }));
    installedSkills = count;
    let firstWorker;
    for (const turn of [first, resumed]) {
      const isResumed = turn === resumed;
      const existing = firstWorker && buzzBridges.get(firstWorker.bridge);
      const kitStart = kitCalls.length;
      const counts = { lookups: existing?.lookups.length ?? 0, calls: existing?.calls.length ?? 0, errors: existing?.errors.length ?? 0 };
      const queue = [
        ...(external ? [{ endpoint: 'external', expected: /fixture fact/ }] : []),
        { endpoint: 'dispatch', args: { name: 'send', arguments: { text: 'Invalid call' } }, expected: /Buzz tool validation failed/ },
        { tool: 'not_in_buzz_catalog', args: {}, expected: /Buzz tool validation failed: tool was not advertised/ },
        { tool: 'channel_create', args: {}, expected: /Buzz tool validation failed: arguments.name is required/ },
        ...catalogCalls.flatMap(({ name, arguments: args }) => [
          { endpoint: 'lookup', tool: name, expected: /inputSchema/ },
          { tool: name, args, expected: new RegExp(`fixture ok ${name}\\b`) },
        ]),
        ...(!isResumed ? [{ tool: final.name, args: final.arguments, expected: /sent fixture-event/ }] : []),
      ];
      catalogTurns.set(turn, {
        queue, previous: isResumed ? first : undefined, external,
        reply: isResumed ? reply : 'Do not repost this terminal reply.',
      });
      const before = await readFile(hookLog, 'utf8');
      const run = await start(turn, saved, { turnAgent, ...(turn === 'second-fixture-turn' && override) });
      await withinDeadline(run.done);
      const after = await readFile(hookLog, 'utf8');
      assert.match(after.slice(before.length), /^invoked$/m, `global PreInvocation hook ran for ${turn}`);
      const worker = starts.at(-1);
      await withinDeadline(worker.promptDone);
      if (isResumed) assert.equal(worker, firstWorker);
      else {
        assert.ok(worker.created);
        firstWorker = worker;
      }
      assert.match(worker.append ?? '', /You are a fixture agent\./);
      const bridge = buzzBridges.get(worker.bridge);
      assert.equal(bridge.lists, 1);
      assert.deepEqual(bridge.lookups.slice(counts.lookups), catalogCalls.map(({ name }) => name));
      assert.deepEqual(bridge.errors.slice(counts.errors), [undefined, 'not_in_buzz_catalog', 'channel_create']);
      const expectedCalls = isResumed ? catalogCalls : [...catalogCalls, final];
      assert.deepEqual(bridge.calls.slice(counts.calls), expectedCalls);
      assert.deepEqual(kitCalls.slice(kitStart), expectedCalls.map(({ name }) => name));
      assert.ok(run.steps.has('channel_create') && run.steps.has('watch_add'), 'Buzz steps use the dispatched tool names');
      assert.equal(queue.length, 0);
      console.log(`${count} skills · ${isResumed ? 'resumed' : 'first'} turn · ${bridge.lookups.length - counts.lookups} schema lookups and ${catalogCalls.length} validated calls · malformed channel rejected · global hook ran`);
    }
    if (count === 70) {
      await withinDeadline((await start('third-fixture-turn', saved)).done);
      assert.equal(starts.at(-1), firstWorker);
      assert.equal(firstWorker.prompts, 3);
      const appended = JSON.stringify(firstWorker.append).slice(1, -1);
      for (const turn of [first, resumed, 'third-fixture-turn']) {
        assert.ok(providerInstructions.get(turn)?.includes(appended), `stable appended instructions on ${turn}`);
      }

      const changed = { ...saved, instructions: 'Updated standing instructions.' };
      await withinDeadline((await start('refresh-fixture-turn', changed)).done);
      const refreshed = starts.at(-1);
      assert.notEqual(refreshed, firstWorker);
      assert.equal(refreshed.loaded, firstWorker.created);
      assert.match(refreshed.append, /Updated standing instructions/);
      assert.notEqual(refreshed.bridge, firstWorker.bridge);
      await withinDeadline(firstWorker.exited);
    }
  }
  const blockedAgent = { key: 'blocked-fixture-agent' };
  let deniedWorker;
  for (const target of ['first', 'second', 'endpoint', 'lazy']) {
    const run = await start(`${target}-denied-fixture-turn`, {}, { turnAgent: blockedAgent });
    await assert.rejects(withinDeadline(run.done), { message: permissionNotice });
    assert.deepEqual(published.pop(), { via: 'error', text: permissionNotice });
    const worker = starts.at(-1);
    deniedWorker ??= worker;
    assert.equal(worker, deniedWorker);
    const { calls, lookups, errors } = buzzBridges.get(worker.bridge);
    assert.deepEqual({ calls, lookups, errors }, { calls: [], lookups: [], errors: [] });
  }
  const permissionAgent = { key: 'permission-fixture-agent' };
  const enabledTurn = 'workspace-enabled-fixture-turn';
  const finalArgs = { text: 'Workspace edit, shell command, and external MCP call completed.', final: true, audience: 'everyone' };
  const enabledWorkload = {
    external: true, reply: 'Do not repost this terminal reply.',
    queue: [
      { endpoint: 'builtin', tool: 'edit_file', args: editSample(workspaceSample, 'original', 'approved edit'), expected: /Made 1 replacement/ },
      { endpoint: 'builtin', tool: 'run_command', args: shellCommand, expected: /Command exited with code 0/ },
      { endpoint: 'external', expected: /fixture fact/ },
      { tool: 'send', args: finalArgs, expected: /sent fixture-event/ },
    ],
  };
  catalogTurns.set(enabledTurn, enabledWorkload);
  const denied = { via: 'error', text: permissionNotice };
  let permissionWorker;
  let expectedWorkspace = 'original';
  let expectedShell = '';
  for (const { turn, edits = false, shell = false, expected = denied } of [
    { turn: 'workspace-default-denied-fixture-turn' },
    { turn: 'shell-denied-fixture-turn', edits: true },
    { turn: enabledTurn, edits: true, shell: true, expected: { via: 'mcp', name: 'send', ...finalArgs } },
    { turn: 'outside-denied-fixture-turn', edits: true, shell: true },
    { turn: 'outside-write-denied-fixture-turn', edits: true, shell: true },
    { turn: 'ungranted-denied-fixture-turn', edits: true, shell: true },
    { turn: 'shell-disabled-denied-fixture-turn', edits: true },
    { turn: 'workspace-disabled-denied-fixture-turn' },
    { turn: 'permission-followup-fixture-turn', expected: { via: 'fallback', text: 'Follow-up after the decline.' } },
  ]) {
    const run = await start(turn, { ...saved, acceptWorkspaceEdits: edits, allowShellCommands: shell }, { turnAgent: permissionAgent });
    const before = published.length;
    if (expected === denied) await assert.rejects(withinDeadline(run.done), { message: permissionNotice });
    else await withinDeadline(run.done);
    assert.deepEqual(published.splice(before), [expected]);
    const worker = starts.at(-1);
    assert.equal(worker.mode, edits ? 'accept-edits' : 'default');
    permissionWorker ??= worker;
    assert.equal(worker, permissionWorker);
    assert.ok(worker.created);
    if (turn === enabledTurn) {
      expectedWorkspace = 'approved edit';
      expectedShell = shellMarker;
    }
    assert.equal(await readFile(workspaceSample, 'utf8'), expectedWorkspace);
    assert.equal(await readFile(siblingSample, 'utf8'), 'outside original');
    assert.equal(await readFile(join(cwd, shellSampleName), 'utf8'), expectedShell);
  }
  assert.equal(enabledWorkload.queue.length, 0);
  console.log('Resumed session: shell was declined with owner notice, ran once when enabled, and was declined with owner notice after disabling. When enabled, the exact external MCP call worked and outside edits, outside writes, and ungranted MCP were declined.');
  const stopped = await start('stopped-fixture-turn', { ...saved, instructions: 'Updated standing instructions.' });
  await withinDeadline(providerPending);
  await withinDeadline(stopped.stop());
  assert.deepEqual(await stopped.done, { ok: true, stopped: true });
  const chatBindings = [...state];
  const timer = await withinDeadline(spec.runOnce({
    delivery: { trigger: { type: 'timer' }, config: {}, agent, current: () => true,
      signal: AbortSignal.abort(new Error('Conversation delivery expired')) },
    key: 'timer/once', signal: AbortSignal.timeout(15_000),
    prompt: async () => 'standalone-fixture-turn',
  }));
  assert.deepEqual(timer, { ok: true });
  const timerShellTurn = 'timer-shell-enabled-fixture-turn';
  const timerShellWorkload = {
    queue: [{ endpoint: 'builtin', tool: 'run_command', args: timerShellCommand, expected: /Command exited with code 0/ }],
    reply: 'Standalone command completed.',
  };
  catalogTurns.set(timerShellTurn, timerShellWorkload);
  for (const enabled of [false, true]) {
    const result = await withinDeadline(spec.runOnce({
      delivery: { trigger: { type: 'timer' }, config: { allowShellCommands: enabled }, agent, current: () => true },
      key: 'timer/shell', signal: AbortSignal.timeout(15_000),
      prompt: async () => enabled ? timerShellTurn : 'timer-shell-denied-fixture-turn',
    }));
    assert.deepEqual(result, enabled ? { ok: true } : { ok: false, error: permissionNotice });
    assert.equal(await readFile(join(cwd, timerShellSampleName), 'utf8'), enabled ? shellMarker : '');
    assert.equal(starts.at(-1).loaded, undefined);
  }
  assert.equal(timerShellWorkload.queue.length, 0);
  assert.deepEqual(builtinPermissions, [
    { name: 'edit_file', kind: 'reject_once' },
    { name: 'run_command', kind: 'reject_once' },
    { name: 'run_command', kind: 'allow_once' },
    { name: 'edit_file', kind: 'reject_once' },
    { name: 'write_file', kind: 'reject_once' },
    { name: 'run_command', kind: 'reject_once' },
    { name: 'write_file', kind: 'reject_once' },
    { name: 'run_command', kind: 'reject_once' },
    { name: 'run_command', kind: 'allow_once' },
  ]);
  assert.deepEqual([...state], chatBindings, 'the timer leaves chat bindings untouched');
  console.log('Standalone Attention: disabled shell returned a sanitized failure. Enabled shell ran once in a fresh session.');
  assert.deepEqual(requests, ['fixture_read', 'fixture_read', 'fixture_read']);
  const externalPermissions = permissions.filter(({ server }) => /^buzz_mcp_[a-f0-9]{16}$/.test(server));
  assert.deepEqual(externalPermissions.map(({ tool, kind }) => [tool, kind]), [
    ['fixture_read', 'allow_once'], ['fixture_read', 'allow_once'], ['other_read', 'reject_once'],
    ['other_read', 'reject_once'], ['fixture_read', 'allow_once'], ['other_read', 'reject_once'],
  ]);
  assert.deepEqual(permissions.filter(({ server }) => server === 'linear'), [
    { name: 'call_mcp_tool', server: 'linear', tool: 'send', kind: 'reject_once' },
  ]);
  const buzzPermissions = permissions.filter(({ server }) => /^buzz_[a-f0-9]{16}$/.test(server));
  const deniedBuzz = buzzPermissions.filter(({ kind }) => kind === 'reject_once');
  assert.deepEqual(deniedBuzz.map(({ endpoint }) => endpoint), ['send']);
  const approved = buzzPermissions.filter(({ kind }) => kind !== 'reject_once');
  assert.equal(approved.length, 4 * (buzzTools.length * 2 + 3) + 4);
  assert.ok(approved.every(({ kind }) => kind === 'allow_once'));
  assert.equal(new Set(approved.map(({ server }) => server)).size, 4);
  console.log(`Approved via call_mcp_tool · ${approved.filter(({ name }) => name === 'call_mcp_tool').length} Buzz calls · ${externalPermissions.filter(({ name, kind }) => name === 'call_mcp_tool' && kind === 'allow_once').length} external calls`);
  assert.equal(starts.reduce((total, { prompts }) => total + prompts, 0), 23);
  assert.deepEqual(published, [
    { via: 'mcp', name: 'send', text: 'Posted through Antigravity MCP.', final: true, audience: 'everyone' },
    { via: 'fallback', text: 'Resumed with prior context.' },
    { via: 'fallback', text: 'Used the saved defaults again.' },
    { via: 'fallback', text: 'Refreshed standing instructions.' },
    { via: 'mcp', name: 'reply_in_subthread', parent: 'fixture-parent', text: 'Posted in a subthread through Antigravity MCP.', final: true, audience: 'everyone' },
    { via: 'fallback', text: 'Resumed with 500 skills.' },
    { via: 'mcp', name: 'send', channel: 'report-channel', text: 'One-off timer complete.', final: true, audience: 'everyone' },
  ]);
  for (const [turn, pick] of [['first', saved], ['second', override], ['third', saved]]) {
    const generation = providerPicks.get(`${turn}-fixture-turn`);
    assert.equal(generation?.model, pick.model.replace(/-customtools$/, ''), `${turn} provider model`);
    assert.equal(generation?.thinking?.toLowerCase(), pick.effort, `${turn} provider thinking`);
  }
  const completedReads = 'Scoped skill and attachment reads completed.';
  const workersBeforeReads = starts.length;
  let readPromptCount = permissionWorker.prompts;
  for (const acceptWorkspaceEdits of [false, true]) {
    const turn = `scoped-read-${acceptWorkspaceEdits}-fixture-turn`;
    const queue = [
      { endpoint: 'builtin', tool: 'read_file', args: { Path: globalSkill, StartLine: 5, EndLine: 5 }, expected: /Global skill text/ },
      { endpoint: 'builtin', tool: 'read_file', args: { Path: skillReference }, expected: /Contained reference text/ },
      { tool: 'media_get', args: { url: attachmentUrl }, expected: /Saved .*buzz-agent-media/ },
      { endpoint: 'builtin', tool: 'read_file', args: { Path: attachment }, expected: /Text from an admitted Buzz download/ },
    ];
    catalogTurns.set(turn, { queue, reply: completedReads });
    const run = await start(turn, { ...saved, acceptWorkspaceEdits }, { turnAgent: permissionAgent });
    await withinDeadline(run.done);
    assert.equal(queue.length, 0);
    assert.deepEqual(published.pop(), { via: 'fallback', text: completedReads });
    assert.equal(starts.length, workersBeforeReads);
    assert.equal(permissionWorker.prompts, ++readPromptCount);
  }
  const settingsPath = join(appData, 'settings.json');
  for (const turn of ['expired-download', 'unrelated-read', 'explicit-ask']) {
    if (turn === 'explicit-ask') {
      const restricted = JSON.parse(settings);
      restricted.permissions.ask = ['read_file(*)'];
      await writeFile(settingsPath, JSON.stringify(restricted));
    }
    const run = await start(`${turn}-denied-fixture-turn`, saved, { turnAgent: permissionAgent });
    await assert.rejects(withinDeadline(run.done), { message: permissionNotice });
    assert.deepEqual(published.pop(), { via: 'error', text: permissionNotice });
    if (turn !== 'explicit-ask') {
      assert.equal(starts.length, workersBeforeReads);
      assert.equal(permissionWorker.prompts, ++readPromptCount);
    }
  }
  await writeFile(settingsPath, settings);
  const expectedReads = [
    ...[globalSkill, skillReference, attachment, globalSkill, skillReference, attachment].map((path) => ({ path, kind: 'allow_once' })),
    ...[attachment, siblingSample, globalSkill].map((path) => ({ path, kind: 'reject_once' })),
  ];
  assert.deepEqual(readPermissions, await Promise.all(expectedReads.map(async (read) =>
    ({ ...read, locations: [await realpath(read.path)] }))));
  console.log('Scoped ACP reads: each native read_file request reported one canonical location. Global skills, references and a current-turn Buzz download read in both modes. The next turn declined the previous download. An unrelated read and an explicit review rule were declined.');
  for (const { key } of [agent, workloadRuns[1].turnAgent, blockedAgent, permissionAgent]) {
    await withinDeadline(spec.retire(key));
  }
  assert.equal(active.size, 0);
  for (const [path, config] of configs) assert.equal(await readFile(path, 'utf8'), config);
  assert.equal(await readFile(join(appData, 'settings.json'), 'utf8'), settings);
  assert.equal(await readFile(hookConfig, 'utf8'), hooks);
  console.log(`Antigravity CLI started turns with ${saved.model}/${saved.effort}, then ${override.model}/${override.effort} for the override, then ${saved.model}/${saved.effort} again. Buzz and external MCP calls, resumption, Stop, and explicit standalone reporting passed.`);
  console.log('Invalid Buzz calls recovered before valid calls. ACP denied direct send, ungranted external read, and linear/send.');

  const usageAgent = { key: 'a'.repeat(64), pubkey: 'a'.repeat(64) };
  const usageModel = catalog.models.find(({ id }) => id === 'gemini-3.1-pro') ?? savedModel;
  const readUsage = () => spec.usage(usageAgent, { since: 0, signal: AbortSignal.timeout(10_000) });
  testingUsage = true;
  const usageTurn = await start('usage-fixture-turn', { model: usageModel.id }, { turnAgent: usageAgent });
  try {
    await withinDeadline(Promise.all([usageParentHeld.promise, usageChild.promise]));
    const recordedStarts = [...sessionStarts], chatBefore = [...state], workersBefore = starts.length;
    const childTokens = { input: 37, output: 15, cacheRead: 7 };
    const deadline = AbortSignal.timeout(10_000);
    for (;;) {
      deadline.throwIfAborted();
      const [activeUsage] = await readUsage();
      if (activeUsage?.observations.some(({ tokens }) => tokens.cacheRead === 7)) {
        assert.ok(activeUsage.observations.some(({ tokens }) => tokens.input === 24 && tokens.output === 10));
        const [child] = activeUsage.observations.filter(({ tokens }) => tokens.cacheRead === 7);
        assert.deepEqual(child.tokens, childTokens);
        assert.match(child.model, /flash-lite/);
        assert.equal(activeUsage.title, '#Usage fixture');
        assert.deepEqual(activeUsage.gaps, []);
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.deepEqual([...sessionStarts], recordedStarts);
    assert.deepEqual([...state], chatBefore);
    assert.equal(starts.length, workersBefore);
  } finally {
    finishUsageParent.resolve();
  }
  await withinDeadline(usageTurn.done);
  const [endedUsage] = await readUsage();
  assert.equal(endedUsage.observations.filter(({ tokens }) => tokens.cacheRead === 7).length, 1);
  assert.ok(endedUsage.observations.length >= 3);
  await spec.sessionControls.run(usageAgent, { channelId: 'channel' }, 'new');
  assert.deepEqual(await readUsage(), [endedUsage]);
  testingUsage = false;
  console.log(`Usage: read live JSONL with ${wholeUsageFiles ? 'whole-file reads' : 'paged reads'}, attributed one Flash Lite descendant to its parent, and recovered the snapshot after New session. Usage reads left sessions and storage untouched.`);

  const reviewAgent = { key: 'inherited-fixture-agent' };
  const received = [];
  const reviewServers = {};
  for (const name of ['records', 'my_docs']) {
    reviewServers[name] = { serverUrl: `${origin}/${name}`, tools: { read: { eager: true } } };
    const tools = ['read', 'search'].map((name) => ({ name, inputSchema: schema({}) }));
    endpoints.set('/' + name, (message) => mcp(message, name, tools, () => {
      received.push(name + '/' + message.params.name);
      return { content: [{ type: 'text', text: 'reviewed' }] };
    }));
  }
  await writeFile(workspaceMcp, JSON.stringify({ mcpServers: reviewServers }));
  await writeFile(settingsPath, JSON.stringify({ modelProvider: 'gemini', toolPermission: 'request-review' }));
  const beforeReview = starts.length;
  for (const [step, name, selected, tool] of [
    ['prime'], // Let agy finish discovering the workspace schemas.
    ['off', 'records', false, 'read'],
    ['eager', 'records', true, 'read'],
    ['lazy', 'records', true, 'search'],
    ['disabled', 'records', false, 'search'],
    ['underscore-eager', 'my_docs', true, 'read'],
    ['underscore-lazy', 'my_docs', true, 'search'],
  ]) {
    const turn = 'inherited-' + step + '-fixture-turn';
    inheritedTurns.set(turn, name && (tool === 'read' ? functionCall('mcp_' + name + '_read', {})
      : functionCall('call_mcp_tool', { ServerName: name, ToolName: tool, Arguments: {} })));
    const run = await start(turn, { ...saved, approvedMcpServers: selected ? [name] : [] }, { turnAgent: reviewAgent });
    if (name) {
      await assert.rejects(withinDeadline(run.done), { message: permissionNotice });
      assert.deepEqual(published.pop(), { via: 'error', text: permissionNotice });
    } else {
      await withinDeadline(run.done);
      assert.deepEqual(published.pop(), { via: 'fallback', text: 'MCP fixture complete.' });
    }
    assert.deepEqual(received.splice(0), [], step);
    assert.equal(starts.length, beforeReview + 1);
  }
  await spec.retire(reviewAgent.key);
  await writeFile(workspaceMcp, configs.get(workspaceMcp));
  await writeFile(settingsPath, settings);
  console.log('Inherited MCP on one worker declined eager and lazy calls even for saved selections, including underscore names.');

  vertex = await startVertexFixture(root, server, origin);
  const vertexSettings = JSON.parse(settings);
  delete vertexSettings.modelProvider;
  await writeFile(join(appData, 'settings.json'), JSON.stringify(vertexSettings));
  const vertexAgent = { key: 'vertex-fixture-agent' };
  // The API-key catalog used the absolute path. The default workspace resolves
  // to the same fixture directory but discovers the new provider independently.
  const catalogStarted = performance.now();
  const mixed = await withinDeadline(spec.models(vertexAgent));
  const discoveryMs = Math.round(performance.now() - catalogStarted);
  const gemini = mixed.models.find(({ id }) => /^gemini-/.test(id) && id !== mixed.current);
  const claude = mixed.models.find(({ id }) => /^claude-/.test(id));
  assert.ok(gemini && claude, 'Vertex ACP offers both Gemini and Claude');
  assert.ok(mixed.models.some(({ efforts }) => !efforts.length), 'Vertex ACP offers a model without thinking levels');
  const withThinking = mixed.models.filter(({ efforts }) => efforts.length).length;
  console.log(`Mixed ACP catalog · ${mixed.models.length} models · ${withThinking} with thinking · ${mixed.models.length - withThinking} without · ${discoveryMs} ms`);
  console.log(`Mixed ACP model IDs · ${mixed.models.map(({ id }) => id).join(', ')}`);

  const mixedTurns = ['vertex-first-fixture-turn', 'vertex-override-fixture-turn', 'vertex-resumed-fixture-turn'];
  let mixedWorker;
  for (const [index, turn] of mixedTurns.entries()) {
    const model = index === 1 ? claude.id : gemini.id;
    const finalArgs = { text: `Final reply from ${model}`, final: true, audience: 'everyone' };
    const lookup = { endpoint: 'lookup', tool: 'send', expected: /inputSchema/ };
    const queue = [lookup, { tool: 'send', args: finalArgs, expected: /sent fixture-event/ }];
    catalogTurns.set(turn, { queue, previous: mixedTurns[index - 1], reply: 'Do not repost this terminal reply.' });
    const before = published.length;
    const run = await start(turn, { model: gemini.id }, { turnAgent: vertexAgent, ...(index === 1 && { model }) });
    await withinDeadline(run.done);
    const worker = starts.at(-1);
    // The final Buzz send can publish before ACP returns its tool result and ends the prompt.
    await withinDeadline(worker.promptDone);
    mixedWorker ??= worker;
    assert.equal(worker, mixedWorker);
    assert.ok(worker.created);
    assert.equal(worker.prompts, index + 1);
    assert.equal(worker.model, model);
    assert.equal(providerPicks.get(turn)?.model, model);
    const bridge = buzzBridges.get(worker.bridge);
    assert.equal(bridge.lookups.length, index + 1);
    assert.equal(bridge.lookups.at(-1), 'send');
    assert.equal(bridge.calls.length, index + 1);
    assert.deepEqual(bridge.calls.at(-1), { name: 'send', arguments: finalArgs });
    assert.deepEqual(published.slice(before), [{ via: 'mcp', name: 'send', ...finalArgs }]);
    assert.equal(queue.length, 0);
    console.log(`Vertex ${index ? 'resumed' : 'first'} turn · ${model} · lookup, dispatch and one final reply`);
  }
  await withinDeadline(spec.retire(vertexAgent.key));
  assert.equal(active.size, 0);
} catch (err) {
  console.error(err.stack, logs.slice(-8));
  const worker = starts.at(-1);
  const bridge = buzzBridges.get(worker?.bridge);
  if (bridge) {
    console.error(`Last worker sent ${worker.prompts} prompts, listed tools ${bridge.lists} times, and reached ${bridge.lookups.length} lookups and ${bridge.calls.length} dispatches.`);
  }
  process.exitCode = 1;
} finally {
  await cleanup?.();
  await vertex?.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rm(root, { recursive: true, force: true });
}
