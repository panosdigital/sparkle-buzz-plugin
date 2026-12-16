import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { join } from 'node:path';

const vertexHost = 'aiplatform.googleapis.com';
const configHost = 'businessaicode.googleapis.com';
const hosts = [vertexHost, configHost];
const project = 'sparkle-fixture';
const location = `projects/${project}/locations/global`;
const configPath = `/v1beta:fetchDefaultConfig?vertexLocation=${encodeURIComponent(location)}`;
const publishers = `/v1/${location}/publishers/`;

function isPrediction(url) {
  if (!url.startsWith(publishers)) return false;
  const model = url.slice(publishers.length);
  return /^google\/models\/gemini-[\w.-]+:streamGenerateContent\?alt=sse$/.test(model) ||
    /^anthropic\/models\/claude-[\w.-]+@default:(rawPredict|streamRawPredict\?alt=sse)$/.test(model);
}

// Keep ADC, Vertex requests and certificate trust local to the smoke process.
export async function startVertexFixture(root, server, origin) {
  const cert = join(root, 'vertex-cert.pem');
  const key = join(root, 'vertex-key.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', `/CN=${vertexHost}`, '-addext', `subjectAltName=${hosts.map((host) => 'DNS:' + host).join(',')}`,
    '-keyout', key, '-out', cert], { stdio: 'ignore' });
  const credentials = join(root, 'vertex-adc.json');
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  await writeFile(credentials, JSON.stringify({
    type: 'service_account', project_id: project, client_email: `fixture@${project}.iam.gserviceaccount.com`,
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }), token_uri: origin + '/token',
  }));
  function handleRequest(host, req, res) {
    const matches = req.headers.host === host && req.socket.servername === host;
    if (matches && host === vertexHost && req.method === 'POST' && isPrediction(req.url)) {
      server.emit('request', req, res);
      return;
    }
    req.resume();
    if (matches && host === configHost && req.method === 'GET' && req.url === configPath) {
      // With Business AI Code disabled, agy 1.5.30 uses its bundled Vertex models and tool settings.
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: {
        code: 403, status: 'PERMISSION_DENIED', message: 'Business AI Code API is disabled.',
        details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'SERVICE_DISABLED', domain: 'googleapis.com' }],
      } }));
      return;
    }
    res.writeHead(404).end();
  }

  // Select the TLS handler once per CONNECT and check Host and SNI on every request.
  const tls = { key: await readFile(key), cert: await readFile(cert) };
  const endpoints = new Map(hosts.map((host) => [
    `${host}:443`, createServer(tls, (req, res) => handleRequest(host, req, res)),
  ]));
  const tunnels = new Set();
  function onConnect(req, socket, head) {
    tunnels.add(socket);
    socket.once('close', () => tunnels.delete(socket));
    socket.on('error', () => socket.destroy());
    const endpoint = endpoints.get(req.url);
    if (!endpoint) {
      socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      return;
    }
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) socket.unshift(head);
    endpoint.emit('connection', socket);
  }
  server.on('connect', onConnect);
  return {
    env: {
      AGY_ADC_AUTH: 'true', GOOGLE_APPLICATION_CREDENTIALS: credentials,
      GOOGLE_CLOUD_QUOTA_PROJECT: project, GOOGLE_CLOUD_LOCATION: 'global',
      HTTPS_PROXY: origin, HTTP_PROXY: origin, AGY_LLM_GATEWAY_PROXY_URL: origin,
      SSL_CERT_FILE: cert, GODEBUG: 'x509usefallbackroots=1',
    },
    close() {
      server.off('connect', onConnect);
      return Promise.all([...tunnels].map((socket) => new Promise((resolve) => {
        socket.once('close', resolve);
        socket.destroy();
      })));
    },
  };
}

let nextMessage = 0;

export function readClaudeRequest(message) {
  return {
    systemInstruction: message.system,
    tools: [{ functionDeclarations: message.tools ?? [] }],
    contents: (message.messages ?? []).map(({ content }) => ({
      parts: content.flatMap((part) => {
        if (part.type === 'text') return { text: part.text };
        if (part.type === 'tool_result') return { functionResponse: { response: part.content } };
        return [];
      }),
    })),
  };
}

export function writeClaudeReply(res, model, part, stream) {
  const id = `msg_fixture_${++nextMessage}`;
  const message = { id, type: 'message', role: 'assistant', model,
    content: [], usage: { input_tokens: 24, output_tokens: 0 } };
  if (!stream) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ...message, content: [{ type: 'text', text: part.text }], stop_reason: 'end_turn' }));
    return;
  }
  const call = part.functionCall;
  const content_block = call ? { type: 'tool_use', id: `toolu_fixture_${nextMessage}`, name: call.name, input: {} }
    : { type: 'text', text: '' };
  const delta = call ? { type: 'input_json_delta', partial_json: JSON.stringify(call.args) }
    : { type: 'text_delta', text: part.text };
  const stop_reason = call ? 'tool_use' : 'end_turn';
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const event of [
    { type: 'message_start', message },
    { type: 'content_block_start', index: 0, content_block },
    { type: 'content_block_delta', index: 0, delta },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 10 } },
    { type: 'message_stop' },
  ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  res.end();
}
