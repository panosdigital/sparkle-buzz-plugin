export const inject = ["agents", "host", "react", "settingsCards"];

const NAME = "Sparkle";
// Keep saved selections inactive until Antigravity supports per-session MCP filtering.
const MCP_TOOL_APPROVALS = false;
const STORAGE = "digital.panos.sparkle-buzz-plugin/session/agy/";
const USAGE_STARTS = "digital.panos.sparkle-buzz-plugin/usage/v1/";
const USAGE_BRAIN = ".gemini/antigravity-cli/brain";
const USAGE_CARD = "buzz.usage/usage";
const USAGE_DAY = 86_400_000;
const USAGE_KEEP = 32 * USAGE_DAY;
const USAGE_PAGE = 1024 * 1024;
const USAGE_FILE = 128 * USAGE_PAGE;
const USAGE_LEGACY_FILE = 50 * USAGE_PAGE;
const USAGE_EDGE = 64 * 1024;
const USAGE_READERS = 4;
const USAGE_TREE_LIMIT = 512;
const USAGE_CACHE_SESSIONS = 2048;
const USAGE_CACHE_RECORDS = 32768;
const USAGE_SESSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const USAGE_AGENT_KEY = /^[0-9a-f]{64}(?:@[A-Za-z0-9._~%-]{1,512})?$/;
const USAGE_WAKE = /^(?:timer|watch|catch-up|source)\/[^\s]{1,240}$/;
const USAGE_DELEGATION_TOOLS = new Set(["invoke_subagent", "swarm", "run_workflow"]);
const SETUP_MS = 120_000;
const CATALOG_MS = 15_000;
const CATALOG_FRESH_MS = 15_000;
const STOP_MS = 1_500;
const CLOSE_MS = 10_000;
const READ_SCOPE_MS = 2_000;
const TURN_MS = 30 * 60_000;
const IDLE_MS = 15 * 60_000;
const WARM_LIMIT = 12;
const PROCESS_LIMIT = "Too many processes are running";
const HOST_LIMITS = new Set([PROCESS_LIMIT, "Too many MCP servers are running"]);
const BACKGROUND_TOOLS = new Set(["schedule", "invoke_subagent", "manage_subagents", "swarm"]);
const TEXT_LIMIT = 4 * 1024 * 1024;
const ACP_FRAME_BYTES = 128 * 1024 * 1024;
const utf8 = new TextEncoder();
const ACTIVITY_ITEMS = 200;
const ACTIVITY_TEXT = 16_000;
const ACTIVITY_PROMPT = 64_000;
const NATIVE_ACTIVITY_ITEMS = 800;
const NATIVE_ACTIVITY_TURNS = 50;
const ACTIVITY_METADATA = 64_000;
const ACP_HELLO = { protocolVersion: 1, clientCapabilities: {} };
const BUZZ_SERVER_NAME = /^buzz_[0-9a-f]{16}$/;
const MCP_ACP_TOOL = /^mcp_(buzz_(?:mcp_)?[0-9a-f]{16})_([a-zA-Z0-9_-]+)$/;
const BUZZ_TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/;
const BUZZ_MESSAGE_TOOLS = new Set(["send", "reply_in_subthread"]);
const LOOKUP = "lookup";
const DISPATCH = "dispatch";
// ACP tools share Antigravity's eager budget with skills. Advertise the
// dispatcher and make the full schemas available on demand.
const BUZZ_BRIDGE_TOOLS = [
  { name: LOOKUP, description: "Get a Buzz tool schema and usage guidance.", inputSchema: {
    type: "object", properties: { tool: { type: "string" } }, required: ["tool"], additionalProperties: false,
  } },
  { name: DISPATCH, description: "Call a Buzz tool with its arguments.", inputSchema: {
    type: "object", properties: { tool: { type: "string" }, arguments: { type: "object", additionalProperties: true } },
    required: ["tool", "arguments"], additionalProperties: false,
  } },
];
const TOOL_KINDS = new Map([
  ["read", "Read"], ["edit", "Edit"], ["delete", "Delete"], ["move", "Move"],
  ["search", "Search"], ["execute", "Command"], ["think", "Thinking"],
  ["fetch", "Fetch"], ["switch_mode", "Switch mode"],
]);
const TOOL_STATUSES = new Map([
  ["pending", "Pending"], ["in_progress", "Running"], ["completed", "Completed"],
  ["failed", "Failed"], ["cancelled", "Cancelled"],
]);
const AGY_SETTINGS = "~/.gemini/antigravity-cli/settings.json";
const AGY_SKILL_ROOT = "~/.agents/skills";
const AGY_GLOBAL_MCP = "~/.gemini/config/mcp_config.json";
const AGY_WORKSPACE_MCP = ".agents/mcp_config.json";
const CLIENT_APPROVAL_MODES = new Set(["default", "accept-edits"]);
const PERMISSION_OPTION_KINDS = new Set(["allow_once", "allow_always", "reject_once", "reject_always"]);
const CANCELLED_PERMISSION = { outcome: "cancelled" };

class SparkleError extends Error {}
class SignedOutError extends SparkleError {
  constructor(method) {
    super("Antigravity CLI needs working authentication. Sign in with agy login on the Mac running this agent, or configure a Gemini API key for Antigravity CLI, then retry.");
    this.newSessionRejected = method === "session/new";
  }
}

class ModelUnavailableError extends SparkleError {
  constructor(model) {
    super("The selected model is unavailable. Choose another model in Identity or change the composer override, then retry.");
    const id = typeof model === "string" && model.trim();
    if (id && id.length <= 200) this.modelUnavailable = id;
  }
}

function undelivered(delivery) {
  delivery.ignored?.();
  return { ok: true, undelivered: true };
}

function providerDetail(error, model) {
  // Only provider error fields carry evidence. Request IDs and metadata keys
  // can look like status codes or model failures.
  const fields = [];
  function collect(value, depth, key) {
    if (depth > 6) return;
    if (typeof value === "string") {
      fields.push(model && ["message", "error", "data"].includes(key) ? value.replaceAll(model, "<id>") : value);
    } else if (record(value)) {
      for (const field of ["code", "status", "statusCode", "httpStatus", "type", "reason", "message", "error", "data", "cause"]) {
        if (typeof value[field] === "number") fields.push(String(value[field]));
        else collect(value[field], depth + 1, field);
      }
    }
  }
  collect(error, 0);
  return fields.join("\n").replace(/[_-]/g, " ").toLowerCase();
}

function authenticationRequired(error, detail) {
  if (/\b(?:400|402|403|404|408|429|499|5\d\d)\b|quota|rate ?limit|resource ?exhausted|too many|throttl|billing|capacity|overload/.test(detail) ||
      /transport|network|connect|socket|timed? ?out|deadline|abort|cancel|econn|epipe|eof|fetch failed|broken pipe|stream closed|tls|proxy/.test(detail) ||
      /permission|declined|denied|forbidden|\b(?:tools?|mcp|write)\b|tool call|tool failure/.test(detail) ||
      modelFailureText(detail)) return false;
  return error.code === -32000 || error.code === 401 ||
    /^(?:401|unauthenticated|auth ?required|authentication required)$/m.test(detail) ||
    /^⚠ agent executor error:\s*(?:generating and executing:\s*)?(?:(?:error |http |status:\s*)?401\b|auth(?:entication)? ?required\b|(?:rpc error: code = |status:\s*)?unauthenticated\b)/m.test(detail);
}

function modelRejected(detail) {
  if (/\b(?:401|402|403|408|429|499|50[0234]|32000)\b|auth|credential|api ?key|sign ?in|login|permission|forbidden|access denied|token expired/.test(detail) ||
      /quota|rate ?limit|resource ?exhausted|too many|throttl|billing|capacity|overload/.test(detail) ||
      /timed? ?out|deadline|abort|cancel|transport|connect|network|socket|econn|epipe|eof|dns|fetch failed|service unavailable|broken pipe|stream closed|tls|proxy/.test(detail)) return false;
  return modelFailureText(detail);
}

function modelFailureText(detail) {
  const text = detail.replace(/['"`\\]/g, "");
  if (/\bmodel[ :]+(?:parameters?|params?|config(?:uration)?s?|options?|settings?|arguments?|fields?|thought level|thinking level|mode)\b/.test(text)) return false;
  return /\bmodel(?:s?[/ ]<id>)? (?:is )?(?:unavailable|not (?:found|available|supported)|does not exist|unsupported)\b/.test(text) ||
    /\b(?:unknown|unsupported|invalid|unavailable|rejected) model\b|\bmodel (?:<id> )?(?:was )?rejected\b/.test(text);
}

// agy 1.6.1 can send a provider failure as assistant text followed by end_turn.
// Hold possible warnings through their continuations before exposing any text.
class AgentMessages {
  constructor(emit) { this.emit = emit; }

  update(update) {
    const kind = update?.sessionUpdate;
    if (kind === "user_message_chunk" || kind === "tool_call") this.flush();
    if (kind === "agent_message_chunk" && update.content?.type === "text" && typeof update.content.text === "string") {
      const prefix = "⚠ agent executor error:";
      if (this.pending && this.text.trimStart().startsWith(prefix)) {
        this.text = (this.text + update.content.text).slice(0, TEXT_LIMIT);
        return;
      }
      // Only a partial prefix can carry over here. An ordinary warning may
      // share its frame with a later diagnostic or the start of one.
      const text = (this.text ?? "") + update.content.text;
      this.pending = this.text = undefined;
      for (const match of text.matchAll(/^[ \t]*⚠/gm)) {
        const index = match.index + match[0].length - 1;
        if (!prefix.startsWith(text.slice(index, index + prefix.length))) continue;
        const before = text.slice(0, index);
        if (before.trim()) this.emit({ ...update, content: { ...update.content, text: before } });
        this.pending = update;
        this.text = before.trim() ? text.slice(index) : text;
        return;
      }
      if (text !== update.content.text) update = { ...update, content: { ...update.content, text } };
    }
    this.emit(update);
  }

  flush() {
    if (!this.pending) return;
    const { pending, text } = this;
    this.pending = this.text = undefined;
    const marker = text.search(/^[ \t]*⚠ agent executor error:\s*(?:generating and executing:|models?[/ :]|error\b|status:|rpc error:|\d{3}\b|auth|unauthenticated|http\b|quota|rate limit|connection|transport|timeout)/im);
    if (marker >= 0) this.diagnostic = text.slice(marker);
    const visible = marker < 0 ? text : text.slice(0, marker).trimEnd();
    if (visible) this.emit({ ...pending, content: { ...pending.content, text: visible } });
  }

  finish() {
    this.flush();
    const diagnostic = this.diagnostic;
    this.diagnostic = undefined;
    return diagnostic;
  }
}

class CleanupError extends SparkleError {}
class CapacityError extends SparkleError {}
class SetupConnectionError extends Error {
  constructor(cause) { super("Antigravity disconnected during setup", { cause }); }
}

function serverNames(names) {
  if (!Array.isArray(names)) return [];
  return [...new Set(names.filter((name) => typeof name === "string").map((name) => name.trim()).filter(Boolean))].sort();
}

function config(value = {}) {
  const text = (key) => typeof value?.[key] === "string" ? value[key] : "";
  return {
    model: text("model").trim(),
    effort: text("effort").trim(),
    workspace: text("workspace") || "~/.buzz",
    acceptWorkspaceEdits: value?.acceptWorkspaceEdits === true,
    allowShellCommands: value?.allowShellCommands === true,
    approvedMcpServers: serverNames(value?.approvedMcpServers),
    instructions: text("instructions"),
    scope: value?.scope === "channel" ? "channel" : "thread",
  };
}

function keyFor(agent, conversation) {
  return STORAGE + JSON.stringify([agent, conversation]);
}

function placeKey(agent, { channelId, root }) {
  return keyFor(agent, root ? `${channelId}/${root}` : channelId);
}

function stopReason() {
  return new DOMException("Sparkle was stopped.", "AbortError");
}

function timedOut() {
  return new SparkleError("Antigravity CLI timed out. Check its connection and retry.");
}

// ACP uses one UTF-8 JSON-RPC message per line. The host owns the process and
// its descendants. Keep process output and raw provider errors out of Buzz.
class Acp {
  constructor(host, events) {
    this.host = host;
    this.events = events;
    this.calls = new Map();
    this.nextId = 0;
    this.unread = "";
    this.fragments = [];
    this.frameBytes = 0;
  }

  async spawn(options, signal, envAgent) {
    try {
      return await this.host.spawn("agy", {
        ...options, secrets: ["agent-env"], ...(envAgent && { envAgent }),
      });
    } catch (error) {
      // Before Buzz 1.0.22 only bundled plugins could request agent-env.
      signal.throwIfAborted();
      if (error?.name === "AbortError" ||
          (error?.message ?? error) !== "That secret is not available to this process") throw error;
      return this.host.spawn("agy", options);
    }
  }

  async open(cwd, signal, { trackLate, makeRoom, envAgent } = {}) {
    try {
      const spawning = this.spawn({
        cwd,
        ...(makeRoom && { makeRoom }),
        onStdout: (data) => this.receive(data),
      }, signal, envAgent);
      this.process = await acquireResource(spawning, signal, async (process) => {
        await process.kill();
        if (trackLate) await process.exited;
      }, trackLate);
    } catch (error) {
      signal?.throwIfAborted();
      if (HOST_LIMITS.has(error?.message ?? error)) throw new CapacityError(error?.message ?? error);
      throw new SparkleError("Buzz could not start Antigravity CLI. Check that agy is on the Buzz desktop PATH.");
    }
    this.exited = this.process.exited;
    void this.exited.then((code) => {
      this.hasExited = true;
      const text = code === 127
        ? "Antigravity CLI was not found on the Buzz desktop PATH."
        : "Antigravity CLI exited before finishing the request. Check it in a terminal and retry.";
      this.fail(new SparkleError(text));
    }, () => this.fail(new SparkleError("The Antigravity CLI connection closed.")));
  }

  fail(error) {
    this.failure ??= error;
    this.unread = "";
    this.fragments = [];
    this.frameBytes = 0;
    for (const call of this.calls.values()) call.reject(error);
    this.calls.clear();
    this.endPrompt?.();
  }

  receive(data) {
    if (this.failure) return;
    this.unread += data;
    while (this.unread) {
      const newline = this.unread.indexOf("\n");
      const fragment = newline < 0 ? this.unread : this.unread.slice(0, newline);
      // The host delivers complete UTF-8 characters. Avoid encoding a second copy of base64.
      const bytes = /\P{ASCII}/u.test(fragment) ? utf8.encode(fragment).length : fragment.length;
      if (this.frameBytes + bytes > ACP_FRAME_BYTES) {
        this.fail(new SparkleError("Antigravity CLI sent an ACP message larger than Buzz can handle."));
        return;
      }
      if (newline < 0) {
        this.fragments.push(fragment);
        this.frameBytes += bytes;
        this.unread = "";
        return;
      }
      // Buzz catches handler exceptions. Resume with the next frame on the next read.
      this.unread = this.unread.slice(newline + 1);
      let line = fragment;
      if (this.fragments.length) {
        this.fragments.push(fragment);
        line = this.fragments.join("");
        this.fragments = [];
        this.frameBytes = 0;
      }
      line = line.trim();
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); }
      catch {
        this.fail(new SparkleError("Antigravity CLI sent invalid ACP data. Check that agy acp works in a terminal."));
        return;
      }
      if (message?.jsonrpc !== "2.0") continue;
      if (message.method && message.id != null) {
        if (message.method === "session/request_permission") this.permission(message.id, message.params);
        else void this.write({ id: message.id, error: {
          code: -32601, message: "Unsupported ACP client method",
        } }).catch((error) => this.fail(error));
      } else if (message.method === "session/update") {
        this.events.update(message.params);
      } else if (message.id != null) {
        if (this.promptId === message.id) this.endPrompt?.();
        const call = this.calls.get(message.id);
        this.calls.delete(message.id);
        if (message.error) call?.reject(this.rpcError(call.method, message.error, call.option));
        else if (call) {
          // Apply the response before any later mode notification in this chunk.
          if (call.method === "session/set_config_option") this.events.configOptions?.(message.result?.configOptions);
          call.resolve(message.result);
        }
      }
    }
  }

  permission(id, params) {
    const promptId = this.promptId;
    const reply = (outcome) => {
      if (this.failure || this.hasExited) return;
      // A later frame may have finished this prompt or started another one.
      if (this.promptId !== promptId || !this.promptPending) outcome = CANCELLED_PERMISSION;
      void this.write({ id, result: { outcome } }).catch((error) => this.fail(error));
    };
    if (!this.promptPending) return reply(CANCELLED_PERMISSION);
    const outcome = this.events.permission(params, reply);
    if (outcome) reply(outcome);
  }

  get promptPending() { return this.calls.has(this.promptId); }

  rpcError(method, error, { label, model } = {}) {
    // Antigravity uses -32000 for authRequired. Avoid surfacing provider messages,
    // which can contain account details, settings or credentials.
    const detail = providerDetail(error, model);
    if (["session/new", "session/load", "session/prompt", "session/set_config_option"].includes(method) &&
        authenticationRequired(error, detail)) {
      return new SignedOutError(method);
    }
    if (method === "session/load") {
      return new SparkleError("Antigravity CLI could not load the saved session. Retry, or choose New session to start fresh.");
    }
    if (model && modelRejected(detail)) return new ModelUnavailableError(model);
    if (method === "session/set_config_option") {
      return new SparkleError(`Antigravity CLI could not select the ${label}. Refresh the choices and retry.`);
    }
    return new SparkleError(`Antigravity CLI could not complete ${method}. Check the CLI and retry.`);
  }

  async write(value) {
    if (this.failure) throw this.failure;
    try { await this.process.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n"); }
    catch { throw new SparkleError("Buzz could not write to Antigravity CLI."); }
  }

  async request(method, params, signal, timeout = SETUP_MS, option) {
    signal.throwIfAborted();
    if (this.failure) throw this.failure;
    const id = ++this.nextId;
    if (method === "session/prompt") {
      this.promptId = id;
      this.promptEnded = new Promise((resolve) => {
        this.endPrompt = () => {
          this.promptId = undefined;
          this.endPrompt = undefined;
          resolve();
        };
      });
    }
    let timer, abort;
    try {
      return await new Promise((resolve, reject) => {
        this.calls.set(id, { method, resolve, reject, option });
        abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        timer = setTimeout(() => reject(timedOut()), timeout);
        void this.write({ id, method, params }).catch(reject);
      });
    } finally {
      this.calls.delete(id);
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    }
  }

  async cancel(sessionId) {
    if (!sessionId || this.failure) return;
    let timer;
    try {
      await Promise.race([
        this.write({ method: "session/cancel", params: { sessionId } })
          .then(() => Promise.race([this.exited, this.promptEnded ?? this.exited])),
        new Promise((resolve) => { timer = setTimeout(resolve, STOP_MS); }),
      ]);
    } finally { clearTimeout(timer); }
  }

  async close() {
    if (!this.process || this.hasExited) return;
    this.closing ??= this.terminate().finally(() => { this.closing = undefined; });
    await this.closing;
  }

  async terminate() {
    this.fail(new SparkleError("The Antigravity CLI connection closed."));
    // The desktop host signals the process tree. Its exit event confirms shutdown.
    const failure = new CleanupError("Buzz could not confirm that Antigravity CLI stopped. The process may still be running.");
    let timer;
    try {
      await Promise.race([
        this.exited,
        this.process.kill().then(() => this.exited),
        new Promise((_, reject) => { timer = setTimeout(() => reject(failure), CLOSE_MS); }),
      ]);
    } catch { throw failure; }
    finally { clearTimeout(timer); }
  }
}

function supportsScopedReadLocations(agentInfo) {
  if (agentInfo?.name !== "Antigravity ACP Server" || typeof agentInfo.version !== "string") return false;
  const version = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(agentInfo.version);
  if (!version) return false;
  const [major, minor, patch] = version.slice(1).map(Number);
  return major > 1 || (major === 1 && (minor > 5 || (minor === 5 && patch >= 18)));
}

async function initialize(acp, signal) {
  const hello = await acp.request("initialize", ACP_HELLO, signal);
  if (hello?.protocolVersion !== 1 || !hello.agentCapabilities?.mcpCapabilities?.http ||
      !hello.agentCapabilities?.loadSession) {
    throw new SparkleError("Antigravity CLI must support ACP v1, HTTP MCP, and session loading. Use Antigravity CLI with agy acp --process-per-session.");
  }
  // ACP v1 does not define locations as canonical file paths. Enable scoped
  // read approval only for stable Antigravity releases starting at 1.5.18.
  acp.scopedReadLocations = supportsScopedReadLocations(hello.agentInfo);
  return hello.agentCapabilities;
}

function selection(options, category) {
  if (!Array.isArray(options)) return;
  const select = options.find((option) => option?.category === category && option.type === "select");
  if (typeof select?.id !== "string" || !Array.isArray(select.options)) return;
  const choices = select.options.flatMap((option) => Array.isArray(option?.options) ? option.options : [option])
    .filter((option) => typeof option?.value === "string" && option.value)
    .map(({ value, name }) => ({ id: value, label: typeof name === "string" && name ? name : value }));
  return { id: select.id, category, current: select.currentValue, choices };
}

function modelSelection(options) {
  const selectionOption = selection(options, "model");
  const choices = selectionOption?.choices;
  if (!choices?.length) throw new SparkleError("Antigravity CLI returned no available models.");
  const defaultModel = choices.find(({ id }) => id === selectionOption.current) ?? choices[0];
  return { ...selectionOption, defaultModel: defaultModel.id };
}

async function setSelection(acp, sessionId, option, value, signal) {
  const label = {
    model: "model",
    thought_level: "thinking level",
    mode: value === "accept-edits" ? "Accept workspace edits mode" : "Default approval mode",
  }[option.category];
  const result = await acp.request("session/set_config_option", {
    sessionId, configId: option.id, value,
  }, signal, SETUP_MS, { label, model: option.category === "model" ? value : undefined });
  const options = result?.configOptions;
  if (selection(options, option.category)?.current !== value) {
    if (option.category === "model") throw new ModelUnavailableError(value);
    throw new SparkleError(`Antigravity CLI did not apply the selected ${label}. Refresh the choices and retry.`);
  }
  return options;
}

async function readCatalog(host, workspace, signal, envAgent) {
  let cwd;
  try { cwd = await untilAbort(host.resolveDirectory(workspace, { create: false }), signal); }
  catch {
    signal.throwIfAborted();
    throw new SparkleError("Buzz could not open the workspace. Check the folder and retry.");
  }
  signal.throwIfAborted();
  const acp = new Acp(host, { permission: () => ({ outcome: "cancelled" }), update: () => {} });
  try {
    await acp.open(cwd, signal, { envAgent });
    await initialize(acp, signal);
    const { sessionId, configOptions } = await acp.request("session/new", { cwd, mcpServers: [] }, signal);
    if (!sessionId) throw new SparkleError("Antigravity CLI returned no session ID.");
    const models = modelSelection(configOptions);
    const originalModel = models.current === models.defaultModel ? models.current : undefined;
    const defaultEffort = selection(configOptions, "thought_level")?.current;
    const offered = [];
    for (const model of models.choices) {
      const options = model.id === models.current ? configOptions
        : await setSelection(acp, sessionId, models, model.id, signal);
      const thinking = selection(options, "thought_level");
      offered.push({ ...model, efforts: thinking?.choices ?? [], effort: thinking?.current });
      // Switching models can change the current level. Start each probe from
      // the CLI's original level, just as a new turn would.
      if (originalModel && model.id !== originalModel && thinking?.current !== defaultEffort) {
        const reset = await setSelection(acp, sessionId, models, originalModel, signal);
        const original = selection(reset, "thought_level");
        if (original?.choices.some(({ id }) => id === defaultEffort) && original.current !== defaultEffort) {
          await setSelection(acp, sessionId, original, defaultEffort, signal);
        }
      }
    }
    return { current: models.defaultModel, models: offered };
  } finally { await acp.close(); }
}

// ACP can expose a tool by its eager name or route it through call_mcp_tool.
// Compare the entire JSON payload before choosing either representation.
function mcpRoute(call) {
  if (typeof call?.name !== "string") return;
  const eager = MCP_ACP_TOOL.exec(call.name);
  if (!eager && call.name !== "call_mcp_tool") return;
  const { rawInput, args } = call;
  if ((rawInput !== undefined && !record(rawInput)) || (args !== undefined && !record(args))) return;
  if (rawInput !== undefined && args !== undefined) {
    try { if (jsonKey(rawInput) !== jsonKey(args)) return; }
    catch { return; }
  }
  const input = rawInput ?? args;
  if (eager) {
    // Antigravity adds a summary to eager calls and removes it before forwarding.
    const { toolSummary, ...payload } = input ?? {};
    if (toolSummary !== undefined && typeof toolSummary !== "string") return;
    return { server: eager[1], endpoint: eager[2], input: payload };
  }
  if (!input || Object.keys(input).length !== 3 || typeof input.ServerName !== "string" ||
      typeof input.ToolName !== "string" || !record(input.Arguments)) return;
  return { server: input.ServerName, endpoint: input.ToolName, input: input.Arguments };
}

function dispatcherTarget(route) {
  if (!route || !BUZZ_SERVER_NAME.test(route.server)) return;
  const { server, endpoint, input } = route;
  const validate = bridgeValidators.get(endpoint);
  if (!validate || validate(input, "arguments") || !BUZZ_TOOL_NAME.test(input.tool)) return;
  return { server, endpoint, tool: input.tool, args: input.arguments };
}

function buzzActivityTarget(route, bridgeName, bridgeTools) {
  if (!route || !BUZZ_SERVER_NAME.test(route.server) || (bridgeName && route.server !== bridgeName)) return;
  const { endpoint, input } = route;
  if (endpoint === DISPATCH) {
    const target = dispatcherTarget(route);
    // Replay has no historical catalog. Live labels must match the advertised schema.
    if (!bridgeTools || !target) return target;
    const advertised = bridgeTools.get(target.tool);
    if (advertised && !advertised.validate(target.args, "arguments")) return target;
    return;
  }
  // Lookup describes a schema. Older transcripts also contain direct calls.
  if (BUZZ_TOOL_NAME.test(endpoint)) return { tool: endpoint, args: input };
}

function activityToolError(output) {
  return output?.isError === true || output?.result?.isError === true || output?.error != null;
}

// An ACP update may omit the name, the input, or both. Once a post is
// identified, every field repeated for that call must agree. A conflict
// invalidates the post even if a later frame only carries a receipt.
function activityPost(update, target, previous, conflicts) {
  const { toolCallId, name, rawInput, args } = update;
  // Only the ID outlives the row. A late full completion cannot recreate
  // a post that was invalidated earlier in this turn.
  if (conflicts.has(toolCallId)) return null;
  const invalidate = () => {
    conflicts.add(toolCallId);
    return null;
  };
  if (previous === null) return BUZZ_MESSAGE_TOOLS.has(target?.tool) ? invalidate() : null;
  try {
    if (previous) {
      if ((name !== undefined && name !== previous.name) ||
          (rawInput !== undefined && jsonKey(rawInput) !== previous.input) ||
          (args !== undefined && jsonKey(args) !== previous.input)) return invalidate();
      return previous;
    }
    if (!BUZZ_MESSAGE_TOOLS.has(target?.tool)) {
      // Conflicting inputs can also prevent the first frame from resolving.
      if (!target && rawInput !== undefined && args !== undefined &&
          (name === "call_mcp_tool" || (typeof name === "string" && MCP_ACP_TOOL.test(name))) &&
          jsonKey(rawInput) !== jsonKey(args)) return invalidate();
      // A name-only frame can precede the initial input.
      return rawInput === undefined && args === undefined ? undefined : null;
    }
    const text = activityString(target.args?.text);
    return { name, input: jsonKey(rawInput ?? args), text: text.trim() ? text.slice(0, ACTIVITY_TEXT) : "",
      clipped: text.length > ACTIVITY_TEXT, file: Boolean(target.args?.path || target.args?.files?.length) };
  } catch { return invalidate(); }
}

function ordinaryShellCall(call) {
  if (call?.name !== "run_command" || call.kind !== "execute") return false;
  const inputs = [call.rawInput, call.args].filter((input) => input !== undefined);
  return inputs.length > 0 && inputs.every((input) =>
    record(input) && Object.hasOwn(input, "CommandLine") &&
    typeof input.CommandLine === "string" && input.CommandLine.trim() &&
    input.CommandLine === inputs[0].CommandLine &&
    (!Object.hasOwn(input, "BypassSandbox") || input.BypassSandbox === false));
}

function permissionChoice(options, kind) {
  const counts = new Map();
  for (const option of options) {
    const id = option?.optionId;
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return options.find((option) => option?.kind === kind && typeof option.optionId === "string" &&
    option.optionId && counts.get(option.optionId) === 1);
}

function sessionPermission(request, sessionId, running, bridgeName, externalTools, allowShellCommands, onDecline, scopedRead, inherited) {
  if (running && sessionId && request?.sessionId === sessionId && Array.isArray(request.options)) {
    const call = request.toolCall;
    const route = mcpRoute(call);
    // ACP denial ends the turn. Let the active bridge return recoverable payload errors.
    const buzz = route && route.server === bridgeName && bridgeValidators.has(route.endpoint);
    const external = route && externalTools?.get(route.server)?.has(route.endpoint);
    const identified = typeof call?.toolCallId === "string" && call.toolCallId;
    const shell = allowShellCommands && identified && ordinaryShellCall(call);
    const approval = permissionChoice(request.options, "allow_once");
    const selected = inherited && identified && call.toolCallId.trim() &&
      request.options.filter((option) => option?.kind === "allow_once").length === 1 && inherited(call, route);
    if (approval && (buzz || external || shell || scopedRead || selected)) {
      return { outcome: "selected", optionId: approval.optionId };
    }
    if (identified && request.options.some((option) =>
      PERMISSION_OPTION_KINDS.has(option?.kind) && typeof option.optionId === "string" && option.optionId)) onDecline();
    const rejection = permissionChoice(request.options, "reject_once");
    if (rejection) return { outcome: "selected", optionId: rejection.optionId };
  }
  return CANCELLED_PERMISSION;
}

function record(value) {
  return value && typeof value === "object" && !Array.isArray(value);
}

function scopedReadsAllowed(settings) {
  if (settings.toolPermission !== undefined && settings.toolPermission !== "request-review") return false;
  const { permissions } = settings;
  if (permissions === undefined) return true;
  if (!record(permissions)) return false;
  return Object.entries(permissions).every(([key, rules]) => {
    if (key === "v2Migrated") return typeof rules === "boolean";
    return ["allow", "deny", "ask"].includes(key) && Array.isArray(rules) && rules.every((rule) => {
      if (typeof rule !== "string") return false;
      const action = /^(read_file|write_file|read_url|execute_url|download_url|command|unsandboxed|mcp)\([^\r\n]+\)$/.exec(rule.trim())?.[1];
      return action && (key === "allow" || action !== "read_file");
    });
  });
}

function absoluteReadPath(value) {
  if (typeof value !== "string" || /[\u0000-\u001f\u007f]/u.test(value)) return;
  const windows = /^[A-Za-z]:[\\/]/.test(value);
  if (!windows && (!value.startsWith("/") || value.includes("\\"))) return;
  const path = windows ? value[0].toUpperCase() + value.slice(1).replaceAll("\\", "/") : value;
  const components = path.slice(windows ? 3 : 1).split("/");
  if (components.some((part) => !part || part === "." || part === ".." ||
      windows && (/[<>:"|?*]|[. ]$/.test(part) || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part)))) return;
  return { path, leaf: components.at(-1), parent: path.slice(0, path.lastIndexOf("/")) };
}

function scopedReadRequest(call) {
  if (call?.name !== "read_file" || call.kind !== "read" ||
      typeof call.toolCallId !== "string" || !call.toolCallId.trim() ||
      !record(call.args) || !record(call.rawInput) || call.args.Path !== call.rawInput.Path ||
      !Array.isArray(call.locations) || call.locations.length !== 1) return;
  const input = absoluteReadPath(call.rawInput.Path);
  const location = absoluteReadPath(call.locations[0]?.path);
  if (input?.parent && location?.parent && input.leaf === location.leaf) return { input, location };
}

async function canonicalReadParent(host, parent, signal) {
  signal.throwIfAborted();
  const resolved = await untilAbort(host.resolveDirectory(parent, { create: false }), signal);
  return absoluteReadPath(resolved)?.path;
}

async function scopedReadAllowed(host, { input, location }, downloads, signal) {
  const parent = await canonicalReadParent(host, input.parent, signal);
  if (!parent) return false;
  if (input.parent !== location.parent && await canonicalReadParent(host, location.parent, signal) !== parent) return false;
  const path = `${parent}/${input.leaf}`;
  if (!downloads.has(path)) {
    const root = await canonicalReadParent(host, AGY_SKILL_ROOT, signal);
    if (!root || !path.startsWith(`${root}/`)) return false;
  }
  // The native resolver canonicalizes before checking the file type. Require
  // its specific non-directory result so missing and unreadable paths fail closed.
  signal.throwIfAborted();
  try { await untilAbort(host.resolveDirectory(path, { create: false }), signal); }
  catch (error) { return error?.message === `${path} is not a directory`; }
  return false;
}

function downloadedMediaPath(response, id) {
  if (response?.jsonrpc !== "2.0" || response.id !== id || response.error || response.result?.isError) return;
  const content = response.result?.content;
  if (!Array.isArray(content) || ![1, 2].includes(content.length)) return;
  const text = content.at(-1);
  if (text?.type !== "text" || typeof text.text !== "string") return;
  if (content.length === 2 && (content[0]?.type !== "image" || typeof content[0]?.data !== "string" ||
      typeof content[0]?.mimeType !== "string")) return;
  const match = /^Saved ([^\r\n]+) \([a-z0-9.+_-]{1,127}\/[a-z0-9.+_-]{1,127}, (?:0|[1-9][0-9]*) bytes\)\.( Open it with your own tools\.)?$/.exec(text.text);
  if (!match || match[0] !== text.text || Boolean(match[2]) !== (content.length === 1)) return;
  const path = absoluteReadPath(match[1]);
  if (path?.parent.endsWith("/buzz-agent-media")) return path;
}

// Support the schema vocabulary advertised by Buzz Desktop and fail closed
// for extensions the bridge cannot validate. Annotation keywords do not
// affect validation. Compile once per advertised catalog, never coerce input.
const SCHEMA_KEYWORDS = new Set([
  "$schema", "$id", "$comment", "title", "description", "default", "examples",
  "deprecated", "readOnly", "writeOnly",
  "type", "properties", "required", "additionalProperties", "minProperties", "maxProperties",
  "items", "minItems", "maxItems", "uniqueItems", "minLength", "maxLength", "pattern",
  "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "enum", "const",
  "anyOf", "allOf", "oneOf", "not",
]);
const SCHEMA_TYPES = {
  object: record, array: Array.isArray, string: (v) => typeof v === "string",
  integer: Number.isInteger, number: Number.isFinite, boolean: (v) => typeof v === "boolean",
  null: (v) => v === null,
};

function jsonKey(value) {
  return JSON.stringify(value, (_key, item) => record(item)
    ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]])) : item);
}

function compileSchema(schema) {
  if (schema === true) return () => undefined;
  if (schema === false) return (_value, path) => `${path} is not allowed`;
  if (!record(schema) || Object.keys(schema).some((key) => !SCHEMA_KEYWORDS.has(key))) {
    throw new Error("unsupported JSON Schema");
  }
  const types = schema.type === undefined ? [] : [schema.type].flat();
  if (types.some((type) => !Object.hasOwn(SCHEMA_TYPES, type))) throw new Error("unknown JSON Schema type");
  const properties = new Map(Object.entries(schema.properties ?? {}).map(([key, rule]) => [key, compileSchema(rule)]));
  const additional = compileSchema(Object.hasOwn(schema, "additionalProperties") ? schema.additionalProperties : true);
  const items = compileSchema(Object.hasOwn(schema, "items") ? schema.items : true);
  const any = schema.anyOf?.map(compileSchema);
  const all = schema.allOf?.map(compileSchema);
  const one = schema.oneOf?.map(compileSchema);
  const not = schema.not === undefined ? undefined : compileSchema(schema.not);
  const pattern = schema.pattern === undefined ? undefined : new RegExp(schema.pattern, "u");
  const choices = schema.enum === undefined ? undefined : new Set(schema.enum.map(jsonKey));
  const constant = Object.hasOwn(schema, "const") ? jsonKey(schema.const) : undefined;
  return (value, path) => {
    if (types.length && !types.some((type) => SCHEMA_TYPES[type](value))) return `${path} must be ${types.join(" or ")}`;
    if (choices && !choices.has(jsonKey(value))) return `${path} is not an allowed value`;
    if (constant !== undefined && jsonKey(value) !== constant) return `${path} is not the required value`;
    if (any && !any.some((validate) => !validate(value, path))) return `${path} must match an allowed schema`;
    if (one && one.filter((validate) => !validate(value, path)).length !== 1) return `${path} must match exactly one schema`;
    if (not && !not(value, path)) return `${path} matches an excluded schema`;
    for (const validate of all ?? []) {
      const error = validate(value, path);
      if (error) return error;
    }
    if (record(value)) {
      const keys = Object.keys(value);
      if (keys.length < schema.minProperties || keys.length > schema.maxProperties) return `${path} has an invalid property count`;
      for (const key of schema.required ?? []) {
        if (!Object.hasOwn(value, key)) return `${path}.${key} is required`;
      }
      for (const key of keys) {
        const error = (properties.get(key) ?? additional)(value[key], `${path}.${key}`);
        if (error) return error;
      }
    } else if (Array.isArray(value)) {
      if (value.length < schema.minItems || value.length > schema.maxItems) return `${path} has an invalid item count`;
      if (schema.uniqueItems && new Set(value.map(jsonKey)).size !== value.length) return `${path} must contain unique items`;
      for (const [index, item] of value.entries()) {
        const error = items(item, `${path}[${index}]`);
        if (error) return error;
      }
    } else if (typeof value === "string") {
      if (schema.minLength !== undefined || schema.maxLength !== undefined) {
        const length = [...value].length;
        if (length < schema.minLength || length > schema.maxLength) return `${path} has an invalid length`;
      }
      if (pattern && !pattern.test(value)) return `${path} does not match the required pattern`;
    } else if (typeof value === "number" && (value < schema.minimum || value > schema.maximum ||
        value <= schema.exclusiveMinimum || value >= schema.exclusiveMaximum)) {
      return `${path} is outside the allowed range`;
    }
  };
}

const bridgeValidators = new Map(BUZZ_BRIDGE_TOOLS.map(({ name, inputSchema }) => [name, compileSchema(inputSchema)]));

function buzzCatalog(tools) {
  return new Map(tools.map(({ name, description, inputSchema }) => {
    let validate;
    try { validate = compileSchema(inputSchema); }
    catch { validate = () => "Buzz cannot validate the advertised JSON Schema"; }
    return [name, { definition: { name, description, inputSchema }, validate }];
  }));
}

async function readAgyJson(host, path, cwd) {
  try {
    const bytes = await host.readFile(path, { cwd });
    const text = new TextDecoder().decode(bytes).trim();
    const document = text ? JSON.parse(text) : {};
    return record(document) ? document : null;
  } catch (error) {
    if (error?.code === "ENOENT" || (error?.message ?? error) === `${path}: No such file`) return {};
    return null;
  }
}

function staticHttpServer(definition) {
  if (!record(definition) || typeof definition.serverUrl !== "string" || definition.disabled ||
      definition.command || definition.authProviderType || definition.oauth ||
      definition.enabledTools?.length || definition.disabledTools?.length) return;
  if (definition.headers != null && !record(definition.headers)) return;

  let url;
  try { url = new URL(definition.serverUrl); }
  catch { return; }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
      definition.serverUrl.includes("${")) return;

  const headers = [];
  for (const [name, value] of Object.entries(definition.headers ?? {})) {
    if (typeof value !== "string" || value.includes("${") || /[\r\n]/.test(value)) return;
    headers.push({ name, value });
  }
  return { type: "http", url: url.href, headers };
}

function blockedMcp(permissions = {}) {
  if (!record(permissions)) return;
  const { ask = [], deny = [] } = permissions;
  if (![ask, deny].every((rules) => Array.isArray(rules) && rules.every((rule) => typeof rule === "string"))) {
    return;
  }
  const blocked = new Set();
  for (const rule of [...ask, ...deny]) {
    if (!/^mcp\b/i.test(rule.trim())) continue;
    const match = /^mcp\(\s*(\*|[a-zA-Z0-9_-]+\/(?:\*|[a-zA-Z0-9_-]+))\s*\)$/.exec(rule.trim());
    if (!match) return;
    blocked.add(`mcp(${match[1]})`);
  }
  return blocked;
}

function inheritedServers(configs) {
  if (configs.some((config) => !config || (config.mcpServers != null && !record(config.mcpServers)))) return;
  const [global, workspace] = configs.map((config) => config.mcpServers ?? {});
  const names = new Set([...Object.keys(global), ...Object.keys(workspace)]);
  const sources = new Map();
  let conflict = false;
  for (const name of names) {
    if (Object.hasOwn(global, name) && Object.hasOwn(workspace, name)) {
      conflict = true;
      continue;
    }
    const local = Object.hasOwn(workspace, name);
    const server = (local ? workspace : global)[name];
    if (!record(server) || server.disabled || !/^[a-zA-Z0-9_-]+$/.test(name) || /^buzz(?:_|$)/i.test(name)) continue;
    sources.set(name, local ? "Workspace .agents config" : "Global Antigravity config");
  }
  return { sources, names, conflict };
}

function inheritedApproval(settings, configs, approved) {
  if (!MCP_TOOL_APPROVALS) return;
  if (!approved.length || (settings.toolPermission !== undefined && settings.toolPermission !== "request-review")) return;
  const blocked = blockedMcp(settings.permissions);
  const servers = inheritedServers(configs);
  if (!servers || !blocked || blocked.has("mcp(*)")) return;
  const selected = new Set(approved.filter((name) => servers.sources.has(name)));
  return (call, route) => {
    if (!record(call.args) || !record(call.rawInput) || jsonKey(call.args) !== jsonKey(call.rawInput)) return false;
    let server, tool;
    if (call.name === "call_mcp_tool") {
      if (!route) return false;
      server = route.server;
      tool = route.endpoint;
    } else {
      // Eager names flatten the pair. Even a disabled sibling can make the split ambiguous.
      const match = typeof call.name === "string" && /^mcp_([a-zA-Z0-9-]+)_([a-zA-Z0-9_-]+)$/.exec(call.name);
      if (!match) return false;
      [, server, tool] = match;
      for (const name of servers.names) if (name.startsWith(server + "_")) return false;
    }
    return selected.has(server) && /^[a-zA-Z0-9_-]+$/.test(tool) &&
      !blocked.has("mcp(" + server + "/*)") && !blocked.has("mcp(" + server + "/" + tool + ")");
  };
}

function externalMcp(settings, configs) {
  const servers = [];
  const permissions = settings?.permissions;
  if (settings?.toolPermission !== "request-review" || !Array.isArray(permissions?.allow)) return servers;
  const blocked = blockedMcp(permissions);
  if (!blocked || blocked.has("mcp(*)")) return servers;

  const grants = new Map();
  for (const rule of permissions.allow) {
    if (typeof rule !== "string") continue;
    const match = /^mcp\(([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_-]+)\)$/.exec(rule);
    if (!match) continue;
    const [, server, tool] = match;
    if (blocked.has(`mcp(${server}/*)`) || blocked.has(rule)) continue;
    if (!grants.has(server)) grants.set(server, new Set());
    grants.get(server).add(tool);
  }
  if (!grants.size) return servers;

  if (configs.some((config) => !config || (config.mcpServers != null && !record(config.mcpServers)))) return servers;
  for (const [server, allowed] of grants) {
    // A grant names one configured server. A workspace definition must not
    // silently replace the destination of an existing global grant.
    const definitions = configs.map(({ mcpServers }) => mcpServers)
      .filter((entries) => entries && Object.hasOwn(entries, server));
    if (definitions.length !== 1) continue;
    const transport = staticHttpServer(definitions[0][server]);
    if (!transport) continue;
    servers.push({ server, transport, allowed: [...allowed].sort() });
  }
  return servers;
}

function serverName(prefix, reserved) {
  let name;
  do { name = prefix + crypto.randomUUID().replaceAll("-", "").slice(0, 16); }
  while (reserved.has(name));
  reserved.add(name);
  return name;
}

function attachExternal(definitions, reserved) {
  const tools = new Map();
  const routes = [];
  const servers = definitions.map(({ server, transport, allowed }) => {
    const name = serverName("buzz_mcp_", reserved);
    tools.set(name, new Set(allowed));
    for (const tool of allowed) {
      routes.push(`- ${server}/${tool}: mcp_${name}_${tool} or call_mcp_tool with ServerName "${name}" and ToolName "${tool}"`);
    }
    return { ...transport, name };
  });
  return { servers, tools, routes: routes.join("\n") };
}

function standingPrompt(instructions, bridgeName, tools, conversation) {
  const routing = conversation
    ? 'For a final Buzz reply, dispatch send (or reply_in_subthread when requested) with "final": true in the inner arguments. If you return plain assistant text, Buzz will post it when the turn ends.'
    : 'This standalone turn has no default Buzz destination. Dispatch send with an explicit channel or reply, or reply_in_subthread with a parent. Set "final": true in the inner arguments for the final report. Plain assistant text is not posted.';
  const hints = [
    `Use mcp_${bridgeName}_${LOOKUP} with {"tool":"name"} to get a Buzz operation's exact argument schema and usage guidance.`,
    `Use mcp_${bridgeName}_${DISPATCH} with {"tool":"name","arguments":{...}} to run the operation. Pass {} for operations with no arguments.`,
    `If those tools are lazy-loaded, use call_mcp_tool with {"ServerName":"${bridgeName}","ToolName":"lookup","Arguments":{"tool":"name"}} for the schema or {"ServerName":"${bridgeName}","ToolName":"dispatch","Arguments":{"tool":"name","arguments":{...}}} to run it. Never use a Buzz operation as ToolName.`,
    `Buzz operations: ${[...tools.keys()].sort().join(", ")}.`,
  ].join("\n");
  return `${instructions}\n\n${hints}\n${routing}`;
}

function savedBinding(value) {
  let saved;
  try { saved = JSON.parse(value ?? "null"); }
  catch { return undefined; }
  if (typeof saved?.id === "string" && saved.id && typeof saved.cwd === "string" &&
      typeof saved.cursor === "string") return saved;
}

function savedPlace(key) {
  try {
    const [, place] = JSON.parse(key.slice(STORAGE.length));
    if (typeof place !== "string") return;
    const [channelId, root, ...extra] = place.split("/");
    if (channelId && root !== "" && !extra.length) return { channelId, root };
  } catch { /* Ignore unrelated or malformed local records. */ }
}

class Transcript {
  view = { items: [], clipped: false };
  // Keep the original input out of the rendered transcript.
  posts = new Map();
  postConflicts = new Set();
  nextReply = 0;
  turn = 0;
  turnPending = true;
  continuingReply = false;

  startTurn() {
    this.posts.clear();
    this.postConflicts.clear();
    this.turnPending = true;
    this.continuingReply = false;
  }

  record(update, bridgeName, liveTarget) {
    const { items, clipped } = this.view;
    const kind = update?.sessionUpdate;
    if (kind === "user_message_chunk") {
      // The replayed prompt contains Buzz's assembled context and instructions.
      this.startTurn();
      return false;
    }
    const turn = this.turn + Number(this.turnPending);
    let index = -1, item;
    if (kind === "agent_message_chunk" && update.content?.type === "text" &&
        typeof update.content.text === "string" && update.content.text) {
      if (this.continuingReply) index = items.length - 1;
      const previous = items[index];
      const text = (previous?.text ?? "") + update.content.text;
      item = {
        id: previous?.id ?? `reply-${++this.nextReply}`,
        text: text.slice(0, ACTIVITY_TEXT),
        clipped: previous?.clipped || text.length > ACTIVITY_TEXT,
      };
      this.continuingReply = true;
    } else if ((kind === "tool_call" || kind === "tool_call_update") &&
        typeof update.toolCallId === "string" && update.toolCallId) {
      const id = `tool-${turn}-${update.toolCallId}`;
      index = items.findIndex((entry) => entry.id === id);
      const previous = items[index];
      if (!previous) this.continuingReply = false;
      // Keep tool labels and status, plus the body of a successful Buzz post.
      const route = mcpRoute(update);
      const target = bridgeName ? liveTarget : buzzActivityTarget(route);
      // Follow-up frames may repeat the outer name without the arguments.
      const wrapped = route?.endpoint === DISPATCH || update.name === "call_mcp_tool";
      const toolName = target?.tool ?? (wrapped && previous?.name ? previous.name : update.name);
      const name = typeof toolName === "string" && /^[A-Za-z_][\w.-]{0,127}$/.test(toolName) ? toolName : previous?.name;
      const category = TOOL_KINDS.get(update.kind) ?? previous?.category;
      const post = activityPost(update, target, this.posts.get(id), this.postConflicts);
      const status = TOOL_STATUSES.has(update.status) ? update.status : previous?.status;
      const toolError = previous?.toolError || activityToolError(update.rawOutput);
      const buzzMessage = status === "completed" && !toolError && post?.text
        ? { text: post.text, clipped: post.clipped } : undefined;
      item = {
        id, tool: true, name, category, buzzMessage, status, toolError,
        hasOutput: update.rawOutput != null || (Array.isArray(update.content) && update.content.length > 0) || previous?.hasOutput,
      };
      this.posts.set(id, post);
    } else return false;

    const next = items.slice();
    item.turn = turn;
    if (index < 0) next.push(item);
    else next[index] = item;
    const overflow = next.length > ACTIVITY_ITEMS;
    if (overflow) this.posts.delete(next.shift().id);
    this.view = { items: next, clipped: clipped || overflow };
    this.turn = turn;
    this.turnPending = false;
    return true;
  }
}

const activityString = (value) => typeof value === "string" ? value : "";
const activityEventId = (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value) ? value : undefined;
const activityTime = (value) => {
  const at = typeof value === "string" ? Date.parse(value) : value;
  return Number.isFinite(at) && at > 0 && at <= 8.64e15 ? at : 0;
};
const activityIds = (ids) => [...new Set(ids.filter(activityEventId))];

const ACTIVITY_REQUEST_TAGS = new Set(["buzz-event", "buzz-events", "new-message-arrived-while-you-were-working"]);
const ACTIVITY_WAKE_TAGS = new Set(["buzz-timer", "watch-task", "plugin-wake", "self-handoff", "app-wake"]);
const ACTIVITY_CONTEXT_TAGS = new Set(["thread-context", "conversation-context", "context"]);
const isActivityRequest = (tag) => ACTIVITY_REQUEST_TAGS.has(tag) || ACTIVITY_WAKE_TAGS.has(tag);

// Inspect the framing across chunks without retaining all of the preceding context.
class ActivityPrompt {
  sections = [];
  events = [];
  excerpt = "";
  line = "";
  clippedLine = false;
  room = ACTIVITY_PROMPT;

  append(text) {
    this.excerpt += text.slice(0, ACTIVITY_TEXT - this.excerpt.length);
    let start = 0;
    for (;;) {
      const newline = text.indexOf("\n", start);
      const end = newline < 0 ? text.length : newline;
      const limit = this.section?.request ? TEXT_LIMIT : 1024;
      const kept = Math.min(end, start + limit - this.line.length);
      this.line += text.slice(start, kept);
      this.clippedLine ||= kept < end;
      if (newline < 0) return;
      this.readLine();
      start = newline + 1;
    }
  }

  startsNextTurn(text) {
    const closing = this.section?.tag;
    if (closing && (this.clippedLine || this.line.replace(/\r$/, "") !== `</${closing}>`)) return false;
    const request = this.hasRequest || isActivityRequest(closing);
    const context = this.hasContext || closing === "context";
    if (!request && !context) return false;

    // A second routing envelope starts a turn even when the first came from a
    // wake. A request by itself can still belong to the first envelope.
    let open;
    for (const [, end, tag] of text.matchAll(/^<(\/?)([a-z][a-z0-9-]*)(?: [^<>]*)?>\r?$/gm)) {
      if (open) {
        if (end && tag === open) open = undefined;
      } else if (!end) {
        if (ACTIVITY_CONTEXT_TAGS.has(tag) ||
            (request && isActivityRequest(tag) && tag !== "new-message-arrived-while-you-were-working")) return true;
        open = tag;
      }
    }
    return false;
  }

  readLine() {
    const line = this.line.replace(/\r$/, "");
    const clipped = this.clippedLine;
    this.line = "";
    this.clippedLine = false;
    if (!this.section) {
      const tag = !clipped && /^<([a-z][a-z0-9-]*)(?: [^<>]*)?>$/.exec(line)?.[1];
      if (tag) this.section = { tag, request: ACTIVITY_REQUEST_TAGS.has(tag), lines: [], events: [] };
      return;
    }
    const { tag, request, lines, events } = this.section;
    if (!clipped && line === `</${tag}>`) {
      if (tag === "context") this.hasContext = true;
      if (isActivityRequest(tag)) this.hasRequest = true;
      if (request && lines.length) {
        this.sections.push({ tag, body: lines.join("\n") });
        this.events.push(...events);
      }
      this.section = undefined;
      return;
    }
    if (!request || this.room <= 0) return;
    let body = line;
    if (!clipped) {
      try {
        const event = JSON.parse(line);
        if (typeof event?.content === "string") {
          const author = activityString(event.display_name || event.author).slice(0, 1000);
          const preview = { id: activityEventId(event.id), pubkey: activityEventId(event.pubkey),
            kind: typeof event.kind === "number" ? event.kind : undefined,
            display_name: author || undefined, content: event.content.slice(0, ACTIVITY_TEXT) };
          events.push(preview);
          if (line.length >= this.room) body = JSON.stringify(preview);
        }
      } catch { /* Older prompts can include a separate Request line. */ }
    }
    const kept = body.slice(0, this.room);
    lines.push(kept);
    this.room -= kept.length + 1;
  }

  finish() {
    this.readLine();
    const { sections, events, excerpt } = this;
    const event = events[0];
    return {
      ids: activityIds(events.map(({ id }) => id)),
      item: {
        type: "prompt", steer: false, sections,
        text: (events.length ? events.map(({ content }) => content).join("\n\n")
          : sections.length ? sections[0].body : excerpt).slice(0, ACTIVITY_TEXT),
        ...(event?.display_name && { author: event.display_name }),
        ...(event?.pubkey && { authorPubkey: event.pubkey }),
      },
    };
  }
}

const SENT_RECEIPT = /^sent ([0-9a-f]{64})(?: · buzz:\/\/message\?channel=[^&\s]+&id=\1(?:&thread=[^&\s]+)?)?(?:\r?\n|$)/;

function activityReceipt(value) {
  if (typeof value === "string") {
    const sent = SENT_RECEIPT.exec(value)?.[1];
    if (sent) return sent;
    if (/^\s*[\[{]/.test(value)) {
      try { value = JSON.parse(value); } catch { return; }
    }
  }
  if (value?.isError || value?.error || value?.result?.isError) return;
  const blocks = Array.isArray(value) ? value : value?.result?.content ?? value?.content;
  return Array.isArray(blocks) ? blocks.map((block) =>
    SENT_RECEIPT.exec(activityString(block?.content?.text ?? block?.text))?.[1]).find(Boolean)
    : undefined;
}

function activityToolDetails(update, paths) {
  const diffs = [];
  const output = [];
  let room = ACTIVITY_TEXT;
  let truncated = update.content.length > ACTIVITY_ITEMS;
  const keep = (text) => {
    const part = text.slice(0, room);
    room -= part.length;
    truncated ||= part.length < text.length;
    return part;
  };
  for (const [index, entry] of update.content.slice(0, ACTIVITY_ITEMS).entries()) {
    const location = activityString(entry?.path ?? entry?.content?.path) ||
      (update.content.length === paths.length ? paths[index] : "");
    if (entry?.type === "diff" && typeof entry.newText === "string") {
      const path = keep(location);
      const oldText = typeof entry.oldText === "string" ? keep(entry.oldText) : undefined;
      const newText = keep(entry.newText);
      diffs.push({ path, ...(oldText !== undefined && { oldText }), newText });
    } else {
      const body = entry?.content?.text ?? entry?.text;
      if (typeof body !== "string") continue;
      output.push(keep(location ? `${location}\n${body}` : body));
    }
    if (room === 0) break;
  }
  return {
    ...(diffs.length && { diffs }),
    ...(output.length && { output: output.join("\n\n") }),
    ...(truncated || room === 0 ? { truncated: true } : {}),
  };
}

// ACP replays the prompts and tool IDs in order, but may omit timestamps and receipts.
// Only timing and event IDs are stored beside the existing session binding.
class NativeTranscript {
  view = { turns: [], clipped: false };
  ordinal = 0;
  itemCount = 0;
  toolCalls = new Map();
  postConflicts = new Set();
  constructor(key, sessionId, history) {
    this.place = savedPlace(key);
    this.sessionId = sessionId;
    this.history = record(history) ? history : {};
  }

  startTurn(prompt, { startedAt = 0, ids = [], partial = false } = {}) {
    this.finishReplay();
    const turnId = `${this.sessionId}:${++this.ordinal}`;
    const turn = {
      turnId, sessionId: this.sessionId,
      channelId: this.place?.channelId ?? null, threadRootId: this.place?.root ?? null,
      triggeringEventIds: activityIds([...ids, ...(prompt?.ids ?? [])]),
      newSession: this.ordinal === 1 && !partial, config: [], startedAt, partial,
      items: prompt ? [{ id: `${turnId}:prompt`, at: startedAt, ...prompt.item }] : [],
    };
    this.turn = turn;
    this.promptIds = prompt?.ids ?? [];
    this.itemNumber = 0;
    this.lastChunk = undefined;
    this.toolCalls.clear();
    this.postConflicts.clear();
    this.itemCount += turn.items.length;
    this.publish([...this.view.turns, turn]);
  }

  publish(turns) {
    let { clipped } = this.view;
    while (turns.length > NATIVE_ACTIVITY_TURNS || this.itemCount > NATIVE_ACTIVITY_ITEMS) {
      this.itemCount -= turns.shift().items.length;
      clipped = true;
    }
    this.view = { turns, clipped };
  }

  change(fields) {
    this.turn = { ...this.turn, ...fields };
    this.publish([...this.view.turns.slice(0, -1), this.turn]);
  }

  put(item, index = -1, ids = []) {
    const items = this.turn.items.slice();
    if (index >= 0) {
      if (!ids.length && jsonKey(items[index]) === jsonKey(item)) return false;
      items[index] = item;
    } else {
      items.push(item);
      this.itemCount++;
    }
    let partial = this.turn.partial;
    if (items.length > ACTIVITY_ITEMS) {
      this.toolCalls.delete(items.shift().id);
      this.itemCount--;
      partial = true;
    }
    this.change({ items, partial, triggeringEventIds: ids.length
      ? activityIds([...this.turn.triggeringEventIds, ...ids]) : this.turn.triggeringEventIds });
    return true;
  }

  finish(outcome, at) {
    if (!this.turn || this.turn.outcome) return;
    const endedAt = at && this.turn.startedAt && at >= this.turn.startedAt ? at : undefined;
    this.change({ outcome, ...(endedAt && { endedAt }) });
  }

  flushPrompt() {
    if (!this.prompt) return;
    const { reader, at } = this.prompt;
    this.prompt = undefined;
    this.startTurn(reader.finish(), { startedAt: at });
  }

  finishReplay() {
    if (!this.turn || this.turn.outcome) return;
    const prior = this.replayedMetadata();
    const { startedAt } = this.turn;
    const from = activityTime(prior?.startedAt) || startedAt;
    if (prior) {
      this.change({
        startedAt: from,
        triggeringEventIds: activityIds([...this.turn.triggeringEventIds, ...(Array.isArray(prior.ids) ? prior.ids : [])]),
        items: this.turn.items.map((item) => item.type === "prompt" && !item.at && from ? { ...item, at: from } : item),
      });
    }
    const outcome = ["ended", "stopped", "error"].includes(prior?.outcome) ? prior.outcome : "unknown";
    this.finish(outcome, activityTime(prior?.endedAt));
  }

  replayedMetadata() {
    const prior = this.history[this.turn?.turnId];
    if (!record(prior)) return;
    if (prior.source && this.promptIds.length && !this.promptIds.includes(prior.source)) return;
    return prior;
  }

  finishLoad() {
    this.flushPrompt();
    this.finishReplay();
  }

  savedMetadata() {
    const { turn } = this;
    if (!turn?.outcome) return this.history;
    const ids = turn.triggeringEventIds;
    const replies = turn.items.filter((item) => item.posted && item.messageId)
      .map((item) => [item.id, item.messageId]);
    const entries = Object.entries({ ...this.history, [turn.turnId]: {
      startedAt: turn.startedAt, endedAt: turn.endedAt, outcome: turn.outcome,
      ids, source: ids[0], replies: Object.fromEntries(replies),
    } });
    let used = 0;
    const kept = [];
    for (const entry of entries.slice(-ACTIVITY_ITEMS).reverse()) {
      used += JSON.stringify(entry).length;
      if (used > ACTIVITY_METADATA) break;
      kept.unshift(entry);
    }
    this.history = Object.fromEntries(kept);
    return this.history;
  }

  record(update, bridgeName, liveTarget) {
    const kind = update?.sessionUpdate;
    const at = activityTime(update?._meta?.timestamp ?? update?.timestamp);
    const text = update?.content?.type === "text" ? activityString(update.content.text) : "";
    if (kind === "user_message_chunk") {
      if (bridgeName || !text) return false;
      const messageId = activityString(update.messageId);
      if (this.prompt) {
        // An unanswered request can be immediately followed by the next one.
        // Antigravity replays the framed prompts without message IDs.
        const nextPrompt = messageId && this.prompt.messageId ? messageId !== this.prompt.messageId
          : this.prompt.reader.startsNextTurn(text);
        if (nextPrompt) this.flushPrompt();
      }
      this.prompt ??= { reader: new ActivityPrompt(), at, messageId };
      this.prompt.at ||= at;
      this.prompt.messageId ||= messageId;
      this.prompt.reader.append(text);
      return false;
    }
    const tool = (kind === "tool_call" || kind === "tool_call_update") &&
      typeof update.toolCallId === "string" && update.toolCallId.length > 0 && update.toolCallId.length <= 1000;
    const chunk = kind === "agent_message_chunk" ? "message" : kind === "agent_thought_chunk" ? "thought" : undefined;
    const plan = kind === "plan" && Array.isArray(update.entries);
    const notice = ["notice", "status", "session_notice"].includes(kind) &&
      (text || activityString(update.message) || activityString(update.text) || activityString(update.status));
    if (!tool && !(chunk && text) && !plan && !notice) return false;
    this.flushPrompt();
    if (!this.turn) this.startTurn(undefined, { partial: true });
    if (chunk) {
      const previous = this.turn.items.at(-1);
      const messageId = activityString(update.messageId) || undefined;
      if (this.lastChunk === previous && previous?.type === chunk && previous.messageId === messageId) {
        const item = { ...previous, text: (previous.text + text).slice(0, ACTIVITY_TEXT) };
        this.lastChunk = item;
        return this.put(item, this.turn.items.length - 1);
      }
      const item = { id: `${this.turn.turnId}:${++this.itemNumber}`, at, type: chunk,
        text: text.slice(0, ACTIVITY_TEXT), ...(messageId && { messageId }) };
      this.lastChunk = item;
      return this.put(item);
    }
    this.lastChunk = undefined;
    if (tool) return this.recordTool(update, bridgeName, at, liveTarget);
    const base = { id: `${this.turn.turnId}:${++this.itemNumber}`, at };
    return this.put(plan ? { ...base, type: "plan", entries: update.entries.slice(0, ACTIVITY_ITEMS)
      .filter((entry) => typeof entry?.content === "string")
      .map(({ content, status }) => ({ content: content.slice(0, 1000), status: activityString(status) })) }
      : { ...base, type: "status", text: notice.slice(0, ACTIVITY_TEXT) });
  }

  recordTool(update, bridgeName, when, liveTarget) {
    const { toolCallId } = update;
    const id = `${this.turn.turnId}:tool:${toolCallId}`;
    const index = this.turn.items.findIndex((item) => item.id === id);
    const previous = this.toolCalls.get(id);
    const state = previous ?? { id, type: "tool", toolCallId, at: 0, title: "", kind: "other",
      status: "", input: "", output: "", diffs: [], paths: [], truncated: false };
    const status = TOOL_STATUSES.has(update.status) ? update.status : state.status;
    const terminal = ["completed", "failed", "cancelled"].includes(status);
    const buzz = bridgeName ? liveTarget : buzzActivityTarget(mcpRoute(update));
    const name = activityString(update.name);
    const title = buzz?.tool || state.title || name || activityString(update.title);
    const paths = [...new Set([...state.paths, ...(Array.isArray(update.locations)
      ? update.locations.slice(0, ACTIVITY_ITEMS).map((loc) => activityString(loc?.path).slice(0, 1000)).filter(Boolean) : [])])].slice(0, ACTIVITY_ITEMS);
    const at = state.at || (update.sessionUpdate === "tool_call" && !terminal ? when : 0);
    const completedAt = terminal && at ? state.completedAt ?? (when >= at ? when : undefined) : undefined;
    const { origin: previousOrigin, post: priorPost, failed, receipt, completedAt: _completedAt, ...fields } = state;
    const post = activityPost(update, buzz, priorPost, this.postConflicts);
    let origin = previousOrigin;
    if (buzz || name.startsWith("mcp_") || name === "call_mcp_tool") origin = "mcp";
    else if (!origin && (name || update.sessionUpdate === "tool_call")) origin = "acp";
    const details = origin !== "acp" ? { output: "", diffs: [], truncated: false }
      : Array.isArray(update.content) ? activityToolDetails(update, paths) : {};
    const tool = { ...fields, ...details, title: title.slice(0, 1000), at, status, paths,
      kind: activityString(update.kind) || state.kind, ...(completedAt && { completedAt }) };
    const body = post?.text || (post?.file ? "Posted a file to Buzz." : undefined);
    const isError = failed || activityToolError(update.rawOutput);
    const postedId = body && (activityReceipt(update.rawOutput) || activityReceipt(update.content) ||
      receipt || (!bridgeName && activityEventId(this.replayedMetadata()?.replies?.[id])));
    this.toolCalls.set(id, { ...tool, origin, post, failed: isError, receipt: postedId });
    if (body?.trim() && status === "completed" && !isError) {
      const displayed = this.turn.items[index];
      return this.put({
        id, at: completedAt || (displayed?.posted ? displayed.at : 0) || when || at,
        type: "message", text: body.slice(0, ACTIVITY_TEXT), posted: true,
        ...(postedId && { messageId: postedId }),
      }, index, postedId && !this.turn.triggeringEventIds.includes(postedId) ? [postedId] : []);
    }
    return this.put(isError ? { ...tool, status: "failed" } : tool, index);
  }
}

async function untilAbort(task, signal) {
  let stop;
  try {
    const stopped = new Promise((_, reject) => {
      stop = () => reject(signal.reason);
      signal.addEventListener("abort", stop, { once: true });
      if (signal.aborted) stop();
    });
    return await Promise.race([task, stopped]);
  } finally { signal.removeEventListener("abort", stop); }
}

async function acquireResource(pending, signal, close, trackLate) {
  if (!signal) return pending;
  try {
    const resource = await untilAbort(pending, signal);
    signal.throwIfAborted();
    return resource;
  } catch (error) {
    // The host call can still return a handle after the standalone turn exits.
    if (signal.aborted) {
      const cleanup = pending.then(close, () => {});
      if (trackLate) trackLate(cleanup);
      else void cleanup.catch(() => {});
    }
    throw error;
  }
}

// A Buzz send can finish publishing after its MCP connection closes.
async function waitForFinal(call, signal) {
  if (call) await untilAbort(call, signal).catch(() => {});
}

const usageMember = ({ key, pubkey }) => typeof key === "string" && USAGE_AGENT_KEY.test(key) && key.slice(0, 64) === pubkey;
const usageId = (id) => typeof id === "string" && USAGE_SESSION_ID.test(id);
const usageTime = (value) => Number.isSafeInteger(value) && value >= 0;
const usageTitle = (value) => typeof value === "string" && value.length <= 256 && value.trim() ? value : undefined;
const usageWake = (value) => typeof value === "string" && USAGE_WAKE.test(value) ? value : undefined;
const usagePlace = (channelId, root, title) => typeof channelId === "string" && channelId && channelId.length <= 128 &&
  !/[\/\s\x00-\x1f]/.test(channelId) && (root === undefined || /^[0-9a-f]{64}$/.test(root))
  ? { channelId, ...(root && { root }), ...(usageTitle(title) && { title }) } : undefined;

// Keep one value per membership and day. Refresh an ongoing conversation on
// its first turn each day so a reset can still find its recent usage.
function usageStarts(store) {
  const prefix = (key) => `${USAGE_STARTS}${key}/`;
  const buckets = (key) => (store?.keys?.() ?? []).filter((name) => name.startsWith(prefix(key)) && /^\d{1,9}$/.test(name.slice(prefix(key).length)));
  function read(name) {
    let rows;
    try { rows = JSON.parse(store.get(name) ?? "null"); } catch { return []; }
    return Array.isArray(rows) ? rows.filter((row) => row && usageId(row.id) && usageTime(row.at)) : [];
  }
  function list(key, now = Date.now()) {
    const cutoff = now - USAGE_KEEP;
    const sessions = new Map();
    for (const row of buckets(key).flatMap(read)) {
      if (row.at >= cutoff && row.at > (sessions.get(row.id)?.at ?? -1)) sessions.set(row.id, row);
    }
    return [...sessions.values()];
  }
  return {
    list,
    otherRoots(key) {
      const cutoff = Date.now() - USAGE_KEEP;
      return (store?.keys?.() ?? []).filter((name) => name.startsWith(USAGE_STARTS) && !name.startsWith(prefix(key)))
        .flatMap(read).filter(({ at }) => at >= cutoff).map(({ id }) => id);
    },
    async record(agent, id, { place, wake }, now) {
      if (!store?.set || !usageMember(agent) || !usageId(id)) return false;
      const day = Math.floor(now / USAGE_DAY);
      const name = prefix(agent.key) + day;
      const today = read(name);
      if (today.some((row) => row.id === id)) return true;
      let startedAt = now;
      for (const previous of buckets(agent.key).flatMap(read)) {
        if (previous.id !== id) continue;
        startedAt = Math.min(startedAt, usageTime(previous.startedAt) ? previous.startedAt : previous.at);
      }
      const row = { id, at: now, startedAt, ...(place ?? (usageWake(wake) ? { wake } : {})) };
      // set updates the local copy synchronously, including while its save is pending.
      await store.set(name, JSON.stringify([...today, row]));
      for (const old of buckets(agent.key)) {
        const end = (Number(old.slice(prefix(agent.key).length)) + 1) * USAGE_DAY;
        if (end <= now - USAGE_KEEP) await store.set(old, null);
      }
      return true;
    },
  };
}

// Limit native reads across dashboard requests. A cancelled call lets its
// reader return immediately, while its slot stays held until the I/O settles.
function usageFileReads() {
  let running = 0;
  const waiting = [];
  const admit = () => {
    while (running < USAGE_READERS && waiting.length) waiting.shift()();
  };
  return async (signal, operation) => {
    signal.throwIfAborted();
    let start;
    const work = new Promise((resolve, reject) => {
      start = () => {
        running++;
        void Promise.resolve().then(() => {
          signal.throwIfAborted();
          return operation();
        }).then(resolve, reject).finally(() => { running--; admit(); });
      };
      waiting.push(start);
      admit();
    });
    try {
      const result = await untilAbort(work, signal);
      signal.throwIfAborted();
      return result;
    } finally {
      const pending = waiting.indexOf(start);
      if (pending >= 0) waiting.splice(pending, 1);
    }
  };
}

function usageRows() {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const observations = new Map();
  const gaps = new Set();
  const childHints = new Set();
  let tail = "", skipping = false, first = Infinity, last = -Infinity, delegates = false;
  function read(line) {
    if (!line.trim()) return;
    let row;
    try { row = JSON.parse(line); } catch { gaps.add("Malformed transcript record"); return; }
    const at = typeof row?.created_at === "string" ? Date.parse(row.created_at) : NaN;
    if (!usageTime(at)) { gaps.add("Transcript record has no valid timestamp"); return; }
    first = Math.min(first, at);
    last = Math.max(last, at);
    // Older hosts can look up an exact edge file but cannot list its folder.
    // The tool report supplies a candidate ID, and the edge file verifies it.
    if (row.type === "GENERIC" && row.source === "MODEL" && typeof row.content === "string") {
      const id = /(?:^|\n)Created the following subagent:\r?\n\{\s*"conversationId":\s*"([0-9a-f-]{36})"/.exec(row.content)?.[1];
      if (usageId(id)) childHints.add(id);
    }
    if (row.type !== "PLANNER_RESPONSE") return;
    delegates ||= Array.isArray(row.tool_calls) && row.tool_calls.some((tool) => USAGE_DELEGATION_TOOLS.has(tool?.name));
    if ((row.status !== undefined && row.status !== "DONE") || !usageTime(row.step_index) || !usageTitle(row.model)) {
      gaps.add("Planner record is incomplete");
      return;
    }
    const tokens = {};
    for (const [field, count] of [["input", row.input_tokens], ["output", row.output_tokens], ["cacheRead", row.cache_read_tokens]]) {
      if (usageTime(count)) tokens[field] = count;
      else if (count !== undefined) gaps.add("Planner token count is invalid");
    }
    const observation = { at, model: row.model, tokens };
    const earlier = observations.get(row.step_index);
    if (!earlier) observations.set(row.step_index, observation);
    else if (JSON.stringify(earlier) !== JSON.stringify(observation)) gaps.add("Conflicting transcript records");
  }
  return {
    append(bytes) {
      const text = decoder.decode(bytes, { stream: true });
      let start = 0;
      while (start < text.length) {
        const newline = text.indexOf("\n", start);
        const end = newline < 0 ? text.length : newline;
        if (!skipping) {
          if (tail.length + end - start > USAGE_PAGE) {
            tail = "";
            skipping = true;
            gaps.add("Transcript record exceeds the line limit");
          } else tail += text.slice(start, end);
        }
        if (newline < 0) break;
        if (!skipping) read(tail);
        tail = "";
        skipping = false;
        start = newline + 1;
      }
    },
    finish() {
      try { tail += decoder.decode(); } catch { gaps.add("Unfinished transcript record"); }
      if (skipping || tail.length) gaps.add("Unfinished transcript record");
      return { observations: [...observations.values()], gaps, first, last, delegates, childHints };
    },
  };
}

const usagePath = (path) => path.replaceAll("\\", "/").replace(/\/$/, "");
const missingUsagePath = (error) => /(?:No such file|os error [23]\)$)/i.test(error?.message ?? "");

function sameUsageFile(before, after) {
  return before && after && before.fileId === after.fileId && before.size === after.size &&
    before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs;
}

function usageStamp(stat) {
  if (!stat || !usageTime(stat.size) || typeof stat.fileId !== "string" || !stat.fileId ||
      !Number.isFinite(stat.mtimeMs) || stat.mtimeMs <= 0 || !Number.isFinite(stat.ctimeMs) || stat.ctimeMs <= 0) return;
  const { fileId, size, mtimeMs, ctimeMs } = stat;
  return { fileId, size, mtimeMs, ctimeMs };
}

// Keep only completed file parses and verified edge stamps. Membership, tree
// ownership, visibility and the time window are evaluated on every request.
function usageCache() {
  const entries = new Map();
  let records = 0;
  function remove(key) {
    records -= entries.get(key)?.count ?? 0;
    entries.delete(key);
  }
  return {
    get: (key) => entries.get(key),
    update(key, transcript, edges) {
      remove(key);
      if (!transcript && !edges.size) return;
      const count = edges.size + (transcript ? transcript.result.observations.length + transcript.result.childHints.size : 0);
      if (count > USAGE_CACHE_RECORDS) return;
      entries.set(key, { transcript, edges, count });
      records += count;
      while (entries.size > USAGE_CACHE_SESSIONS || records > USAGE_CACHE_RECORDS) remove(entries.keys().next().value);
    },
  };
}

function usageReader(host, runtime, agents) {
  const readFile = usageFileReads();
  const cache = usageCache();
  const canCheckFiles = typeof host.readLink === "function" || typeof host.listFiles === "function";
  const paged = canCheckFiles && typeof host.readFilePage === "function";
  async function checkDirectory(path, io) {
    const resolved = await io(() => host.resolveDirectory(path, { create: false }));
    if (usagePath(resolved) !== path) throw new Error("Unexpected transcript directory");
  }
  async function checkFile(path, io) {
    const split = path.lastIndexOf("/");
    const folder = path.slice(0, split);
    await checkDirectory(folder, io);
    if (typeof host.readLink === "function") {
      if (await io(() => host.readLink(path)) === null) return;
    } else if (typeof host.listFiles === "function") {
      const files = await io(() => host.listFiles(folder, { suffix: path.slice(split + 1) }));
      if (files.some((file) => usagePath(file.path) === path)) return;
    } else return; // Older Desktop builds can verify only the directory.
    throw new Error("Could not verify transcript file path");
  }
  async function transcript(directory, io, signal, cached) {
    const path = `${directory}/logs/transcript.jsonl`;
    const rows = usageRows();
    const gaps = [];
    let before, hit, checked = false, changed = false;
    try {
      await checkFile(path, io);
      checked = true;
      before = host.stat ? await io(() => host.stat(path)) : undefined;
      const limit = paged ? USAGE_FILE : USAGE_LEGACY_FILE;
      if (sameUsageFile(cached?.stamp, before)) hit = cached;
      else if (before?.size > limit) gaps.push("Transcript exceeds the file size limit");
      else if (paged) {
        let offset = 0, size = before?.size;
        do {
          const end = Math.min(offset + USAGE_PAGE, size ?? Infinity);
          if (before || offset) await checkFile(path, io);
          const page = await io(() => host.readFilePage(path, offset, end));
          if (!usageTime(page.size) || !(page.bytes instanceof Uint8Array)) throw new Error("Invalid transcript page");
          size ??= page.size;
          if (size > limit) { gaps.push("Transcript exceeds the file size limit"); break; }
          if (page.size !== size || page.bytes.length !== Math.min(end, size) - offset) {
            changed = true;
            break;
          }
          rows.append(page.bytes);
          offset += page.bytes.length;
        } while (offset < size);
      } else {
        if (before) await checkFile(path, io);
        const bytes = await io(() => host.readFile(path));
        if (bytes.length > limit) gaps.push("Transcript exceeds the file size limit");
        else if (before && bytes.length !== before.size) changed = true;
        else for (let offset = 0; offset < bytes.length; offset += USAGE_PAGE) {
          signal.throwIfAborted();
          rows.append(bytes.subarray(offset, offset + USAGE_PAGE));
        }
      }
    } catch (error) {
      signal.throwIfAborted();
      gaps.push(error?.message === `${path} is larger than 50 MB` ? "Transcript exceeds the file size limit" : "Transcript could not be read");
    }
    if (checked) {
      try { await checkFile(path, io); }
      catch { signal.throwIfAborted(); changed = true; }
    }
    if (before && !changed) {
      const after = await io(() => host.stat(path)).catch(() => undefined);
      signal.throwIfAborted();
      changed = !sameUsageFile(before, after);
    }
    if (changed) {
      gaps.push("Transcript changed during the read");
    } else if (hit) return hit;
    const result = (changed ? usageRows() : rows).finish();
    for (const gap of gaps) result.gaps.add(gap);
    // Parse gaps belong to the bytes. I/O failures must be retried.
    return { result, stamp: canCheckFiles && !gaps.length ? usageStamp(before) : undefined };
  }

  async function children(directory, hints, io, signal, cached) {
    const folder = `${directory}/subagents`;
    const stamps = new Map();
    let names;
    try {
      await checkDirectory(folder, io);
      if (host.listEntries) {
        // The native immediate listing refuses links in the entire directory path.
        names = await io(() => host.listEntries(folder));
      } else if (host.listFiles) {
        const files = await io(() => host.listFiles(folder, { suffix: ".json" }));
        names = files.map(({ path }) => usagePath(path)).filter((path) => path.startsWith(`${folder}/`))
          .map((path) => path.slice(folder.length + 1)).filter((name) => !name.includes("/"));
      } else names = [...hints].map((id) => `${id}.json`);
      if (!names.length) return { ids: [], stamps };
    } catch (error) {
      signal.throwIfAborted();
      return { ids: [], stamps, gap: !missingUsagePath(error) && error?.message !== `Could not find ${folder}` };
    }
    const ids = [], edges = [...new Set(names.filter((name) => name.endsWith(".json")))].sort();
    let gap = edges.length >= USAGE_TREE_LIMIT;
    for (const name of edges.slice(0, USAGE_TREE_LIMIT)) {
      const id = name.slice(0, -5);
      if (!USAGE_SESSION_ID.test(id)) { gap = true; continue; }
      const path = `${folder}/${name}`;
      try {
        await checkFile(path, io);
        const before = host.stat ? await io(() => host.stat(path)) : undefined;
        if (before?.size > USAGE_EDGE) throw new Error("Large subagent record");
        if (host.stat) await checkFile(path, io);
        const stamp = canCheckFiles && usageStamp(before);
        if (!sameUsageFile(cached?.get(id), stamp)) {
          const bytes = await io(() => host.readFile(path));
          await checkFile(path, io);
          if (bytes.length > USAGE_EDGE || (stamp && bytes.length !== stamp.size)) throw new Error("Invalid subagent record size");
          const edge = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
          if (edge?.conversationId !== id || !usageTime(edge.spawnStepIndex)) throw new Error("Invalid subagent record");
        }
        if (stamp) {
          if (!sameUsageFile(stamp, await io(() => host.stat(path)))) throw new Error("Subagent record changed");
          stamps.set(id, stamp);
        }
        ids.push(id);
      } catch {
        signal.throwIfAborted();
        gap = true;
      }
    }
    return { ids, gap, stamps };
  }

  return async (agent, { since, signal }) => {
    signal.throwIfAborted();
    if (agent.protection) throw new SparkleError("Sparkle cannot read usage for protected agents.");
    if (!usageMember(agent)) return [];
    const candidates = new Map(runtime.usageStarts.list(agent.key).map(({ id, at, startedAt, channelId, root, title, wake }) => [id, {
      id, startedAt: usageTime(startedAt) ? startedAt : at, at, place: usagePlace(channelId, root, title), wake: usageWake(wake),
    }]));
    for (const row of runtime.activitySessions(agent.key)) {
      const id = row.binding?.id;
      if (!usageId(id)) continue;
      const old = candidates.get(id);
      candidates.set(id, { ...old, id, at: Math.max(old?.at ?? 0, usageTime(row.at) ? row.at : 0),
        place: usagePlace(row.channelId, row.root, row.label) ?? old?.place });
    }
    if (!candidates.size) return [];
    const otherRoots = new Set(runtime.usageStarts.otherRoots(agent.key));
    const prefix = STORAGE + `[${JSON.stringify(agent.key)},`;
    for (let i = 0; i < runtime.storage.length; i++) {
      const key = runtime.storage.key(i);
      if (!key?.startsWith(STORAGE) || key.startsWith(prefix)) continue;
      const id = savedBinding(runtime.storage.getItem(key))?.id;
      if (usageId(id)) otherRoots.add(id);
    }
    // An ambiguous binding cannot authorize either membership to see usage.
    for (const id of otherRoots) candidates.delete(id);
    if (!candidates.size) return [];
    const io = (operation) => readFile(signal, operation);
    let brain;
    try {
      const home = usagePath(await io(() => host.resolveDirectory("~", { create: false })));
      const path = `${home}/${USAGE_BRAIN}`;
      await checkDirectory(path, io);
      brain = path;
    } catch { signal.throwIfAborted(); }
    const queue = [...candidates.values()].sort((a, b) => a.id.localeCompare(b.id));
    const nodeReads = new Map(), claims = new Map(), trees = [];
    const readNode = async (id) => {
      const directory = `${brain}/${id}/.system_generated`;
      const key = JSON.stringify([agent.key, directory]);
      const cached = cache.get(key);
      const log = await transcript(directory, io, signal, cached?.transcript);
      const edges = await children(directory, log.result.childHints, io, signal, cached?.edges);
      cache.update(key, log.stamp ? log : undefined, edges.stamps);
      return { result: log.result, edges };
    };
    const worker = async () => {
      for (let candidate; (candidate = queue.shift());) {
        signal.throwIfAborted();
        const gaps = new Set(), records = new Map();
        const tree = brain ? new Set([candidate.id]) : new Set();
        if (!brain) gaps.add("Antigravity transcript folder is unavailable or linked");
        for (const node of tree) {
          if (!nodeReads.has(node)) nodeReads.set(node, readNode(node));
          const { result, edges } = await nodeReads.get(node);
          records.set(node, result);
          claims.set(node, (claims.get(node) ?? 0) + 1);
          if (edges.gap || (result.delegates && !edges.ids.length) || [...result.childHints].some((id) => !edges.ids.includes(id))) {
            gaps.add("Subagent records could not be verified");
          }
          for (const child of edges.ids) {
            if (otherRoots.has(child) || candidates.has(child)) { gaps.add("Subagent is also recorded as a root session"); continue; }
            if (tree.has(child)) continue;
            if (tree.size >= USAGE_TREE_LIMIT) { gaps.add("Subagent tree exceeds the session limit"); break; }
            tree.add(child);
          }
        }
        trees.push({ candidate, records, gaps });
      }
    };
    await Promise.all(Array.from({ length: Math.min(queue.length, USAGE_READERS) }, worker));
    signal.throwIfAborted();
    const snapshots = trees.flatMap(({ candidate: { id, at, startedAt, place, wake }, records, gaps }) => {
      let first = startedAt ?? Infinity, last = -Infinity;
      const observations = [];
      for (const [node, result] of records) {
        if (claims.get(node) > 1) { gaps.add("Subagent is linked to multiple session trees"); continue; }
        first = Math.min(first, result.first);
        last = Math.max(last, result.last);
        observations.push(result.observations);
        for (const gap of result.gaps) gaps.add(node === id ? gap : `Subagent: ${gap}`);
      }
      const lastAt = Number.isFinite(last) ? last : gaps.size ? at : -Infinity;
      if (lastAt < since) return [];
      return [{ id, place, wake, startedAt: Number.isFinite(first) ? first : lastAt, lastAt,
        observations: observations.flat().map((row) => ({ ...row, tokens: { ...row.tokens } })).sort((a, b) => a.at - b.at),
        gaps: [...gaps].sort() }];
    });
    const reads = agents.conversationReads?.(agent.key), projected = [];
    for (const { place, wake, ...data } of snapshots.sort((a, b) => b.lastAt - a.lastAt || a.id.localeCompare(b.id))) {
      const snapshot = { ...data, ...(wake && { wake }),
        ...(place && reads?.ownerReadable?.(place.channelId) === true && place) };
      const hash = await untilAbort(crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(snapshot))), signal);
      signal.throwIfAborted();
      const revision = [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
      projected.push({ ...snapshot, revision });
    }
    return projected;
  };
}

class Runtime {
  constructor(host, kit, storage, nativeActivity, usageIndex, usageEnabled) {
    this.host = host;
    this.kit = kit;
    this.storage = storage;
    this.nativeActivity = nativeActivity;
    this.usageStarts = usageIndex;
    this.usageEnabled = usageEnabled;
    this.jobs = new Set();
    this.lanes = new Map();
    this.warm = new Map();
    this.entries = new Set();
    this.late = new Map();
    this.retiring = new Map();
    this.listeners = new Set();
    this.revision = 0;
    this.catalogs = new Map();
    this.catalogLifetime = new AbortController();
    this.settingsDrafts = new Map();
    this.activityListeners = new Set();
    this.liveActivity = new Map();
  }

  subscribe = (listener) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  snapshot = () => this.revision;

  changed() {
    this.revision++;
    for (const listener of this.listeners) listener();
  }

  catalog(workspace, agent) {
    const key = JSON.stringify([workspace, agent?.key, agent?.pubkey]);
    const now = Date.now();
    for (const [path, entry] of this.catalogs) {
      if (entry.expires <= now) this.catalogs.delete(path);
    }
    const existing = this.catalogs.get(key);
    if (existing) return existing.reading;
    const entry = { expires: Infinity, agent: agent?.key, controller: new AbortController() };
    const signal = AbortSignal.any([this.catalogLifetime.signal, entry.controller.signal, AbortSignal.timeout(CATALOG_MS)]);
    entry.reading = readCatalog(this.host, workspace, signal, agent?.pubkey).then((catalog) => {
      entry.expires = Date.now() + CATALOG_FRESH_MS;
      return catalog;
    }, (error) => {
      if (this.catalogs.get(key) === entry) this.catalogs.delete(key);
      if (error?.name === "TimeoutError") throw timedOut();
      if (error instanceof SparkleError || this.catalogLifetime.signal.aborted) throw error;
      throw new SparkleError("Buzz could not load Antigravity models. Check the CLI and retry.");
    });
    this.catalogs.set(key, entry);
    return entry.reading;
  }

  invalidateWorkers() {
    // Let active turns finish, but never offer their processes for reuse.
    for (const entry of this.warm.values()) {
      if (entry.turn) this.forgetEntry(entry);
      else void this.closeEntry(entry).catch(() => {});
    }
  }

  credentialsRenewed(listener) {
    if (this.disposed) return () => {};
    if (!this.renewal) {
      const controller = new AbortController();
      const listeners = new Set();
      let pending;
      const check = () => {
        if (controller.signal.aborted || pending) return;
        pending = this.checkCredentials(controller.signal, listeners).finally(() => { pending = undefined; });
      };
      const timer = setInterval(check, 60_000);
      timer.unref?.();
      globalThis.window?.addEventListener("focus", check);
      this.renewal = { listeners, check, stop: () => {
        clearInterval(timer);
        globalThis.window?.removeEventListener("focus", check);
        listeners.clear();
        controller.abort(stopReason());
        this.renewal = undefined;
        return pending;
      } };
    }
    const watch = this.renewal;
    watch.listeners.add(listener);
    watch.check();
    return () => {
      if (watch.listeners.delete(listener) && !watch.listeners.size) void watch.stop();
    };
  }

  async checkCredentials(lifetime, listeners) {
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(CATALOG_MS)]);
    const acp = new Acp(this.host, { permission: () => CANCELLED_PERMISSION, update: () => {} });
    const revision = this.authRevision;
    try {
      try {
        const cwd = await untilAbort(this.host.resolveDirectory("~/.buzz", { create: false }), signal);
        signal.throwIfAborted();
        await acp.open(cwd, signal);
        await initialize(acp, signal);
        const session = await acp.request("session/new", { cwd, mcpServers: [] }, signal);
        if (typeof session?.sessionId !== "string" || !session.sessionId) return;
      } finally {
        await acp.close();
      }
    } catch (error) {
      if (!signal.aborted && revision === this.authRevision && error instanceof SignedOutError && error.newSessionRejected) {
        this.newSessionRejected = true;
      }
      return;
    }
    // Both session/load and session/prompt can fail while session/new keeps
    // succeeding. Compare the same operation on both sides of the transition.
    if (signal.aborted || revision !== this.authRevision || !this.newSessionRejected) return;
    this.newSessionRejected = false;
    this.invalidateWorkers();
    for (const listener of [...listeners]) {
      if (!listeners.has(listener)) continue;
      try { listener(); } catch { console.warn("Sparkle credential listener failed."); }
    }
  }

  async models(agent) {
    if (agent.protection) throw new SparkleError("Protected agents are unsupported.");
    const settings = config(agent.config);
    const catalog = await this.catalog(settings.workspace.trim(), agent);
    return {
      current: settings.model || catalog.current,
      models: catalog.models.map((model) => ({
        ...model,
        effort: model.efforts.some(({ id }) => id === settings.effort) ? settings.effort : model.effort,
      })),
    };
  }

  subscribeActivity = (listener) => {
    this.activityListeners.add(listener);
    return () => this.activityListeners.delete(listener);
  };

  activityChanged() { for (const listener of this.activityListeners) listener(); }

  activitySessions(agent) {
    const prefix = STORAGE + `[${JSON.stringify(agent)},`;
    const active = new Map([...this.jobs].filter((job) => job.agent === agent && job.key)
      .map((job) => [job.key, job.label]));
    const keys = new Set(active.keys());
    for (let index = 0; index < this.storage.length; index++) {
      const key = this.storage.key(index);
      if (key?.startsWith(prefix)) keys.add(key);
    }
    const sessions = [];
    for (const key of keys) {
      const place = savedPlace(key);
      if (!place) continue;
      const stored = this.storage.getItem(key);
      const binding = savedBinding(stored);
      const working = active.has(key);
      if (!binding && !working) continue;
      sessions.push({
        key, ...place, binding, stored, working,
        label: active.get(key) || (typeof binding?.label === "string" ? binding.label : ""),
        at: Number.isFinite(binding?.at) ? binding.at : 0,
      });
    }
    return sessions.sort((a, b) => b.at - a.at);
  }

  async readActivity(key, binding, signal, envAgent) {
    const controller = new AbortController();
    const admission = AbortSignal.any([signal, controller.signal]);
    const abortIfWorking = () => {
      if (this.disposed || this.isActive(key)) controller.abort(stopReason());
    };
    const unsubscribe = this.subscribe(abortIfWorking);
    const transcript = this.nativeActivity ? new NativeTranscript(key, binding.id, binding.activity) : new Transcript();
    const messages = new AgentMessages((update) => transcript.record(update));
    // The viewer owns only this connection. It never sends a prompt, cancels
    // a session, or attaches the turn's Buzz tool bridge.
    const acp = new Acp(this.host, {
      permission: () => ({ outcome: "cancelled" }),
      update: (event) => {
        if (!admission.aborted && event?.sessionId === binding.id) messages.update(event.update);
      },
    });
    try {
      abortIfWorking();
      admission.throwIfAborted();
      await acp.open(binding.cwd, admission, { envAgent });
      const hello = await acp.request("initialize", ACP_HELLO, admission);
      if (hello?.protocolVersion !== 1 || !hello.agentCapabilities?.loadSession) {
        throw new SparkleError("Antigravity CLI does not support loading saved activity.");
      }
      await acp.request("session/load", { sessionId: binding.id, cwd: binding.cwd, mcpServers: [] }, admission);
      messages.finish();
      transcript.finishLoad?.();
      return transcript.view;
    } finally {
      unsubscribe();
      await acp.close();
    }
  }

  async readNativeActivity(key, signal, envAgent) {
    signal.throwIfAborted();
    if (this.isActive(key)) return this.liveActivity.get(key)?.view;
    const binding = savedBinding(this.storage.getItem(key));
    if (binding) return this.readActivity(key, binding, signal, envAgent);
  }

  async run(delivery) {
    if (delivery.agent.protection) throw new SparkleError(`${NAME} does not support protected agents.`);
    const settings = config(delivery.config);
    const conversation = await this.kit.conversation(delivery, settings.scope);
    if (!conversation || delivery.current?.() === false) {
      delivery.workingUntil(Promise.resolve(undelivered(delivery)));
      return;
    }
    delivery.signal.throwIfAborted();
    const agent = delivery.agent.key;
    if (this.disposed || this.retiring.has(agent)) throw stopReason();
    const key = keyFor(agent, conversation.key);
    const job = { agent, key, label: conversation.where, controller: new AbortController() };
    let published;
    const answered = new Promise((resolve) => { published = resolve; });
    const previous = this.lanes.get(key);
    job.done = (previous ?? Promise.resolve()).catch(() => {}).then(async () => {
      const signal = job.controller.signal;
      signal.throwIfAborted();
      if (delivery.current?.() === false) return undelivered(delivery);
      if ([...this.jobs].some((other) => other.key === key && other.shutdown)) {
        throw new SparkleError("Antigravity CLI is still shutting down. Use Stop to retry.");
      }
      // Time spent waiting behind another turn does not count against setup.
      const deadline = previous ? AbortSignal.timeout(SETUP_MS) : delivery.signal;
      return await this.turn(delivery, settings, job, { conversation, deadline, published }) ?? { ok: true };
    }).catch(async (error) => {
      // The activity hold may already have settled on a final Buzz reply.
      if (error instanceof CleanupError) {
        await this.kit.reply(delivery.agent, conversation, error.message, { notifyOwner: true }).catch(() => {});
        throw error;
      }
      if (job.controller.signal.aborted && (error?.name === "AbortError" || error instanceof SignedOutError)) {
        return { ok: true, stopped: true };
      }
      if (error instanceof SignedOutError) return { ok: false, error: error.message, signedOut: true };
      throw error;
    }).finally(() => {
      if (!job.shutdown) this.jobs.delete(job);
      if (this.lanes.get(key) === job.done) this.lanes.delete(key);
      if (this.liveActivity.delete(key)) this.activityChanged();
      this.changed();
    });
    this.lanes.set(key, job.done);
    this.jobs.add(job);
    delivery.workingUntil(Promise.race([job.done, answered]));
    delivery.interruptible?.(async () => {
      if (this.jobs.has(job)) await this.stop([job]);
    });
    this.changed();
  }

  async runOnce({ delivery, signal: lifetime, prompt, key }) {
    try {
      if (delivery.agent.protection) throw new SparkleError(`${NAME} does not support protected agents.`);
      if (this.disposed || this.retiring.has(delivery.agent.key)) throw stopReason();
      lifetime.throwIfAborted();
      if (delivery.current?.() === false) return { ok: true };

      const job = { agent: delivery.agent.key, controller: new AbortController() };
      // Buzz holds the Interest's lane until this handler returns. Keep the
      // standalone signal and the process alive through cleanup, even after a report.
      const signal = AbortSignal.any([lifetime, job.controller.signal]);
      job.done = this.turn(delivery, config(delivery.config), job, {
        stopSignal: signal, standalonePrompt: prompt, standaloneWake: key,
      }).finally(() => {
        if (!job.shutdown) this.jobs.delete(job);
        this.changed();
      });
      this.jobs.add(job);
      this.changed();
      await job.done;
      signal.throwIfAborted();
      return { ok: true };
    } catch (error) {
      const message = error instanceof SparkleError || error?.name === "AbortError" || error === lifetime.reason
        ? error?.message : undefined;
      return { ok: false, error: message || `${NAME} could not finish this turn.` };
    }
  }

  trackLate(agent, cleanup) {
    this.late.set(cleanup, agent);
    const settled = () => this.late.delete(cleanup);
    void cleanup.then(settled, settled);
  }

  idleEntry() {
    return [...this.warm.values()].find((entry) => entry.ready && !entry.turn && !this.lanes.has(entry.key));
  }

  async stopIdle() {
    const entry = !this.disposed && this.idleEntry();
    if (!entry) return false;
    // closeEntry removes the worker synchronously. A new turn waits for
    // teardown, but the host needs only process exit, not MCP closure.
    const closing = this.closeEntry(entry);
    await untilAbort(Promise.race([entry.acp.exited, closing]), AbortSignal.timeout(9_000));
    return true;
  }

  forgetEntry(entry) {
    clearTimeout(entry.timer);
    if (this.warm.get(entry.key) === entry) this.warm.delete(entry.key);
  }

  closeEntry(entry, cancel = false) {
    this.forgetEntry(entry);
    entry.retired = true;
    entry.turn = undefined;
    if (entry.closing) return entry.closing;
    const { acp, bridge } = entry;
    const closeProcess = async () => {
      if (cancel) await acp.cancel(entry.id).catch(() => {});
      if (entry.id && entry.capabilities?.sessionCapabilities?.close && !acp.failure && !acp.promptId) {
        await acp.request("session/close", { sessionId: entry.id }, AbortSignal.timeout(STOP_MS), STOP_MS).catch(() => {});
      }
      await acp.close();
    };
    const closeBridge = async () => {
      if (!bridge) return;
      try {
        await untilAbort(bridge.close().then(() => bridge.closed), AbortSignal.timeout(CLOSE_MS));
      } catch { throw new CleanupError(`Buzz could not close the tool connection for ${NAME}.`); }
    };
    const release = () => {
      this.entries.delete(entry);
      for (const job of this.jobs) {
        if (job.shutdown?.entry !== entry) continue;
        job.shutdown = undefined;
        this.jobs.delete(job);
      }
      this.changed();
    };
    const result = Promise.allSettled([closeProcess(), closeBridge()]).then((results) => {
      const failure = results.find(({ status }) => status === "rejected");
      if (!failure) release();
      else {
        // "kill" and "close" are requests. Capacity is freed only on host confirmation.
        void Promise.all([acp.exited, bridge?.closed]).then(release, () => {});
        throw failure.reason;
      }
    }).finally(() => { entry.closing = undefined; });
    entry.closing = result;
    return result;
  }

  loseEntry(entry, failure) {
    if (entry.retired) return;
    entry.lost.abort(failure);
    // Startup still owns teardown until it has installed both host handles.
    if (entry.ready) void this.closeEntry(entry).catch(() => {});
  }

  showActivity(entry) {
    if (!entry.transcript || this.liveActivity.get(entry.key) === entry.transcript) return;
    this.liveActivity.set(entry.key, entry.transcript);
    this.activityChanged();
  }

  keepEntry(entry) {
    this.warm.delete(entry.key);
    this.warm.set(entry.key, entry);
    this.startIdleTimer(entry);
  }

  startIdleTimer(entry) {
    entry.timer = setTimeout(() => {
      if (this.warm.get(entry.key) !== entry || entry.turn) return;
      if (this.lanes.has(entry.key)) this.startIdleTimer(entry);
      else void this.closeEntry(entry).catch(() => {});
    }, IDLE_MS);
    entry.timer?.unref?.();
  }

  async openEntry(job, turn, inputs, signal) {
    const { cwd, saved, definitions, fingerprint, reserved, renderStanding, beforeSession } = inputs;
    const { key, agent } = job;
    const names = new Set(reserved);
    const entry = {
      key, agent, cwd, fingerprint, turn, lost: new AbortController(), id: saved?.id,
      name: serverName("buzz_", names), external: attachExternal(definitions, names),
      transcript: !key ? undefined : !this.nativeActivity ? new Transcript()
        : saved ? new NativeTranscript(key, saved.id, saved.activity) : undefined,
    };
    if (!this.nativeActivity) this.showActivity(entry);
    entry.messages = new AgentMessages((update) => entry.turn?.update(update, entry));
    const acp = entry.acp = new Acp(this.host, {
      configOptions: (options) => this.applyOptions(entry, options),
      permission: (request, reply) => !entry.retired && entry.turn
        ? entry.turn.permission(request, entry, reply) : CANCELLED_PERMISSION,
      update: (event) => {
        if (entry.retired || !entry.id || event?.sessionId !== entry.id || entry.lost.signal.aborted) return;
        const { update } = event;
        if (!entry.replaying) {
          if (update?.sessionUpdate === "current_mode_update") entry.approvalMode = update.currentModeId;
          else if (update?.sessionUpdate === "config_option_update") this.applyOptions(entry, update.configOptions);
        }
        if (entry.replaying || acp.promptPending) entry.messages.update(update);
      },
    });
    this.entries.add(entry);
    const idle = key && this.warm.size >= WARM_LIMIT ? this.idleEntry() : undefined;
    const room = idle && this.closeEntry(idle);
    if (key && this.warm.size < WARM_LIMIT) this.warm.set(key, entry);
    const setup = AbortSignal.any([signal, entry.lost.signal]);
    const track = (cleanup) => this.trackLate(agent, cleanup);
    let list;
    const listing = new Promise((resolve) => { list = resolve; });
    try {
      if (room) await untilAbort(room, setup);
      setup.throwIfAborted();
      const pending = this.host.serveMcp((message) => {
        if (entry.retired || setup.aborted && !entry.ready) throw new SparkleError("This Buzz tool session has ended.");
        if (message?.method === "tools/list") {
          list();
          return { jsonrpc: "2.0", id: message.id, result: { tools: BUZZ_BRIDGE_TOOLS } };
        }
        if (entry.initializeMcp && !acp.promptPending && message?.method !== "tools/call") {
          return entry.initializeMcp(message);
        }
        const active = entry.turn;
        if (!acp.promptPending || !active) throw new SparkleError("This Buzz turn is not accepting tool calls.");
        active.inFlight++;
        return active.call(message).finally(() => { active.inFlight--; });
      });
      const bridge = entry.bridge = await acquireResource(pending, setup, async (server) => {
        await server.close();
        await server.closed;
      }, track);
      entry.initializeMcp = turn.tool;
      void bridge.closed.then(() => this.loseEntry(entry, new SparkleError("The Buzz tool bridge closed. Try again.")));
      setup.throwIfAborted();
      await acp.open(cwd, setup, { envAgent: inputs.envAgent, trackLate: track, makeRoom: { signal: setup } });
      void acp.exited.then(() => this.loseEntry(entry, acp.failure), () => this.loseEntry(entry, acp.failure));
      entry.capabilities = await initialize(acp, setup);
      entry.append = entry.capabilities._meta?.antigravity?.systemPrompt?.append === true;
      if (beforeSession && !await beforeSession(setup)) {
        await this.closeEntry(entry);
        return undefined;
      }
      const standing = renderStanding(entry.name);
      const buzz = { type: "http", name: entry.name, url: bridge.url, headers: bridge.headers };
      entry.replaying = Boolean(saved);
      const session = await acp.request(saved ? "session/load" : "session/new", {
        cwd, mcpServers: [buzz, ...entry.external.servers], ...(saved && { sessionId: saved.id }),
        ...(entry.append && { _meta: { antigravity: { systemPrompt: { append: standing } } } }),
      }, setup);
      entry.messages.finish();
      entry.replaying = false;
      entry.id = saved?.id ?? session?.sessionId;
      if (typeof entry.id !== "string" || !entry.id) throw new SparkleError("Antigravity CLI returned no session ID.");
      if (key && this.nativeActivity) {
        entry.transcript ??= new NativeTranscript(key, entry.id);
        entry.transcript.finishLoad();
        this.showActivity(entry);
      }
      this.applyOptions(entry, session?.configOptions);
      const defaults = saved?.defaults;
      entry.defaults = {
        model: typeof defaults?.model === "string" ? defaults.model : modelSelection(entry.options).defaultModel,
        efforts: Object.assign(Object.create(null), record(defaults?.efforts) ? defaults.efforts : undefined),
      };
      const model = selection(entry.options, "model")?.current;
      const effort = selection(entry.options, "thought_level")?.current;
      if (model && effort && !Object.hasOwn(entry.defaults.efforts, model)) entry.defaults.efforts[model] = effort;
      entry.standing = standing;
      // The initial listing may trail the session RPC. Wait before prompting.
      entry.listing = listing;
      setup.throwIfAborted();
      entry.ready = true;
      entry.initializeMcp = undefined;
      return entry;
    } catch (error) {
      try { await this.closeEntry(entry); }
      catch (cleanup) {
        if (this.entries.has(entry)) job.shutdown = { entry, close: () => this.closeEntry(entry) };
        throw cleanup;
      }
      if (setup.aborted && !signal.aborted) throw new SetupConnectionError(setup.reason);
      if (HOST_LIMITS.has(error?.message ?? error)) throw new CapacityError(error?.message ?? error);
      throw error;
    }
  }

  applyOptions(entry, options) {
    entry.options = options;
    entry.approvalMode = selection(options, "mode")?.current;
  }

  async choose(entry, delivery, settings, signal) {
    const { acp, id } = entry;
    const mode = selection(entry.options, "mode");
    const requestedMode = settings.acceptWorkspaceEdits ? "accept-edits" : "default";
    if (!mode?.choices.some(({ id }) => id === requestedMode)) {
      const name = settings.acceptWorkspaceEdits ? "Accept workspace edits" : "Default";
      throw new SparkleError(`Antigravity CLI does not offer the ${name} approval mode. Check your Antigravity CLI version.`);
    }
    // The CLI may restore an approval mode from history. Apply the runner preference.
    await setSelection(acp, id, mode, requestedMode, signal);
    const chooseModel = async (model) => {
      const available = modelSelection(entry.options);
      if (!available.choices.some(({ id }) => id === model)) {
        throw new ModelUnavailableError(model);
      }
      if (available.current !== model) await setSelection(acp, id, available, model, signal);
    };
    const available = modelSelection(entry.options);
    const baseline = settings.model || (available.choices.some(({ id }) => id === entry.defaults.model)
      ? entry.defaults.model : available.defaultModel);
    // Capture the CLI effort for the Identity model before a composer override can change it.
    if ((delivery.model || delivery.effort) && !settings.effort && !Object.hasOwn(entry.defaults.efforts, baseline) &&
        available.choices.some(({ id }) => id === baseline)) {
      await chooseModel(baseline);
      entry.defaults.efforts[baseline] = selection(entry.options, "thought_level")?.current ?? "";
    }
    const model = delivery.model || baseline;
    await chooseModel(model);
    const thinking = selection(entry.options, "thought_level");
    if (!Object.hasOwn(entry.defaults.efforts, model)) entry.defaults.efforts[model] = thinking?.current ?? "";
    const effort = delivery.effort || settings.effort || entry.defaults.efforts[model];
    if (effort && thinking?.choices.some(({ id }) => id === effort)) {
      if (thinking.current !== effort) await setSelection(acp, id, thinking, effort, signal);
    } else if (delivery.effort) {
      throw new SparkleError("The selected thinking level is unavailable for this model. Refresh the choices in the composer.");
    } else if (!delivery.model && delivery.synced?.effort) {
      throw new SparkleError("The synced thinking level is unavailable for this model on this device. Choose an available Thinking level in Identity.");
    }
    return model;
  }

  async turn(delivery, settings, job, {
    conversation, deadline, stopSignal = job.controller.signal, published, standalonePrompt, standaloneWake,
  }) {
    const { key } = job;
    const admission = deadline ? AbortSignal.any([deadline, stopSignal]) : stopSignal;
    let entry, activeTurn, prompt, finalCall, standing, routes, saved, promptStop, model;
    let started = false, seen = false, posted = false, finalFailed = false, finalPending = false;
    let accepting = false, completed = false, failed = false, permissionDeclined = false, background = false;
    let replyText = "";
    const downloads = new Set();
    const acceptsTools = (current) => current.turn === activeTurn && accepting && !current.retired &&
      !current.lost.signal.aborted && !posted && !finalPending && !stopSignal.aborted && delivery.current?.() !== false;
    const warm = this.warm.get(key);
    if (warm) this.showActivity(warm);
    const markSeen = () => {
      if (seen) return;
      seen = true;
      delivery.acknowledged?.();
    };
    try {
      admission.throwIfAborted();
      const workspace = settings.workspace.trim();
      if (!workspace) throw new SparkleError("Enter a workspace directory in the agent settings.");
      let cwd;
      try { cwd = await untilAbort(this.host.resolveDirectory(workspace), admission); }
      catch {
        admission.throwIfAborted();
        throw new SparkleError("Buzz could not open the agent's workspace. Check the folder in agent settings.");
      }
      saved = conversation ? savedBinding(this.storage.getItem(key)) : undefined;
      const previous = this.warm.get(key);
      if (saved && saved.cwd !== cwd) {
        if (previous) await this.closeEntry(previous);
        throw new SparkleError("The workspace changed. Choose New session to work in the new folder.");
      }
      const tool = this.kit.tools(delivery.agent, conversation, {
        workspaceAccess: true,
        read: (path) => {
          stopSignal.throwIfAborted();
          entry?.lost.signal.throwIfAborted();
          return this.host.readFile(path, { cwd });
        },
      });
      const configFiles = [AGY_SETTINGS, AGY_GLOBAL_MCP, AGY_WORKSPACE_MCP];
      const [agySettings, globalMcp, workspaceMcp] = await untilAbort(Promise.all(
        configFiles.map((path) => readAgyJson(this.host, path, cwd)),
      ), admission);
      if (!agySettings || !globalMcp || (globalMcp.mcpServers != null && !record(globalMcp.mcpServers))) {
        const path = !agySettings ? AGY_SETTINGS : AGY_GLOBAL_MCP;
        if (this.warm.get(key)) await this.closeEntry(this.warm.get(key));
        throw new SparkleError(`Buzz could not read Antigravity's ${!agySettings ? "settings" : "global MCP configuration"}. Check ${path}.`);
      }
      const allowShellCommands = settings.allowShellCommands &&
        (agySettings.toolPermission === undefined || agySettings.toolPermission === "request-review");
      const allowScopedReads = scopedReadsAllowed(agySettings);
      const readMode = (current) => allowScopedReads && current.acp.scopedReadLocations &&
        CLIENT_APPROVAL_MODES.has(current.approvalMode);
      const readSignal = (current) => AbortSignal.any([
        stopSignal, current.lost.signal, AbortSignal.timeout(READ_SCOPE_MS),
      ]);
      const [catalog, instructions] = await untilAbort(Promise.all([
        tool({ jsonrpc: "2.0", id: 0, method: "tools/list" }),
        this.kit.systemPrompt(delivery, {
          scope: settings.scope, cwd, instructions: settings.instructions,
          ...(conversation && { conversation }),
        }),
      ]), admission);
      if (!Array.isArray(catalog?.result?.tools)) throw new SparkleError("Buzz could not list this turn's tools.");
      const bridgeTools = buzzCatalog(catalog.result.tools);
      const renderStanding = (name) => standingPrompt(instructions, name, bridgeTools, conversation);
      const definitions = externalMcp(agySettings, [globalMcp, workspaceMcp]);
      // Rebuild for every delivery, including warm workers. Never capture an agent's choices on the worker.
      const inherited = inheritedApproval(agySettings, [globalMcp, workspaceMcp], settings.approvedMcpServers);
      const fingerprint = jsonKey([agySettings, globalMcp, workspaceMcp]);
      const reserved = [...Object.keys(globalMcp.mcpServers ?? {}), ...Object.keys(workspaceMcp?.mcpServers ?? {})];
      const turn = activeTurn = {
        tool,
        inFlight: 0,
        call: async (message) => {
          stopSignal.throwIfAborted();
          if (!acceptsTools(entry)) {
            throw new SparkleError("This Buzz turn is not accepting tool calls.");
          }
          if (message?.method !== "tools/call") return tool(message);
          const { name: endpoint, arguments: input } = message.params ?? {};
          const error = (issue) => ({ jsonrpc: "2.0", id: message.id, result: {
            isError: true, content: [{ type: "text", text: `Buzz tool validation failed: ${issue}.` }],
          } });
          const validate = bridgeValidators.get(endpoint);
          if (!validate) return error("unknown Buzz bridge endpoint");
          const invalidInput = validate(input, "arguments");
          if (invalidInput) return error(invalidInput);
          const { tool: name, arguments: args } = input;
          const target = bridgeTools.get(name);
          if (!target) return error("tool was not advertised by this Buzz bridge");
          if (endpoint === LOOKUP) {
            markSeen();
            return { jsonrpc: "2.0", id: message.id, result: {
              content: [{ type: "text", text: JSON.stringify(target.definition) }],
            } };
          }
          const invalid = target.validate(args, "arguments");
          if (invalid) return error(invalid);
          const forwarded = { ...message, params: { ...message.params, name, arguments: args } };
          markSeen();
          if (name === "media_get" && allowScopedReads && entry.acp.scopedReadLocations) {
            const current = entry;
            // Desktop snapshots the current added tools synchronously in each
            // kit call. An added tool can shadow the built-in with the same name.
            const [listing, response] = await Promise.all([
              tool({ jsonrpc: "2.0", id: 0, method: "tools/list" }).catch(() => undefined),
              tool(forwarded),
            ]);
            const names = listing?.result?.tools;
            const builtIn = Array.isArray(names) && names.filter((item) => item?.name === "media_get").length === 1;
            const path = builtIn && downloadedMediaPath(response, forwarded.id);
            if (path && acceptsTools(current) && current.acp.promptPending) {
              const parent = await canonicalReadParent(this.host, path.parent, readSignal(current)).catch(() => undefined);
              if (parent && acceptsTools(current) && current.acp.promptPending) downloads.add(`${parent}/${path.leaf}`);
            }
            return response;
          }
          if (!BUZZ_MESSAGE_TOOLS.has(name) || args.final !== true) return tool(forwarded);
          finalPending = true;
          finalCall = Promise.resolve().then(() => {
            stopSignal.throwIfAborted();
            return tool(forwarded);
          }).then((response) => {
            if (response?.result && !response.result.isError && !response.error) {
              posted = true;
              published?.({ ok: true });
            } else finalFailed = true;
            return response;
          }, (error) => { finalFailed = true; throw error; }).finally(() => { finalPending = false; });
          return finalCall;
        },
        permission: (request, current, reply) => {
          const decide = (scopedRead) => sessionPermission(
            request, current.id, acceptsTools(current), current.name,
            CLIENT_APPROVAL_MODES.has(current.approvalMode) ? current.external.tools : undefined,
            CLIENT_APPROVAL_MODES.has(current.approvalMode) && allowShellCommands, () => { permissionDeclined = true; },
            scopedRead, CLIENT_APPROVAL_MODES.has(current.approvalMode) && inherited,
          );
          const target = scopedReadRequest(request?.toolCall);
          if (!target || !readMode(current) || !acceptsTools(current) || !current.id || current.id !== request.sessionId ||
              !Array.isArray(request.options) ||
              request.options.filter((option) => option?.kind === "allow_once").length !== 1 ||
              !permissionChoice(request.options, "allow_once")) return decide();
          const complete = (allowed) => reply(acceptsTools(current) && readMode(current) && current.id === request.sessionId &&
            current.acp.promptPending ? decide(allowed) : CANCELLED_PERMISSION);
          void scopedReadAllowed(this.host, target, downloads, readSignal(current)).then(complete, () => complete(false))
            .catch(() => reply(CANCELLED_PERMISSION));
        },
        update: (update, current) => {
          if (stopSignal.aborted) return;
          const route = accepting && mcpRoute(update);
          const target = buzzActivityTarget(route, current.name, bridgeTools);
          if (current.transcript?.record(update, accepting ? current.name : undefined, target) && !this.nativeActivity) {
            this.activityChanged();
          }
          if (!accepting) return;
          if (update?.sessionUpdate === "agent_message_chunk" && update.content?.type === "text" &&
              typeof update.content.text === "string") {
            markSeen();
            replyText = (replyText + update.content.text).slice(-TEXT_LIMIT);
          } else if (update?.sessionUpdate === "tool_call") {
            // The bridge acknowledges its own requests only after payload validation.
            if (route?.server !== current.name || !bridgeValidators.has(route.endpoint)) markSeen();
            replyText = "";
            if (BACKGROUND_TOOLS.has(update.name)) background = true;
            delivery.step?.(target?.endpoint === DISPATCH ? target.tool : update.kind || "tool");
          } else if (update?.sessionUpdate === "agent_thought_chunk") markSeen();
        },
      };
      let standaloneText, standaloneRead;
      const beforeSession = conversation ? undefined : async (signal) => {
        if (delivery.current?.() === false) return false;
        standaloneRead ??= Promise.resolve().then(standalonePrompt);
        standaloneText = await untilAbort(standaloneRead, signal);
        return standaloneText !== undefined && delivery.current?.() !== false;
      };
      const inputs = { cwd, saved, definitions, fingerprint, reserved, renderStanding, beforeSession,
        envAgent: delivery.agent.pubkey };
      for (let attempt = 0; ; attempt++) {
        try {
          admission.throwIfAborted();
          if (key) {
            const closing = [...this.entries].filter((candidate) => candidate.key === key && candidate.retired);
            if (closing.length) await untilAbort(Promise.all(closing.map((candidate) => this.closeEntry(candidate))), admission);
          }
          if (delivery.current?.() === false) return undelivered(delivery);
          entry = this.warm.get(key);
          if (entry && (entry.cwd !== cwd || entry.fingerprint !== fingerprint ||
              entry.append && entry.standing !== renderStanding(entry.name))) {
            await this.closeEntry(entry);
            entry = undefined;
          }
          if (entry) {
            clearTimeout(entry.timer);
            entry.turn = turn;
            this.showActivity(entry);
          } else entry = await this.openEntry(job, turn, inputs, admission);
          if (!entry) return;
          const setup = AbortSignal.any([admission, entry.lost.signal]);
          model = await this.choose(entry, delivery, settings, setup);
          if (conversation && !prompt) {
            // The kit consumes queued notes while preparing the prompt. Keep
            // preparation in this lane through Stop so restore runs before a
            // follow-up can consume notes. Reuse the prompt if setup retries.
            prompt = await this.kit.turnPrompt(delivery, conversation, { cursor: saved?.cursor });
          }
          await untilAbort(entry.listing, setup);
          setup.throwIfAborted();
          break;
        } catch (error) {
          if (attempt || admission.aborted || delivery.current?.() === false) throw error;
          if (error instanceof CapacityError) {
            // A cooperating host has already exhausted its bounded retry budget.
            if (error.message === PROCESS_LIMIT && this.host.onProcessLimit) throw error;
            const idle = this.idleEntry();
            if (!idle) throw error;
            await untilAbort(this.closeEntry(idle), admission);
          } else if (!(error instanceof SetupConnectionError) && !entry?.lost.signal.aborted) throw error;
          if (entry) await this.closeEntry(entry);
          entry = undefined;
        }
      }
      if (delivery.current?.() === false) return undelivered(delivery);
      const signal = AbortSignal.any([stopSignal, entry.lost.signal]);
      signal.throwIfAborted();
      const now = Date.now();
      const usageDay = Math.floor(now / USAGE_DAY);
      if (entry.usageRecordedDay !== usageDay) {
        const recording = this.usageStarts.record(delivery.agent, entry.id, {
          place: conversation && usagePlace(conversation.channel, conversation.root, conversation.where),
          wake: !conversation && this.usageEnabled() ? standaloneWake : undefined,
        }, now).catch(() => {
          console.warn("Sparkle could not save a session start for Usage.");
          return false;
        });
        const recordingSignal = AbortSignal.any([admission, entry.lost.signal]);
        if (await untilAbort(recording, recordingSignal)) entry.usageRecordedDay = usageDay;
        recordingSignal.throwIfAborted();
        if (delivery.current?.() === false) return undelivered(delivery);
      }
      standing = renderStanding(entry.name);
      routes = CLIENT_APPROVAL_MODES.has(entry.approvalMode) ? entry.external.routes : "";
      const heads = [];
      if (!entry.append && standing !== entry.presentedStanding) {
        heads.push(entry.presentedStanding ? `Current standing instructions and Buzz tool routes:\n${standing}` : standing);
      }
      if (routes !== entry.presentedRoutes && (routes || entry.presentedRoutes)) {
        heads.push(routes ? `Use these tool names for approved external MCP calls on this turn:\n${routes}`
          : "No external MCP routes are approved for this turn.");
      }
      const text = [...heads, prompt?.text ?? this.kit.standalonePrompt(delivery.agent, standaloneText)].join("\n\n");
      if (this.nativeActivity && entry.transcript) {
        const trigger = delivery.trigger;
        const ids = trigger?.type === "catch-up" && Array.isArray(trigger.events)
          ? trigger.events.map(({ event }) => event?.id) : [trigger?.event?.id];
        const reader = new ActivityPrompt();
        reader.append(text);
        entry.transcript.startTurn(reader.finish(), { startedAt: Date.now(), ids });
      } else entry.transcript?.startTurn();
      accepting = started = true;
      delivery.accepted?.();
      const result = await entry.acp.request("session/prompt", { sessionId: entry.id, prompt: [{ type: "text", text }] }, signal, TURN_MS, { model });
      const diagnostic = entry.messages.finish();
      accepting = false;
      signal.throwIfAborted();
      promptStop = result?.stopReason;
      if (promptStop === "end_turn" && diagnostic) throw entry.acp.rpcError("session/prompt", { message: diagnostic }, { model });
      completed = promptStop === "end_turn";
      if (completed) markSeen();
      await waitForFinal(finalCall, stopSignal);
      signal.throwIfAborted();
      if (!completed && !(conversation && posted)) throw new SparkleError("Antigravity CLI stopped before completing its reply.");
      if (posted) return;
      const reply = replyText.trim();
      if (conversation && reply) await this.kit.reply(delivery.agent, conversation, reply);
      else if (finalFailed) throw new SparkleError("Buzz could not deliver the final reply. Try again.");
      else if (permissionDeclined && !reply) throw new SparkleError("Antigravity ended the turn after a tool request was declined.");
    } catch (error) {
      accepting = false;
      await waitForFinal(finalCall, stopSignal);
      if (conversation && posted) return;
      failed = true;
      stopSignal.throwIfAborted();
      if (!started && conversation && delivery.current?.() === false) return undelivered(delivery);
      const failure = entry?.lost.signal.reason ?? (error instanceof SetupConnectionError ? error.cause : error);
      const safe = !started && admission.reason?.name === "TimeoutError" ? timedOut()
        : failure instanceof SparkleError ? failure : new SparkleError(`${NAME} could not finish this turn.`);
      if (safe instanceof SignedOutError) {
        this.authRevision = Symbol();
        this.newSessionRejected = safe.newSessionRejected;
        this.invalidateWorkers();
      }
      if (conversation && !(safe instanceof CleanupError)) {
        await this.kit.reply(delivery.agent, conversation, safe.message, {
          notifyOwner: true,
          ...(safe.modelUnavailable && { modelUnavailable: safe.modelUnavailable }),
        }).catch(() => {});
      }
      throw safe;
    } finally {
      accepting = false;
      downloads.clear();
      if (started && this.nativeActivity && entry?.transcript) {
        const outcome = stopSignal.aborted || promptStop === "cancelled" ? "stopped" : failed ? "error" : "ended";
        entry.transcript.finish(outcome, Date.now());
      }
      try {
        if (prompt && seen) this.storage.setItem(key, JSON.stringify({
          id: entry.id, cwd: entry.cwd, cursor: prompt.cursor, label: conversation.where, at: Date.now(),
          activity: this.nativeActivity ? entry.transcript.savedMetadata() : saved?.activity,
          ...((delivery.model || delivery.effort) && { defaults: entry.defaults }),
        }));
        else {
          prompt?.restore();
          if (started && this.nativeActivity && saved?.id === entry.id && entry.transcript.turn.outcome === "stopped") {
            // ACP may keep an unanswered prompt. Keep its timing with the existing
            // binding while leaving the cursor and restored notes where they were.
            this.storage.setItem(key, JSON.stringify({ ...saved, activity: entry.transcript.savedMetadata() }));
          }
        }
      } finally {
        if (entry) {
          entry.turn = undefined;
          // A finished ACP prompt must have drained its tools before sharing the bridge again.
          if (completed && seen && !background && !activeTurn.inFlight && !entry.acp.failure && !entry.retired &&
              !stopSignal.aborted && this.warm.get(key) === entry) {
            entry.presentedStanding = standing;
            entry.presentedRoutes = routes;
            this.keepEntry(entry);
          } else {
            try { await this.closeEntry(entry, stopSignal.aborted && started); }
            catch (error) {
              if (this.entries.has(entry)) job.shutdown = { entry, close: () => this.closeEntry(entry) };
              throw error;
            }
          }
        }
      }
    }
  }

  isActive(key) {
    return [...this.jobs].some((job) => job.key === key);
  }

  state(agent, place) { return this.isActive(placeKey(agent.key, place)) ? "active" : "idle"; }

  async control(agent, place, action) {
    const key = placeKey(agent.key, place);
    const jobs = [...this.jobs].filter((job) => job.key === key);
    if (action === "interrupt") return this.stop(jobs);
    if (action !== "new") throw new SparkleError(`${NAME} supports Stop and New session.`);
    if (jobs.length) throw new SparkleError("Stop this conversation before starting a new session.");
    const previous = this.lanes.get(key);
    const reset = (previous ?? Promise.resolve()).catch(() => {}).then(async () => {
      const pending = [...this.entries].filter((entry) => entry.key === key);
      await Promise.all(pending.map((entry) => this.closeEntry(entry)));
      this.storage.removeItem(key);
      this.changed();
    });
    this.lanes.set(key, reset);
    try { await reset; }
    finally { if (this.lanes.get(key) === reset) this.lanes.delete(key); }
  }

  async stop(jobs) {
    for (const job of jobs) job.controller.abort(stopReason());
    const results = await Promise.allSettled(jobs.map((job) => job.shutdown ? job.shutdown.close() : job.done));
    const failure = results.find((result) => result.status === "rejected" && result.reason instanceof CleanupError);
    if (failure) throw failure.reason;
  }

  async drain(matches) {
    const jobs = [...this.jobs].filter(matches);
    const stopping = this.stop(jobs);
    const stoppingEntries = new Set(jobs.map((job) => job.shutdown?.entry));
    const idle = [...this.entries].filter((entry) => matches(entry) && !entry.turn && !stoppingEntries.has(entry));
    const initial = await Promise.allSettled([stopping, ...idle.map((entry) => this.closeEntry(entry))]);
    const late = [...this.late].filter(([, agent]) => matches({ agent })).map(([cleanup]) => cleanup);
    const results = [...initial, ...await Promise.allSettled(late)];
    const failure = results.find(({ status }) => status === "rejected");
    if (failure) throw failure.reason;
  }

  retire(agent) {
    for (const [key, entry] of this.catalogs) {
      if (entry.agent !== agent) continue;
      this.catalogs.delete(key);
      entry.controller.abort(stopReason());
    }
    if (this.settingsDrafts.delete(agent)) this.changed();
    const current = this.retiring.get(agent);
    if (current) return current;
    const retirement = this.drain((item) => item.agent === agent).finally(() => this.retiring.delete(agent));
    this.retiring.set(agent, retirement);
    return retirement;
  }

  async dispose() {
    this.disposed = true;
    const probe = this.renewal?.stop();
    this.changed();
    this.catalogLifetime.abort(stopReason());
    const discovery = [...this.catalogs.values()].map(({ reading }) => reading);
    const [drained] = await Promise.allSettled([this.drain(() => true), ...this.retiring.values(), ...discovery, probe]);
    if (drained.status === "rejected") throw drained.reason;
  }
}

function transcriptBlocks(text) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const blocks = [];
  const fence = (line) => line.match(/^ {0,3}([~]{3,}|\x60{3,})\s*([\w+-]*)\s*$/);
  const heading = (line) => line.match(/^(#{1,6})\s+(.+)$/);
  const advanceColumn = (column, char) => column + (char === "\t" ? 4 - column % 4 : 1);
  const columns = (prefix) => Array.from(prefix).reduce(advanceColumn, 0);
  const listItem = (line) => {
    const match = line?.match(/^([ \t]*)([-+*]|\d{1,9}[.)])([ \t]+)(.+)$/);
    if (match) return {
      indent: columns(match[1]),
      contentIndent: columns(match[1] + match[2] + match[3]),
      start: parseInt(match[2], 10),
      text: match[4],
    };
  };
  function stripIndent(line, width) {
    let column = 0, offset = 0;
    while (column < width) {
      const char = line?.[offset++];
      if (char !== " " && char !== "\t") return;
      column = advanceColumn(column, char);
    }
    return " ".repeat(column - width) + line.slice(offset);
  }
  let index = 0;
  function readIndentedCode(width) {
    const code = [];
    while (index < lines.length) {
      const line = lines[index];
      const literal = stripIndent(line, width) ?? (!line.trim() ? "" : undefined);
      if (literal === undefined) break;
      code.push(literal);
      index++;
    }
    while (code.length && !code.at(-1).trim()) code.pop();
    return { tag: "pre", text: code.join("\n") };
  }
  function readList(first) {
    const ordered = Number.isFinite(first.start);
    const items = [];
    while (index < lines.length) {
      let nextIndex = index;
      while (nextIndex < lines.length && !lines[nextIndex].trim()) nextIndex++;
      const previous = items.at(-1);
      // A blank line followed by four columns beyond the item's content
      // starts literal code, even when the code itself begins with a list marker.
      if (previous && nextIndex > index && stripIndent(lines[nextIndex], previous.contentIndent + 4) !== undefined) {
        index = nextIndex;
        previous.blocks.push(readIndentedCode(previous.contentIndent + 4));
        continue;
      }
      const next = listItem(lines[nextIndex]);
      if (!next || next.indent < first.indent) break;
      if (next.indent > first.indent) {
        if (next.indent >= previous.contentIndent + 4) break;
        index = nextIndex;
        previous.blocks.push(readList(next));
        continue;
      }
      if (Number.isFinite(next.start) !== ordered) break;
      items.push({ text: next.text, contentIndent: next.contentIndent, blocks: [] });
      index = nextIndex + 1;
    }
    return { tag: ordered ? "ol" : "ul", items, start: ordered ? first.start : undefined };
  }
  while (index < lines.length) {
    const line = lines[index++];
    if (!line.trim()) continue;
    const opening = fence(line);
    if (opening) {
      const code = [];
      while (index < lines.length) {
        const next = lines[index++];
        const closing = fence(next);
        if (closing && !closing[2] && closing[1].startsWith(opening[1])) break;
        code.push(next);
      }
      blocks.push({ tag: "pre", text: code.join("\n"), language: opening[2] });
      continue;
    }
    const title = heading(line);
    if (title) {
      blocks.push({ tag: "h" + title[1].length, text: title[2] });
      continue;
    }
    const item = listItem(line);
    if (item && item.indent <= 3) {
      index--;
      blocks.push(readList(item));
      continue;
    }
    const paragraph = [line];
    while (index < lines.length) {
      const next = lines[index];
      if (!next.trim() || fence(next) || heading(next) || (listItem(next)?.indent ?? Infinity) <= 3) break;
      paragraph.push(next);
      index++;
    }
    blocks.push({ tag: "p", text: paragraph.join("\n") });
  }
  return blocks;
}

function activityComponent({ createElement: h, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore }, runtime, ui) {
  const { Transcript: HostTranscript, Subview, useOpenTranscript } = ui ?? {};
  const stack = { display: "grid", gap: "var(--space-3)", minWidth: 0 };
  const paragraph = (text, role) => h("p", { className: "buzz-field-description", style: { margin: 0 }, role }, text);
  const protectedActivity = () => paragraph("Sparkle activity is unavailable for protected agents.");
  const noSession = "No Sparkle session is saved for this conversation yet.";

  function useSessions(agent) {
    const revision = useSyncExternalStore(runtime.subscribe, runtime.snapshot);
    return useMemo(() => agent.protection ? [] : runtime.activitySessions(agent.key),
      [agent.key, agent.protection, revision]);
  }

  const matchesConversation = (session, channelId, rootId) =>
    session.channelId === channelId && (!session.root || session.root === rootId);

  // Render text and a Markdown subset through React nodes, with no HTML or
  // clickable destinations derived from provider content.
  function inline(text) {
    const tokens = /\x60([^\x60\n]+)\x60|\*\*([^*\n]+)\*\*|__([^_\n]+)__|\*([^*\n]+)\*|(?<!\w)_([^_\n]+)_(?!\w)/g;
    const children = [];
    let offset = 0;
    for (const match of text.matchAll(tokens)) {
      children.push(text.slice(offset, match.index));
      const tag = match[1] ? "code" : match[2] || match[3] ? "strong" : "em";
      children.push(h(tag, { key: match.index }, match.slice(1).find(Boolean)));
      offset = match.index + match[0].length;
    }
    children.push(text.slice(offset));
    return children;
  }

  function renderBlock({ tag, text, language, items, start }, key) {
    if (tag === "pre") return h("pre", {
      key, tabIndex: 0, "aria-label": language ? language + " code" : "Code",
      style: { margin: 0, maxHeight: "24rem", overflow: "auto", padding: "var(--space-3)",
        background: "var(--surface-inset)", fontFamily: "var(--font-mono)", whiteSpace: "pre" },
    }, h("code", null, text));
    if (items) return h(tag, { key, start, style: {
      margin: 0, paddingInlineStart: "var(--space-6)", listStyleType: tag === "ol" ? "decimal" : "disc",
    } }, items.map(({ text, blocks }, index) =>
      h("li", { key: index }, inline(text), blocks.map(renderBlock))));
    return h(tag, { key, className: tag === "p" ? undefined : "text-label",
      style: { margin: 0, whiteSpace: "pre-wrap" } }, inline(text));
  }

  function Body({ text, clipped }) {
    return h("div", { className: "text-message", style: { ...stack, overflowWrap: "anywhere" } },
      transcriptBlocks(text).map(renderBlock),
      clipped && "…");
  }

  function conversationOption({ key, channelId, root, label, at, working }) {
    const channel = label && label !== "DM" ? label : [label || "Channel", channelId.slice(0, 10)].join(" ");
    const scope = root ? "Thread " + root.slice(0, 10) : "Whole channel";
    const activity = working ? "Working" : at ? new Date(at).toLocaleString() : undefined;
    return h("option", { key, value: key }, [channel, scope, activity].filter(Boolean).join(" · "));
  }

  function Entry({ item }) {
    const posted = item.status === "completed" && !item.toolError ? item.buzzMessage : undefined;
    const status = TOOL_STATUSES.get(item.toolError ? "failed" : item.status);
    const tool = item.name || item.category || "Tool";
    const label = posted ? "Posted to Buzz" : item.tool ? [tool, status].filter(Boolean).join(" · ") : "Sparkle output";
    const text = posted?.text ?? item.text;
    return h("div", { style: stack },
      h("div", { className: "text-label-sm text-secondary", style: { overflowWrap: "anywhere" } }, label),
      text && h(Body, { text, clipped: posted?.clipped ?? item.clipped }),
      ((item.name && item.category) || item.hasOutput) && h("details", null,
        h("summary", { className: "text-body-sm text-subtle" }, "Tool details"),
        item.name && item.category && paragraph(item.category),
        item.hasOutput && paragraph("Tool returned output")));
  }

  function Entries({ transcript }) {
    const turns = new Map();
    for (const item of transcript.items) {
      if (!turns.has(item.turn)) turns.set(item.turn, []);
      turns.get(item.turn).push(item);
    }
    return h("div", { style: stack },
      transcript.clipped && paragraph(`Showing the latest ${ACTIVITY_ITEMS} activity entries.`),
      Array.from(turns, ([turn, items]) => h("section", {
        key: turn, "aria-label": "Turn " + turn,
        style: { ...stack, borderTop: "1px solid var(--border-standard)", paddingTop: "var(--space-3)" },
      }, paragraph("Turn " + turn), items.map((item) => h(Entry, { key: item.id, item })))));
  }

  function SavedActivity({ storageKey, binding, envAgent }) {
    const [read, setRead] = useState();
    useEffect(() => {
      const controller = new AbortController();
      void runtime.readActivity(storageKey, binding, controller.signal, envAgent).then(
        (transcript) => { if (!controller.signal.aborted) setRead({ transcript }); },
        () => { if (!controller.signal.aborted) setRead({ failed: true }); },
      );
      return () => controller.abort();
    }, []);
    if (!read) return paragraph("Loading saved Sparkle activity…", "status");
    if (read.failed) return paragraph("Could not load saved Sparkle activity. Reopen Activity to retry.", "alert");
    if (!read.transcript.items.length) return paragraph("There are no Sparkle replies or tool calls in this session.");
    return h(Entries, { transcript: read.transcript });
  }

  function NativeActivity({ agent, selected, openConversation }) {
    const displayed = useRef();
    const read = async (signal) => {
      const next = await runtime.readNativeActivity(selected.key, signal, agent.pubkey);
      signal.throwIfAborted();
      const previous = displayed.current;
      if (!next) return previous;
      const known = new Map(previous?.turns.map((turn) => [turn.turnId, turn]));
      const turns = next.turns.map((turn) => {
        const held = known.get(turn.turnId);
        return held && (held === turn || jsonKey(held) === jsonKey(turn)) ? held : turn;
      });
      if (previous?.clipped === next.clipped && turns.length === previous.turns.length &&
          turns.every((turn, index) => turn === previous.turns[index])) return previous;
      return displayed.current = { ...next, turns };
    };
    const readLatest = async (signal, held) => {
      const next = await read(signal);
      if (!next) return [];
      const { turns } = next;
      // The host merges a suffix at its first overlapping ID. Send an anchor
      // when the only change is a new turn, and request a full read after clipping.
      if (next.clipped && turns[0]?.turnId !== held[0]?.turnId) return;
      let same = 0;
      while (same < turns.length && same < held.length && turns[same] === held[same]) same++;
      if (same === turns.length && same === held.length) return [];
      return turns.slice(Math.min(same, Math.max(0, held.length - 1)));
    };
    return h(HostTranscript, {
      agent, working: selected.working, readKey: selected.key, readAgain: selected.stored ?? "",
      read, readLatest, openConversation,
      reading: "Reading the Sparkle transcript…",
      failed: "Could not read the Sparkle transcript",
      missing: paragraph(selected.working ? "Waiting for Sparkle activity…" : "The Sparkle transcript is unavailable."),
      notes: ({ turns, clipped }) => clipped ? paragraph("Showing recent Sparkle activity.")
        : !turns.length ? paragraph("There are no recorded Sparkle turns in this session.") : undefined,
    });
  }

  const conversationName = ({ channelId, label }) => label || channelId.slice(0, 8);
  const conversationScope = ({ root }) => root ? "Thread " + root.slice(0, 8) : "Channel";
  const dmId = ({ label, channelId }) => label === "DM" ? channelId.slice(0, 8) : undefined;
  const transcriptTitle = (session) => [
    conversationName(session), conversationScope(session), dmId(session),
  ].filter(Boolean).join(" · ");

  function lastActive(at) {
    if (!at) return;
    const time = new Date(at);
    if (!Number.isFinite(time.getTime())) return;
    const now = new Date();
    const clock = time.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
    if (time.toDateString() === now.toDateString()) return clock;
    const date = time.toLocaleDateString(undefined, {
      weekday: "short", day: "numeric", month: "short",
      ...(time.getFullYear() !== now.getFullYear() && { year: "numeric" }),
    });
    return `${date} at ${clock}`;
  }

  function ConversationSection({ id, title, rows, current, identifyDms, onView }) {
    return h("section", { "aria-labelledby": id, style: { ...stack, gap: "var(--space-2)" } },
      h("div", { className: "buzz-content-header", "data-inline": true, style: { marginBlockEnd: 0 } },
        h("div", { className: "buzz-content-header-copy" },
          h("h3", { id, className: "buzz-content-header-title" }, title))),
      h("div", { className: "buzz-settings-group", "data-layout": "form" },
        rows.length ? h("ul", { style: {
          ...stack, gap: "var(--space-4)", margin: 0, padding: 0, listStyle: "none",
        } }, rows.map((session, index) => {
          const shortId = identifyDms ? dmId(session) : undefined;
          const name = [conversationName(session), shortId].filter(Boolean).join(" · ");
          const time = lastActive(session.at);
          const scope = !current || rows.length > 1 ? conversationScope(session) : undefined;
          const status = session.working ? "Working" : !current || !time ? "Idle" : undefined;
          const detail = [scope, status, time && (current ? `Last active ${time}` : time)].filter(Boolean).join(" · ");
          return h("li", { key: session.key, style: {
            display: "flex", flexWrap: "wrap", alignItems: "center", gap: "var(--space-3)", minWidth: 0,
            ...(index > 0 && { borderBlockStart: "1px solid var(--border-standard)", paddingBlockStart: "var(--space-4)" }),
          } },
          h("div", { style: { flex: "1 1 12rem", minWidth: 0 } },
            h("div", { className: "text-label-sm", title: transcriptTitle(session),
              style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
            }, name),
            h("p", { className: "text-body-sm text-subtle", style: { margin: 0 } }, detail)),
          h("button", { type: "button", className: "buzz-button", "data-variant": "subtle", "data-size": "sm",
            "aria-label": `View transcript: ${transcriptTitle(session)}`, onClick: () => onView(session),
          }, "View transcript"));
        })) : h("p", { className: "text-body-sm text-subtle", style: { margin: 0 } },
          current ? noSession : "No other conversations saved in this app yet.")));
  }

  function ConversationPicker({ agent, conversation, initialTranscript, openConversation, close }) {
    const id = useId();
    const sessions = useSessions(agent);
    const current = conversation ? sessions.filter((session) =>
      matchesConversation(session, conversation.channelId, conversation.rootId)) : [];
    const recent = sessions.filter((session) => !current.includes(session));
    const identifyDms = sessions.filter(({ label }) => label === "DM").length > 1;
    const ambiguous = current.length > 1;
    const initial = current.length === 1 ? current[0] : undefined;
    const { open, show, back } = useOpenTranscript(conversation, transcriptTitle,
      initialTranscript && { initial, ...initialTranscript }, close);
    const choose = ambiguous && Boolean(initialTranscript);
    useEffect(() => {
      // A new ambiguous opening should show both choices, even from an open transcript.
      if (choose && open) back({ keepOwner: true });
    }, [choose, initialTranscript?.opening]);

    if (agent.protection) return protectedActivity();
    const selected = open && sessions.find(({ key }) => key === open.key);
    const thread = initial ? initial.root : conversation?.rootId;
    return h("div", { "data-buzz-ui": "", style: { ...stack, gap: "var(--space-6)" } },
      conversation && h(ConversationSection, {
        id: id + "-current", title: thread ? "This thread" : "This channel", rows: current, current: true, identifyDms, onView: show,
      }),
      h(ConversationSection, { id: id + "-recent", title: "Recent conversations", rows: recent, identifyDms, onView: show }),
      open && !choose && h(Subview, { title: transcriptTitle(selected ?? open), backLabel: "Back to profile", onBack: back },
        selected ? h(NativeActivity, { key: selected.key, agent, selected, openConversation })
          : paragraph(noSession, "status")));
  }

  if (HostTranscript && Subview && typeof useOpenTranscript === "function") {
    return function Activity(props) {
      return h(ConversationPicker, { ...props, key: props.agent.key });
    };
  }

  return function Activity({ agent, conversation, initialTranscript, openConversation }) {
    const selectId = useId();
    const opening = useRef();
    if (initialTranscript) opening.current = initialTranscript.opening;
    const { channelId, rootId } = conversation ?? {};
    const context = JSON.stringify([agent.key, channelId, rootId, opening.current]);
    const [choice, setChoice] = useState();
    const sessions = useSessions(agent);
    const matches = sessions.filter((session) => matchesConversation(session, channelId, rootId));
    const ambiguous = matches.length > 1;
    const others = ambiguous ? sessions.filter((session) => !matches.includes(session)) : [];
    // Both scopes can contain the event. The host resolves focus inside the chosen transcript.
    const automatic = ambiguous ? "" : matches[0]?.key;
    const chosen = choice?.context === context ? choice.key : undefined;
    const selected = sessions.find((session) => session.key === (chosen ?? automatic));
    const live = useSyncExternalStore(runtime.subscribeActivity,
      () => !HostTranscript && selected?.working ? runtime.liveActivity.get(selected.key)?.view : undefined);
    useEffect(() => {
      if (chosen === undefined && automatic !== undefined) setChoice({ context, key: automatic });
    }, [chosen, automatic, context]);
    useEffect(() => { initialTranscript?.done(); }, [context, initialTranscript?.opening]);

    if (agent.protection) return protectedActivity();
    const unavailable = channelId ? noSession : "No Sparkle conversations are saved yet.";
    let content;
    if (HostTranscript && selected) content = h(NativeActivity, { key: selected.key, agent, selected, openConversation });
    else if (selected?.working) content = h("div", { style: stack },
      paragraph("Sparkle is working…", "status"), live?.items.length > 0 && h(Entries, { transcript: live }));
    else if (selected?.binding) content = h(SavedActivity, {
      envAgent: agent.pubkey,
      key: JSON.stringify([selected.key, selected.stored]), storageKey: selected.key, binding: selected.binding,
    });
    else content = paragraph(ambiguous && !chosen
      ? "Both the thread and channel transcripts may contain this message. Choose a conversation."
      : !sessions.length || (channelId && !matches.length && chosen === undefined)
        ? unavailable : "Choose a Sparkle conversation to see its activity.", "status");

    return h("div", { "data-buzz-ui": "", style: stack },
      sessions.length > 0 && h("div", { className: "buzz-field" },
        h("label", { htmlFor: selectId, className: "buzz-field-label" }, "Conversation"),
        h("select", { id: selectId, className: "buzz-button", "data-variant": "outline", "data-size": "sm",
          style: { width: "100%", minWidth: 0, textOverflow: "ellipsis" }, value: selected?.key ?? "",
          onChange: (event) => setChoice({ context, key: event.target.value }),
        },
        h("option", { value: "" }, "Choose a conversation"),
        ambiguous ? h("optgroup", { label: "Possible matches for this message" }, matches.map(conversationOption))
          : sessions.map(conversationOption),
        others.length > 0 && h("optgroup", { label: "Other conversations" }, others.map(conversationOption)))),
      content);
  };
}

async function discoverMcp(host, workspace) {
  const [settings, global, local] = await Promise.all([AGY_SETTINGS, AGY_GLOBAL_MCP, AGY_WORKSPACE_MCP]
    .map((path) => readAgyJson(host, path, workspace)));
  const servers = inheritedServers([global, local]);
  if (!settings || !servers) return { error: true };
  const notices = [];
  if (servers.conflict) notices.push("Skipped conflicting names in the global and workspace configs.");
  if (settings.toolPermission !== undefined && settings.toolPermission !== "request-review") {
    notices.push("CLI policy is outside request-review. Sparkle won’t approve MCP prompts.");
  }
  const blocked = blockedMcp(settings.permissions);
  if (!blocked) notices.push("CLI policy contains unreadable rules. Sparkle won’t approve MCP prompts.");
  else if (blocked.size) notices.push("CLI policy includes ask or deny rules. Sparkle declines matching calls.");
  const allow = settings.permissions?.allow;
  if (Array.isArray(allow) && allow.some((rule) => typeof rule === "string" && /^mcp\b/i.test(rule.trim()))) {
    notices.push("CLI policy includes allow rules. Matching calls can run without Sparkle.");
  }
  return { sources: servers.sources, notices };
}

function settingsComponents({ createElement: h, useEffect, useId, useState, useSyncExternalStore }, runtime) {
  const stack = { display: "grid", gap: "var(--space-4)", minWidth: 0 };
  const group = (...children) => h("div", {
    className: "buzz-settings-group", "data-layout": "rows",
  }, ...children);
  const action = (text, props) => h("button", {
    type: "button", className: "buzz-button", "data-size": "sm", ...props,
  }, h("span", { className: "buzz-button-label" }, text));

  function Fields({ value, onChange, disabled, discoveryDisabled, section, harnessControl, agent }) {
    const id = useId();
    const identity = section !== "runtime";
    const execution = section !== "identity";
    const workspace = value.workspace.trim();
    const [retry, setRetry] = useState(0);
    const [discovery, setDiscovery] = useState(null);
    useEffect(() => {
      if (!MCP_TOOL_APPROVALS || !execution || !workspace || discoveryDisabled) return;
      let current = true;
      const timer = setTimeout(async () => {
        const result = await discoverMcp(runtime.host, workspace);
        if (current) setDiscovery({ workspace, retry, ...result });
      }, 250);
      return () => { current = false; clearTimeout(timer); };
    }, [execution, workspace, retry, discoveryDisabled]);
    const mcp = !discoveryDisabled && discovery?.workspace === workspace && discovery.retry === retry ? discovery : null;
    const [revision, setRevision] = useState(0);
    const [catalogState, setCatalogState] = useState(null);
    useEffect(() => {
      if (!identity || !workspace || discoveryDisabled) return;
      let current = true;
      const timer = setTimeout(() => {
        void runtime.catalog(workspace, agent).then((catalog) => {
          if (current) setCatalogState({ workspace, revision, catalog });
        }, (error) => {
          if (current) setCatalogState({ workspace, revision, error: error.message });
        });
      }, 250);
      return () => { current = false; clearTimeout(timer); };
    }, [identity, workspace, revision, discoveryDisabled, agent?.key, agent?.pubkey]);
    const result = catalogState?.workspace === workspace && catalogState.revision === revision ? catalogState : null;
    const { catalog, error } = result ?? {};
    const loading = Boolean(workspace && !discoveryDisabled && !result);
    const models = catalog?.models ?? [];
    const defaultModel = models.find(({ id }) => id === catalog?.current);
    const model = models.find(({ id }) => id === (value.model || catalog?.current));
    const modelDefault = defaultModel ? `Default · ${defaultModel.label}` : "Default model";
    const effortDefault = model?.efforts.find(({ id }) => id === model.effort)?.label;
    const options = (choices, saved, defaultLabel) => [
      h("option", { key: "", value: "" }, defaultLabel),
      ...choices.map(({ id, label }) => h("option", { key: id, value: id }, label)),
      saved && !choices.some(({ id }) => id === saved) &&
        h("option", { key: saved, value: saved, disabled: true }, catalog ? `${saved} (unavailable)` : saved),
    ];
    const change = (key) => (event) => onChange({ ...value, [key]: event.target.value });
    const row = (key, label, attributes, children) => h("div", { className: "buzz-preference-row" },
      h("div", { className: "buzz-preference-row-content" },
        h("label", { htmlFor: id + key, className: "buzz-preference-row-label" }, label)),
      h("div", { className: "buzz-preference-row-trailing" },
        h("div", { className: "buzz-select", "data-variant": "compact", style: { position: "relative", maxWidth: "100%" } },
          h("select", {
            id: id + key, className: "buzz-button buzz-select-trigger", "data-variant": "outline",
            role: "combobox", "data-size": "sm", "data-button-shape": "control",
            disabled, value: value[key], onChange: change(key),
            style: {
              appearance: "none", display: "block", fieldSizing: "content",
              paddingInlineEnd: "var(--space-8)", textOverflow: "ellipsis",
            },
            ...attributes,
          }, children),
          h("span", {
            "aria-hidden": "true", style: {
              pointerEvents: "none", position: "absolute", insetInlineEnd: "var(--space-3)", insetBlockStart: "50%",
              width: "0.45em", height: "0.45em", borderRight: "1.5px solid", borderBottom: "1.5px solid",
              transform: "translateY(-75%) rotate(45deg)",
              color: (attributes.disabled ?? disabled) ? "var(--text-unavailable)" : "var(--text-standard)",
            },
          }))));
    const field = (key, label, element, attributes, children) => h("div", { key, className: "buzz-field" },
      h("label", { htmlFor: id + key, className: "buzz-field-label" }, label),
      h(element, {
        id: id + key, disabled, value: value[key], onChange: change(key),
        ...attributes,
      }, children));
    const toggle = (key, label, helpId, description, checked = value[key],
      onClick = () => onChange({ ...value, [key]: !checked })) => h("div", { key, className: "buzz-preference-row" },
      h("div", { className: "buzz-preference-row-content" },
        h("label", { htmlFor: id + key, className: "buzz-preference-row-label" }, label),
        h("p", { id: id + helpId, className: "buzz-preference-row-description" }, description)),
      h("div", { className: "buzz-preference-row-trailing" },
        h("button", {
          id: id + key, type: "button", role: "switch", className: "buzz-switch-control", disabled,
          "aria-checked": checked, "aria-describedby": id + helpId,
          "data-checked": checked ? "" : undefined,
          "data-disabled": disabled ? "" : undefined,
          onClick,
        }, h("span", { className: "buzz-switch-thumb", "aria-hidden": "true" }))));
    const selected = value.approvedMcpServers;
    const names = MCP_TOOL_APPROVALS ? serverNames([...selected, ...(mcp?.sources?.keys() ?? [])]) : [];
    const modelDisabled = disabled || discoveryDisabled || !catalog;
    return h("div", { "data-buzz-ui": "", style: { ...stack, containerType: "inline-size" } },
      identity && group(harnessControl,
        row("model", "Model", {
          disabled: modelDisabled,
          onChange: (event) => {
            const model = event.target.value;
            const next = models.find(({ id }) => id === (model || catalog.current));
            const effort = next?.efforts.some(({ id }) => id === value.effort) ? value.effort : "";
            onChange({ ...value, model, effort });
          },
        }, options(models, value.model, modelDefault)),
        (model?.efforts.length > 0 || value.effort) && row("effort", "Thinking", {
          disabled: modelDisabled,
        }, options(model?.efforts ?? [], value.effort, effortDefault ? `Default · ${effortDefault}` : "Default"))),
      identity && loading && h("p", { role: "status", className: "buzz-field-description" }, "Loading models…"),
      identity && error && h("p", { role: "alert", className: "buzz-field-error" }, error),
      identity && error && action("Retry loading models", {
        "data-variant": "outline", disabled: disabled || discoveryDisabled, style: { justifySelf: "start" },
        onClick: () => setRevision((current) => current + 1),
      }),
      identity && field("instructions", "Instructions", "textarea", {
        className: "buzz-textarea", "data-appearance": "outlined", rows: 5,
      }),
      execution && field("workspace", "Workspace", "input", {
        className: "buzz-input", spellCheck: false, autoCapitalize: "none", autoCorrect: "off", required: true,
      }),
      execution && group(row("scope", "Sessions", {}, [
        h("option", { key: "thread", value: "thread" }, "One session per thread"),
        h("option", { key: "channel", value: "channel" }, "One session per channel"),
      ]),
      toggle("acceptWorkspaceEdits", "Accept workspace edits", "workspace-edits-help",
        "Allow Antigravity’s built-in file edits in this workspace without prompting. This changes approvals on this runner. Antigravity keeps its OS access. Outside writes, shell commands, hooks, and MCP servers follow their usual policies."),
      toggle("allowShellCommands", "Allow shell commands", "shell-commands-help",
        "Lets Sparkle approve shell commands for this agent on this device. Commands can access files and services available to your OS user. Outside built-in file tools, hooks, and MCP servers still follow their usual policies.")),
      MCP_TOOL_APPROVALS && execution && h("section", { style: stack, "aria-labelledby": id + "mcp-title" },
        h("h3", { id: id + "mcp-title" }, "MCP tool approvals"),
        h("p", { className: "buzz-preference-row-description" },
          "Approve tool prompts for this agent on this device. Approvals follow server names even if you replace a server or switch workspaces. Use request-review without CLI allow rules. Antigravity still starts configured servers and exposes their tools to every agent. CLI allow rules and always-proceed can bypass these switches."),
        h("p", { className: "buzz-preference-row-description" },
          "Sparkle declines calls covered by ask or deny rules, calls to disabled servers and calls with ambiguous names. Server names with underscores work only through call_mcp_tool."),
        mcp?.notices?.map((notice) => h("p", { key: notice, role: "status" }, notice)),
        mcp?.error && h("div", { role: "alert" }, "Couldn’t read Antigravity settings or MCP configuration. ",
          action("Retry", { disabled, onClick: () => setRetry((n) => n + 1) })),
        !mcp && workspace && !discoveryDisabled && h("p", { role: "status" }, "Checking MCP servers…"),
        mcp?.sources && !names.length && h("p", null, "No eligible MCP servers found."),
        names.length > 0 && group(...names.map((name, index) => {
          const checked = selected.includes(name);
          const source = mcp?.sources?.get(name) ?? (mcp?.sources
            ? "Not currently available in Antigravity config" : "Saved approval · configuration unverified");
          const label = /^[a-zA-Z0-9_.-]+$/.test(name) ? name : "Invalid saved server name";
          return toggle("mcp-" + index, label, "mcp-help-" + index, source, checked, () => onChange({
            ...value, approvedMcpServers: checked ? selected.filter((item) => item !== name) : serverNames([...selected, name]),
          }));
        }))));
  }

  function Create({ config: value, onChange, disabled }) {
    return h(Fields, { value: config(value), onChange, disabled });
  }

  function Editor({ agent, save, settingsHost, settingsSection, settingsContent }) {
    // A staged harness change ends when Buzz discards and unmounts its editor.
    // Edits to a saved Sparkle agent can follow it across the two sections.
    const [stagedDrafts] = useState(() => settingsHost?.pendingSave ? new Map() : null);
    const drafts = stagedDrafts ?? runtime.settingsDrafts;
    const getDraft = () => drafts.get(agent.key);
    const draft = useSyncExternalStore(runtime.subscribe, getDraft);
    const setDraft = (next) => {
      if (next) drafts.set(agent.key, next);
      else drafts.delete(agent.key);
      runtime.changed();
    };
    const saved = config(agent.config);
    const value = draft?.value ?? saved;
    const { saving = false, error } = draft ?? {};
    const dirty = Boolean(draft?.original);
    const disabled = saving || Boolean(agent.configProblem || agent.protection);
    const canSave = !disabled && (dirty || Boolean(settingsHost?.pendingSave));
    return h("form", {
      "data-buzz-ui": "", style: stack,
      onSubmit: async (event) => {
        event.preventDefault();
        const current = getDraft();
        if (disabled || current?.saving || (!current?.original && !settingsHost?.pendingSave)) return;
        const pending = { ...current, saving: true, error: "" };
        setDraft(pending);
        try {
          const latest = current?.value ?? saved;
          const sanitized = { ...latest, workspace: latest.workspace.trim() };
          if (!sanitized.workspace) throw new SparkleError("Enter a workspace directory.");
          if (settingsHost?.pendingSave) await settingsHost.pendingSave(sanitized);
          else await save(sanitized, { base: current.base });
          if (getDraft() === pending) setDraft(null);
        } catch (error) {
          if (getDraft() === pending) setDraft({
            ...current, error: error?.message || "Buzz could not save the agent settings.",
          });
        }
      },
    },
    h(Fields, {
      // A pending harness switch still belongs to the previous plugin.
      agent: settingsHost?.pendingSave ? undefined : agent,
      value, section: settingsSection,
      harnessControl: settingsSection !== "runtime" ? settingsHost?.typeControl?.(dirty) : undefined,
      onChange: (next) => {
        const current = getDraft();
        if (current?.saving) return;
        const original = current?.original ?? saved;
        setDraft(JSON.stringify(next) === JSON.stringify(original) ? null
          : { value: next, original, base: current?.base ?? agent.configBase ?? {} });
      },
      disabled,
      discoveryDisabled: Boolean(agent.configProblem || agent.protection),
    }),
    error && h("p", { role: "alert", className: "buzz-field-error" }, error),
    (canSave || saving || dirty || error) && h("div", {
      style: { display: "flex", justifyContent: "flex-end", flexWrap: "wrap", gap: "var(--space-2)" },
    },
    (dirty || error) && action("Discard changes", {
      "data-variant": "subtle", disabled: saving, onClick: () => setDraft(null),
    }),
    action(saving ? "Saving…" : "Save", {
      type: "submit", "data-variant": "prominent", disabled: !canSave,
    })),
    settingsSection !== "identity" && settingsContent);
  }

  function Settings(props) {
    const key = JSON.stringify([props.agent.key, Boolean(props.settingsHost?.pendingSave)]);
    return h(Editor, { ...props, key });
  }
  return { Create, Settings };
}

export function apply(ctx) {
  const { agents, host, react } = ctx;
  const kit = agents?.harness;
  if (!kit?.conversation || !kit.systemPrompt || !kit.turnPrompt || !kit.standalonePrompt || !kit.tools || !kit.reply ||
      !host?.spawn || !host.serveMcp || !host.resolveDirectory || !host.readFile) {
    throw new SparkleError(`${NAME} requires Buzz Desktop with process, MCP, and file access.`);
  }
  const runtime = new Runtime(host, kit, globalThis.localStorage, Boolean(agents.ui?.Transcript),
    usageStarts(agents.storage), () => ctx.settingsCards?.has?.(USAGE_CARD) === true);
  const { Create, Settings } = settingsComponents(react, runtime);
  const Activity = activityComponent(react, runtime, agents.ui);
  const { createElement: h } = react;

  // Use the path from plugin-icon.svg without loading a separate runtime asset.
  function HarnessIcon({ size = "1em", "aria-hidden": hidden = true, ...props }) {
    const dimension = typeof size === "number" ? `${size / 16}rem` : size;
    return h("svg", {
      width: dimension, height: dimension, viewBox: "0 0 24 24",
      fill: "currentColor", "aria-hidden": hidden, focusable: "false", ...props,
    }, h("path", { d: "M12 24C11.8889 24 11.7778 23.9667 11.6667 23.9C11.5778 23.8111 11.5111 23.7 11.4667 23.5667C11.1111 22.2333 10.5889 20.9778 9.9 19.8C9.23333 18.6 8.41111 17.5222 7.43333 16.5667C6.47778 15.5889 5.4 14.7667 4.2 14.1C3.02222 13.4111 1.76667 12.8889 0.433334 12.5333C0.3 12.4889 0.188889 12.4222 0.1 12.3333C0.0333335 12.2222 0 12.1111 0 12C0 11.8889 0.0333335 11.7889 0.1 11.7C0.188889 11.5889 0.288889 11.5111 0.4 11.4667C1.75556 11.1111 3.02222 10.6 4.2 9.93333C5.4 9.24444 6.47778 8.41111 7.43333 7.43333C8.41111 6.47778 9.23333 5.41111 9.9 4.23333C10.5889 3.03333 11.1111 1.76667 11.4667 0.433334C11.5111 0.3 11.5778 0.2 11.6667 0.133333C11.7556 0.0444441 11.8667 0 12 0C12.1333 0 12.2444 0.0444441 12.3333 0.133333C12.4222 0.2 12.4889 0.288889 12.5333 0.4C12.8889 1.75556 13.4 3.03333 14.0667 4.23333C14.7556 5.41111 15.5889 6.47778 16.5667 7.43333C17.5222 8.41111 18.5889 9.24444 19.7667 9.93333C20.9667 10.6 22.2333 11.1111 23.5667 11.4667C23.7 11.5111 23.8 11.5889 23.8667 11.7C23.9556 11.7889 24 11.8889 24 12C24 12.1111 23.9556 12.2222 23.8667 12.3333C23.8 12.4222 23.7111 12.4889 23.6 12.5333C22.2444 12.8889 20.9667 13.4111 19.7667 14.1C18.5889 14.7667 17.5222 15.5889 16.5667 16.5667C15.5889 17.5222 14.7556 18.6 14.0667 19.8C13.4 20.9778 12.8889 22.2333 12.5333 23.5667C12.4889 23.7 12.4111 23.8111 12.3 23.9C12.2111 23.9667 12.1111 24 12 24Z" }));
  }

  agents.register({
    id: "sparkle", title: NAME, description: "Buzz plugin for Antigravity.",
    icon: HarnessIcon,
    defaults: () => ({ config: config() }),
    syncedSettings: {
      schema: { model: "string", effort: "string", scope: ["thread", "channel"] },
      withSynced: (local, synced) => {
        const { model, effort, scope } = config(synced);
        return { ...local, model, effort, scope };
      },
    },
    summary: (agent) => config(agent.config).model || NAME,
    models: (agent) => runtime.models(agent),
    readModelSettings: (value) => {
      const { model, effort } = config(value);
      return {
        model: model ? { source: "configured", value: model } : { source: "default" },
        effort: effort ? { source: "configured", value: effort } : { source: "default" },
      };
    },
    carry: (value) => {
      const { workspace, instructions } = config(value);
      return { workspace, instructions };
    },
    adopt: (carry, value) => config({ ...value, ...carry }),
    Create,
    tabs: [
      { id: "settings", role: "settings", title: "Settings", splitSettings: true, reconcilesConfig: true, component: Settings },
      { id: "activity", role: "activity", title: "Activity", component: Activity },
    ],
    timeoutMs: SETUP_MS,
    resumes: true,
    credentialsRenewed: (listener) => runtime.credentialsRenewed(listener),
    supportsGuardedWake: true,
    protectionUnavailable: `${NAME} does not implement protected-agent containment.`,
    usage: usageReader(host, runtime, agents),
    run: (delivery) => runtime.run(delivery),
    runOnce: (turn) => runtime.runOnce(turn),
    retire: (agent) => runtime.retire(agent),
    readFile: (agent, path, signal) => {
      signal.throwIfAborted();
      if (agent.protection) throw new SparkleError("Protected agents are unsupported.");
      return host.readFile(path, { cwd: config(agent.config).workspace.trim() });
    },
    sessionControls: {
      scope: (agent) => config(agent.config).scope,
      state: (agent, place) => runtime.state(agent, place),
      run: (agent, place, action) => runtime.control(agent, place, action),
      subscribe: runtime.subscribe,
    },
  });
  ctx.effect(() => {
    const unsubscribe = host.onProcessLimit?.(() => runtime.stopIdle());
    return () => {
      unsubscribe?.();
      return runtime.dispose();
    };
  });
}
