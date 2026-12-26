import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { apply } from "../plugin.js";

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};

const textChunk = (text, sessionUpdate = "agent_message_chunk") => ({
  sessionUpdate, content: { type: "text", text },
});

// Inspect partial lines and held text without exposing plugin internals to Buzz.
const source = await readFile(new URL("../plugin.js", import.meta.url), "utf8");
const { Acp, AgentMessages, ActivityPrompt } = await import(
  "data:text/javascript," + encodeURIComponent(source + "\nexport { Acp, AgentMessages, ActivityPrompt };")
);
const mib = 1024 * 1024;
const updateLine = (id) => JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { id } });

test("ACP stdout accepts a chunked 5 MiB update and continues in the same chunk", () => {
  const seen = [];
  const acp = new Acp({}, { update: ({ id }) => seen.push(id.length) });
  const line = updateLine("a".repeat(5 * mib));
  for (let i = 0; i < line.length; i += 8192) acp.receive(line.slice(i, i + 8192));
  acp.receive("\n \r\n " + updateLine("ok") + "\r\n");
  assert.equal(acp.failure?.message, undefined);
  assert.deepEqual(seen, [5 * mib, 2]);
});

test("ACP resumes a same-chunk prompt response before new stdout after an update throws", async () => {
  const seen = [];
  const acp = new Acp({}, { update({ id }) {
    seen.push([id, acp.promptId]);
    if (id === "first") throw new Error("update failed");
  } });
  acp.process = { write() {} };
  const prompt = acp.request("session/prompt", {}, new AbortController().signal, 1000);
  const response = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { stopReason: "end_turn" } });
  const chunk = updateLine("first") + "\n" + response + "\n";
  assert.throws(() => acp.receive(chunk), /update failed/);
  acp.receive(updateLine("next") + "\n");
  assert.deepEqual(await prompt, { stopReason: "end_turn" });
  assert.deepEqual(seen, [["first", 1], ["next", undefined]]);
  assert.equal(acp.failure, undefined);
});

test("ACP stdout counts UTF-8 bytes before joining complete or unfinished lines", () => {
  const padding = " ".repeat(mib);
  const line = updateLine("é");
  const tail = padding.slice(Buffer.byteLength(line)) + line;
  for (const suffix of ["\n", " \n", " "]) {
    const seen = [];
    const acp = new Acp({}, { update: ({ id }) => seen.push(id) });
    for (let i = 0; i < 127; i++) acp.receive(padding);
    acp.receive(tail);
    assert.equal(acp.failure?.message, undefined);
    if (suffix !== "\n") acp.fragments.join = () => assert.fail("joined oversized line");
    acp.receive(suffix + (suffix.endsWith("\n") ? updateLine("same") + "\n" : ""));
    if (suffix !== "\n") {
      assert.equal(acp.failure?.message, "Antigravity CLI sent an ACP message larger than Buzz can handle.");
      assert.equal(acp.fragments.length, 0);
    }
    acp.receive(updateLine("later") + "\n");
    assert.deepEqual(seen, suffix === "\n" ? ["é", "same", "later"] : []);
  }
});

test("ACP failure discards partial stdout immediately and invalid JSON stops dispatch", () => {
  const acp = new Acp({}, { update: () => assert.fail("unexpected update") });
  acp.receive("partial");
  assert.equal(acp.fragments.length, 1);
  acp.fail(new Error("closed"));
  assert.equal(acp.fragments.length, 0);
  assert.equal(acp.frameBytes, 0);
  const invalid = new Acp({}, acp.events);
  invalid.receive("invalid\n" + updateLine("ignored") + "\n");
  assert.equal(invalid.failure?.message, "Antigravity CLI sent invalid ACP data. Check that agy acp works in a terminal.");
});

test("diagnostics, Activity request lines and fallback replies retain their 4 MiB caps", async (t) => {
  const text = "a".repeat(4 * mib);
  const messages = new AgentMessages(() => assert.fail("unexpected diagnostic"));
  messages.update(textChunk("⚠ agent executor error:"));
  messages.update(textChunk(text));
  assert.equal(messages.text.length, text.length);
  const activity = new ActivityPrompt();
  activity.section = { request: true };
  activity.append(text + "!");
  assert.equal(activity.line.length, text.length);
  assert.equal(activity.clippedLine, true);
  const f = fixture(t, { onPrompt(prompt) {
    prompt.chunk("discard");
    prompt.chunk(text);
    prompt.finish();
  } });
  await (await f.start()).done;
  assert.equal(f.replies[0].via, "fallback");
  assert.equal(f.replies[0].text.length, text.length);
  assert.ok(f.replies[0].text === text);
});

// Exercise the contributed tab's lifecycle without a DOM or dependencies.
function activityView() {
  const mounted = new Map();
  let instance, root, effects, rendered;
  function hook() {
    const index = instance.index++;
    return instance.hooks[index] ??= {};
  }
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useId: () => "activity-select",
    useMemo: (factory) => factory(),
    useRef: () => hook(),
    useState: (initial) => {
      const state = hook();
      if (!Object.hasOwn(state, "value")) state.value = typeof initial === "function" ? initial() : initial;
      return [state.value, (next) => { state.value = typeof next === "function" ? next(state.value) : next; }];
    },
    useEffect: (setup, deps) => {
      const state = hook();
      if (state.deps?.length === deps.length && deps.every((value, index) => Object.is(value, state.deps[index]))) return;
      state.deps = deps;
      effects.push(() => {
        state.cleanup?.();
        state.cleanup = setup();
      });
    },
    useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
  };
  function text(node) {
    if (Array.isArray(node)) return node.map(text).join("\n");
    if (typeof node === "string") return node;
    return node?.children ? text(node.children) : "";
  }
  function unmount(path, component) {
    for (const state of component.hooks) state.cleanup?.();
    mounted.delete(path);
  }
  function render() {
    const seen = new Set();
    effects = [];
    function expand(node, path) {
      if (Array.isArray(node)) return node.map((child, index) => expand(child, path + "/" + index));
      if (typeof node?.type === "function") {
        const key = JSON.stringify([path, node.type.name, node.props?.key]);
        seen.add(key);
        if (!mounted.has(key)) mounted.set(key, { hooks: [] });
        instance = mounted.get(key);
        instance.index = 0;
        const props = node.children?.length ? { ...node.props, children: node.children } : node.props;
        return expand(node.type(props), path + "/render");
      }
      return node?.children ? { ...node, children: expand(node.children, path + "/" + node.type) } : node;
    }
    rendered = expand(root, "");
    for (const [path, component] of mounted) {
      if (!seen.has(path)) unmount(path, component);
    }
    for (const effect of effects) effect();
    return text(rendered);
  }
  function nodes(node, type) {
    if (Array.isArray(node)) return node.flatMap((child) => nodes(child, type));
    if (node?.type === type) return [node];
    return node?.children ? nodes(node.children, type) : [];
  }
  const view = {
    react, text: render,
    open(tab, props) { view.close(); root = { type: tab.component, props }; return render(); },
    update(props) { root.props = props; return render(); },
    nodes: (type, within = rendered) => nodes(within, type),
    select(value) { view.nodes("select")[0].props.onChange({ target: { value } }); return render(); },
    close() { for (const [path, component] of mounted) unmount(path, component); },
  };
  return view;
}

function nativeActivityView() {
  const view = activityView();
  function Transcript(props) { return view.react.createElement("native-transcript", props); }
  return { ...view, ui: { Transcript }, panel: () => view.nodes("native-transcript")[0]?.props };
}

function nativePickerView({ tabbed = false } = {}) {
  const view = nativeActivityView();
  const { react } = view;
  function Subview({ children, ...props }) { return react.createElement("native-subview", props, ...children); }
  function useOpenTranscript(conversation, title, request, close) {
    const place = JSON.stringify([conversation?.channelId, conversation?.rootId]);
    const [shown, setShown] = react.useState();
    const offered = react.useRef();
    let active = shown?.place === place ? shown : undefined;
    if (request && offered.current !== request.opening) {
      offered.current = request.opening;
      if (request.initial) {
        active = { place, row: request.initial, initial: true };
        setShown(active);
      }
    }
    react.useEffect(() => { request?.done(); }, [request?.opening]);
    return {
      open: active?.row,
      show: (row) => setShown({ place, row }),
      back: (options) => {
        if (tabbed && active?.initial && !options?.keepOwner) close?.();
        setShown(undefined);
      },
    };
  }
  return {
    ...view,
    ui: { ...view.ui, Subview, useOpenTranscript },
    subview: () => view.nodes("native-subview")[0]?.props,
    viewTranscript: (label) => {
      const button = view.nodes("button").find(({ props }) => props["aria-label"] === `View transcript: ${label}`);
      assert.ok(button, label);
      button.props.onClick();
      return view.text();
    },
  };
}

const sparkleActivity = (fixture) => fixture.registration.tabs.find(({ role }) => role === "activity");
const activityBinding = (agent, place) =>
  "digital.panos.sparkle-buzz-plugin/session/agy/" + JSON.stringify([agent, place]);
const promptEvent = (id, content) => ({ id, content, pubkey: "e".repeat(64), display_name: "Requester" });
const eventPrompt = (event) => `<buzz-event>\n${JSON.stringify(event)}\n</buzz-event>`;
const activitySignal = () => new AbortController().signal;

function saveActivity(f, place, id, label, at = Date.now()) {
  f.storage.set(activityBinding("test-agent", place), JSON.stringify({ id, label, at, cwd: "/old/work", cursor: "opaque" }));
}

function fixture(t, options = {}) {
  const storage = new Map();
  const messages = [];
  const replies = [];
  const bridges = [];
  const processes = [];
  const prompts = [];
  const toolCalls = [];
  const routed = [];
  const waiting = new Map();
  const permissionsWaiting = new Map();
  const permissions = [];
  const sessionModes = new Map();
  const permissionOptions = [
    { kind: "allow_always", optionId: "always" },
    { kind: "allow_once", optionId: "once" },
    { kind: "reject_once", optionId: "deny" },
  ];
  const manifest = { protocolVersion: 1, agentInfo: options.agentInfo, agentCapabilities: {
    loadSession: true, mcpCapabilities: { http: true },
    ...(options.append && { sessionCapabilities: { close: {} }, _meta: { antigravity: { systemPrompt: { append: true } } } }),
  } };
  const configOptions = (model, effort, mode) => [{
    id: "model", type: "select", category: "model", currentValue: model,
    options: options.modelChoices ?? [
      { value: "gemini-default", name: "Fixture default" },
      { value: "gemini-test", name: "Fixture Gemini" },
      { value: "claude-test", name: "Fixture Claude" },
    ],
  }, ...(model === "gpt-oss-test" ? [] : [{
    id: "thinking-id", type: "select", category: "thought_level", currentValue: effort,
    options: [{ name: "Levels", options: [
      { value: "low", name: "Low" }, { value: "high", name: "High" },
      ...(model === "gemini-test" ? [{ value: "xhigh", name: "Extra" }] : []),
    ] }],
  }]), ...(options.modeUnavailable ? [] : [{
    id: "mode", type: "select", category: "mode", currentValue: mode,
    options: (options.modeChoices ?? ["default", "accept-edits", "plan"]).map((value) => ({ value, name: value })),
  }])];
  let registration, cleanup, restored = 0;
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      get length() { return storage.size; },
      key: (index) => [...storage.keys()][index] ?? null,
      getItem: (key) => storage.get(key),
      setItem: (key, value) => storage.set(key, value),
      removeItem: (key) => storage.delete(key),
    },
  });
  t.after(async () => {
    for (const process of processes) process.exit();
    await Promise.resolve();
    try { await cleanup?.(); }
    finally { delete globalThis.localStorage; }
  });

  const host = {
    ...(options.onProcessLimit && { onProcessLimit: options.onProcessLimit }),
    resolveDirectory: options.resolveDirectory ?? (async (path) => path.replace(/^~/, "/home/test")),
    readFile: options.readFile ?? (async (path) => new TextEncoder().encode(options.files?.get(path) ?? "")),
    async serveMcp(handler) {
      await options.admitMcp?.();
      const port = 2000 + bridges.length;
      const stopped = deferred();
      const bridge = {
        handler,
        url: `http://127.0.0.1:${port}/mcp`,
        headers: [{ name: "Authorization", value: `Bearer token-${port}` }],
        closed: stopped.promise,
        disconnect: () => stopped.resolve(),
        isClosed: false,
        close: async () => {
          await options.beforeBridgeClose?.();
          bridge.isClosed = true;
          stopped.resolve();
        },
      };
      bridges.push(bridge);
      await options.beforeBridge?.();
      return bridge;
    },
    async spawn(id, spawnOptions) {
      const { args, cwd, onStdout } = spawnOptions;
      assert.equal(id, "agy");
      assert.equal(args, undefined);
      await options.admitSpawn?.(spawnOptions);
      let bridge;
      assert.match(cwd, /^(?:\/|[A-Za-z]:[\\/])/);
      const exit = deferred();
      const record = { id, closed: false, exit: () => { record.closed = true; exit.resolve(null); } };
      let model = options.modelDefault ?? "gemini-default";
      let effort = "low";
      let mode = options.mode ?? "default";
      let permissionSequence = 0;
      const emit = (...frames) => {
        const data = frames.map((message) => JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n").join("");
        onStdout(data.slice(0, 8));
        onStdout(data.slice(8));
      };
      processes.push(record);
      const session = options.sessionId?.(processes.length) ?? `${options.sessionPrefix ?? "session"}-${processes.length}`;
      await options.beforeSpawn?.();
      return {
        exited: exit.promise,
        kill: async () => options.kill ? options.kill(record) : record.exit(),
        write: async (line) => {
          const message = JSON.parse(line);
          messages.push(message);
          const { id, method, params } = message;
          const respond = (result) => emit({ id, result });
          const update = (value, sessionId = params.sessionId) => emit({
            method: "session/update", params: { sessionId, update: value },
          });
          const permissionRequest = (toolCall, sessionId = params.sessionId, offered = permissionOptions) => ({
            id: `perm-${++permissionSequence}`, method: "session/request_permission", params: {
              sessionId, options: offered,
              toolCall: { toolCallId: `call-${permissions.length}`, ...(typeof toolCall === "string" ? { name: toolCall } : toolCall) },
            },
          });
          const ask = (...args) => emit(permissionRequest(...args));
          if (method === "initialize") return respond(options.capabilities ?? manifest);
          if (method === "session/new" || method === "session/load") {
            if (method === "session/load" && options.loadFails) return emit({ id, error: { code: -32602, message: "Fixture load rejection" } });
            if (options.authError || (method === "session/load" && options.loadAuthError)) {
              return emit({ id, error: { code: -32000, message: "Authentication required PRIVATE" } });
            }
            if (method === "session/load") {
              mode = sessionModes.get(params.sessionId) ?? mode;
              if (options.loadPicks) ({ model, effort } = options.loadPicks);
              if (!params.mcpServers.length) await options.beforeRead?.();
              for (const value of options.historyBySession?.get(params.sessionId) ?? options.history ?? []) update(value);
            }
            if (options.setupPermission) ask(options.setupPermission);
            const [server] = params.mcpServers;
            if (server) {
              bridge = bridges.find(({ url }) => url === server.url);
              assert.ok(bridge);
              assert.match(server.name, /^buzz_[0-9a-f]{16}$/);
              assert.equal(server.type, "http");
              assert.deepEqual(server.headers, bridge.headers);
              bridge.name = server.name;
              if (!options.skipListing) {
                const { result } = await bridge.handler({ method: "tools/list", id: 76 });
                assert.deepEqual(result.tools.map(({ name }) => name), ["lookup", "dispatch"]);
              }
            }
            return respond({ sessionId: session, configOptions: configOptions(model, effort, mode) });
          }
          if (method === "session/set_config_option") {
            if (options.rejectOption === params.configId) return emit({ id, error: options.rpcError });
            if (params.configId === "mode") {
              if (options.modeRejected) return emit({ id, error: { code: -32603, message: "PRIVATE MODE ERROR" } });
              if (!options.modeIgnored) mode = params.value;
              sessionModes.set(params.sessionId, mode);
              if (options.modeResetsPicks) {
                model = "gemini-default";
                effort = "low";
              }
            } else if (params.configId === "model") {
              if (!options.ignoreModel) model = params.value;
              if (model === "gemini-default" && effort === "xhigh") effort = "low";
            } else {
              assert.equal(params.configId, "thinking-id");
              effort = params.value;
            }
            const override = options.selectionModes?.[params.configId];
            const reportedMode = override === undefined ? mode : override;
            const reportedOptions = configOptions(model, effort, reportedMode)
              .filter(({ category }) => category !== "mode" || reportedMode !== null);
            const trailingUpdate = options.selectionUpdates?.[params.configId];
            const result = { configOptions: reportedOptions };
            if (!trailingUpdate) return respond(result);
            return emit({ id, result }, {
              method: "session/update", params: { sessionId: params.sessionId, update: trailingUpdate },
            });
          }
          if (method === "session/prompt") {
            if (options.promptError) return emit({ id, error: options.promptError });
            const request = async (name, args) => bridge.handler({ id: 77, method: "tools/call", params: { name, arguments: args } });
            const remote = {
              params, model, effort: model === "gpt-oss-test" ? undefined : effort, activeMode: mode, update, ask,
              chunk: (text) => update(textChunk(text)),
              mode: (currentModeId) => update({ sessionUpdate: "current_mode_update", currentModeId }),
              request,
              call: (tool, args) => request("dispatch", { tool, arguments: args }),
              finish: () => respond({ stopReason: "end_turn" }),
              finishWithLateText: () => emit(
                { id, result: { stopReason: "end_turn" } },
                { method: "session/update", params: { sessionId: params.sessionId, update: textChunk("Late text") } },
              ),
              finishWithLatePermissions: (...toolCalls) => emit(
                { id, result: { stopReason: "end_turn" } },
                ...toolCalls.map((toolCall) => permissionRequest(toolCall)),
              ),
              fail: () => emit({ id, error: { code: -32603, message: "PRIVATE KEY VALUE" } }),
            };
            prompts.push(remote);
            waiting.get(prompts.length - 1)?.resolve(remote);
            options.onPrompt?.(remote);
            return;
          }
          if (method === "session/close") return respond({});
          if (method === "session/cancel") {
            if (options.cancelFails) throw new Error("Could not cancel the fixture prompt");
            return record.exit();
          }
          if (typeof id === "string" && id.startsWith("perm-")) {
            permissions.push(message.result.outcome);
            permissionsWaiting.get(permissions.length)?.resolve();
            permissionsWaiting.delete(permissions.length);
          }
        },
      };
    },
  };
  const activate = () => (options.apply ?? apply)({
    host: { ...host, ...options.usageHost }, react: options.react ?? {}, effect: (setup) => { cleanup = setup(); },
    settingsCards: options.settingsCards,
    agents: {
      ui: options.ui,
      storage: options.agentStore,
      conversationReads: options.conversationReads,
      register: (spec) => { registration = spec; },
      harness: {
        conversation: async (delivery, scope) => options.unadmitted ? undefined : options.conversation ?? {
          channel: delivery.channel ?? "test-channel",
          key: scope === "thread" && delivery.root && !delivery.dm ? `${delivery.channel ?? "test-channel"}/${delivery.root}` : delivery.channel ?? "test-channel",
          where: "#test-channel", route: delivery.root,
        },
        systemPrompt: options.systemPrompt ?? (async (delivery, { instructions }) => `System: ${instructions}${delivery.standing ?? ""}`),
        turnPrompt: async (delivery, _conversation, { cursor }) => {
          await options.beforePrompt?.(delivery);
          const text = delivery.promptText ?? `${await delivery.wakeText?.() ?? `Incoming ${delivery.number}`}; saved ${cursor ?? "none"}`;
          const notes = options.notes?.splice(0) ?? [];
          return {
            cursor: `cursor-${delivery.number}`, text: [text, ...notes].join("\n"),
            restore: () => { restored++; options.notes?.push(...notes); },
          };
        },
        standalonePrompt: (agent, text) => `Standalone for ${agent.key}\n${text}`,
        tools: (_agent, conversation, toolOptions) => async (message) => {
          if (message.method === "tools/list") return { result: { tools: options.tools ?? [
            { name: "send", inputSchema: { type: "object" } },
            { name: "reply_in_subthread", inputSchema: { type: "object" } },
            { name: "search", inputSchema: { type: "object" } },
          ] } };
          if (message.method === "tools/call") {
            toolCalls.push(message.params);
            routed.push(conversation?.route);
          }
          if (message.method === "tools/call") await options.beforeTool?.(message, conversation, toolOptions);
          if (message.method === "tools/call" && options.toolResponse) {
            const response = await options.toolResponse(message);
            if (response !== undefined) return response;
          }
          if (message.method === "tools/call" && ["send", "reply_in_subthread"].includes(message.params.name)) {
            const { channel, reply, parent, text } = message.params.arguments;
            const failure = (!conversation && !channel && !reply && !parent) || options.sendFails || await options.beforeSend?.(message);
            if (failure) return { result: { isError: true } };
            replies.push({ text, via: "mcp", ...(channel && { channel }) });
          }
          return { result: {} };
        },
        reply: async (agent, conversation, text, replyOptions = {}) => {
          options.onReplyOptions?.(replyOptions);
          const { notifyOwner } = replyOptions;
          options.onReply?.({ agent, conversation, notifyOwner });
          replies.push({ text, via: notifyOwner ? "error" : "fallback" });
        },
      },
    },
  });
  activate();
  let sequence = 0;
  const waitForPrompt = (index) => {
    if (prompts[index]) return prompts[index];
    if (!waiting.has(index)) waiting.set(index, deferred());
    return waiting.get(index).promise;
  };
  function delivery(input = {}) {
    const turn = {
      number: ++sequence, agent: { key: "test-agent" }, config: {},
      signal: new AbortController().signal, current: () => true,
      accepted: () => { turn.acceptedCount = (turn.acceptedCount ?? 0) + 1; },
      acknowledged: () => { turn.acknowledgedCount = (turn.acknowledgedCount ?? 0) + 1; },
      ignored: () => { turn.wasIgnored = true; },
      workingUntil: (done) => { turn.done = done; void done.catch(() => {}); },
      interruptible: (stop) => { turn.stop = stop; },
      ...input,
    };
    return turn;
  }
  async function start(input) {
    const turn = delivery(input);
    await registration.run(turn);
    return turn;
  }
  function startOnce({ input, signal = new AbortController().signal, prompt = async () => "Check the one-off timer." } = {}) {
    return registration.runOnce({ delivery: delivery({ trigger: { type: "timer" }, ...input }), key: "timer/once", signal, prompt });
  }
  return {
    get registration() { return registration; },
    reload: async () => { await cleanup(); activate(); },
    waitForPermissions(count) {
      if (permissions.length >= count) return Promise.resolve();
      if (!permissionsWaiting.has(count)) permissionsWaiting.set(count, deferred());
      return permissionsWaiting.get(count).promise;
    },
    start, startOnce, waitForPrompt, storage, messages, replies, bridges, processes, prompts, permissions, toolCalls, routed, restored: () => restored,
  };
}

function usageTurnFixture(t) {
  const starts = new Map(), files = new Map(), writes = [];
  const agent = { key: "a".repeat(64), pubkey: "a".repeat(64) };
  const id = (number) => `f0000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
  let enabled = false;
  const f = fixture(t, {
    sessionId: id,
    settingsCards: { has: (key) => key === "buzz.usage/usage" && enabled },
    agentStore: {
      keys: () => [...starts.keys()], get: (key) => starts.get(key),
      set: async (key, value) => {
        writes.push(key);
        if (value === null) starts.delete(key);
        else starts.set(key, value);
      },
    },
    conversationReads: (key) => ({ ownerReadable: (channel) => key === agent.key && channel === "test-channel" }),
    usageHost: {
      readLink: async () => null,
      readFile: async (path) => {
        if (!files.has(path) && /\/logs\/transcript\.jsonl$/.test(path)) throw new Error(`${path}: No such file`);
        return new TextEncoder().encode(files.get(path) ?? "");
      },
    },
  });
  return {
    f, agent, starts, writes, enable: () => { enabled = true; },
    transcript(sessionId, count) {
      files.set(`/home/test/.gemini/antigravity-cli/brain/${sessionId}/.system_generated/logs/transcript.jsonl`,
        JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 1, created_at: new Date(Date.now()).toISOString(),
          status: "DONE", model: "gemini-3.1-pro-low", output_tokens: count }) + "\n");
    },
    usage: () => f.registration.usage(agent, { since: 0, signal: new AbortController().signal }),
  };
}

test("records a Sparkle session before its first prompt and keeps it through Stop, New session and reload", async (t) => {
  const { f, agent, starts, writes, transcript, usage } = usageTurnFixture(t);
  const turn = await f.start({ agent });
  const { params: { sessionId } } = await f.waitForPrompt(0);
  assert.equal(f.storage.size, 0, "the first prompt has not been acknowledged");
  assert.equal(JSON.parse([...starts.values()][0])[0].id, sessionId);
  transcript(sessionId, 17);
  const [active] = await usage();
  assert.deepEqual(active.observations[0].tokens, { output: 17 });
  assert.equal(active.title, "#test-channel");
  assert.equal(writes.length, 1, "reading usage did not write state");
  assert.equal(f.processes.length, 1);
  await turn.stop();
  assert.deepEqual(await turn.done, { ok: true, stopped: true });
  await f.registration.sessionControls.run(agent, { channelId: "test-channel" }, "new");
  await f.reload();
  assert.deepEqual(await usage(), [active]);

  const replacement = await f.start({ agent });
  const prompt = await f.waitForPrompt(1);
  assert.notEqual(prompt.params.sessionId, sessionId);
  transcript(prompt.params.sessionId, 31);
  prompt.finish();
  await replacement.done;
  await f.reload();
  assert.deepEqual((await usage()).map(({ id }) => id).sort(), [sessionId, prompt.params.sessionId]);
  const resumed = await f.start({ agent });
  const resumedPrompt = await f.waitForPrompt(2);
  assert.equal(resumedPrompt.params.sessionId, prompt.params.sessionId);
  resumedPrompt.finish();
  await resumed.done;
  assert.equal(writes.length, 2, "resuming an indexed session kept its original start");
});

test("keeps recent warm-session usage after the original start expires and the conversation resets", async (t) => {
  const { f, agent, starts, transcript, usage } = usageTurnFixture(t);
  const start = Date.UTC(2026, 9, 1, 10), day = 86_400_000;
  let now = start;
  t.mock.method(Date, "now", () => now);
  async function turn(index, tokens) {
    const delivery = await f.start({ agent });
    const prompt = await f.waitForPrompt(index);
    transcript(prompt.params.sessionId, tokens);
    prompt.finish();
    await delivery.done;
    return prompt.params.sessionId;
  }
  const sessionId = await turn(0, 7);
  await f.reload();
  now = start + 32 * day - 60_000;
  assert.equal(await turn(1, 17), sessionId);
  const process = f.processes.at(-1);
  now += 120_000;
  assert.equal(await turn(2, 31), sessionId);
  assert.equal(f.processes.at(-1), process, "the process remained warm when the original record expired");
  const [before] = await usage();
  assert.equal(before.startedAt, start);
  await f.registration.sessionControls.run(agent, { channelId: "test-channel" }, "new");
  await f.reload();
  assert.equal(f.storage.size, 0);
  assert.deepEqual(await usage(), [before]);
  assert.deepEqual(before.observations.map(({ tokens }) => tokens.output), [31]);
  assert.equal(starts.size, 2, "the original day and current day remain until the old bucket is pruned");
});

test("indexes standalone turns with Usage off and keeps routine keys only while enabled", async (t) => {
  const { f, agent, starts, enable, transcript, usage } = usageTurnFixture(t);
  const day = 86_400_000;
  let now = Date.now() - 33 * day;
  t.mock.method(Date, "now", () => now);
  async function standalone(index) {
    const result = f.startOnce({ input: { agent } });
    const prompt = await f.waitForPrompt(index);
    transcript(prompt.params.sessionId, index + 10);
    prompt.finish();
    assert.deepEqual(await result, { ok: true });
    return prompt.params.sessionId;
  }
  const expired = await standalone(0);
  assert.equal((await usage())[0].id, expired);
  now += 33 * day;
  const off = await standalone(1);
  enable();
  const on = await standalone(2);
  await f.reload();
  const snapshots = await usage();
  assert.equal(starts.size, 1, "the expired day bucket was pruned at session start");
  assert.equal(f.storage.size, 0, "standalone runs have no conversation bindings");
  assert.deepEqual(snapshots.map(({ id, wake, channelId }) => [id, wake, channelId]).sort(), [
    [off, undefined, undefined], [on, "timer/once", undefined],
  ]);
});

test("imports as a one-file Buzz plugin and declares only the Antigravity ACP process", async () => {
  const manifest = JSON.parse(await readFile(new URL("../manifest.json", import.meta.url)));
  assert.equal(manifest.name, "Sparkle");
  assert.equal(manifest.id, "digital.panos.sparkle-buzz-plugin");
  assert.match(manifest.description, /^Buzz plugin for Antigravity/);
  assert.equal(manifest.apiVersion, 1);
  assert.deepEqual(manifest.host, {
    files: true, mcp: true, processes: [
      { id: "agy", program: "agy", args: ["acp", "--process-per-session"], agentEnv: true },
    ],
  });
});

test("agent environment follows warm turns, standalone runs and retirement", async (t) => {
  const starts = [];
  const f = fixture(t, { admitSpawn: (options) => starts.push(options), onPrompt: (p) => p.finish() });
  const a = { key: "community/a", pubkey: "a".repeat(64) };
  const b = { key: "community/b", pubkey: "b".repeat(64) };
  for (const agent of [a, b, a]) await (await f.start({ agent })).done;
  assert.equal(starts.length, 2);
  await f.registration.retire(a.key);
  assert.deepEqual(f.processes.map((p) => p.closed), [true, false]);
  await (await f.start({ agent: a })).done;
  await f.startOnce({ input: { agent: b } });
  assert.deepEqual(starts.map((s) => s.envAgent), [a.pubkey, b.pubkey, a.pubkey, b.pubkey]);
  for (const start of starts) assert.deepEqual(start.secrets, ["agent-env"]);
});

test("agent environment scopes model discovery and retirement within one workspace", async (t) => {
  const starts = [];
  const f = fixture(t, { admitSpawn: (options) => starts.push(options) });
  const a = { key: "community/a", pubkey: "a".repeat(64) };
  const b = { key: "community/b", pubkey: "b".repeat(64) };
  await Promise.all([a, b, a].map((agent) => f.registration.models(agent)));
  await f.registration.retire(a.key);
  await f.registration.models(b);
  await f.registration.models(a);
  assert.deepEqual(starts.map((s) => s.envAgent), [a.pubkey, b.pubkey, a.pubkey]);
  for (const start of starts) assert.deepEqual(start.secrets, ["agent-env"]);
});

const secretRefusal = "That secret is not available to this process";
test("agent environment retries only the legacy secret refusal and preserves room requests", async (t) => {
  const starts = [];
  const f = fixture(t, { admitSpawn(options) {
    starts.push(options);
    if (options.secrets) throw secretRefusal;
  }, onPrompt: (p) => p.finish() });
  await (await f.start({ agent: { key: "community/a", pubkey: "a".repeat(64) } })).done;
  assert.equal(starts.length, 2);
  assert.ok(starts[0].makeRoom);
  assert.equal(starts[1].makeRoom, starts[0].makeRoom);
  assert.ok(!("secrets" in starts[1]) && !("envAgent" in starts[1]));
});

test("agent environment refusal after cancellation cannot start a second process", async (t) => {
  const lifetime = new AbortController();
  const attempts = [];
  const f = fixture(t, { admitSpawn(options) {
    attempts.push(options);
    lifetime.abort();
    throw new Error(secretRefusal);
  } });
  assert.equal((await f.startOnce({ signal: lifetime.signal })).ok, false);
  await new Promise(setImmediate);
  assert.equal(attempts.length, 1);
  assert.deepEqual(attempts[0].secrets, ["agent-env"]);
});

test("agent environment never retries other host failures or exposes diagnostics", async (t) => {
  let failure;
  const attempts = [];
  const f = fixture(t, { admitSpawn(options) {
    attempts.push(options);
    throw failure;
  } });
  for (failure of ["Too many processes are running", "ENOENT", secretRefusal + " private",
    "That agent can't have environment variables of its own", new DOMException("cancelled", "AbortError")]) {
    attempts.length = 0;
    await assert.rejects(f.registration.models({}), failure === "Too many processes are running"
      ? /Too many processes/ : /could not start Antigravity CLI/);
    assert.equal(attempts.length, 1);
    assert.deepEqual(attempts[0].secrets, ["agent-env"]);
  }
});

test("the directory listing uses the Sparkle name and subtitle", async () => {
  const listing = await readFile(new URL("../buzz-listing.yaml", import.meta.url), "utf8");
  assert.match(listing, /^tagline: Buzz plugin for Antigravity$/m);
  assert.match(listing, /^category: agents$/m);
  assert.match(listing, /Choose Sparkle as the agent type/);
});

test("registers the Sparkle agent type", (t) => {
  const { registration } = fixture(t);
  assert.equal(registration.id, "sparkle");
  assert.equal(registration.title, "Sparkle");
  assert.equal(registration.description, "Buzz plugin for Antigravity.");
  assert.equal(registration.summary({ config: {} }), "Sparkle");
  assert.equal(registration.summary({ config: { model: "claude-test" } }), "claude-test");
});

test("registers the supplied agent-type sparkle at the card and picker sizes", async (t) => {
  const source = await readFile(new URL("../plugin-icon.svg", import.meta.url), "utf8");
  const viewBox = source.match(/viewBox="([^"]+)"/)[1];
  const pathData = source.match(/<path d="([^"]+)"/)[1];
  const { registration } = fixture(t, {
    react: { createElement: (type, props, ...children) => ({ type, props, children }) },
  });

  for (const [size, dimension] of [[16, "1rem"], [20, "1.25rem"]]) {
    const icon = registration.icon({ size, "aria-hidden": "true" });
    assert.equal(icon.type, "svg");
    assert.equal(icon.props.width, dimension);
    assert.equal(icon.props.height, dimension);
    assert.equal(icon.props.viewBox, viewBox);
    assert.equal(icon.props.fill, "currentColor");
    assert.equal(icon.props["aria-hidden"], "true");
    assert.equal(icon.props.focusable, "false");
    assert.deepEqual(icon.children, [{ type: "path", props: { d: pathData }, children: [] }]);
  }
});

test("shared preferences apply the plugin defaults for omitted fields", (t) => {
  const { registration } = fixture(t);
  const { schema, withSynced } = registration.syncedSettings;
  assert.deepEqual(schema, { model: "string", effort: "string", scope: ["thread", "channel"] });
  const local = {
    model: "gemini-test", effort: "high", scope: "channel", workspace: "/local/work",
    acceptWorkspaceEdits: true, allowShellCommands: true, approvedMcpServers: ["local"], instructions: "Local prompt.",
  };
  assert.deepEqual(withSynced(local, {}), { ...local, model: "", effort: "", scope: "thread" });
  assert.deepEqual(withSynced(local, { model: "", scope: "thread", workspace: "/other/work", acceptWorkspaceEdits: false, allowShellCommands: false }),
    { ...local, model: "", effort: "", scope: "thread" });
  assert.deepEqual(withSynced({}, { acceptWorkspaceEdits: true, allowShellCommands: true }),
    { model: "", effort: "", scope: "thread" });
  assert.deepEqual(registration.carry(local), { workspace: "/local/work", instructions: "Local prompt." });
  assert.equal(registration.adopt(registration.carry(local), {}).allowShellCommands, false);
});

function settingsView(t, pluginApply = apply) {
  const state = [];
  let hook = 0;
  const { registration } = fixture(t, { apply: pluginApply, react: {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useId: () => "settings-",
    useEffect: () => {},
    useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
    useState(initial) {
      const index = hook++;
      if (index === state.length) state.push(typeof initial === "function" ? initial() : initial);
      const update = (next) => { state[index] = typeof next === "function" ? next(state[index]) : next; };
      return [state[index], update];
    },
  } });
  const { component: Settings, splitSettings } = registration.tabs.find(({ role }) => role === "settings");
  const find = (node, matches) => {
    if (matches(node)) return node;
    for (const child of node?.children?.flat(Infinity) ?? []) {
      const found = find(child, matches);
      if (found) return found;
    }
  };
  const render = (props) => {
    hook = 0;
    const editor = Settings(props);
    const form = editor.type(editor.props);
    const fields = form.children.find((child) => typeof child?.type === "function");
    return { form, control: (key) => find(fields.type(fields.props), (node) => node?.props?.id === `settings-${key}`) };
  };
  const createFields = (props) => {
    hook = 0;
    const fields = registration.Create(props);
    return fields.type(fields.props);
  };
  const createControl = (props, key) => find(createFields(props), (node) => node?.props?.id === `settings-${key}`);
  return { render, createFields, createControl, find, splitSettings, defaults: registration.defaults, unmount: () => { state.length = 0; } };
}

test("Create and Settings keep Accept workspace edits off by default and save it locally", async (t) => {
  const view = settingsView(t);
  assert.equal(view.defaults().config.acceptWorkspaceEdits, false);
  let draft;
  const create = (config, disabled) => view.createControl({ config, disabled, onChange: (value) => { draft = value; } }, "acceptWorkspaceEdits");
  assert.equal(create({ acceptWorkspaceEdits: "true" }).props["aria-checked"], false);
  const control = create({ workspace: "/fixture" });
  assert.equal(control.props.role, "switch");
  assert.equal(control.props["aria-describedby"], "settings-workspace-edits-help");
  control.props.onClick();
  assert.equal(draft.workspace, "/fixture");
  assert.equal(create(draft, true).props["aria-checked"], true);
  assert.equal(create(draft, true).props.disabled, true);

  view.unmount();
  let agent = { key: "test-agent", config: { workspace: "/fixture" }, configBase: { settings: "rev-1" } };
  const save = async (config) => { agent = { ...agent, config }; };
  const render = (settingsSection) => view.render({ agent, save, settingsSection });
  const toggle = () => render("runtime").control("acceptWorkspaceEdits");
  const submit = () => render("runtime").form.props.onSubmit({ preventDefault() {} });
  assert.equal(render("identity").control("acceptWorkspaceEdits"), undefined);
  assert.equal(toggle().props["aria-checked"], false);
  toggle().props.onClick();
  await submit();
  assert.equal(agent.config.acceptWorkspaceEdits, true);
  view.unmount();
  assert.equal(toggle().props["aria-checked"], true);
  toggle().props.onClick();
  await submit();
  assert.equal(agent.config.acceptWorkspaceEdits, false);
});

test("Create and Settings keep shell approvals off by default with accessible OS access details", async (t) => {
  const view = settingsView(t);
  const key = "allowShellCommands";
  assert.equal(view.defaults().config[key], false);
  let draft;
  const createProps = { config: { workspace: "/fixture" }, onChange: (next) => { draft = next; } };
  const control = () => view.createControl(createProps, key);
  const fields = view.createFields(createProps);
  const { children: rows } = view.find(fields, (node) => node?.props?.className === "buzz-settings-group" &&
    view.find(node, (descendant) => descendant?.props?.id === "settings-allowShellCommands"));
  const label = (row) => view.find(row, (node) => node?.type === "label");
  assert.deepEqual(rows.slice(-2).map((row) => label(row).children[0]), ["Accept workspace edits", "Allow shell commands"]);
  const button = control();
  assert.equal(button.props.role, "switch");
  assert.equal(button.props.type, "button");
  assert.equal(label(rows.at(-1)).props.htmlFor, button.props.id);
  const help = view.find(fields, (node) => node?.props?.id === button.props["aria-describedby"]);
  assert.match(help.children[0], /on this device.*files and services available to your OS user/);
  for (const value of [undefined, null, false, "true", 1, {}]) {
    createProps.config = { ...createProps.config, [key]: value };
    assert.equal(control().props["aria-checked"], false);
  }
  control().props.onClick();
  assert.equal(draft.workspace, "/fixture");
  assert.equal(draft[key], true);
  createProps.config = draft;
  createProps.disabled = true;
  assert.equal(control().props["aria-checked"], true);
  assert.equal(control().props.disabled, true);

  view.unmount();
  let agent = { key: "test-agent", config: { workspace: "/fixture" }, configBase: { settings: "rev-1" } };
  const saves = [];
  const save = async (config, options) => {
    saves.push({ config, options });
    agent = { ...agent, config };
  };
  const render = (settingsSection = "runtime") => view.render({ agent, save, settingsSection });
  const toggle = () => render().control(key);
  const buttonByLabel = (label) => view.find(render().form, (node) =>
    node?.type === "button" && node.children[0]?.children?.includes(label));
  assert.equal(render("identity").control(key), undefined);
  assert.equal(toggle().props["aria-checked"], false);
  assert.equal(buttonByLabel("Save"), undefined);
  toggle().props.onClick();
  assert.equal(toggle().props["aria-checked"], true);
  buttonByLabel("Discard changes").props.onClick();
  assert.equal(toggle().props["aria-checked"], false);
  assert.equal(saves.length, 0);
  for (const value of [true, false]) {
    toggle().props.onClick();
    assert.ok(buttonByLabel("Save"));
    await render().form.props.onSubmit({ preventDefault() {} });
    assert.equal(saves.at(-1).config[key], value);
    assert.deepEqual(saves.at(-1).options, { base: agent.configBase });
    assert.equal(toggle().props["aria-checked"], value);
    assert.equal(buttonByLabel("Discard changes"), undefined);
  }
});

test("the settings editor saves against the revision that supplied its draft", async (t) => {
  const view = settingsView(t);
  assert.equal(view.splitSettings, true);
  let agent = { key: "test-agent", config: view.defaults().config, configBase: { settings: "rev-1" } };
  let section;
  const attempts = [];
  const save = async (config, options) => {
    attempts.push({ config, base: options?.base });
    if (options?.base?.settings !== agent.configBase.settings) throw new Error("Settings changed elsewhere.");
    agent = { ...agent, config, configBase: { settings: `saved-${attempts.length}` } };
  };
  const render = () => view.render({ agent, save, settingsSection: section, settingsContent: "Agent details" });
  const change = (key, value) => render().control(key).props.onChange({ target: { value } });
  const submit = () => render().form.props.onSubmit({ preventDefault() {} });
  const receive = (settings, model) => {
    agent = { ...agent, config: { ...agent.config, model }, configBase: { settings } };
  };

  assert.equal(render().control("model").props.value, "");
  receive("rev-2", "gemini-test");
  section = "identity";
  assert.equal(render().control("model").props.value, "gemini-test");
  assert.equal(render().control("model").props.className, "buzz-button buzz-select-trigger");
  assert.equal(render().control("scope"), undefined);
  assert.equal(render().control("workspace"), undefined);
  assert.equal(render().form.children.includes("Agent details"), false);
  change("instructions", "Keep replies short.");
  view.unmount();
  section = "runtime";
  assert.equal(render().control("model"), undefined);
  assert.equal(render().control("instructions"), undefined);
  assert.equal(render().form.children.filter((child) => child === "Agent details").length, 1);
  change("scope", "channel");
  await submit();
  assert.deepEqual(attempts[0], { config: agent.config, base: { settings: "rev-2" } });
  assert.equal(agent.config.scope, "channel");
  assert.equal(agent.config.instructions, "Keep replies short.");

  change("scope", "thread");
  receive("rev-3", "gemini-newer");
  change("workspace", "/local/work");
  await submit();
  assert.deepEqual(attempts[1], {
    config: { ...agent.config, model: "gemini-test", scope: "thread", workspace: "/local/work" },
    base: { settings: "saved-1" },
  });
  assert.equal(render().form.children.find((child) => child?.props?.role === "alert").children[0], "Settings changed elsewhere.");

  change("scope", "channel");
  change("workspace", agent.config.workspace);
  section = "identity";
  assert.equal(render().control("model").props.value, "gemini-newer");
  section = "runtime";
  change("scope", "thread");
  await submit();
  assert.deepEqual(attempts[2], { config: agent.config, base: { settings: "rev-3" } });
  assert.equal(agent.config.scope, "thread");
});

test("discarding a staged harness switch drops its edits before staging the same switch again", async (t) => {
  const view = settingsView(t);
  const config = { ...view.defaults().config, instructions: "Original instructions" };
  const agent = { key: "test-agent", config };
  const saved = [];
  const stage = () => {
    const settingsHost = { pendingSave: async (next) => saved.push(next) };
    return () => view.render({ agent, settingsHost, settingsSection: "identity" });
  };
  const first = stage();
  first().control("instructions").props.onChange({ target: { value: "Discarded instructions" } });
  assert.equal(first().control("instructions").props.value, "Discarded instructions");
  // The host cancels the staged retype and unmounts the target editor.
  view.unmount();

  const retry = stage();
  assert.equal(retry().control("instructions").props.value, config.instructions);
  await retry().form.props.onSubmit({ preventDefault() {} });
  assert.deepEqual(saved, [config]);
});

test("a receiving runner uses synced model, thinking and scope with its own workspace and provider sessions", { timeout: 5000 }, async (t) => {
  const sender = fixture(t, { sessionPrefix: "sender" });
  const receiver = fixture(t, { sessionPrefix: "receiver" });
  const senderConfig = { model: "gemini-test", effort: "xhigh", scope: "channel", workspace: "/sender/work", instructions: "Sender prompt." };
  const local = { model: "", scope: "thread", workspace: "/receiver/work", instructions: "Receiver prompt." };
  const sessionKey = 'digital.panos.sparkle-buzz-plugin/session/agy/';
  const channelKey = sessionKey + '["test-agent","test-channel"]';
  const threadKey = sessionKey + '["test-agent","test-channel/thread"]';
  const localThread = JSON.stringify({ id: "receiver-thread", cwd: local.workspace, cursor: "thread-cursor" });
  receiver.storage.set(channelKey, JSON.stringify({ id: "receiver-channel", cwd: local.workspace, cursor: "channel-cursor" }));
  receiver.storage.set(threadKey, localThread);

  const first = await sender.start({ root: "thread", config: senderConfig });
  (await sender.waitForPrompt(0)).finish();
  await first.done;
  assert.equal(JSON.parse(sender.storage.get(channelKey)).id, "sender-1");

  const { schema } = sender.registration.syncedSettings;
  const outgoing = Object.fromEntries(Object.keys(schema).map((key) => [key, senderConfig[key]]));
  const incoming = JSON.parse(JSON.stringify(outgoing));
  assert.deepEqual(incoming, { model: "gemini-test", effort: "xhigh", scope: "channel" });
  const received = receiver.registration.syncedSettings.withSynced(local, incoming);
  assert.equal(receiver.registration.sessionControls.scope({ config: received }), "channel");
  const second = await receiver.start({ root: "thread", config: received, synced: incoming });
  const prompt = await receiver.waitForPrompt(0);
  prompt.finish();
  await second.done;

  const load = receiver.messages.find(({ method }) => method === "session/load");
  assert.equal(load.params.cwd, local.workspace);
  assert.equal(load.params.sessionId, "receiver-channel");
  assert.equal(prompt.params.sessionId, "receiver-channel");
  assert.equal(prompt.effort, "xhigh");
  assert.match(prompt.params.prompt[0].text, /Receiver prompt\.[\s\S]*saved channel-cursor/);
  assert.deepEqual(receiver.messages.find(({ method, params }) => method === "session/set_config_option" && params.configId === "model").params,
    { sessionId: "receiver-channel", configId: "model", value: "gemini-test" });
  assert.equal(receiver.storage.get(threadKey), localThread);
});

test("an ordinary turn refuses unavailable synced thinking and still permits a composer override", async (t) => {
  const f = fixture(t, { onPrompt: (prompt) => prompt.finish() });
  const synced = { model: "gemini-default", effort: "xhigh" };
  const config = f.registration.syncedSettings.withSynced({}, synced);
  await assert.rejects((await f.start({ config, synced })).done, /synced thinking level is unavailable/);
  assert.equal(f.prompts.length, 0);
  await (await f.start({ config, synced, effort: "high" })).done;
  assert.equal(f.prompts[0].effort, "high");
  await assert.rejects((await f.start({ config, synced })).done, /synced thinking level is unavailable/);
  assert.equal(f.prompts.length, 1);
});

test("sets approval mode before model and thinking on successive warm turns", { timeout: 5000 }, async (t) => {
  const f = fixture(t, { modeResetsPicks: true });
  let sessionId;
  for (const [index, enabled] of [true, false, true].entries()) {
    const config = { acceptWorkspaceEdits: enabled, model: "gemini-test", effort: "xhigh" };
    const turn = await f.start({ config });
    const prompt = await f.waitForPrompt(index);
    sessionId ??= prompt.params.sessionId;
    assert.equal(prompt.params.sessionId, sessionId);
    assert.equal(prompt.activeMode, enabled ? "accept-edits" : "default");
    assert.equal(prompt.model, "gemini-test");
    assert.equal(prompt.effort, "xhigh");
    prompt.finish();
    await turn.done;
  }
  const modes = f.messages.filter(({ method }) => method === "session/set_config_option");
  assert.deepEqual(modes.map(({ params }) => [params.configId, params.value]), [
    ["mode", "accept-edits"], ["model", "gemini-test"], ["thinking-id", "xhigh"],
    ["mode", "default"], ["model", "gemini-test"], ["thinking-id", "xhigh"],
    ["mode", "accept-edits"], ["model", "gemini-test"], ["thinking-id", "xhigh"],
  ]);
  assert.equal(f.messages.filter(({ method }) => method === "session/load").length, 0);
  assert.equal(f.processes.length, 1);
});

for (const [options, enabled, message] of [
  [{ modeUnavailable: true }, false, "Antigravity CLI does not offer the Default approval mode. Check your Antigravity CLI version."],
  [{ modeChoices: ["default"] }, true, "Antigravity CLI does not offer the Accept workspace edits approval mode. Check your Antigravity CLI version."],
  [{ modeRejected: true }, true, "Antigravity CLI could not select the Accept workspace edits mode. Refresh the choices and retry."],
  [{ modeIgnored: true }, true, "Antigravity CLI did not apply the selected Accept workspace edits mode. Refresh the choices and retry."],
]) {
  test(message, async (t) => {
    const f = fixture(t, options);
    const turn = await f.start({ config: { acceptWorkspaceEdits: enabled } });
    await assert.rejects(turn.done, { message });
    assert.deepEqual(f.replies, [{ text: message, via: "error" }]);
    assert.equal(f.prompts.length, 0);
    assert.equal(f.restored(), 0);
  });
}

test("keeps a thread on its claimed bridge and loads its saved cursor after plugin reload", { timeout: 5000 }, async (t) => {
  const f = fixture(t, { history: [textChunk("Replayed reply")] });
  const oldKey = 'digital.panos.sparkle-buzz-plugin/session/["test-agent","test-channel/thread"]';
  const oldBinding = JSON.stringify({ id: "gemini-session", cwd: "/home/test/.buzz", cursor: "gemini-cursor" });
  f.storage.set(oldKey, oldBinding);
  const first = await f.start({ root: "thread", config: { model: "gemini-test", instructions: "Keep replies short." } });
  const a = await f.waitForPrompt(0);
  assert.match(a.params.prompt[0].text, /Keep replies short\.[\s\S]*saved none/);
  assert.equal(first.acceptedCount, 1);
  assert.equal(first.acknowledgedCount, undefined);
  a.chunk("First ");
  a.chunk("answer");
  a.finish();
  await first.done;
  assert.equal(first.acknowledgedCount, 1);
  const second = await f.start({ root: "thread" });
  const b = await f.waitForPrompt(1);
  assert.equal(b.params.sessionId, a.params.sessionId);
  assert.equal(second.acknowledgedCount, undefined);
  assert.match(b.params.prompt[0].text, /saved cursor-1/);
  b.chunk("Second answer");
  b.finish();
  await second.done;
  assert.deepEqual(f.replies.map(({ text }) => text), ["First answer", "Second answer"]);
  assert.deepEqual(f.messages.filter(({ method }) => method === "session/set_config_option").map(({ params }) => params), [
    { sessionId: a.params.sessionId, configId: "mode", value: "default" },
    { sessionId: a.params.sessionId, configId: "model", value: "gemini-test" },
    { sessionId: a.params.sessionId, configId: "mode", value: "default" },
    { sessionId: a.params.sessionId, configId: "model", value: "gemini-default" },
  ]);
  assert.equal(f.bridges.length, 1);
  await f.reload();
  const third = await f.start({ root: "thread" });
  const c = await f.waitForPrompt(2);
  assert.match(c.params.prompt[0].text, /saved cursor-2/);
  c.finish();
  await third.done;
  const [created, loaded] = f.messages.filter(({ method }) => method === "session/new" || method === "session/load");
  assert.equal(loaded.method, "session/load");
  assert.equal(created.method, "session/new");
  assert.equal(f.storage.get(oldKey), oldBinding);
  assert.equal(created.params.mcpServers.length, 1);
  assert.equal(loaded.params.mcpServers.length, 1);
  assert.notEqual(f.bridges[0].url, f.bridges[1].url);
  assert.notEqual(f.bridges[0].name, f.bridges[1].name);
  assert.equal(f.bridges[0].isClosed, true);
  assert.equal(f.bridges[1].isClosed, false);
  assert.equal(f.processes[0].closed, true);
  assert.equal(f.processes[1].closed, false);
});

test("workspace access uses the active conversation and stays unbound for runOnce", { timeout: 5000 }, async (t) => {
  const calls = [];
  const f = fixture(t, {
    tools: [{ name: "workspace_list", inputSchema: { type: "object" } }],
    beforeTool: (_message, conversation, options) => {
      calls.push({ conversation, workspaceAccess: options?.workspaceAccess });
    },
  });
  const first = await f.start({ channel: "alpha", root: "one" });
  const left = await f.waitForPrompt(0);
  const second = await f.start({ channel: "beta", root: "two" });
  const right = await f.waitForPrompt(1);
  const once = f.startOnce({ input: { channel: "alpha", root: "one" } });
  const timer = await f.waitForPrompt(2);
  for (const remote of [right, timer, left]) {
    await remote.call("workspace_list", {});
    remote.finishWithLateText();
  }
  await Promise.all([first.done, second.done]);
  assert.deepEqual(await once, { ok: true });
  assert.deepEqual(calls.map(({ workspaceAccess }) => workspaceAccess), [true, true, true]);
  assert.equal(calls[1].conversation, undefined);
  assert.deepEqual(calls.map(({ conversation }) => conversation?.key), ["beta/two", undefined, "alpha/one"]);
});

test("concurrent threads dispatch and finish on their own Buzz bridges", { timeout: 5000 }, async (t) => {
  const f = fixture(t);
  const turns = await Promise.all([f.start({ root: "one" }), f.start({ root: "two" })]);
  const [first, second] = await Promise.all([f.waitForPrompt(0), f.waitForPrompt(1)]);
  const [left, right] = f.bridges.map(({ name }) => `mcp_${name}_dispatch`);
  assert.notEqual(left, right);
  assert.notEqual(first.params.sessionId, second.params.sessionId);
  for (const [remote, own, other] of [[first, left, right], [second, right, left]]) {
    assert.ok(remote.params.prompt[0].text.includes(own));
    assert.ok(!remote.params.prompt[0].text.includes(other));
    const rawInput = { tool: "reply_in_subthread", arguments: { text: own, final: true } };
    remote.ask({ name: other, rawInput });
    remote.ask({ name: own, rawInput });
  }
  await second.call("reply_in_subthread", { text: "Two", final: true });
  second.chunk("Ignored second fallback");
  second.finish();
  await turns[1].done;
  assert.equal(f.bridges[0].isClosed, false);
  await first.call("send", { text: "One", final: true });
  first.chunk("Ignored first fallback");
  first.finish();
  await turns[0].done;
  assert.deepEqual(f.replies, [{ text: "Two", via: "mcp" }, { text: "One", via: "mcp" }]);
  assert.deepEqual(f.permissions.map(({ optionId }) => optionId), ["deny", "once", "deny", "once"]);
  assert.ok(f.bridges.every(({ isClosed }) => !isClosed));
  await f.registration.retire("test-agent");
  assert.ok(f.bridges.every(({ isClosed }) => isClosed));
});

test("discovers per-model thinking and applies composer picks to only one resumed turn", { timeout: 5000 }, async (t) => {
  const f = fixture(t, {
    modelChoices: [{ name: "Provider models", options: [
      { value: "gemini-test", name: "Fixture Gemini" },
      { value: "claude-test", name: "Fixture Claude" },
      { value: "gpt-oss-test", name: "Fixture GPT-OSS" },
    ] }],
    modelDefault: "claude-test",
    onPrompt: (prompt) => prompt.finish(),
  });
  const config = { model: "claude-test", effort: "high" };
  const catalog = await f.registration.models({ key: "test-agent", config });
  assert.deepEqual(catalog, {
    current: "claude-test",
    models: [
      { id: "gemini-test", label: "Fixture Gemini", efforts: [
        { id: "low", label: "Low" }, { id: "high", label: "High" }, { id: "xhigh", label: "Extra" },
      ], effort: "high" },
      { id: "claude-test", label: "Fixture Claude", efforts: [
        { id: "low", label: "Low" }, { id: "high", label: "High" },
      ], effort: "high" },
      { id: "gpt-oss-test", label: "Fixture GPT-OSS", efforts: [], effort: undefined },
    ],
  });
  assert.equal(f.bridges.length, 0);
  assert.equal(f.prompts.length, 0);
  assert.ok(f.processes[0].closed);

  await (await f.start({ config })).done;
  await (await f.start({ config, model: "gemini-test", effort: "xhigh" })).done;
  await (await f.start({ config })).done;
  await (await f.start({ config, model: "gpt-oss-test", synced: { effort: "high" } })).done;
  await assert.rejects((await f.start({ config, model: "gpt-oss-test", effort: "high" })).done, /thinking level is unavailable/);
  assert.deepEqual(f.prompts.map(({ model, effort }) => [model, effort]), [
    ["claude-test", "high"], ["gemini-test", "xhigh"], ["claude-test", "high"], ["gpt-oss-test", undefined],
  ]);
  assert.equal(new Set(f.prompts.map(({ params }) => params.sessionId)).size, 1);
  assert.deepEqual(f.registration.readModelSettings(config), {
    model: { source: "configured", value: "claude-test" }, effort: { source: "configured", value: "high" },
  });
});

test("model picker reports the failed selection and leaves actionable text for older hosts", async (t) => {
  const config = { model: "gemini-test" };
  const rpcError = { code: -32602, message: "Invalid model PRIVATE" };
  const rejected = { rejectOption: "model", rpcError };
  for (const [options, input, expected] of [
    [{}, { config: { model: "retired" } }, "retired"],
    [{}, { config, model: "x".repeat(200) }, "x".repeat(200)],
    [{}, { model: "x".repeat(201) }],
    [{}, { model: "   " }],
    [rejected, { config }, config.model],
    [rejected, { config, model: "claude-test" }, config.model],
    [{ ignoreModel: true }, { model: "claude-test" }, "claude-test"],
    [{ promptError: { code: -32603, message: "Model 'claude-test' does not exist PRIVATE" } },
      { config, model: "claude-test" }, "claude-test"],
    [{ promptError: { code: -32603, data: { code: "MODEL_NOT_FOUND" } } }, { config }, config.model],
    [{ promptError: { code: -32603, message: "Model unavailable", data: { requestId: 429 } } }, {}, "gemini-default"],
    [{ modelDefault: "quota-429", modelChoices: [{ value: "quota-429", name: "Fixture" }],
      promptError: { code: -32603, message: "Model 'quota-429' is unavailable" } }, {}, "quota-429"],
  ]) {
    const replies = [];
    const f = fixture(t, { ...options, onReplyOptions: (value) => replies.push(value) });
    await assert.rejects((await f.start(input)).done, /selected model is unavailable/);
    assert.deepEqual(replies, [{ notifyOwner: true, ...(expected && { modelUnavailable: expected }) }]);
    assert.match(f.replies[0].text, /Identity.*composer/);
    assert.doesNotMatch(f.replies[0].text, /PRIVATE/);
  }
});

test("model picker excludes non-model options and conflicting provider failures", async (t) => {
  const input = { config: { model: "gemini-test", effort: "high" } };
  const unavailable = { code: -32603, message: "Model unavailable PRIVATE" };
  for (const options of [
    { rejectOption: "mode", rpcError: unavailable },
    { rejectOption: "thinking-id", rpcError: unavailable },
    { rejectOption: "model", rpcError: true },
    { rejectOption: "model", rpcError: { code: -32603, message: "Session not found" } },
    { promptError: { code: -32603, message: "Invalid input", data: { model_not_found: false } } },
    { promptError: { code: -32603, message: "Invalid model parameter: thought_level" } },
    { promptError: { code: -32603, message: "Unsupported model configuration" } },
    { promptError: { code: -32603, message: "Service unavailable PRIVATE" } },
    ...[-32000, 429, "quota exceeded", "deadline exceeded", "timeout", "aborted", "transport error",
      "connection lost", "rate_limit_exceeded", "UNAUTHENTICATED", "RESOURCE_EXHAUSTED"].flatMap((reason) => {
      const error = typeof reason === "number" ? { ...unavailable, code: reason }
        : { ...unavailable, data: { error: { status: reason } } };
      return [{ promptError: error }, { rejectOption: "model", rpcError: error }];
    }),
  ]) {
    const replies = [];
    const f = fixture(t, { ...options, onReplyOptions: (value) => replies.push(value) });
    await assert.rejects((await f.start(input)).done, (error) => {
      assert.doesNotMatch(error.message, /PRIVATE|selected model is unavailable/);
      return true;
    });
    assert.deepEqual(replies, [{ notifyOwner: true }]);
    assert.doesNotMatch(f.replies[0].text, /PRIVATE/);
  }
});

test("model picker handles agy executor warnings followed by end_turn without publishing diagnostics", async (t) => {
  for (const [status, tagged] of [["NOT_FOUND", true], ["RESOURCE_EXHAUSTED", false]]) {
    const replies = [];
    const f = fixture(t, {
      onReplyOptions: (value) => replies.push(value),
      onPrompt(prompt) {
        prompt.chunk("\n⚠ agent executor error: generating and executing: Error 404, Message: " +
          `models/gemini-test is not found for API version v1beta, Status: ${status}, Details: PRIVATE\n`);
        prompt.finish();
      },
    });
    await assert.rejects((await f.start({ model: "gemini-test" })).done, /unavailable|could not complete/);
    assert.deepEqual(replies, [{ notifyOwner: true, ...(tagged && { modelUnavailable: "gemini-test" }) }]);
    assert.doesNotMatch(f.replies[0].text, /PRIVATE/);
  }
});

test("split executor diagnostics stay out of fallback text and live and saved Activity", async (t) => {
  const view = nativeActivityView();
  const history = [];
  const replies = [];
  const f = fixture(t, { ...view, history, onReplyOptions: (value) => replies.push(value) });
  const turn = await f.start();
  const remote = await f.waitForPrompt(0);
  const props = { agent: turn.agent, conversation: { channelId: "test-channel" } };
  view.open(sparkleActivity(f), props);
  history.push(textChunk(remote.params.prompt[0].text, "user_message_chunk"));
  for (const part of ["Starting.", "⚠ agent exe", "cutor error:", " models/gemini-default is not found PRIVATE", " PRIVATE tail"]) {
    remote.chunk(part);
    history.push(textChunk(part));
  }
  const live = await view.panel().read(activitySignal());
  remote.finish();
  await assert.rejects(turn.done, /selected model is unavailable/);
  assert.deepEqual(replies, [{ notifyOwner: true, modelUnavailable: "gemini-default" }]);
  assert.doesNotMatch(f.replies[0].text, /PRIVATE/);
  view.update(props);
  const saved = await view.panel().read(activitySignal());
  for (const transcript of [live, saved]) {
    assert.match(JSON.stringify(transcript), /Starting\./);
    assert.doesNotMatch(JSON.stringify(transcript), /PRIVATE|⚠ agent/);
  }
  view.close();
});

test("ordinary warnings before executor failures survive live and replay without diagnostic text", async (t) => {
  const warning = "⚠ Save your work.";
  const text = warning + "\n⚠ agent executor error: generating and executing: Error 401, Message: PRIVATE";
  for (let split = 0; split < text.length; split++) {
    const view = nativeActivityView();
    const history = [];
    const replies = [];
    const f = fixture(t, { ...view, history, onReplyOptions: (value) => replies.push(value) });
    const turn = await f.start();
    const remote = await f.waitForPrompt(0);
    const props = { agent: turn.agent, conversation: { channelId: "test-channel" } };
    view.open(sparkleActivity(f), props);
    history.push(textChunk(remote.params.prompt[0].text, "user_message_chunk"));
    for (const part of [text.slice(0, split), text.slice(split)].filter(Boolean)) {
      remote.chunk(part);
      history.push(textChunk(part));
    }
    const live = await view.panel().read(activitySignal());
    remote.finish();
    assert.deepEqual(await turn.done, { ok: false, signedOut: true, error: f.replies[0].text });
    assert.deepEqual(replies, [{ notifyOwner: true }]);
    assert.doesNotMatch(f.replies[0].text, /PRIVATE/);
    view.close();
    await f.reload();
    view.open(sparkleActivity(f), props);
    const saved = await view.panel().read(activitySignal());
    for (const transcript of [live, saved]) {
      assert.match(JSON.stringify(transcript), /Save your work/);
      assert.doesNotMatch(JSON.stringify(transcript), /PRIVATE|executor error/);
    }
    view.close();
  }
});

test("an ordinary warning split after its symbol retains preceding whitespace", async (t) => {
  const f = fixture(t, { onPrompt(prompt) {
    prompt.chunk("⚠ Note.");
    prompt.chunk("\n⚠");
    prompt.chunk(" Save your work.");
    prompt.finish();
  } });
  await (await f.start()).done;
  assert.deepEqual(f.replies, [{ via: "fallback", text: "⚠ Note.\n⚠ Save your work." }]);
});

test("a reply explaining the executor prefix remains ordinary text", async (t) => {
  const text = "⚠ agent executor error: is the prefix to look for.";
  const f = fixture(t, { onPrompt(prompt) { prompt.chunk(text); prompt.finish(); } });
  await (await f.start()).done;
  assert.deepEqual(f.replies, [{ via: "fallback", text }]);
});

test("model picker never posts a standalone failure", async (t) => {
  const f = fixture(t);
  const result = await f.startOnce({ input: { config: { model: "retired" } } });
  assert.equal(result.ok, false);
  assert.match(result.error, /Identity/);
  assert.deepEqual(f.replies, []);
});

test("preserves the provider default and rejects unavailable saved or override IDs before prompting", async (t) => {
  const f = fixture(t, { modelDefault: "claude-test", onPrompt: (prompt) => prompt.finish() });
  assert.equal((await f.registration.models({ config: {} })).current, "claude-test");
  const config = { model: "retired-model" };
  const catalog = await f.registration.models({ config });
  assert.equal(catalog.current, config.model);
  assert.ok(!catalog.models.some(({ id }) => id === config.model));
  await (await f.start()).done;
  await assert.rejects((await f.start({ config })).done, /The selected model is unavailable/);
  await assert.rejects((await f.start({ model: config.model })).done, /The selected model is unavailable/);
  await (await f.start({ config, model: "gemini-test" })).done;
  assert.deepEqual(f.prompts.map(({ model }) => model), ["claude-test", "gemini-test"]);
});

test("falls back to the first choice when the provider reports a missing default", async (t) => {
  const f = fixture(t, {
    modelDefault: "missing-model",
    modelChoices: [
      { value: "gpt-oss-test", name: "Fixture GPT-OSS" },
      { value: "claude-test", name: "Fixture Claude" },
    ],
    onPrompt: (prompt) => prompt.finish(),
  });
  assert.equal((await f.registration.models({ config: {} })).current, "gpt-oss-test");
  assert.ok(!f.messages.some(({ params }) => params?.value === "missing-model"));
  await (await f.start()).done;
  assert.equal(f.prompts[0].model, "gpt-oss-test");
});

test("Identity lists every model and marks a missing model after discovery", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const view = activityView();
  t.after(view.close);
  const f = fixture(t, {
    react: view.react,
    modelDefault: "claude-test",
    modelChoices: [
      { value: "gemini-test", name: "Fixture Gemini" },
      { value: "claude-test", name: "Fixture Claude" },
      { value: "gpt-oss-test", name: "Fixture GPT-OSS" },
    ],
  });
  const agent = { key: "test-agent", config: { workspace: "/fixture", model: "retired-model", effort: "high" } };
  const tab = f.registration.tabs.find(({ role }) => role === "settings");
  const props = { agent, settingsSection: "identity" };
  assert.match(view.open(tab, props), /Loading models…/);
  assert.doesNotMatch(view.text(), /unavailable/);
  t.mock.timers.tick(250);
  const composer = await f.registration.models(agent);
  const modelControl = () => view.nodes("select").find(({ props }) => props.id === "activity-selectmodel");
  assert.match(view.text(), /retired-model \(unavailable\)/);
  assert.equal(modelControl().props.value, "retired-model");
  const options = view.nodes("option");
  assert.deepEqual(options.slice(0, 5).map(({ props, children }) => [props.value, children[0], props.disabled]), [
    ["", "Default · Fixture Claude", undefined],
    ...composer.models.map(({ id, label }) => [id, label, undefined]),
    ["retired-model", "retired-model (unavailable)", true],
  ]);
  modelControl().props.onChange({ target: { value: "gpt-oss-test" } });
  view.text();
  assert.equal(modelControl().props.value, "gpt-oss-test");
  assert.equal(view.nodes("select").length, 1, "selecting a model without thinking clears the old level");
});

for (const phase of ["workspace lookup", "process startup"]) {
  test(`model discovery can retry after a timeout during ${phase}`, { timeout: 5000 }, async (t) => {
    const deadline = new AbortController();
    t.mock.method(AbortSignal, "timeout", () => deadline.signal, { times: 1 });
    const reached = deferred();
    const release = deferred();
    let attempts = 0;
    const stallOnce = async () => {
      if (++attempts === 1) {
        reached.resolve();
        await release.promise;
      }
    };
    const f = fixture(t, phase === "workspace lookup"
      ? { resolveDirectory: async () => { await stallOnce(); return "/work"; } }
      : { beforeSpawn: stallOnce });
    const models = () => f.registration.models({ config: {} });
    let failure;
    const discovery = models().catch((error) => { failure = error; });
    try {
      await reached.promise;
      deadline.abort(new DOMException("Discovery deadline", "TimeoutError"));
      await new Promise(setImmediate);
      assert.match(failure?.message ?? "still loading", /Antigravity CLI timed out/);
      assert.equal((await models()).current, "gemini-default");
      assert.equal(attempts, 2);
    } finally {
      release.resolve();
      await discovery;
    }
    await new Promise(setImmediate);
    assert.equal(f.processes.length, phase === "workspace lookup" ? 1 : 2);
    assert.ok(f.processes.every((process) => process.closed));
    assert.equal(f.messages.filter(({ method }) => method === "initialize").length, 1);
  });
}

test("reports an empty model catalog before sending a prompt", async (t) => {
  const f = fixture(t, { modelChoices: [] });
  await assert.rejects(f.registration.models({ config: {} }), /no available models/);
  await assert.rejects((await f.start()).done, /no available models/);
  assert.equal(f.prompts.length, 0);
});

test("Desktop 1.0.6 fallback shows live replies and tool outcomes without controlling the turn", { timeout: 5000 }, async (t) => {
  const view = activityView();
  const f = fixture(t, { react: view.react });
  const tab = f.registration.tabs.find(({ role }) => role === "activity");
  const turn = await f.start({ root: "thread", config: { scope: "channel" } });
  const remote = await f.waitForPrompt(0);
  const props = { agent: { ...turn.agent, config: turn.config }, conversation: { channelId: "test-channel", rootId: "other-thread" } };
  let opened = false;
  assert.match(view.open(tab, { ...props, initialTranscript: { opening: 1, done: () => { opened = true; } } }), /Sparkle is working/);
  assert.ok(opened);
  remote.update({ sessionUpdate: "tool_call", toolCallId: "tool", name: "read_fixture", kind: "read",
    status: "in_progress", title: "Command with private argument", rawInput: { secret: "private argument" } });
  assert.match(view.text(), /read_fixture · Running/);
  view.close();
  remote.update({ sessionUpdate: "tool_call_update", toolCallId: "tool", status: "failed", rawOutput: { error: "File missing" } });
  remote.update(textChunk("Another agent's reply"), "another-session");
  remote.chunk("Continued ");
  remote.chunk("reply.");
  const reopened = view.open(tab, props);
  assert.match(reopened, /read_fixture · Failed[\s\S]*Tool details[\s\S]*Tool returned output[\s\S]*Continued reply\./);
  assert.doesNotMatch(reopened, /Another agent|Running|private argument|File missing/);
  assert.equal(f.processes.length, 1);
  assert.equal(f.processes[0].closed, false);
  view.close();
  assert.equal(f.registration.sessionControls.state(turn.agent, { channelId: "test-channel" }), "active");
  remote.finish();
  await turn.done;
  assert.deepEqual(f.replies, [{ text: "Continued reply.", via: "fallback" }]);
  assert.deepEqual(f.messages.map(({ method }) => method), ["initialize", "session/new", "session/set_config_option", "session/prompt"]);
});

test("live Activity keeps completed history while a warm reply streams", { timeout: 5000 }, async (t) => {
  const view = activityView();
  const f = fixture(t, { react: view.react });
  const first = await f.start({ root: "thread" });
  const a = await f.waitForPrompt(0);
  a.chunk("First completed reply.");
  a.finish();
  await first.done;

  const second = await f.start({ root: "thread" });
  const b = await f.waitForPrompt(1);
  b.chunk("Second live reply.");
  const tab = f.registration.tabs.find(({ role }) => role === "activity");
  const actual = view.open(tab, { agent: first.agent, conversation: { channelId: "test-channel", rootId: "thread" } });
  b.finish();
  await second.done;
  view.close();

  assert.equal(f.processes.length, 1);
  assert.match(actual, /Turn 1[\s\S]*First completed reply\.[\s\S]*Turn 2[\s\S]*Second live reply\./);
});

test("Activity replays the selected saved conversation after plugin reload", { timeout: 5000 }, async (t) => {
  const view = activityView();
  const reading = deferred();
  const release = deferred();
  const f = fixture(t, {
    react: view.react,
    beforeRead: () => { reading.resolve(); return release.promise; },
    history: [
      textChunk("Hidden Buzz prompt", "user_message_chunk"),
      textChunk("Saved "),
      textChunk("reply."),
      textChunk("⚠ agent executor error: generating and executing: Error 401, Message: PRIVATE DIAGNOSTIC"),
      { sessionUpdate: "tool_call", toolCallId: "tool", name: "saved_lookup", status: "completed",
        content: [{ type: "content", content: { type: "text", text: "Sensitive saved result" } }] },
      textChunk("Second hidden prompt", "user_message_chunk"),
      textChunk("Continuation of prompt", "user_message_chunk"),
      textChunk("# Heading\n- **Bold** and `inline`\n\n1. _Emphasis_\n\n~~~js\nexample()\n~~~\n\n<img src=x> [unsafe](javascript:alert(1))"),
      { sessionUpdate: "tool_call", toolCallId: "tool", name: "next_lookup", status: "completed",
        args: { header: "Bearer private-credential" }, rawOutput: { isError: true, secret: "PRIVATE RESULT" } },
    ],
  });
  const turn = await f.start({ root: "thread" });
  const remote = await f.waitForPrompt(0);
  remote.chunk("Saved reply.");
  remote.finish();
  await turn.done;
  await f.reload();
  const tab = f.registration.tabs.find(({ role }) => role === "activity");
  const props = { agent: turn.agent, conversation: { channelId: "test-channel", rootId: "thread" } };
  assert.match(view.open(tab, { ...props, conversation: { channelId: "test-channel", rootId: "other-thread" } }), /No Sparkle session/);
  view.close();
  assert.equal(f.processes.length, 1);

  assert.match(view.open(tab, props), /Loading saved Sparkle activity/);
  await reading.promise;
  view.close();
  await new Promise(setImmediate);
  assert.equal(f.processes[1].closed, true);

  view.open(tab, props);
  release.resolve();
  await new Promise(setImmediate);
  const replay = view.text();
  assert.doesNotMatch(replay, /PRIVATE DIAGNOSTIC/);
  assert.match(replay, /Turn 1[\s\S]*Saved reply\.[\s\S]*saved_lookup · Completed[\s\S]*Turn 2[\s\S]*Heading[\s\S]*next_lookup · Failed/);
  assert.doesNotMatch(replay, /Hidden Buzz prompt|Second hidden prompt|Continuation of prompt|Sensitive saved result|private-credential|PRIVATE RESULT/);
  assert.match(replay, /<img src=x> \[unsafe\]\(javascript:alert\(1\)\)/);
  for (const tag of ["h1", "ul", "ol", "strong", "em", "pre"]) assert.equal(view.nodes(tag).length, 1, tag);
  assert.equal(view.nodes("code").length, 2);
  assert.equal(view.nodes("img").length, 0);
  assert.equal(view.nodes("a").length, 0);
  view.close();
  assert.deepEqual(f.messages.slice(4).map(({ method }) => method), [
    "initialize", "session/load", "initialize", "session/load",
  ]);
  const loads = f.messages.filter(({ method }) => method === "session/load");
  assert.ok(loads.every(({ params }) => params.sessionId === remote.params.sessionId && !params.mcpServers.length));
  assert.ok(f.processes.every(({ closed }) => closed));
  assert.equal(f.bridges.length, 1);
});

test("Activity preserves nested Markdown steps and keeps later steps at the outer level", { timeout: 5000 }, async (t) => {
  const view = activityView();
  const f = fixture(t, { react: view.react });
  const tab = f.registration.tabs.find(({ role }) => role === "activity");
  const turn = await f.start({ root: "thread" });
  const remote = await f.waitForPrompt(0);
  const lines = [
    "- If the request is approved",
    "  - Send the draft",
    "",
    "    3. **Notify** the reviewer",
    "- Record the outcome",
  ];
  remote.chunk(lines.join("\n"));
  view.open(tab, { agent: turn.agent, conversation: { channelId: "test-channel", rootId: "thread" } });
  const [outer] = view.nodes("ul");
  const [condition, followUp] = outer.children[0];
  assert.ok(condition.children[0].includes("If the request is approved"));
  assert.ok(followUp.children[0].includes("Record the outcome"));
  const [nested] = condition.children[1];
  assert.equal(nested.type, "ul");
  const [send] = nested.children[0];
  assert.ok(send.children[0].includes("Send the draft"));
  const [notify] = send.children[1];
  assert.equal(notify.type, "ol");
  assert.equal(notify.props.start, 3);
  assert.equal(view.nodes("strong")[0].children[0], "Notify");
  assert.deepEqual(followUp.children[1], []);
  view.close();
  remote.finish();
  await turn.done;
});

test("Activity replays indented YAML inside lists as literal code", { timeout: 5000 }, async (t) => {
  const view = activityView();
  const yaml = [
    "- Create the YAML file with these values:",
    "",
    "      - alpha",
    "      - beta",
    "- Validate the file.",
  ].join("\n");
  const ordered = [
    "10. Create an example:",
    "",
    "\t\tdata:",
    "\t\t  - entry",
    "",
    "\t\tquoted: '**literal**'",
    "11. Confirm the result.",
  ].join("\n");
  const f = fixture(t, { react: view.react, history: [
    textChunk(yaml), textChunk("Next request", "user_message_chunk"), textChunk(ordered),
  ] });
  const tab = f.registration.tabs.find(({ role }) => role === "activity");
  const agent = { key: "test-agent" };
  f.storage.set('digital.panos.sparkle-buzz-plugin/session/agy/["test-agent","test-channel"]',
    JSON.stringify({ id: "saved-yaml", cwd: "/work", cursor: "opaque" }));
  view.open(tab, { agent, conversation: { channelId: "test-channel" } });
  await new Promise(setImmediate);
  view.text();
  const [example, validation] = view.nodes("ul")[0].children[0];
  assert.equal(example.children[1][0].type, "pre");
  assert.ok(validation.children[0].includes("Validate the file."));
  assert.equal(view.nodes("li").length, 4);
  assert.deepEqual(view.nodes("code").map(({ children }) => children[0]), [
    "- alpha\n- beta",
    "data:\n  - entry\n\nquoted: '**literal**'",
  ]);
  assert.equal(view.nodes("ol")[0].props.start, 10);
  assert.equal(view.nodes("strong").length, 0);
  view.close();
});

test("Activity resolves old bindings by message place after either Sessions change", { timeout: 5000 }, async (t) => {
  const view = activityView();
  const f = fixture(t, { react: view.react });
  const tab = f.registration.tabs.find(({ role }) => role === "activity");
  const agent = { key: "test-agent" };
  const bindingKey = (owner, place) => "digital.panos.sparkle-buzz-plugin/session/agy/" + JSON.stringify([owner, place]);
  const channel = bindingKey(agent.key, "test-channel");
  const thread = bindingKey(agent.key, "test-channel/thread-old");
  const otherThread = bindingKey(agent.key, "test-channel/thread-alt");
  const saveLegacy = (key, id) => f.storage.set(key, JSON.stringify({ id, cwd: "/old/work", cursor: "opaque" }));
  const props = (scope, rootId, opening) => ({
    agent: { ...agent, config: { scope } }, conversation: { channelId: "test-channel", rootId },
    ...(opening && { initialTranscript: { opening, done() {} } }),
  });
  const loadIds = () => f.messages.filter(({ method }) => method === "session/load").map(({ params }) => params.sessionId);

  saveLegacy(thread, "old-thread");
  saveLegacy(bindingKey("test-agent-other", "test-channel/thread-other"), "another-agent");
  view.open(tab, props("channel", "thread-old", 1));
  await new Promise(setImmediate);
  assert.deepEqual(loadIds(), ["old-thread"]);
  assert.equal(view.nodes("select")[0].props.value, thread);
  view.close();

  f.storage.delete(thread);
  saveLegacy(channel, "old-channel");
  view.open(tab, props("thread", "thread-old", 2));
  await new Promise(setImmediate);
  assert.deepEqual(loadIds(), ["old-thread", "old-channel"]);
  view.close();

  saveLegacy(thread, "old-thread");
  saveLegacy(otherThread, "unrelated-thread");
  f.storage.set(bindingKey(agent.key, "broken"), "invalid JSON");
  view.open(tab, props("thread", "thread-old", 3));
  assert.match(view.text(), /Both the thread and channel transcripts may contain this message/);
  assert.match(view.text(), /Channel test-chann · Thread thread-old/);
  assert.match(view.text(), /Channel test-chann · Whole channel/);
  assert.doesNotMatch(view.text(), /thread-other|broken/);
  const [possible, others] = view.nodes("optgroup");
  assert.equal(possible.props.label, "Possible matches for this message");
  assert.deepEqual(new Set(possible.children[0].map(({ props }) => props.value)), new Set([thread, channel]));
  assert.equal(others.props.label, "Other conversations");
  assert.deepEqual(others.children[0].map(({ props }) => props.value), [otherThread]);
  assert.deepEqual(loadIds(), ["old-thread", "old-channel"]);
  view.select(channel);
  await new Promise(setImmediate);
  view.update(props("channel", "thread-old")); // Buzz clears the consumed request.
  assert.equal(view.nodes("select")[0].props.value, channel);
  assert.deepEqual(loadIds(), ["old-thread", "old-channel", "old-channel"]);
  view.update(props("channel", "thread-old", 4)); // Same place, new message opening.
  assert.equal(view.nodes("select")[0].props.value, "");
  assert.match(view.text(), /may contain this message/);
  view.update(props("thread", undefined, 5));
  assert.equal(view.nodes("select")[0].props.value, channel);
  await new Promise(setImmediate);
  assert.equal(loadIds().at(-1), "old-channel");
  view.close();
  assert.ok(f.messages.every(({ method }) => method === "initialize" || method === "session/load"));
});

test("Activity can browse saved and active conversations from the profile independently", { timeout: 5000 }, async (t) => {
  const view = activityView();
  const historyBySession = new Map();
  const f = fixture(t, { react: view.react, historyBySession });
  const agent = { key: "test-agent" };
  const tab = () => f.registration.tabs.find(({ role }) => role === "activity");
  const props = { agent };
  const first = await f.start({ agent, root: "saved-thread" });
  const saved = await f.waitForPrompt(0);
  saved.chunk("Saved transcript");
  historyBySession.set(saved.params.sessionId, [textChunk("Saved transcript")]);
  saved.finish();
  await first.done;
  await f.reload();
  const active = await f.start({ agent, config: { scope: "channel" }, root: "other-thread" });
  const live = await f.waitForPrompt(1);
  live.chunk("Active transcript");
  const opened = view.open(tab(), props);
  assert.match(opened, /Choose a Sparkle conversation/);
  assert.match(opened, /#test-channel · Thread saved-thre/);
  assert.match(opened, /#test-channel · Whole channel · Working/);
  const [placeholder, savedOption, liveOption] = view.nodes("option");
  assert.equal(placeholder.props.value, "");
  const beforeOpen = f.messages.length;
  view.select(liveOption.props.value);
  assert.match(view.text(), /Sparkle is working[\s\S]*Active transcript/);
  assert.equal(f.messages.length, beforeOpen);
  view.select(savedOption.props.value);
  await new Promise(setImmediate);
  assert.match(view.text(), /Saved transcript/);
  assert.doesNotMatch(view.text(), /Active transcript|Sparkle is working/);
  assert.deepEqual(f.messages.slice(beforeOpen).map(({ method }) => method), ["initialize", "session/load"]);
  assert.equal(f.messages.at(-1).params.sessionId, saved.params.sessionId);
  assert.deepEqual(f.messages.at(-1).params.mcpServers, []);
  assert.equal(f.processes[1].closed, false);
  view.select(liveOption.props.value);
  historyBySession.set(live.params.sessionId, [textChunk("Active transcript")]);
  live.finish();
  await active.done;
  await new Promise(setImmediate);
  view.text(); // Transition the selected live session into independent replay.
  await new Promise(setImmediate);
  assert.match(view.text(), /Active transcript/);
  assert.equal(f.messages.at(-1).params.sessionId, live.params.sessionId);
  view.update({ agent: { key: "other-agent" } });
  assert.match(view.text(), /No Sparkle conversations are saved/);
  assert.equal(view.nodes("option").length, 0);
  view.close();
});

function lazyCall(ServerName, ToolName, Arguments) {
  return { name: "call_mcp_tool", rawInput: { ServerName, ToolName, Arguments } };
}

test("malformed eager and lazy dispatches cannot claim a send step or Activity post", async (t) => {
  const view = activityView();
  const f = fixture(t, { react: view.react });
  const steps = [];
  const turn = await f.start({ step: (tool) => steps.push(tool) });
  const prompt = await f.waitForPrompt(0);
  const { name } = f.bridges[0];
  view.open(sparkleActivity(f), { agent: turn.agent, conversation: { channelId: "test-channel" } });
  const input = { tool: "send", arguments: { text: "Malformed draft" }, final: true };
  for (const call of [{ name: `mcp_${name}_dispatch`, rawInput: input }, lazyCall(name, "dispatch", input)]) {
    prompt.update({ sessionUpdate: "tool_call", toolCallId: call.name, status: "in_progress", ...call });
    prompt.update({ sessionUpdate: "tool_call_update", toolCallId: call.name, status: "completed" });
  }
  assert.deepEqual(steps, ["tool", "tool"]);
  assert.match(view.text(), /Completed/);
  assert.doesNotMatch(view.text(), /Posted to Buzz|Malformed draft/);
  view.close();
  prompt.finish();
  await turn.done;
});

for (const native of [true, false]) {
  test(`${native ? "native" : "fallback"} live Activity ignores rejected posts even without completion output`, async (t) => {
    const view = native ? nativeActivityView() : activityView();
    const tools = [{ name: "send", inputSchema: { type: "object", required: ["audience"] } }];
    const f = fixture(t, { ...view, tools });
    const steps = [];
    const turn = await f.start({ step: (tool) => steps.push(tool) });
    const prompt = await f.waitForPrompt(0);
    const { name } = f.bridges[0];
    view.open(sparkleActivity(f), { agent: turn.agent, conversation: { channelId: "test-channel" },
      initialTranscript: { opening: 1, done() {} } });
    for (const tool of ["send", "reply_in_subthread"]) {
      const input = { tool, arguments: { text: "Rejected draft" } };
      for (const call of [{ name: `mcp_${name}_dispatch`, rawInput: input }, lazyCall(name, "dispatch", input)]) {
        const toolCallId = tool + call.name;
        prompt.update({ sessionUpdate: "tool_call", toolCallId, status: "in_progress", ...call });
        assert.equal((await prompt.request("dispatch", input)).result.isError, true);
        prompt.update({ sessionUpdate: "tool_call_update", toolCallId, status: "completed" });
      }
    }
    assert.deepEqual(steps, Array(4).fill("tool"));
    assert.equal(turn.acknowledgedCount, undefined);
    assert.deepEqual(f.toolCalls, []);
    if (native) {
      const { turns } = await view.panel().read(activitySignal());
      assert.equal(turns[0].items.filter((item) => item.type === "tool").length, 4);
      assert.equal(turns[0].items.some((item) => item.posted), false);
    } else {
      assert.match(view.text(), /Completed/);
      assert.doesNotMatch(view.text(), /Posted to Buzz|Rejected draft/);
    }
    view.close();
    prompt.finish();
    await turn.done;
  });
}

test("Activity shows successful Buzz posts live and after reload", { timeout: 5000 }, async (t) => {
  const view = activityView();
  const history = [];
  const f = fixture(t, {
    react: view.react,
    history,
    beforeSend: ({ params }) => params.arguments.text === "Rejected draft",
  });
  const steps = [];
  const turn = await f.start({ step: (tool) => steps.push(tool) });
  const remote = await f.waitForPrompt(0);
  const { name: server } = f.bridges[0];
  const props = { agent: turn.agent, conversation: { channelId: "test-channel" } };
  const tab = () => f.registration.tabs.find(({ role }) => role === "activity");
  const call = (toolCallId, name, text) => ({
    sessionUpdate: "tool_call", toolCallId, name, status: "in_progress", rawInput: { text },
  });
  const buzzCall = (id, name, text) => ({
    ...call(id, `mcp_${server}_dispatch`, text),
    rawInput: { tool: name, arguments: { text } },
  });
  const complete = (frame, result = {}) => {
    const outcome = { status: "completed", ...result };
    remote.update({ sessionUpdate: "tool_call_update", toolCallId: frame.toolCallId, name: frame.name, ...outcome });
    history.push({ ...frame, ...outcome });
  };

  view.open(tab(), props);
  const rejected = buzzCall("rejected", "send", "Rejected draft");
  remote.update(rejected);
  const error = await remote.call("send", { text: "Rejected draft", final: true });
  complete(rejected, { rawOutput: error.result });
  const failed = buzzCall("failed", "send", "Failed draft");
  remote.update(failed);
  complete(failed, { status: "failed" });
  const external = call("external", "mcp_external_send", "Another tool's input");
  remote.update(external);
  complete(external);
  const errorPost = { ...call("error", "", ""), ...lazyCall(server, "dispatch", {
    tool: "send", arguments: { text: "Rejected draft" },
  }) };
  remote.update(errorPost);
  complete(errorPost, { rawOutput: { result: { isError: true } } });

  const nested = {
    ...call("nested", "call_mcp_tool", ""),
    rawInput: { ServerName: server, ToolName: "reply_in_subthread", Arguments: { text: "Posted in a subthread" } },
  };
  remote.update(nested);
  await remote.call("reply_in_subthread", { text: "Posted in a subthread" });
  complete(nested);
  const lookup = { ...call("lookup", "", ""), ...lazyCall(server, "lookup", { tool: "send" }) };
  remote.update(lookup);
  complete(lookup, { rawOutput: "Private schema" });
  const search = { ...call("search", "", ""), ...lazyCall(server, "dispatch", {
    tool: "search", arguments: { query: "Private arguments" },
  }) };
  remote.update(search);
  complete(search, { rawOutput: { private: "Private results" } });
  const final = { ...call("final", "", ""), ...lazyCall(server, "dispatch", {
    tool: "send", arguments: { text: "Published final answer", final: true },
  }) };
  remote.update(final);
  assert.doesNotMatch(view.text(), /Published final answer/);
  await remote.call("send", { text: "Published final answer", final: true });
  complete(final);
  remote.chunk("Unpublished model text");
  history.push(textChunk("Unpublished model text"));

  function checkActivity(text) {
    assert.match(text, /Posted to Buzz\s+Posted in a subthread/);
    assert.match(text, /Posted to Buzz\s+Published final answer/);
    assert.match(text, /lookup · Completed/);
    assert.match(text, /search · Completed/);
    assert.match(text, /send · Failed/);
    assert.match(text, /Sparkle output\s+Unpublished model text/);
    assert.doesNotMatch(text, /Rejected draft|Failed draft|Another tool's input|_dispatch|Private arguments|Private results|Private schema/);
  }
  checkActivity(view.text());
  view.close();
  assert.deepEqual(steps, ["send", "send", "tool", "send", "tool", "tool", "search", "send"]);
  remote.finish();
  await turn.done;
  await new Promise(setImmediate);
  await f.reload();
  view.open(tab(), props);
  await new Promise(setImmediate);
  checkActivity(view.text());
  view.close();
  assert.deepEqual(f.replies, [
    { text: "Posted in a subthread", via: "mcp" },
    { text: "Published final answer", via: "mcp" },
  ]);
});

test("native picker groups the current and recent conversations and opens a transcript with Back to profile", async (t) => {
  const view = nativePickerView({ tabbed: true });
  const f = fixture(t, { ...view, history: [textChunk("Saved reply")] });
  saveActivity(f, "release/abcdefghijk", "thread-session", "#Release");
  saveActivity(f, "aabbccdd-dm", "dm-session", "DM");
  const agent = { key: "test-agent" };
  let closed = 0;
  const props = { agent, conversation: { channelId: "release", rootId: "abcdefghijk" }, close: () => { closed++; } };
  assert.match(view.open(sparkleActivity(f), props), /This thread[\s\S]*#Release[\s\S]*Last active[\s\S]*Recent conversations[\s\S]*DM[\s\S]*Channel · Idle ·/);
  const [current, recent] = view.nodes("section");
  const buttons = (section) => view.nodes("button", section).map(({ props }) => props["aria-label"]);
  assert.deepEqual(buttons(current), ["View transcript: #Release · Thread abcdefgh"]);
  assert.deepEqual(buttons(recent), ["View transcript: DM · Channel · aabbccdd"]);
  assert.equal(view.nodes("select").length, 0);
  assert.equal(view.subview(), undefined);

  view.viewTranscript("DM · Channel · aabbccdd");
  assert.equal(view.subview().title, "DM · Channel · aabbccdd");
  assert.equal(view.subview().backLabel, "Back to profile");
  assert.equal((await view.panel().read(activitySignal())).turns[0].sessionId, "dm-session");
  view.subview().onBack();
  view.text();
  assert.equal(view.subview(), undefined);
  assert.equal(closed, 0);

  assert.match(view.update({ ...props, conversation: { channelId: "missing" } }),
    /This channel[\s\S]*No Sparkle session is saved for this conversation yet\./);
  f.storage.delete(activityBinding(agent.key, "release/abcdefghijk"));
  assert.match(view.update({ ...props, conversation: { channelId: "aabbccdd-dm" } }),
    /This channel[\s\S]*DM[\s\S]*Recent conversations[\s\S]*No other conversations saved/);
  view.close();
});

test("native picker opens an unambiguous View activity request and forwards its tab close handler", async (t) => {
  const view = nativePickerView({ tabbed: true });
  const f = fixture(t, { ...view, history: [textChunk("Requested transcript")] });
  saveActivity(f, "release", "channel-session", "#Release");
  let seen = 0, closed = 0;
  const props = { agent: { key: "test-agent" }, conversation: { channelId: "release" }, close: () => { closed++; } };
  view.open(sparkleActivity(f), { ...props, initialTranscript: { opening: 1, done: () => { seen++; } } });
  assert.equal(seen, 1);
  assert.equal(view.subview().title, "#Release · Channel");
  assert.equal((await view.panel().read(activitySignal())).turns[0].sessionId, "channel-session");
  view.update(props);
  assert.equal(view.subview().title, "#Release · Channel");
  view.subview().onBack();
  assert.equal(closed, 1);
  view.close();
});

test("native picker offers both ambiguous scopes, including after a new opening over an existing subview", async (t) => {
  const view = nativePickerView({ tabbed: true });
  const f = fixture(t, { ...view, history: [textChunk("Saved reply")] });
  saveActivity(f, "release", "channel-session", "#Release");
  saveActivity(f, "release/abcdefghijk", "thread-session", "#Release");
  saveActivity(f, "other", "other-session", "#Other");
  let seen = 0, closed = 0;
  const props = { agent: { key: "test-agent" }, conversation: { channelId: "release", rootId: "abcdefghijk" },
    close: () => { closed++; } };
  const request = (opening) => ({ ...props, initialTranscript: { opening, done: () => { seen++; } } });
  view.open(sparkleActivity(f), request(1));
  assert.equal(seen, 1);
  assert.equal(view.subview(), undefined);
  const [current, recent] = view.nodes("section");
  assert.deepEqual(new Set(view.nodes("button", current).map(({ props }) => props["aria-label"])),
    new Set(["View transcript: #Release · Thread abcdefgh", "View transcript: #Release · Channel"]));
  assert.equal(view.nodes("button", recent)[0].props["aria-label"], "View transcript: #Other · Channel");
  view.update(props);
  view.viewTranscript("#Release · Thread abcdefgh");
  assert.equal((await view.panel().read(activitySignal())).turns[0].sessionId, "thread-session");
  view.update(request(2));
  assert.equal(seen, 2);
  assert.equal(view.subview(), undefined);
  view.update(props);
  assert.equal(view.subview(), undefined);
  assert.equal(closed, 0);
  view.viewTranscript("#Release · Channel");
  assert.equal((await view.panel().read(activitySignal())).turns[0].sessionId, "channel-session");
  assert.match(view.update({ ...props, agent: { ...props.agent, protection: "protected" } }), /unavailable for protected agents/);
  assert.equal(view.subview(), undefined);
  assert.equal(view.nodes("button").length, 0);
  view.close();
});

test("native picker updates the open transcript title and activity as its conversation changes", async (t) => {
  const view = nativePickerView();
  const history = [];
  const f = fixture(t, { ...view, history });
  saveActivity(f, "test-channel/thread", "saved-session", "#Old name");
  const props = { agent: { key: "test-agent" }, conversation: { channelId: "test-channel", rootId: "thread" } };
  view.open(sparkleActivity(f), props);
  view.viewTranscript("#Old name · Thread thread");
  const saved = view.panel();
  assert.equal(view.subview().title, "#Old name · Thread thread");
  assert.equal(saved.working, false);

  const turn = await f.start({ root: "thread", config: { workspace: "/old/work" } });
  const remote = await f.waitForPrompt(0);
  assert.match(view.text(), /This thread[\s\S]*Working/);
  const working = view.panel();
  assert.equal(working.working, true);
  assert.equal(working.readKey, saved.readKey);
  assert.equal(view.subview().title, "#test-channel · Thread thread");
  remote.chunk("Live reply");
  history.push(textChunk(remote.params.prompt[0].text, "user_message_chunk"), textChunk("Live reply"));
  assert.equal((await view.panel().read(activitySignal())).turns.at(-1).items.at(-1).text, "Live reply");
  remote.finish();
  await turn.done;
  view.update(props);
  const idle = view.panel();
  assert.equal(view.subview().title, "#test-channel · Thread thread");
  assert.equal(idle.readKey, working.readKey);
  assert.equal(idle.working, false);
  assert.notEqual(idle.readAgain, saved.readAgain);
  assert.equal((await idle.read(activitySignal())).turns.at(-1).outcome, "ended");
  view.close();
});

test("native picker shows distinct short IDs for DMs with the same activity time", (t) => {
  const view = nativePickerView();
  const f = fixture(t, view);
  const at = Date.now();
  saveActivity(f, "aabbccdd-dm", "first-dm", "DM", at);
  saveActivity(f, "eeff0011-dm", "second-dm", "DM", at);
  const agent = { key: "test-agent" };
  const text = view.open(sparkleActivity(f), { agent });
  assert.match(text, /DM · aabbccdd/);
  assert.match(text, /DM · eeff0011/);
  const withCurrent = view.update({ agent, conversation: { channelId: "aabbccdd-dm" } });
  assert.match(withCurrent, /This channel[\s\S]*DM · aabbccdd[\s\S]*Recent conversations[\s\S]*DM · eeff0011/);
  view.close();
});

for (const missing of ["Subview", "useOpenTranscript", "Transcript"]) {
  test(`Activity keeps its dropdown when the host omits ${missing}`, (t) => {
    const view = nativePickerView();
    delete view.ui[missing];
    const f = fixture(t, view);
    saveActivity(f, "release", "saved-session", "#Release");
    // Choose a profile opening so that the custom renderer need not start a replay.
    view.open(sparkleActivity(f), { agent: { key: "test-agent" } });
    assert.equal(view.nodes("select").length, 1);
    assert.equal(view.subview(), undefined);
    if (missing !== "Transcript") {
      view.select(activityBinding("test-agent", "release"));
      assert.equal(view.panel().working, false);
    } else assert.equal(view.panel(), undefined);
    view.close();
  });
}

test("native Activity maps live ACP frames to immutable turns and focuses Buzz prompts and posted replies", async (t) => {
  const view = nativeActivityView();
  const f = fixture(t, view);
  const event = promptEvent("a".repeat(64), "Review these files.");
  const sent = "b".repeat(64);
  const nested = "c".repeat(64);
  const turn = await f.start({ root: "thread", trigger: { type: "mention", event }, promptText: eventPrompt(event) });
  const remote = await f.waitForPrompt(0);
  let opened = 0;
  const openConversation = () => {};
  view.open(sparkleActivity(f), {
    agent: turn.agent, conversation: { channelId: "test-channel", rootId: "thread" }, openConversation,
    initialTranscript: { opening: 1, done: () => opened++ },
  });
  const panel = view.panel();
  assert.equal(opened, 1);
  assert.equal(panel.openConversation, openConversation);
  assert.equal(panel.working, true);
  const [started] = (await panel.read(activitySignal())).turns;
  const cleanStart = structuredClone(started);
  assert.equal(started.sessionId, remote.params.sessionId);
  assert.equal(started.channelId, "test-channel");
  assert.equal(started.threadRootId, "thread");
  assert.ok(started.startedAt > 0);
  assert.equal(started.endedAt, undefined);
  assert.deepEqual(started.triggeringEventIds, [event.id]);
  assert.deepEqual(started.items.map(({ type, text, author, authorPubkey }) => ({ type, text, author, authorPubkey })),
    [{ type: "prompt", text: event.content, author: "Requester", authorPubkey: event.pubkey }]);
  assert.equal(JSON.parse(started.items[0].sections[0].body).id, event.id);

  const dispatch = `mcp_${f.bridges[0].name}_dispatch`;
  const tool = (id, name, fields) => remote.update({ sessionUpdate: "tool_call", toolCallId: id, name, ...fields });
  const update = (id, fields) => remote.update({ sessionUpdate: "tool_call_update", toolCallId: id, ...fields });
  const timestamp = (offset) => ({ timestamp: started.startedAt + offset });
  remote.update(textChunk("Think", "agent_thought_chunk"));
  remote.update(textChunk(" carefully.", "agent_thought_chunk"));
  remote.update({ sessionUpdate: "plan", entries: [{ content: "Review", status: "in_progress" }] });
  remote.update({ sessionUpdate: "notice", message: "Working on the files" });
  tool("lookup", `mcp_${f.bridges[0].name}_lookup`, {
    status: "completed", rawInput: { tool: "search" }, rawOutput: "private schema",
  });
  tool("search", dispatch, { status: "in_progress", rawInput: { tool: "search", arguments: { query: "private query" } } });
  update("search", { status: "completed", name: dispatch, rawOutput: "private search result" });
  tool("read", "call_mcp_tool", { status: "completed", rawInput: {
    ServerName: f.bridges[0].name, ToolName: "read", Arguments: {},
  } });
  tool("edit", "edit_file", {
    status: "in_progress", kind: "edit", _meta: timestamp(1),
    content: [
      { type: "diff", path: "/work/first.js", oldText: "old", newText: "new" },
      { type: "diff", path: "/work/second file.js", newText: "added" },
    ],
  });
  update("edit", { status: "completed", _meta: timestamp(2), content: [
    { type: "content", path: "/work/first.js", content: { type: "text", text: "First result" } },
    { type: "content", path: "/work/second file.js", content: { type: "text", text: "Second result" } },
  ] });
  tool("send", dispatch, { status: "in_progress", rawInput: { tool: "send", arguments: { text: "Posted reply." } } });
  const [beforePost] = await panel.readLatest(activitySignal(), [started]);
  assert.equal(beforePost.items.at(-1).type, "tool");
  update("send", { status: "completed", rawOutput: `sent ${sent}\nwarning: fixture` });
  tool("nested", dispatch, { status: "completed", rawInput: { tool: "reply_in_subthread", arguments: { text: "Nested reply." } },
    rawOutput: { content: [{ type: "text", text: `sent ${nested}` }] } });
  tool("rejected", dispatch, { status: "completed", rawInput: { tool: "send", arguments: { text: "Rejected draft" } },
    rawOutput: { isError: true } });
  remote.chunk("Model ");
  remote.chunk("output.");
  const transcript = await panel.read(activitySignal());
  const [current] = transcript.turns;
  assert.equal(current.turnId, started.turnId);
  assert.notEqual(current, started);
  assert.deepEqual(started, cleanStart);
  assert.equal(beforePost.items.at(-1).status, "in_progress");
  assert.deepEqual(current.triggeringEventIds, [event.id, sent, nested]);
  assert.deepEqual(current.items.map(({ type }) => type),
    ["prompt", "thought", "plan", "status", "tool", "tool", "tool", "tool", "message", "message", "tool", "message"]);
  const [, thought, plan, notice, lookup, search, read, edit, posted, subthread, rejected, message] = current.items;
  assert.equal(thought.text, "Think carefully.");
  assert.deepEqual(plan.entries, [{ content: "Review", status: "in_progress" }]);
  assert.equal(notice.text, "Working on the files");
  assert.deepEqual([lookup.title, search.title, read.title], ["lookup", "search", "read"]);
  assert.equal(search.at, 0);
  assert.equal(Object.hasOwn(search, "completedAt"), false);
  assert.equal(edit.at, started.startedAt + 1);
  assert.equal(edit.completedAt, started.startedAt + 2);
  assert.deepEqual(edit.diffs.map(({ path }) => path), ["/work/first.js", "/work/second file.js"]);
  assert.equal(edit.output, "/work/first.js\nFirst result\n\n/work/second file.js\nSecond result");
  assert.deepEqual([posted, subthread].map(({ type, posted, messageId, text }) => [type, posted, messageId, text]),
    [["message", true, sent, "Posted reply."], ["message", true, nested, "Nested reply."]]);
  assert.equal(rejected.status, "failed");
  assert.equal(message.text, "Model output.");
  assert.doesNotMatch(JSON.stringify(transcript), /private schema|private query|private search result|Rejected draft|_dispatch/);
  update("edit", { status: "completed" }); // A timestamp-free repeat keeps the measured timing and details.
  assert.equal((await panel.read(activitySignal())).turns[0], current);
  assert.deepEqual(await panel.readLatest(activitySignal(), [current]), []);
  assert.equal(f.processes.length, 1);
  remote.finish();
  await turn.done;
  view.close();
});

test("wrapped Activity keeps legacy and linked receipt IDs through live updates and replay", async (t) => {
  const view = nativeActivityView();
  const event = promptEvent("a".repeat(64), "Post the updates");
  const promptText = eventPrompt(event);
  const history = [textChunk(promptText, "user_message_chunk")];
  const f = fixture(t, { ...view, history });
  const turn = await f.start({ trigger: { type: "mention", event }, promptText });
  const remote = await f.waitForPrompt(0);
  const props = { agent: turn.agent, conversation: { channelId: "test-channel" } };
  view.open(sparkleActivity(f), props);
  const { name } = f.bridges[0];
  const send = (text) => lazyCall(name, "dispatch", { tool: "send", arguments: { text } });
  const record = (toolCallId, call, result) => {
    const frame = { sessionUpdate: "tool_call", toolCallId, ...call };
    remote.update({ ...frame, status: "in_progress" });
    remote.update({ sessionUpdate: "tool_call_update", toolCallId, name: call.name, status: "completed", ...result });
    history.push({ ...frame, status: "completed", ...result });
  };
  const ids = ["1", "2", "3", "4"].map((char) => char.repeat(64));
  const link = (id) => `sent ${id} · buzz://message?channel=test-channel&id=${id}`;
  record("lookup", lazyCall(name, "lookup", { tool: "send" }), { rawOutput: "private schema" });
  record("legacy", send("First"), { rawOutput: `sent ${ids[0]}\nwarning: fixture` });
  record("blocks", send("Second"), { rawOutput: { content: [{ type: "text", text: `sent ${ids[1]}` }] } });
  record("linked", send("Third"), { rawOutput: link(ids[2]) });
  record("nested", lazyCall(name, "dispatch", { tool: "reply_in_subthread", arguments: { text: "Fourth" } }), {
    content: [{ type: "content", content: { type: "text", text: `${link(ids[3])}&thread=${event.id}\r\nwarning: fixture` } }],
  });
  record("malformed", send("Unlinked"), { rawOutput: `sent ${ids[0]} · buzz://message?channel=c&id=${ids[1]}` });
  record("rejected", send("private draft"), { rawOutput: { isError: true }, content: [{ text: link(ids[0]) }] });
  record("conflict", { ...send("private input"), args: send("changed").rawInput }, { rawOutput: link(ids[0]) });
  record("changed", send("private draft"), { ...send("private draft"), args: send("changed").rawInput });
  record("external", lazyCall("records", "dispatch", { tool: "send", arguments: { text: "private external" } }),
    { content: [{ text: "private result" }] });
  const check = async () => {
    const [current] = (await view.panel().read(activitySignal())).turns;
    assert.equal(current.items[1].title, "lookup");
    assert.deepEqual(current.triggeringEventIds, [event.id, ...ids]);
    assert.deepEqual(current.items.filter(({ posted }) => posted).map(({ text, messageId }) => [text, messageId]), [
      ["First", ids[0]], ["Second", ids[1]], ["Third", ids[2]], ["Fourth", ids[3]], ["Unlinked", undefined],
    ]);
    assert.doesNotMatch(JSON.stringify(current), /private|buzz:\/\/message|ServerName|Arguments/);
  };
  await check();
  remote.finish();
  await turn.done;
  assert.doesNotMatch(JSON.stringify([...f.storage]), /private|buzz:\/\/message|First|Second|Third|Fourth/);
  // Replay can omit the receipt even when the live turn included its link.
  delete history.find(({ toolCallId }) => toolCallId === "linked").rawOutput;
  view.update(props);
  await check();
  view.close();
});

for (const wrapped of [false, true]) {
  for (const native of [false, true]) {
    for (const count of [199, 200]) {
      test(`${native ? "native" : "fallback"} Activity suppresses a conflicting ${wrapped ? "wrapped" : "eager"} post across ${count} calls`, async (t) => {
        const view = native ? nativeActivityView() : activityView();
        const history = [];
        const f = fixture(t, { ...view, history });
        const rejected = "b".repeat(64), sent = "d".repeat(64);
        const first = promptEvent("a".repeat(64), "First request");
        const second = promptEvent("c".repeat(64), "Second request");
        const props = { agent: { key: "test-agent" }, conversation: { channelId: "test-channel" } };
        const check = async (reused) => {
          if (!native) {
            assert.doesNotMatch(view.text(), /private draft|changed destination/);
            if (reused) assert.match(view.text(), /Posted to Buzz\s+New reply/);
            else assert.doesNotMatch(view.text(), /Posted to Buzz/);
            return;
          }
          const { turns } = await view.panel().read(activitySignal());
          assert.equal(turns[0].items.length, 200);
          assert.equal(turns[0].partial, true);
          assert.deepEqual(turns[0].triggeringEventIds, [first.id]);
          assert.equal(turns[0].items.some((item) => item.posted), false);
          assert.doesNotMatch(JSON.stringify(turns), /private draft|changed destination/);
          assert.ok(!JSON.stringify(turns).includes(rejected));
          if (reused) {
            assert.deepEqual(turns[1].triggeringEventIds, [second.id, sent]);
            assert.deepEqual(turns[1].items.filter((item) => item.posted).map((item) => [item.text, item.messageId]),
              [["New reply", sent]]);
          }
        };
        for (const [index, event] of [first, second].entries()) {
          const promptText = eventPrompt(event);
          history.push(textChunk(promptText, "user_message_chunk"));
          const turn = await f.start({ trigger: { type: "mention", event }, promptText });
          const remote = await f.waitForPrompt(index);
          const { name } = f.bridges[0];
          const send = (reply) => {
            const input = { tool: "send", arguments: { text: index ? "New reply" : "private draft", reply } };
            return wrapped ? lazyCall(name, "dispatch", input) : { name: `mcp_${name}_dispatch`, rawInput: input };
          };
          const record = (frame) => { remote.update(frame); history.push(frame); };
          const call = { toolCallId: "reused", ...send("original destination") };
          if (!index && count === 200) {
            record({ ...call, toolCallId: "dual", sessionUpdate: "tool_call", status: "in_progress",
              args: send("changed destination").rawInput });
          }
          record({ ...call, sessionUpdate: "tool_call", status: "in_progress" });
          if (!index) {
            record({ ...call, sessionUpdate: "tool_call_update", ...send("changed destination") });
            for (let i = 0; i < count; i++) {
              record({ sessionUpdate: "tool_call", toolCallId: `other-${i}`, name: "read_file", status: "completed" });
            }
          }
          const id = index ? sent : rejected;
          const completion = { ...call, sessionUpdate: "tool_call_update", status: "completed",
            rawOutput: `sent ${id} · buzz://message?channel=test-channel&id=${id}` };
          record(completion);
          if (!index && count === 200) record({ ...completion, toolCallId: "dual" });
          view.open(sparkleActivity(f), props);
          await check(index);
          view.close();
          remote.finish();
          await turn.done;
          if (!index) {
            await new Promise(setImmediate);
            view.open(sparkleActivity(f), props);
            await new Promise(setImmediate);
            await check(false);
            view.close();
          }
        }
        assert.doesNotMatch(JSON.stringify([...f.storage]), /private draft|changed destination|original destination/);
        assert.ok(!JSON.stringify([...f.storage]).includes(rejected));
        await new Promise(setImmediate);
        await f.reload();
        view.open(sparkleActivity(f), props);
        await new Promise(setImmediate);
        await check(true);
        view.close();
      });
    }

    test(`${native ? "native" : "fallback"} Activity checks repeated ${wrapped ? "wrapped" : "eager"} post inputs without a name`, async (t) => {
      const view = native ? nativeActivityView() : activityView();
      const event = promptEvent("a".repeat(64), "Post the updates");
      const promptText = eventPrompt(event);
      const history = [textChunk(promptText, "user_message_chunk")];
      const f = fixture(t, { ...view, history });
      const turn = await f.start({ trigger: { type: "mention", event }, promptText });
      const remote = await f.waitForPrompt(0);
      const props = { agent: turn.agent, conversation: { channelId: "test-channel" } };
      view.open(sparkleActivity(f), props);
      const { name } = f.bridges[0];
      const send = (text, reply = "private destination") => {
        const input = { tool: "send", arguments: { text, reply } };
        return wrapped ? lazyCall(name, "dispatch", input) : { name: `mcp_${name}_dispatch`, rawInput: input };
      };
      const record = (frame) => { remote.update(frame); history.push(frame); };
      const id = "b".repeat(64);
      const rejected = "c".repeat(64);
      const nextEvent = promptEvent("d".repeat(64), "Next request");
      const start = (toolCallId, text) => record({ sessionUpdate: "tool_call", toolCallId, status: "in_progress", ...send(text) });
      const finish = (toolCallId, fields, receipt = rejected) => record({
        sessionUpdate: "tool_call_update", toolCallId, status: "completed", ...fields,
        rawOutput: `sent ${receipt} · buzz://message?channel=test-channel&id=${receipt}`,
      });
      start("ok", "Posted reply");
      start("changed", "private draft");
      record({ sessionUpdate: "tool_call_update", toolCallId: "ok", args: send("Posted reply").rawInput });
      finish("ok", { rawInput: send("Posted reply").rawInput }, id);
      finish("changed", { args: send("private replacement").rawInput });
      finish("changed", {});
      start("destination", "private draft");
      finish("destination", send("private draft", "different destination"));
      start("dual", "private draft");
      finish("dual", { rawInput: send("private draft").rawInput, args: send("private replacement").rawInput });
      start("renamed", "private draft");
      finish("renamed", { name: "mcp_external_send" });
      finish("unrelated", { rawInput: send("Posted reply").rawInput });
      const check = async (replayed = false) => {
        if (!native) {
          assert.match(view.text(), /Posted to Buzz\s+Posted reply/);
          assert.equal(view.text().match(/Posted to Buzz/g).length, 1);
          assert.doesNotMatch(view.text(), /private|different destination/);
          return;
        }
        const [current, next] = (await view.panel().read(activitySignal())).turns;
        assert.deepEqual(current.items.filter(({ posted }) => posted).map(({ text, messageId }) => [text, messageId]),
          [["Posted reply", id]]);
        assert.deepEqual(current.triggeringEventIds, [event.id, id]);
        if (replayed) {
          assert.deepEqual(next.triggeringEventIds, [nextEvent.id]);
          assert.equal(next.items.some(({ posted }) => posted), false);
        }
        assert.doesNotMatch(JSON.stringify(current), /private|different destination|Arguments|buzz:\/\/message/);
      };
      await check();
      remote.finish();
      await turn.done;
      assert.doesNotMatch(JSON.stringify([...f.storage]), /private|different destination|Posted reply|Arguments/);
      view.close();
      // A nameless completion cannot borrow an earlier turn's call with the same ID.
      history.push(textChunk(eventPrompt(nextEvent), "user_message_chunk"), {
        sessionUpdate: "tool_call_update", toolCallId: "ok", status: "completed",
        rawInput: send("Posted reply").rawInput, rawOutput: `sent ${rejected}`,
      });
      await new Promise(setImmediate);
      await f.reload();
      view.open(sparkleActivity(f), props);
      await new Promise(setImmediate);
      await check(true);
      view.close();
    });
  }
}

test("native Activity keeps turn IDs, completed timing and posted focus through saved replay and warm follow-ups", async (t) => {
  const view = nativeActivityView();
  const history = [];
  const f = fixture(t, { ...view, history });
  const firstEvent = promptEvent("1".repeat(64), "First request");
  const replyId = "2".repeat(64);
  const first = await f.start({ trigger: { type: "mention", event: firstEvent }, promptText: eventPrompt(firstEvent) });
  const a = await f.waitForPrompt(0);
  const frame = {
    sessionUpdate: "tool_call", toolCallId: "send", name: `mcp_${f.bridges[0].name}_dispatch`, status: "completed",
    rawInput: { tool: "send", arguments: { text: "Posted" } },
  };
  a.update({ ...frame, rawOutput: `sent ${replyId}` });
  for (const chunk of eventPrompt(firstEvent).split(/(?=\n<\/buzz-event>)/)) history.push(textChunk(chunk, "user_message_chunk"));
  history.push(frame); // Some Antigravity versions replay completed calls without their receipts.
  const props = { agent: first.agent, conversation: { channelId: "test-channel" } };
  view.open(sparkleActivity(f), props);
  const [active] = (await view.panel().read(activitySignal())).turns;
  a.finish();
  await first.done;
  view.update(props);
  assert.equal(view.panel().working, false);
  const [saved] = (await view.panel().read(activitySignal())).turns;
  assert.equal(active.turnId, saved.turnId);
  assert.equal(active.endedAt, undefined);
  assert.equal(saved.startedAt, active.startedAt);
  assert.ok(saved.endedAt >= saved.startedAt);
  assert.equal(saved.outcome, "ended");
  assert.deepEqual(saved.triggeringEventIds, [firstEvent.id, replyId]);
  assert.equal(saved.items[1].messageId, replyId);
  assert.equal((await view.panel().read(activitySignal())).turns[0], saved);

  const secondEvent = promptEvent("3".repeat(64), "Stop this request");
  const second = await f.start({ trigger: { type: "mention", event: secondEvent }, promptText: eventPrompt(secondEvent) });
  const b = await f.waitForPrompt(1);
  assert.equal(b.params.sessionId, a.params.sessionId);
  b.chunk("Starting this reply");
  history.push(textChunk(eventPrompt(secondEvent), "user_message_chunk"), textChunk("Starting this reply"));
  view.update(props);
  const incremental = await view.panel().readLatest(activitySignal(), [saved]);
  assert.equal(incremental.length, 2);
  assert.equal(incremental[0], saved);
  const running = incremental[1];
  assert.deepEqual(running.triggeringEventIds, [secondEvent.id]);
  assert.equal(running.endedAt, undefined);
  assert.equal(f.messages.filter(({ method, params }) => method === "session/load" && params.mcpServers.length).length, 0);
  await second.stop();
  view.update(props);
  const afterStop = (await view.panel().read(activitySignal())).turns;
  assert.equal(afterStop[0], saved);
  assert.equal(afterStop[1].turnId, running.turnId);
  assert.equal(afterStop[1].outcome, "stopped");
  assert.ok(afterStop[1].endedAt >= afterStop[1].startedAt);
  assert.equal(running.outcome, undefined);

  view.close();
  await f.reload();
  view.open(sparkleActivity(f), props);
  assert.deepEqual((await view.panel().read(activitySignal())).turns, afterStop);
  const third = await f.start();
  const c = await f.waitForPrompt(2);
  c.chunk("Current turn");
  view.update(props);
  const refreshed = (await view.panel().read(activitySignal())).turns;
  assert.deepEqual(refreshed.slice(0, 2), afterStop);
  assert.equal(refreshed[2].items.at(-1).text, "Current turn");
  c.finish();
  await third.done;
  view.close();
});

test("native Activity keeps an unanswered stopped request distinct from its follow-up in replay", async (t) => {
  const view = nativeActivityView();
  const history = [];
  const notes = [];
  const f = fixture(t, { ...view, history, notes });
  const key = activityBinding("test-agent", "test-channel");
  const begin = async (label, id) => {
    const event = promptEvent(id.repeat(64), label);
    const text = `<context>\nScope: channel\n</context>\n\n${eventPrompt(event)}`;
    const index = f.prompts.length;
    const turn = await f.start({ trigger: { type: "mention", event }, promptText: text });
    const remote = await f.waitForPrompt(index);
    history.push(textChunk(text, "user_message_chunk"));
    return { turn, remote, id: event.id };
  };
  const first = await begin("First request", "1");
  first.remote.chunk("First response");
  history.push(textChunk("First response"));
  first.remote.finish();
  await first.turn.done;
  const { activity: _activity, ...before } = JSON.parse(f.storage.get(key));
  notes.push("Note to restore");

  const stopped = await begin("Stopped before the first update", "2");
  assert.equal(stopped.remote.params.sessionId, first.remote.params.sessionId);
  const props = { agent: stopped.turn.agent, conversation: { channelId: "test-channel" } };
  view.open(sparkleActivity(f), props);
  const working = (await view.panel().read(activitySignal())).turns.at(-1);
  assert.deepEqual(working.items.map(({ type }) => type), ["prompt"]);
  await stopped.turn.stop();
  await stopped.turn.done;
  // Only the transcript metadata changes. The next request receives the old cursor and restored notes.
  const { activity, ...after } = JSON.parse(f.storage.get(key));
  assert.deepEqual(after, before);
  assert.deepEqual(notes, ["Note to restore"]);
  assert.equal(activity[working.turnId].outcome, "stopped");
  view.update(props);
  const replayed = (await view.panel().read(activitySignal())).turns.at(-1);
  assert.equal(replayed.turnId, working.turnId);
  assert.equal(replayed.startedAt, working.startedAt);
  assert.ok(replayed.endedAt >= working.startedAt);
  assert.equal(replayed.outcome, "stopped");

  const next = await begin("Next request", "3");
  assert.match(next.remote.params.prompt[0].text, /Note to restore/);
  next.remote.chunk("Follow-up response");
  history.push(textChunk("Follow-up response"));
  next.remote.finish();
  await next.turn.done;
  const { turns } = await view.panel().read(activitySignal());
  assert.deepEqual(turns.map(({ triggeringEventIds }) => triggeringEventIds), [[first.id], [stopped.id], [next.id]]);
  assert.equal(turns[1], replayed);
  assert.deepEqual(turns[2].items.map(({ text }) => text), ["Next request", "Follow-up response"]);
  assert.equal(turns[2].outcome, "ended");
  view.close();
});

test("native Activity replays a stopped conversation timer and a completed mention as separate turns", async (t) => {
  const view = nativeActivityView();
  const history = [textChunk("Previous response")];
  const f = fixture(t, { ...view, history });
  const key = activityBinding("test-agent", "test-channel");
  f.storage.set(key, JSON.stringify({ id: "saved", cwd: "/old/work", cursor: "old-cursor" }));
  const config = { workspace: "/old/work" };
  const context = "<context>\nScope: channel\n</context>\n\n";
  const timerPrompt = context + [
    "<buzz-timer>", "Timer: example", "Time: 2026-12-04T10:00:00Z",
    "Prompt: Check the report.", "</buzz-timer>", "",
    '<interest id="reports">', "Report in this conversation.", "</interest>",
  ].join("\n");

  const timer = await f.start({ config, trigger: { type: "attention", text: "Check the report." }, promptText: timerPrompt });
  await f.waitForPrompt(0);
  history.push(textChunk(timerPrompt, "user_message_chunk"));
  const props = { agent: timer.agent, conversation: { channelId: "test-channel" } };
  view.open(sparkleActivity(f), props);
  const live = (await view.panel().read(activitySignal())).turns.at(-1);
  await timer.stop();
  view.update(props);
  const stopped = (await view.panel().read(activitySignal())).turns.at(-1);
  assert.equal(stopped.turnId, live.turnId);
  assert.equal(stopped.outcome, "stopped");
  assert.ok(stopped.endedAt >= stopped.startedAt);
  assert.equal(JSON.parse(f.storage.get(key)).cursor, "old-cursor");

  const event = promptEvent("b".repeat(64), "Follow up now.");
  const mention = await f.start({ config, trigger: { type: "mention", event }, promptText: context + eventPrompt(event) });
  const remote = await f.waitForPrompt(1);
  history.push(textChunk(context, "user_message_chunk"), textChunk(eventPrompt(event), "user_message_chunk"));
  remote.chunk("Follow-up answer.");
  history.push(textChunk("Follow-up answer."));
  remote.finish();
  await mention.done;
  const { turns } = await view.panel().read(activitySignal());
  assert.equal(turns.length, 3);
  assert.equal(turns[1], stopped);
  assert.deepEqual(turns[1].items.map(({ type }) => type), ["prompt"]);
  assert.equal(turns[2].outcome, "ended");
  assert.deepEqual(turns[2].triggeringEventIds, [event.id]);
  assert.deepEqual(turns[2].items.map(({ text }) => text), [event.content, "Follow-up answer."]);
  view.close();
});

test("native Activity preserves the request after long escaped context in live and split legacy replay", async (t) => {
  const view = nativeActivityView();
  const event = promptEvent("a".repeat(64), "Review the latest patch.");
  const quote = (value) => JSON.stringify(value).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");
  const messages = Array.from({ length: 12 }, (_, index) => ({
    ...promptEvent(index.toString(16).padStart(64, "0"), "<p>Example markup</p>".repeat(240).slice(0, 4000)),
    created_at: index + 1,
  }));
  const prefix = `<thread-context>\n${quote({ messages })}\n</thread-context>\n\n`;
  assert.ok(prefix.length > 64_000);
  const prompt = prefix + `<context>\nScope: thread\n</context>\n\n<buzz-event>\n${quote(event)}\n</buzz-event>`;
  const cuts = [30_000, 65_000, prefix.length + 47];
  const history = [0, ...cuts].map((start, index) => textChunk(prompt.slice(start, cuts[index]), "user_message_chunk"));
  history.push(textChunk("Saved response"));
  const f = fixture(t, { ...view, history });
  const agent = { key: "test-agent" };
  const key = activityBinding(agent.key, "test-channel/thread");
  f.storage.set(key, JSON.stringify({ id: "legacy", cwd: "/old/work", cursor: "opaque" }));
  const props = { agent, conversation: { channelId: "test-channel", rootId: "thread" } };
  view.open(sparkleActivity(f), props);
  const [saved] = (await view.panel().read(activitySignal())).turns;
  const turn = await f.start({ root: "thread", config: { workspace: "/old/work" },
    trigger: { type: "mention", event }, promptText: prompt });
  const remote = await f.waitForPrompt(0);
  view.update(props);
  const live = (await view.panel().read(activitySignal())).turns.at(-1);
  for (const projected of [saved, live]) {
    assert.deepEqual(projected.triggeringEventIds, [event.id]);
    assert.equal(projected.items[0].text, event.content);
    assert.deepEqual(projected.items[0].sections.map(({ tag }) => tag), ["buzz-event"]);
    assert.equal(JSON.parse(projected.items[0].sections[0].body).id, event.id);
  }
  remote.finish();
  await turn.done;
  view.close();
});

test("native Activity keeps MCP output private when a live or replayed completion omits the name", async (t) => {
  const view = nativeActivityView();
  const history = [];
  const f = fixture(t, { ...view, history });
  const turn = await f.start();
  const remote = await f.waitForPrompt(0);
  const props = { agent: turn.agent, conversation: { channelId: "test-channel" } };
  view.open(sparkleActivity(f), props);
  history.push(textChunk(remote.params.prompt[0].text, "user_message_chunk"));
  for (const name of ["mcp_external_read", "call_mcp_tool"]) {
    const start = { sessionUpdate: "tool_call", toolCallId: name, name, status: "in_progress" };
    const completion = {
      sessionUpdate: "tool_call_update", toolCallId: name, status: "completed",
      content: [{ type: "content", content: { type: "text", text: "Private MCP result" } }],
    };
    remote.update(start);
    remote.update(completion);
    history.push(start, completion);
  }
  const live = await view.panel().read(activitySignal());
  remote.finish();
  await turn.done;
  view.update(props);
  const saved = await view.panel().read(activitySignal());
  for (const transcript of [live, saved]) {
    const tools = transcript.turns[0].items.filter(({ type }) => type === "tool");
    assert.deepEqual(tools.map(({ title, status, output }) => [title, status, output]),
      [["mcp_external_read", "completed", ""], ["call_mcp_tool", "completed", ""]]);
    assert.doesNotMatch(JSON.stringify(transcript), /Private MCP result/);
  }
  view.close();
});

test("native Activity replays legacy bindings with unknown timing without marking older turns Working", async (t) => {
  const view = nativeActivityView();
  const event = promptEvent("4".repeat(64), "Earlier message");
  const replyId = "5".repeat(64);
  const history = [textChunk(eventPrompt(event), "user_message_chunk"), {
    sessionUpdate: "tool_call", toolCallId: "reply", name: "mcp_buzz_0000000000000000_send", status: "completed",
    rawInput: { text: "Old reply" }, _meta: { timestamp: "2026-12-01T10:00:00Z" },
    rawOutput: JSON.stringify([{ type: "text", text: `sent ${replyId}` }]),
  }, {
    sessionUpdate: "tool_call", toolCallId: "complete-only", name: "edit_file", status: "completed",
    _meta: { timestamp: 1_800_000_000_000 },
  }];
  const f = fixture(t, { ...view, history });
  const agent = { key: "test-agent" };
  f.storage.set(activityBinding(agent.key, "test-channel"), JSON.stringify({ id: "legacy", cwd: "/old/work", cursor: "opaque" }));
  const props = { agent, conversation: { channelId: "test-channel" } };
  view.open(sparkleActivity(f), props);
  const [saved] = (await view.panel().read(activitySignal())).turns;
  assert.equal(saved.startedAt, 0);
  assert.equal(saved.endedAt, undefined);
  assert.equal(saved.outcome, "unknown"); // Desktop 1.0.11 treats this as terminal even while the session works.
  assert.deepEqual(saved.triggeringEventIds, [event.id, replyId]);
  assert.equal(saved.items[1].messageId, replyId);
  assert.equal(saved.items[1].at, Date.parse("2026-12-01T10:00:00Z"));
  assert.equal(saved.items[2].at, 0);
  assert.equal(Object.hasOwn(saved.items[2], "completedAt"), false);
  assert.ok(f.processes[0].closed);
  assert.ok(f.messages.every(({ method }) => method === "initialize" || method === "session/load"));
  const followup = await f.start({ config: { workspace: "/old/work" } });
  const remote = await f.waitForPrompt(0);
  view.update(props);
  const [earlier, working] = (await view.panel().read(activitySignal())).turns;
  assert.equal(earlier, saved);
  assert.equal(working.outcome, undefined);
  remote.finish();
  await followup.done;
  view.close();
});

test("native Activity cancels an isolated replay when the chosen conversation starts working", async (t) => {
  const view = nativeActivityView();
  const reading = deferred();
  const release = deferred();
  const history = [textChunk("Previous request", "user_message_chunk"), textChunk("Previous response")];
  const f = fixture(t, { ...view, history, beforeRead: () => { reading.resolve(); return release.promise; } });
  const agent = { key: "test-agent" };
  const key = activityBinding(agent.key, "test-channel");
  f.storage.set(key, JSON.stringify({ id: "saved", cwd: "/old/work", cursor: "opaque" }));
  const props = { agent, conversation: { channelId: "test-channel" } };
  view.open(sparkleActivity(f), props);
  const aborted = assert.rejects(view.panel().read(activitySignal()), { name: "AbortError" });
  await reading.promise;
  const turn = await f.start({ config: { workspace: "/old/work" } });
  await aborted;
  release.resolve();
  const remote = await f.waitForPrompt(0);
  remote.chunk("New response");
  view.update(props);
  assert.equal(view.panel().working, true);
  const { turns } = await view.panel().read(activitySignal());
  assert.deepEqual(turns.map((turn) => turn.items.at(-1).text), ["Previous response", "New response"]);
  assert.equal(f.processes[0].closed, true);
  assert.equal(f.processes[1].closed, false);
  assert.equal(f.bridges.length, 1);
  remote.finish();
  await turn.done;
  view.close();
});

test("native Activity keeps ambiguous View activity openings selectable and omits protected agents", async (t) => {
  const view = nativeActivityView();
  const f = fixture(t, { ...view, history: [textChunk("Saved reply")] });
  const agent = { key: "test-agent" };
  const channel = activityBinding(agent.key, "test-channel");
  const thread = activityBinding(agent.key, "test-channel/thread");
  for (const [key, id] of [[channel, "channel-session"], [thread, "thread-session"]]) {
    f.storage.set(key, JSON.stringify({ id, cwd: "/old/work", cursor: "opaque" }));
  }
  const props = { agent, conversation: { channelId: "test-channel", rootId: "thread" } };
  let consumed = 0;
  const request = (opening) => ({ ...props, initialTranscript: { opening, done: () => consumed++ } });
  assert.match(view.open(sparkleActivity(f), request(1)), /Both the thread and channel transcripts/);
  assert.equal(consumed, 1);
  assert.equal(view.panel(), undefined);
  assert.equal(f.processes.length, 0);
  view.select(thread);
  view.update(props);
  assert.equal(view.nodes("select")[0].props.value, thread);
  assert.equal((await view.panel().read(activitySignal())).turns[0].sessionId, "thread-session");
  view.update(request(2));
  assert.equal(consumed, 2);
  assert.equal(view.panel(), undefined);
  view.select(channel);
  assert.equal((await view.panel().read(activitySignal())).turns[0].sessionId, "channel-session");
  assert.match(view.update({ ...props, agent: { ...agent, protection: "protected" } }), /unavailable for protected agents/);
  assert.equal(view.panel(), undefined);
  assert.equal(view.nodes("select").length, 0);
  assert.equal(f.processes.length, 2);
  view.close();
});

const permissionNotice = "Antigravity ended the turn after a tool request was declined.";
const shellCall = {
  name: "run_command", kind: "execute", rawInput: { CommandLine: "/bin/pwd" }, args: { CommandLine: "/bin/pwd" },
};

const verifiedAntigravity = { name: "Antigravity ACP Server", version: "1.5.18" };
const globalSkills = "/home/test/.agents/skills";
const skillFolder = `${globalSkills}/shared`;
const skillDocument = `${skillFolder}/SKILL.md`;
const mediaFolder = "/private/var/folders/fixture/T/buzz-agent-media";
const mediaDownload = `${mediaFolder}/attachment (fixture).md`;
const mediaTool = { name: "media_get", inputSchema: { type: "object" } };

function readCall(path, location = path) {
  const input = { Path: path };
  return { name: "read_file", kind: "read", rawInput: input, args: input, locations: [{ path: location }] };
}

function readFixture(t, options = {}) {
  const directories = new Map([
    ["~/.agents/skills", globalSkills],
    [globalSkills, globalSkills],
    [skillFolder, skillFolder],
    [`${skillFolder}/references`, `${skillFolder}/references`],
    [`${skillFolder}/scripts`, `${skillFolder}/scripts`],
    [`${globalSkills}/linked`, skillFolder],
    [`${globalSkills}/outside-link`, "/other/location"],
    [`${globalSkills}-other`, `${globalSkills}-other`],
    ["/other/location", "/other/location"],
    [mediaFolder, mediaFolder],
    [mediaFolder.replace("/private", ""), mediaFolder],
  ]);
  const filePaths = new Set([skillDocument, `${skillFolder}/references/reference.md`,
    `${skillFolder}/scripts/example.txt`, mediaDownload]);
  return fixture(t, {
    agentInfo: verifiedAntigravity,
    tools: [mediaTool, { name: "search", inputSchema: { type: "object" } }],
    ...options,
    async resolveDirectory(path, flags) {
      if (flags?.create !== false) return "/home/test/workspace";
      await options.beforeResolveRead?.(path);
      if (directories.has(path)) return directories.get(path);
      if (filePaths.has(path)) throw new Error(`${path} is not a directory`);
      throw new Error(`Could not find ${path}`);
    },
  });
}

const decision = (optionId) => ({ outcome: "selected", optionId });
const cancelledPermission = { outcome: "cancelled" };
function mediaResponse(id, { image = false, path = mediaDownload.replace("/private", "") } = {}) {
  return { jsonrpc: "2.0", id, result: { content: [
    ...(image ? [{ type: "image", mimeType: "image/png", data: "fixture" }] : []),
    { type: "text", text: `Saved ${path} (${image ? "image/png" : "text/markdown"}, 5 bytes).` +
      (image ? "" : " Open it with your own tools.") },
  ] } };
}

test("allows one read of existing skill files and contained directory aliases in both supported modes", { timeout: 5000 }, async (t) => {
  const f = readFixture(t);
  for (const [index, acceptWorkspaceEdits] of [false, true].entries()) {
    const turn = await f.start({ config: { acceptWorkspaceEdits } });
    const prompt = await f.waitForPrompt(index);
    const calls = [
      readCall(skillDocument),
      readCall(`${skillFolder}/references/reference.md`),
      readCall(`${skillFolder}/scripts/example.txt`),
      readCall(`${globalSkills}/linked/SKILL.md`, skillDocument),
    ];
    for (const call of calls) prompt.ask(call);
    await f.waitForPermissions((index + 1) * calls.length);
    prompt.finish();
    await turn.done;
  }
  assert.deepEqual(f.permissions, Array.from({ length: 8 }, () => decision("once")));
  assert.equal(f.processes.length, 1);
});

test("declines malformed file requests and treats every path outside the skill root as ineligible", { timeout: 5000 }, async (t) => {
  const f = readFixture(t);
  const turn = await f.start();
  const prompt = await f.waitForPrompt(0);
  const valid = readCall(skillDocument);
  const calls = [
    readCall(`${globalSkills}-other/SKILL.md`),
    readCall(`${skillFolder}/../different.md`),
    readCall(`${skillFolder}/./SKILL.md`),
    readCall(`${skillFolder}/SKILL.md\0`),
    readCall("~/.agents/skills/shared/SKILL.md"),
    readCall("shared/SKILL.md"),
    readCall(""),
    readCall(`${skillFolder}/`),
    readCall(skillFolder),
    readCall(`${skillFolder}/missing.md`),
    readCall(`${globalSkills}/outside-link/SKILL.md`, "/other/location/SKILL.md"),
    readCall(skillDocument, "/other/location/SKILL.md"),
    readCall(skillDocument, `${skillFolder}/different.md`),
    readCall("/other/location/fixture.md"),
    { ...valid, locations: [] },
    { ...valid, locations: [...valid.locations, ...valid.locations] },
    { ...valid, rawInput: undefined },
    { ...valid, args: { Path: `${globalSkills}/different/SKILL.md` } },
    { ...valid, toolCallId: " " },
    { ...valid, name: "write_file", kind: "edit" },
    { ...valid, name: "edit_file", kind: "edit" },
    { ...valid, kind: "other" },
    shellCall,
  ];
  for (const call of calls) prompt.ask(call);
  prompt.ask(valid, prompt.params.sessionId, [
    { kind: "allow_once", optionId: "duplicate" }, null,
    { kind: "another", optionId: "duplicate" }, { kind: "reject_once", optionId: "deny" },
  ]);
  prompt.ask(valid, "wrong-session");
  await f.waitForPermissions(calls.length + 2);
  prompt.finish();
  await assert.rejects(turn.done, { message: permissionNotice });
  assert.equal(f.permissions.filter(({ optionId }) => optionId === "deny").length, calls.length + 1);
  assert.equal(f.permissions.filter(({ outcome }) => outcome === "cancelled").length, 1);
});

test("scoped reads require exactly one one-time approval with an unambiguous ID", { timeout: 5000 }, async (t) => {
  const lookups = [];
  const f = readFixture(t, { beforeResolveRead: (path) => { lookups.push(path); } });
  const turn = await f.start();
  const prompt = await f.waitForPrompt(0);
  const read = readCall(skillDocument);
  const approval = { kind: "allow_once", optionId: "once" };
  const rejection = { kind: "reject_once", optionId: "deny" };
  for (const extra of [
    { kind: "allow_once", optionId: "other-once" },
    { kind: "allow_once" },
    approval,
    { kind: "allow_always", optionId: approval.optionId },
  ]) {
    prompt.ask(read, prompt.params.sessionId, [approval, extra, rejection]);
  }
  await f.waitForPermissions(4);
  prompt.finish();
  const error = await turn.done.catch((failure) => failure.message);
  assert.deepEqual(f.permissions, Array.from({ length: 4 }, () => decision("deny")));
  assert.deepEqual(lookups, []);
  assert.equal(error, permissionNotice);
});

test("local read restrictions and unsupported approval modes disable scoped reads", { timeout: 5000 }, async (t) => {
  const settingsPath = "~/.gemini/antigravity-cli/settings.json";
  const files = new Map();
  const f = readFixture(t, { files });
  const profiles = [
    [{ permissions: { allow: ["mcp(fixture/read)"], ask: ["command(*)"] } }, "once"],
    ...[true, false, "true", 1, null, {}, []].map((v2Migrated) => [
      { permissions: { allow: ["mcp(fixture/read)"], v2Migrated } }, typeof v2Migrated === "boolean" ? "once" : "deny",
    ]),
    [{ permissions: { v2Migrated: true, extra: true } }, "deny"],
    [{ permissions: { v2Migrated: true, deny: ["read_file(*)"] } }, "deny"],
    [{ permissions: { v2Migrated: true, allow: "command(*)" } }, "deny"],
    [{ permissions: { v2Migrated: true, deny: {} } }, "deny"],
    [{ permissions: { ask: ["read_file(*)"] } }, "deny"],
    [{ permissions: { deny: ["read_file(/fixture)"] } }, "deny"],
    [{ permissions: { deny: ["future_rule(*)"] } }, "deny"],
    [{ permissions: { ask: "read_file(*)" } }, "deny"],
    [{ permissions: null }, "deny"],
    [{ permissions: { allow: [null] } }, "deny"],
    [{ toolPermission: "always-proceed" }, "deny"],
    [{ toolPermission: "request-review" }, "once"],
  ];
  for (const [index, [profile, expected]] of profiles.entries()) {
    files.set(settingsPath, JSON.stringify(profile));
    const turn = await f.start();
    const prompt = await f.waitForPrompt(index);
    if (index === profiles.length - 1) {
      for (const mode of ["plan", "unknown"]) {
        prompt.mode(mode);
        prompt.ask(readCall(skillDocument));
      }
      prompt.mode("default");
    }
    prompt.ask(readCall(skillDocument));
    await f.waitForPermissions(index + (index === profiles.length - 1 ? 3 : 1));
    assert.deepEqual(f.permissions.at(-1), decision(expected));
    prompt.chunk("Finished the fixture.");
    prompt.finish();
    await turn.done;
  }
  assert.deepEqual(f.permissions.slice(-3), [decision("deny"), decision("deny"), decision("once")]);
});

test("scoped reads require the Antigravity ACP identity and a stable version of at least 1.5.18", { timeout: 5000 }, async (t) => {
  for (const [version, allowed] of [
    ["1.5.18", true],
    ["1.5.20", true],
    ["1.6.0", true],
    ["2.0.0", true],
    ["1.5.18+build.01", true],
    ["1.5.17", false],
    ["1.4.99", false],
    ["1.5.18-rc.1", false],
    ["1.5.20-rc.1", false],
    ["1.05.20", false],
    ["1.5.20+build..1", false],
    ["1.5", false],
    ["1.5.20\n", false],
  ]) {
    await t.test(JSON.stringify(version), async (t) => {
      await checkScopedReadIdentity(t, { ...verifiedAntigravity, version }, allowed);
    });
  }
  for (const [label, agentInfo] of [
    ["missing identity", undefined],
    ["unexpected name", { name: "Other ACP Server", version: "1.5.20" }],
    ["missing version", { name: verifiedAntigravity.name }],
    ["non-string version", { ...verifiedAntigravity, version: ["1.5.20"] }],
  ]) {
    await t.test(label, async (t) => {
      await checkScopedReadIdentity(t, agentInfo, false);
    });
  }
});

async function checkScopedReadIdentity(t, agentInfo, allowed) {
  const f = readFixture(t, { agentInfo });
  const turn = await f.start();
  const prompt = await f.waitForPrompt(0);
  prompt.ask(readCall(skillDocument));
  await f.waitForPermissions(1);
  prompt.finish();
  if (allowed) await turn.done;
  else await assert.rejects(turn.done, { message: permissionNotice });
  assert.deepEqual(f.permissions, [decision(allowed ? "once" : "deny")]);
}

test("accepts ordinary drive paths and rejects ambiguous Windows path forms", { timeout: 5000 }, async (t) => {
  const root = "C:/Users/test/.agents/skills";
  const folder = `${root}/shared`;
  const path = `${folder}/SKILL.md`;
  const f = fixture(t, {
    agentInfo: verifiedAntigravity,
    async resolveDirectory(input, { create = true } = {}) {
      if (create) return "C:/work";
      if (input === "~/.agents/skills") return root.replaceAll("/", "\\");
      if (input === folder) return folder.replaceAll("/", "\\");
      if (input === path) throw new Error(`${path} is not a directory`);
      throw new Error(`Could not find ${input}`);
    },
  });
  const turn = await f.start();
  const prompt = await f.waitForPrompt(0);
  prompt.ask(readCall(path.replaceAll("/", "\\"), path));
  await f.waitForPermissions(1);
  for (const input of [`${path}:stream`, `${folder}/SKILL.md.`, `${folder}/CON.txt`, "//server/fixture/SKILL.md"]) {
    prompt.ask(readCall(input));
  }
  await f.waitForPermissions(5);
  prompt.finish();
  await assert.rejects(turn.done, { message: permissionNotice });
  assert.deepEqual(f.permissions, [decision("once"), ...Array.from({ length: 4 }, () => decision("deny"))]);
});

test("authorizes only exact media returned by a current built-in dispatch, across macOS temp aliases", { timeout: 5000 }, async (t) => {
  const tools = [mediaTool, { name: "search", inputSchema: { type: "object" } }];
  let responseKind = "failed";
  const f = readFixture(t, { tools, toolResponse(message) {
    const response = mediaResponse(message.id, { image: responseKind === "image" });
    if (responseKind === "failed") response.result.isError = true;
    if (responseKind === "wrong-id") response.id++;
    return response;
  } });
  const root = "media";
  const turn = await f.start({ root });
  const prompt = await f.waitForPrompt(0);
  const mediaRead = readCall(mediaDownload.replace("/private", ""), mediaDownload);
  prompt.ask(mediaRead);
  await f.waitForPermissions(1);
  await prompt.call("search", {});
  prompt.ask(mediaRead);
  await f.waitForPermissions(2);
  for (const [index, invalid] of ["failed", "wrong-id", "shadowed"].entries()) {
    responseKind = invalid;
    if (invalid === "shadowed") tools.push(mediaTool);
    await prompt.call("media_get", {});
    prompt.ask(mediaRead);
    await f.waitForPermissions(index + 3);
    if (invalid === "shadowed") tools.pop();
  }
  responseKind = "image";
  await prompt.call("media_get", {});
  prompt.ask(mediaRead);
  await f.waitForPermissions(6);
  prompt.ask(readCall(`${mediaFolder}/other.md`));
  await f.waitForPermissions(7);
  prompt.ask({ ...mediaRead, name: "edit_file", kind: "edit" });
  prompt.chunk("Finished with the current attachment.");
  prompt.finish();
  await turn.done;
  assert.equal(f.processes.length, 1);
  const next = await f.start({ root });
  const resumed = await f.waitForPrompt(1);
  resumed.ask(mediaRead);
  await f.waitForPermissions(9);
  resumed.finish();
  await assert.rejects(next.done, { message: permissionNotice });
  assert.equal(f.processes.length, 1);
  assert.deepEqual(f.permissions, [
    ...Array.from({ length: 5 }, () => decision("deny")), decision("once"),
    decision("deny"), decision("deny"), decision("deny"),
  ]);
});

for (const boundary of ["prompt ended", "mode changed", "delivery expired", "Stop", "bridge loss", "New session"]) {
  test(`scoped permission arriving after ${boundary} cannot approve a stale turn`, { timeout: 5000 }, async (t) => {
    const started = deferred();
    const resume = deferred();
    let live = true;
    const f = readFixture(t, { async beforeResolveRead(path) {
      if (path === skillFolder) {
        started.resolve();
        await resume.promise;
      }
    } });
    const turn = await f.start({ root: "pending-read", current: () => live });
    const prompt = await f.waitForPrompt(0);
    let followUp;
    prompt.ask(readCall(skillDocument));
    await started.promise;
    if (boundary === "prompt ended" || boundary === "New session") {
      prompt.finish();
      await turn.done;
      if (boundary === "New session") {
        await f.registration.sessionControls.run(turn.agent, { channelId: "test-channel", root: turn.root }, "new");
      } else {
        followUp = await f.start({ root: turn.root });
        await f.waitForPrompt(1);
      }
    } else if (boundary === "mode changed") prompt.mode("plan");
    else if (boundary === "delivery expired") live = false;
    else if (boundary === "Stop") await turn.stop();
    else f.bridges[0].disconnect();
    resume.resolve();
    if (["prompt ended", "mode changed", "delivery expired"].includes(boundary)) {
      await f.waitForPermissions(1);
      assert.deepEqual(f.permissions, [cancelledPermission]);
      if (boundary !== "prompt ended") prompt.finish();
    }
    await turn.done.catch(() => {});
    if (followUp) {
      f.prompts[1].finish();
      await followUp.done;
    }
    assert.ok(f.permissions.every(({ outcome }) => outcome === "cancelled"));
  });
}

for (const boundary of ["Stop", "bridge loss", "New session"]) {
  test(`recorded media access expires after ${boundary}`, { timeout: 5000 }, async (t) => {
    const f = readFixture(t, { toolResponse: (message) => mediaResponse(message.id) });
    const root = "download-boundary";
    const turn = await f.start({ root });
    const prompt = await f.waitForPrompt(0);
    const read = readCall(mediaDownload);
    await prompt.call("media_get", {});
    prompt.ask(read);
    await f.waitForPermissions(1);
    if (boundary === "Stop") await turn.stop();
    if (boundary === "bridge loss") f.bridges[0].disconnect();
    if (boundary === "New session") prompt.finish();
    await turn.done.catch(() => {});
    if (boundary === "New session") {
      await f.registration.sessionControls.run(turn.agent, { channelId: "test-channel", root }, "new");
    }
    const next = await f.start({ root });
    const resumed = await f.waitForPrompt(1);
    resumed.ask(read);
    await f.waitForPermissions(2);
    resumed.finish();
    await assert.rejects(next.done, { message: permissionNotice });
    assert.deepEqual(f.permissions, [decision("once"), decision("deny")]);
  });
}

test("a stalled directory lookup declines the scoped read while ACP can keep receiving frames", { timeout: 5000 }, async (t) => {
  const stalled = deferred();
  const f = readFixture(t, {
    beforeResolveRead(path) { if (path === skillFolder) return stalled.promise; },
  });
  try {
    const turn = await f.start({ config: { allowShellCommands: true } });
    const prompt = await f.waitForPrompt(0);
    prompt.ask(readCall(skillDocument));
    prompt.ask(shellCall);
    await f.waitForPermissions(2);
    prompt.finish();
    await assert.rejects(turn.done, { message: permissionNotice });
    assert.deepEqual(f.permissions, [decision("once"), decision("deny")]);
  } finally { stalled.resolve(); }
});

const inheritedGlobal = "~/.gemini/config/mcp_config.json";
const inheritedWorkspace = ".agents/mcp_config.json";
const inheritedSettings = "~/.gemini/antigravity-cli/settings.json";
const inheritedConfig = (names) => JSON.stringify({ mcpServers: Object.fromEntries(names.map((name) =>
  [name, { command: "PRIVATE", args: ["PRIVATE"], env: { PRIVATE: "PRIVATE" }, disabled: name === "off" }])) });
const inheritedCall = (server, lazy = false) => {
  const args = lazy ? { ServerName: server, ToolName: "read_all", Arguments: {} } : { toolSummary: "Read" };
  return { name: lazy ? "call_mcp_tool" : `mcp_${server}_read_all`, args, rawInput: args };
};

test("Create and both Settings layouts skip MCP discovery and controls", async (t) => {
  const reads = [];
  const config = { workspace: "/fixture", approvedMcpServers: ["records"] };
  const agent = { key: "test", config };
  const views = ["create", "runtime", undefined].map((section) => {
    const view = activityView();
    const { registration } = fixture(t, { react: view.react, readFile: async (path) => {
      reads.push(path);
      return new TextEncoder().encode("{}");
    } });
    t.after(view.close);
    if (section === "create") view.open({ component: registration.Create }, { config });
    else view.open(registration.tabs.find(({ role }) => role === "settings"), { agent, settingsSection: section });
    return view;
  });
  function check() {
    for (const view of views) {
      assert.doesNotMatch(view.text(), /MCP tool approvals|Checking MCP servers|records|Discard changes/);
      assert.equal(view.nodes("button").filter(({ props }) => props.role === "switch").length, 2);
    }
  }
  check();
  await new Promise((resolve) => setTimeout(resolve, 300));
  check();
  assert.deepEqual(reads.filter((path) => [inheritedSettings, inheritedGlobal, inheritedWorkspace].includes(path)), []);
});

test("hidden MCP selections stay clean and survive unrelated saves and sync", async (t) => {
  const view = settingsView(t);
  const agent = { key: "a", config: { approvedMcpServers: [" z ", "", null, "gone", "z", 1] } };
  let saved;
  const render = () => view.render({ agent, settingsSection: "runtime", save: async (value) => { saved = value; } });
  const submit = () => render().form.props.onSubmit({ preventDefault() {} });
  await submit();
  assert.equal(saved, undefined);
  render().control("allowShellCommands").props.onClick();
  await submit();
  assert.equal(saved.allowShellCommands, true);
  assert.deepEqual(saved.approvedMcpServers, ["gone", "z"]);
  const { withSynced } = fixture(t).registration.syncedSettings;
  const synced = withSynced(saved, { scope: "channel", approvedMcpServers: ["remote"] });
  assert.equal(synced.scope, "channel");
  assert.deepEqual(synced.approvedMcpServers, ["gone", "z"]);
});

test("saved MCP selections cannot approve eager or lazy prompts on fresh, warm or standalone turns", async (t) => {
  const files = new Map([[inheritedGlobal, inheritedConfig(["records"])],
    [inheritedSettings, JSON.stringify({ toolPermission: "request-review" })]]);
  const f = fixture(t, { files });
  const config = { approvedMcpServers: ["records"] };
  for (let index = 0; index < 3; index++) {
    const standalone = index === 2;
    const done = standalone ? f.startOnce({ input: { agent: { key: "timer" }, config } })
      : (await f.start({ config })).done;
    const prompt = await f.waitForPrompt(index);
    prompt.ask(inheritedCall("records"));
    prompt.ask(inheritedCall("records", true));
    prompt.finish();
    if (standalone) assert.equal((await done).ok, false);
    else await assert.rejects(done, { message: permissionNotice });
    assert.equal(f.processes.length, standalone ? 2 : 1);
  }
  assert.deepEqual(f.permissions.map((p) => p.optionId), Array(6).fill("deny"));
});

// Exercise the retained implementation without exposing a runtime override.
const enabledSource = source.replace("const MCP_TOOL_APPROVALS = false;", "const MCP_TOOL_APPROVALS = true;");
assert.notEqual(enabledSource, source);
const { apply: applyWithApprovals } = await import("data:text/javascript," + encodeURIComponent(enabledSource));

test("inherited MCP selections normalize locally and preserve missing names through saves", async (t) => {
  const view = settingsView(t, applyWithApprovals);
  assert.deepEqual(view.defaults().config.approvedMcpServers, []);
  const agent = { key: "a", config: { approvedMcpServers: [" z ", "", null, "gone", "z", 1] } };
  let saved;
  const render = () => view.render({ agent, settingsSection: "runtime", save: async (value) => { saved = value; } });
  render().control("allowShellCommands").props.onClick();
  await render().form.props.onSubmit({ preventDefault() {} });
  assert.deepEqual(saved.approvedMcpServers, ["gone", "z"]);
  view.unmount();
  agent.config = saved;
  assert.equal(render().control("mcp-0").props["aria-checked"], true);
  view.unmount();
  let created;
  const props = { config: saved, onChange: (config) => { created = config; } };
  view.createControl(props, "mcp-0").props.onClick();
  assert.deepEqual(created.approvedMcpServers, ["z"]);
});

test("inherited MCP discovery hides configuration details, handles stale workspaces and retries", async (t) => {
  const view = activityView();
  const held = deferred();
  let broken = true;
  const bytes = (s) => new TextEncoder().encode(s);
  const { registration } = fixture(t, { apply: applyWithApprovals, react: view.react, readFile: async (path, { cwd }) => {
    if (path === inheritedSettings) return bytes(JSON.stringify({ toolPermission: "always-proceed",
      permissions: { allow: ["mcp(records/read_all)"] } }));
    if (path === inheritedGlobal) return bytes(inheritedConfig(["records", "duplicate", "off", "buzz_private"]));
    if (cwd === "/first") return held.promise;
    return bytes(broken ? "{PRIVATE" : JSON.stringify({ mcpServers: { duplicate: {},
      new_server: { serverUrl: "https://PRIVATE", headers: { PRIVATE: "PRIVATE" } } } }));
  } });
  t.after(view.close);
  const props = (workspace) => ({ agent: { key: "test", config: { workspace, approvedMcpServers: ["missing"] } },
    settingsSection: "runtime" });
  const tab = registration.tabs.find(({ role }) => role === "settings");
  const discover = async () => { await new Promise((resolve) => setTimeout(resolve, 300)); return view.text(); };
  view.open(tab, props("/first"));
  await discover();
  view.update(props("/second"));
  assert.doesNotMatch(await discover(), /PRIVATE/);
  broken = false;
  view.nodes("button").find((button) => JSON.stringify(button.children).includes("Retry")).props.onClick();
  view.text();
  await discover();
  held.resolve(bytes(inheritedConfig(["obsolete"])));
  await new Promise((resolve) => setImmediate(resolve));
  const text = view.text();
  for (const label of ["Global Antigravity config", "Workspace .agents config", "records", "new_server",
    "Not currently", "missing", "conflict", "always-proceed", "CLI policy"]) assert.ok(text.includes(label), label);
  assert.match(text, /Approvals follow server names even if you replace a server or switch workspaces\./);
  assert.doesNotMatch(text, /PRIVATE|obsolete|buzz_private|https:/);
  assert.equal(view.nodes("button").filter(({ props }) => props.role === "switch").length, 5);
  view.nodes("button").find(({ props }) => props["aria-checked"] === true).props.onClick();
  assert.doesNotMatch(view.text(), /missing/);
});

test("inherited MCP approvals follow each turn on one worker and standalone agents", async (t) => {
  const files = new Map([[inheritedGlobal, inheritedConfig(["records"])]]);
  const f = fixture(t, { apply: applyWithApprovals, files });
  const config = { approvedMcpServers: ["records"] };
  for (const [index, enabled] of [false, true, false].entries()) {
    const turn = await f.start({ config: enabled ? config : {} });
    const prompt = await f.waitForPrompt(index);
    prompt.ask(inheritedCall("records"));
    prompt.ask(inheritedCall("records", true));
    prompt.finish();
    if (enabled) await turn.done;
    else await assert.rejects(turn.done, { message: permissionNotice });
  }
  assert.equal(f.processes.length, 1);
  for (const [index, enabled] of [true, false].entries()) {
    const result = f.startOnce({ input: { agent: { key: "timer-" + index }, config: enabled ? config : {} } });
    const prompt = await f.waitForPrompt(index + 3);
    prompt.ask(inheritedCall("records", true));
    prompt.finish();
    assert.equal((await result).ok, enabled);
  }
  assert.deepEqual(f.permissions.map((p) => p.optionId), ["deny", "deny", "once", "once", "deny", "deny", "once", "deny"]);
});

test("inherited MCP declines malformed lazy calls, plan mode and requests after completion", async (t) => {
  const files = new Map([[inheritedGlobal, inheritedConfig(["records"])]]);
  const f = fixture(t, { apply: applyWithApprovals, files });
  const turn = await f.start({ config: { approvedMcpServers: ["records"] } });
  const prompt = await f.waitForPrompt(0);
  const lazy = inheritedCall("records", true);
  for (const args of [{ ...lazy.args, extra: true }, { ...lazy.args, ServerName: "Records" },
    { ...lazy.args, Arguments: [] }, { ...lazy.args, ToolName: "" }]) prompt.ask({ ...lazy, args, rawInput: args });
  prompt.ask({ ...lazy, rawInput: {} });
  prompt.ask({ ...lazy, args: undefined });
  prompt.mode("plan");
  prompt.ask(lazy);
  prompt.mode("default");
  prompt.ask(lazy);
  prompt.finishWithLatePermissions(lazy);
  await assert.rejects(turn.done, { message: permissionNotice });
  assert.deepEqual(f.permissions.map((p) => p.optionId ?? p.outcome), [...Array(7).fill("deny"), "once", "cancelled"]);
});

test("inherited MCP checks both scopes, route ambiguity, policy and permission integrity", async (t) => {
  const approvedMcpServers = ["records", "foo", "foo_bar", "off", "dup", "buzz_private", "gone", "local"];
  const files = new Map([[inheritedGlobal, inheritedConfig(approvedMcpServers.slice(0, 6))],
    [inheritedWorkspace, inheritedConfig(["dup", "local"])]]);
  const f = fixture(t, { apply: applyWithApprovals, files });
  const valid = inheritedCall("records");
  for (const [i, policy] of [{}, { toolPermission: "always-proceed" }, { permissions: { deny: ["mcp(records/*)"] } },
    { permissions: { ask: ["mcp(records/read_all)"] } }, { permissions: { ask: ["mcp(broken"] } }].entries()) {
    files.set(inheritedSettings, JSON.stringify(policy));
    const run = await f.start({ config: { approvedMcpServers } });
    const prompt = await f.waitForPrompt(i);
    const offset = f.permissions.length;
    if (!i) {
      for (const name of ["foo", "foo_bar", "dup", "off", "buzz_private", "gone"]) prompt.ask(inheritedCall(name));
      for (const name of ["dup", "off", "buzz_private", "gone"]) prompt.ask(inheritedCall(name, true));
      prompt.ask({ ...valid, args: {} });
      prompt.ask({ ...valid, toolCallId: "" });
      prompt.ask(valid, "wrong");
      prompt.ask(valid, undefined, [{ kind: "allow_once", optionId: "a" }, { kind: "allow_once", optionId: "b" },
        { kind: "reject_once", optionId: "deny" }]);
      prompt.ask(inheritedCall("foo_bar", true));
      prompt.ask(inheritedCall("local"));
    }
    prompt.ask(valid);
    prompt.finish();
    await assert.rejects(run.done, { message: permissionNotice });
    assert.deepEqual(f.permissions.slice(offset).map((p) => p.optionId), i ? ["deny"] :
      [...Array(12).fill("deny"), undefined, "deny", "once", "once", "once"]);
    if (!i) assert.deepEqual(f.permissions[offset + 12], { outcome: "cancelled" });
  }
});

test("shell approval follows the saved runner preference in the same ACP session", async (t) => {
  const f = fixture(t);
  for (const [index, [enabled, edits]] of [[undefined, false], [true, true], [false, false]].entries()) {
    const run = await f.start({ config: { allowShellCommands: enabled, acceptWorkspaceEdits: edits } });
    const prompt = await f.waitForPrompt(index);
    assert.equal(prompt.activeMode, edits ? "accept-edits" : "default");
    prompt.ask(shellCall);
    prompt.finish();
    if (enabled) await run.done;
    else await assert.rejects(run.done, { message: permissionNotice });
  }
  assert.equal(f.processes.length, 1);
  assert.equal(new Set(f.prompts.map(({ params }) => params.sessionId)).size, 1);
  assert.deepEqual(f.permissions.map(({ optionId }) => optionId), ["deny", "once", "deny"]);
});

test("shell approval requires exact ordinary inputs and an offered one-time approval", async (t) => {
  const f = fixture(t, { setupPermission: shellCall });
  const turn = await f.start({ config: { allowShellCommands: true } });
  const prompt = await f.waitForPrompt(0);
  const accepted = [
    shellCall,
    { ...shellCall, rawInput: undefined },
    { ...shellCall, args: undefined },
    { ...shellCall, args: { ...shellCall.args, BypassSandbox: false } },
    { ...shellCall, rawInput: { ...shellCall.rawInput, BypassSandbox: false } },
  ];
  for (const call of accepted) prompt.ask(call);
  const declined = [
    { ...shellCall, name: "mcp_fake_run_command" },
    { ...shellCall, kind: "other" },
    { ...shellCall, toolCallId: "" },
    { name: "run_command", kind: "execute" },
    { ...shellCall, args: {} },
    { ...shellCall, args: null },
    { ...shellCall, rawInput: [] },
    ...["", "  ", 1, "/bin/ls"].map((CommandLine) => ({ ...shellCall, args: { CommandLine } })),
    ...[true, null, 0, "false"].map((BypassSandbox) => ({
      ...shellCall, args: { ...shellCall.args, BypassSandbox },
    })),
    { ...shellCall, rawInput: { ...shellCall.rawInput, BypassSandbox: true } },
    ...["read_file", "edit_file", "write_file"].map((name) => ({
      name, kind: name === "read_file" ? "read" : "edit", rawInput: { Path: "/outside/fixture" },
    })),
  ];
  for (const call of declined) prompt.ask(call);
  prompt.ask(shellCall, prompt.params.sessionId, [
    { kind: "allow_always", optionId: "always" },
    { kind: "allow_once", optionId: "" },
    { kind: "reject_once", optionId: "deny" },
  ]);
  prompt.ask(shellCall, prompt.params.sessionId, [{ kind: "allow_always", optionId: "always" }]);
  prompt.ask(shellCall, "other-session");
  prompt.ask(shellCall, prompt.params.sessionId, null);
  prompt.finishWithLatePermissions(shellCall);
  await assert.rejects(turn.done, { message: permissionNotice });
  assert.deepEqual(f.permissions.map(({ outcome, optionId }) => optionId ?? outcome), [
    "cancelled", ...accepted.map(() => "once"), ...declined.map(() => "deny"),
    "deny", "cancelled", "cancelled", "cancelled", "cancelled",
  ]);
});

test("shell approval follows ACP mode updates and the local review preset", async (t) => {
  const path = "~/.gemini/antigravity-cli/settings.json";
  const files = new Map([[path, '{"toolPermission":"request-review"}']]);
  const f = fixture(t, { files });
  const config = { allowShellCommands: true };
  const turn = await f.start({ config });
  const prompt = await f.waitForPrompt(0);
  prompt.ask(shellCall);
  prompt.mode("plan");
  prompt.ask(shellCall);
  prompt.mode("accept-edits");
  prompt.ask(shellCall);
  prompt.update({ sessionUpdate: "config_option_update", configOptions: [{
    id: "mode", type: "select", category: "mode", currentValue: "auto", options: [{ value: "auto" }],
  }] });
  prompt.ask(shellCall);
  prompt.finish();
  await assert.rejects(turn.done, { message: permissionNotice });
  files.set(path, '{"toolPermission":"proceed-in-sandbox"}');
  const resumed = await f.start({ config });
  const next = await f.waitForPrompt(1);
  next.ask(shellCall);
  next.finish();
  await assert.rejects(resumed.done, { message: permissionNotice });
  assert.deepEqual(f.permissions.map(({ optionId }) => optionId), ["once", "deny", "once", "deny", "deny"]);
});

for (const [name, configId, mode, trailingUpdate] of [
  ["model response reports Plan", "model", "plan"],
  ["model response omits mode", "model", null],
  ["thinking response reports Plan", "thinking-id", "plan"],
  ["thinking response omits mode", "thinking-id", null],
  ["later current mode notification reports Plan", "model", "default",
    { sessionUpdate: "current_mode_update", currentModeId: "plan" }],
  ["later config options notification reports Plan", "thinking-id", "default",
    { sessionUpdate: "config_option_update", configOptions: [
      { id: "mode", type: "select", category: "mode", currentValue: "plan", options: [{ value: "plan" }] },
    ] }],
]) {
  test(`shell and exact MCP approvals fail closed when the ${name}`, async (t) => {
    const files = new Map([
      ["~/.gemini/antigravity-cli/settings.json", '{"toolPermission":"request-review","permissions":{"allow":["mcp(records/read)"]}}'],
      [".agents/mcp_config.json", '{"mcpServers":{"records":{"serverUrl":"https://records.example/mcp"}}}'],
    ]);
    const f = fixture(t, { files, selectionModes: { [configId]: mode }, selectionUpdates: { [configId]: trailingUpdate } });
    const turn = await f.start({ config: {
      allowShellCommands: true,
      ...(configId === "thinking-id" ? { effort: "high" } : { model: "claude-test" }),
    } });
    const prompt = await f.waitForPrompt(0);
    const [, external] = f.messages.find(({ method }) => method === "session/new").params.mcpServers;
    prompt.ask(shellCall);
    prompt.ask(`mcp_${external.name}_read`);
    prompt.finish();
    assert.doesNotMatch(prompt.params.prompt[0].text, /Use these tool names for approved external MCP calls/);
    await assert.rejects(turn.done, { message: permissionNotice });
    assert.deepEqual(f.permissions.map(({ optionId }) => optionId), ["deny", "deny"]);
  });
}

test("duplicate ACP option IDs cannot select an approval or rejection", async (t) => {
  const f = fixture(t);
  const turn = await f.start({ config: { allowShellCommands: true } });
  const prompt = await f.waitForPrompt(0);
  const { sessionId } = prompt.params;
  const allow = { kind: "allow_once", optionId: "once" };
  const deny = { kind: "reject_once", optionId: "deny" };
  for (const kind of ["allow_once", "allow_always", "reject_once", "unknown", undefined]) {
    prompt.ask(shellCall, sessionId, [allow, { kind, optionId: "once" }, deny]);
  }
  prompt.ask(shellCall, sessionId, [allow, { kind: "allow_always", optionId: "once" }, { ...allow, optionId: "safe" }]);
  prompt.ask("write_file", sessionId, [deny, { kind: "allow_always", optionId: "deny" }]);
  prompt.finish();
  await assert.rejects(turn.done, { message: permissionNotice });
  const resumed = await f.start({ config: { allowShellCommands: true } });
  const next = await f.waitForPrompt(1);
  next.ask(shellCall, next.params.sessionId, [allow, { kind: "allow_always", optionId: "once" }]);
  next.finish();
  await assert.rejects(resumed.done, { message: permissionNotice });
  assert.deepEqual(f.permissions.map(({ outcome, optionId }) => optionId ?? outcome), [
    "deny", "deny", "deny", "deny", "deny", "safe", "cancelled", "cancelled",
  ]);
});

test("active eager and lazy Buzz endpoints return recoverable payload errors before acknowledging or forwarding", async (t) => {
  const steps = [];
  const f = fixture(t, { tools: [{ name: "send", inputSchema: { type: "object", required: ["text"] } }] });
  const turn = await f.start({ step: (tool) => steps.push(tool) });
  const prompt = await f.waitForPrompt(0);
  const { name } = f.bridges[0];
  const args = { text: "Invalid draft" };
  let count = 0;
  for (const [endpoint, input] of [
    ["lookup", { name: "send" }],
    ["lookup", { tool: "send", arguments: args }],
    ["lookup", { tool: "unknown" }],
    ["dispatch", {}],
    ["dispatch", { name: "send", arguments: args }],
    ["dispatch", { tool: "send" }],
    ["dispatch", { tool: "send", arguments: args, final: true }],
    ["dispatch", { tool: "send", arguments: [] }],
    ["dispatch", { tool: "send", arguments: {} }],
    ["dispatch", { tool: ["send"], arguments: args }],
    ["dispatch", { tool: "linear/send", arguments: args }],
    ["dispatch", { tool: "unknown", arguments: args }],
  ]) {
    for (const call of [{ name: `mcp_${name}_${endpoint}`, rawInput: input }, lazyCall(name, endpoint, input)]) {
      prompt.update({ sessionUpdate: "tool_call", toolCallId: String(count), status: "in_progress", ...call });
      prompt.ask(call);
      await f.waitForPermissions(++count);
      assert.deepEqual(f.permissions.at(-1), decision("once"));
      const { result } = await prompt.request(endpoint, input);
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /^Buzz tool validation failed:/);
    }
  }
  assert.equal(turn.acknowledgedCount, undefined);
  assert.deepEqual(steps, Array(count).fill("tool"));
  assert.deepEqual(f.toolCalls, []);
  await prompt.call("send", { text: "Recovered", final: true });
  assert.equal(turn.acknowledgedCount, 1);
  for (const call of [{ name: `mcp_${name}_dispatch`, rawInput: {} }, lazyCall(name, "lookup", {})]) prompt.ask(call);
  await f.waitForPermissions(count + 2);
  assert.deepEqual(f.permissions.slice(-2), [{ outcome: "cancelled" }, { outcome: "cancelled" }]);
  prompt.finish();
  await turn.done;
  assert.deepEqual(f.replies, [{ via: "mcp", text: "Recovered" }]);
});

test("only approves one-time requests for this turn's Buzz MCP bridge", { timeout: 5000 }, async (t) => {
  const f = fixture(t);
  const turn = await f.start();
  const remote = await f.waitForPrompt(0);
  const { name } = f.bridges[0];
  const rawInput = { tool: "send", arguments: { text: "Hi" } };
  const call = { name: `mcp_${name}_dispatch`, rawInput };
  const invalid = [
    "call_mcp_tool",
    `mcp_${name}_send`,
    { ...call, name: `mcp_${name}_old_dispatch` },
    { ...call, name: `mcp_${name}_dispatch_extra` },
    { ...call, name: "mcp_linear_dispatch" },
    { name: "mcp_linear_send" },
    { name: "call_mcp_tool", rawInput: { ServerName: "linear", ToolName: "send" } },
    { ...call, rawInput: { ...rawInput, toolSummary: 1 } },
    { ...call, rawInput: [] },
    { ...call, args: { ...rawInput, tool: "search" } },
    { ...call, name: { toString: "send" } },
  ];
  for (const bad of invalid) remote.ask(bad);
  remote.ask(call, "another-session");
  remote.ask({ ...call, args: rawInput });
  remote.ask({ name: `mcp_${name}_lookup`, args: { tool: "send" } });
  remote.finish();
  await assert.rejects(turn.done, { message: permissionNotice });
  assert.deepEqual(f.permissions, [
    ...invalid.map(() => decision("deny")),
    { outcome: "cancelled" }, { outcome: "selected", optionId: "once" }, { outcome: "selected", optionId: "once" },
  ]);
  const resumed = await f.start();
  const next = await f.waitForPrompt(1);
  assert.equal(f.bridges.length, 1);
  next.ask({ ...call, name: "mcp_buzz_0000000000000000_dispatch" });
  next.ask(call);
  next.finish();
  await assert.rejects(resumed.done, { message: permissionNotice });
  assert.deepEqual(f.permissions.slice(-2), [
    { outcome: "selected", optionId: "deny" }, { outcome: "selected", optionId: "once" },
  ]);
});

test("lazy Buzz calls require an unambiguous active bridge, endpoint and one-time grant", async (t) => {
  const f = fixture(t, { append: true });
  const turn = await f.start();
  const prompt = await f.waitForPrompt(0);
  const { name } = f.bridges[0];
  const { sessionId } = prompt.params;
  const input = { tool: "send", arguments: { text: "Hi", final: true } };
  const call = lazyCall(name, "dispatch", input);
  const lookup = lazyCall(name, "lookup", { tool: "send" });
  const eager = { name: `mcp_${name}_dispatch`, rawInput: input };
  const standing = f.messages.find(({ method }) => method === "session/new").params._meta.antigravity.systemPrompt.append;
  assert.ok(standing.includes(JSON.stringify(lazyCall(name, "lookup", { tool: "name" }).rawInput)));
  assert.ok(standing.includes(`"ServerName":"${name}","ToolName":"dispatch","Arguments":`));
  const invalid = [
    { ...call, name: "call_mcp_tool_extra" },
    lazyCall(name + "_old", "dispatch", input),
    lazyCall("buzz_0000000000000000", "dispatch", input),
    lazyCall(name, "send", input.arguments),
    lazyCall(name, "dispatch_extra", input),
    lazyCall(name, "dispatch", JSON.stringify(input)),
    lazyCall(name, "dispatch", null),
    { ...call, rawInput: { ...call.rawInput, Extra: true } },
    { ...call, rawInput: null, args: call.rawInput },
    { ...call, args: [] },
    { ...call, args: lookup.rawInput },
    { ...call, args: { ...call.rawInput, ServerName: "another" } },
    { ...call, args: { ...call.rawInput, Arguments: { ...input, tool: "search" } } },
    { ...call, args: { ...call.rawInput, Arguments: { ...input, arguments: { text: "Hi", final: false } } } },
    { ...eager, args: { ...input, arguments: { text: "Changed" } } },
  ];
  for (const bad of invalid) prompt.ask(bad);
  const deny = { kind: "reject_once", optionId: "deny" };
  const always = { kind: "allow_always", optionId: "always" };
  prompt.ask(call, sessionId, [always, deny]);
  prompt.ask(call, sessionId, [always, { ...always, kind: "allow_once" }, deny]);
  prompt.ask(call, "other-session");
  prompt.ask(lookup);
  prompt.ask({ name: call.name, args: call.rawInput });
  prompt.ask({ ...call, args: { ...call.rawInput, Arguments: { arguments: { final: true, text: "Hi" }, tool: "send" } } });
  prompt.ask({ ...eager, rawInput: { ...input, toolSummary: "Post" } });
  prompt.finishWithLatePermissions(call, lookup);
  await assert.rejects(turn.done, { message: permissionNotice });
  assert.deepEqual(f.permissions.map(({ optionId, outcome }) => optionId ?? outcome), [
    ...Array(invalid.length + 2).fill("deny"), "cancelled", "once", "once", "once", "once", "cancelled", "cancelled",
  ]);
  const resumed = await f.start({ config: { instructions: "Refresh" } });
  const next = await f.waitForPrompt(1);
  next.ask(lookup);
  next.ask(call);
  next.ask(lazyCall(f.bridges[1].name, "dispatch", input));
  next.finish();
  await assert.rejects(resumed.done, { message: permissionNotice });
  assert.deepEqual(f.permissions.slice(-3).map(({ optionId }) => optionId), ["deny", "deny", "once"]);
});

test("built-in permission declines post a sanitized owner notice even after progress and preserve the session", { timeout: 5000 }, async (t) => {
  const notified = [];
  const f = fixture(t, { onReply: ({ conversation, notifyOwner }) => {
    if (notifyOwner) notified.push(conversation.key);
  } });
  let sessionId;
  for (const [index, name] of ["edit_file", "write_file", "run_command"].entries()) {
    const turn = await f.start({ root: "permissions" });
    const prompt = await f.waitForPrompt(index);
    sessionId ??= prompt.params.sessionId;
    assert.equal(prompt.params.sessionId, sessionId);
    if (name === "run_command") await prompt.call("send", { final: false, text: "Working on it." });
    prompt.ask({ name, title: "Private title", rawInput: { Path: "/private/input", CommandLine: "private command" },
      content: [{ type: "diff", oldText: "private diff" }] });
    prompt.ask(name);
    prompt.update({ sessionUpdate: "tool_call_update", toolCallId: "fixture", status: "failed", rawOutput: "private provider data" });
    prompt.chunk("   ");
    prompt.finish();
    await assert.rejects(turn.done, { message: permissionNotice });
    assert.deepEqual(f.permissions.slice(-2), Array.from({ length: 2 }, () => ({ outcome: "selected", optionId: "deny" })));
  }
  const followUp = await f.start({ root: "permissions" });
  const prompt = await f.waitForPrompt(3);
  assert.equal(prompt.params.sessionId, sessionId);
  assert.match(prompt.params.prompt[0].text, /saved cursor-3/);
  prompt.chunk("Follow-up succeeded.");
  prompt.finish();
  await followUp.done;
  const notice = { text: permissionNotice, via: "error" };
  assert.deepEqual(f.replies, [notice, notice, { text: "Working on it.", via: "mcp" }, notice,
    { text: "Follow-up succeeded.", via: "fallback" }]);
  assert.deepEqual(notified, Array(3).fill("test-channel/permissions"));
});

test("a policy decline still surfaces if ACP offers no one-time rejection", { timeout: 5000 }, async (t) => {
  const f = fixture(t);
  const turn = await f.start();
  const prompt = await f.waitForPrompt(0);
  prompt.ask("edit_file", prompt.params.sessionId, [{ kind: "allow_once", optionId: "allow" }]);
  prompt.finish();
  await assert.rejects(turn.done, { message: permissionNotice });
  assert.deepEqual(f.permissions, [{ outcome: "cancelled" }]);
  assert.deepEqual(f.replies, [{ text: permissionNotice, via: "error" }]);
});

test("setup, replay, invalid calls and wrong sessions leave silent completions quiet", { timeout: 5000 }, async (t) => {
  const f = fixture(t, { setupPermission: "edit_file" });
  for (const index of [0, 1]) {
    if (index) await f.reload();
    const turn = await f.start();
    const prompt = await f.waitForPrompt(index);
    prompt.ask("edit_file", "unrelated-session");
    prompt.ask({ name: "edit_file", toolCallId: undefined });
    prompt.ask("edit_file", prompt.params.sessionId, [{ kind: "unknown", optionId: "fixture" }]);
    prompt.finish();
    await turn.done;
  }
  assert.equal(f.messages.filter(({ method }) => method === "session/load").length, 1);
  assert.deepEqual(f.replies, []);
});

test("cancels permission frames after end_turn in the same stdout chunk", { timeout: 5000 }, async (t) => {
  const f = fixture(t);
  const turn = await f.start();
  const prompt = await f.waitForPrompt(0);
  prompt.finishWithLatePermissions("edit_file", {
    name: `mcp_${f.bridges[0].name}_lookup`,
    rawInput: { tool: "search" },
  });
  const error = await turn.done.then(() => undefined, ({ message }) => message);
  assert.deepEqual({ error, permissions: f.permissions, replies: f.replies }, {
    error: undefined,
    permissions: [{ outcome: "cancelled" }, { outcome: "cancelled" }],
    replies: [],
  });
});

test("Stop cancels a turn quietly after a permission decline", { timeout: 5000 }, async (t) => {
  const f = fixture(t);
  const turn = await f.start();
  const prompt = await f.waitForPrompt(0);
  prompt.ask("edit_file");
  await turn.stop();
  assert.deepEqual(await turn.done, { ok: true, stopped: true });
  assert.deepEqual(f.replies, []);
});

for (const sendFails of [false, true]) {
  test(`a pending final send settles before deciding the outcome of a decline (sendFails=${sendFails})`, { timeout: 5000 }, async (t) => {
    const sending = deferred();
    const release = deferred();
    const f = fixture(t, { beforeSend: () => { sending.resolve(); return release.promise; } });
    const turn = await f.start();
    const prompt = await f.waitForPrompt(0);
    const pending = prompt.call("send", { final: true, text: "Final reply." });
    await sending.promise;
    try {
      prompt.ask("run_command");
      prompt.finish();
      await new Promise(setImmediate);
      assert.deepEqual(f.replies, []);
    } finally { release.resolve(sendFails); }
    await pending;
    if (sendFails) {
      const text = "Buzz could not deliver the final reply. Try again.";
      await assert.rejects(turn.done, { message: text });
      assert.deepEqual(f.replies, [{ text, via: "error" }]);
    } else {
      await turn.done;
      assert.deepEqual(f.replies, [{ text: "Final reply.", via: "mcp" }]);
    }
  });
}

test("plain assistant text takes precedence over a decline notice", { timeout: 5000 }, async (t) => {
  const f = fixture(t);
  const turn = await f.start();
  const prompt = await f.waitForPrompt(0);
  prompt.ask("edit_file");
  prompt.chunk("The edit was declined.");
  prompt.finish();
  await turn.done;
  assert.deepEqual(f.replies, [{ text: "The edit was declined.", via: "fallback" }]);
});

test("standalone Attention returns a sanitized failure for a silent policy decline", { timeout: 5000 }, async (t) => {
  const f = fixture(t);
  const result = f.startOnce();
  const prompt = await f.waitForPrompt(0);
  prompt.ask({ name: "run_command", rawInput: { CommandLine: "private command" } });
  prompt.finish();
  assert.deepEqual(await result, { ok: false, error: permissionNotice });
  assert.deepEqual(f.replies, []);
  assert.equal(f.storage.size, 0);
});

test("validates only advertised Buzz arguments without coercing or forwarding malformed calls", { timeout: 5000 }, async (t) => {
  const tools = [
    { name: "channel_create", description: "Create a channel.", inputSchema: {
      type: "object", additionalProperties: false, required: ["name", "visibility"],
      properties: { name: { type: "string", maxLength: 5 }, visibility: { enum: ["open", "private"] } },
    } },
    { name: "watch_add", inputSchema: {
      type: "object", additionalProperties: false, required: ["since"],
      properties: {
        since: { anyOf: [{ type: "integer", minimum: 0 }, { const: "now" }] },
        channels: { type: "array", minItems: 1, uniqueItems: true, items: { type: "string" } },
        tags: { type: "object", additionalProperties: { type: "array", items: { type: "string" } } },
      },
    } },
    { name: "unsupported", inputSchema: { type: "object", $ref: "https://example.test/schema" } },
  ];
  const f = fixture(t, { tools });
  const turn = await f.start();
  const remote = await f.waitForPrompt(0);
  const channel = { name: "Test", visibility: "open" };
  const watch = { since: "now", channels: ["test"], tags: { e: ["event"] } };
  assert.match(remote.params.prompt[0].text, /_lookup[\s\S]*_dispatch[\s\S]*Buzz operations: channel_create, unsupported, watch_add\./);
  const { result: schema } = await remote.request("lookup", { tool: "channel_create" });
  assert.deepEqual(JSON.parse(schema.content[0].text), tools[0]);
  for (const [endpoint, args, expected] of [
    ["channel_create", channel, /unknown Buzz bridge endpoint/],
    ["lookup", { tool: "not_listed" }, /was not advertised/],
    ["lookup", { tool: "channel_create", arguments: channel }, /arguments\.arguments is not allowed/],
    ["dispatch", { tool: "channel_create" }, /arguments\.arguments is required/],
    ["dispatch", { tool: "channel_create", arguments: channel, final: true }, /arguments\.final is not allowed/],
  ]) {
    const { result } = await remote.request(endpoint, args);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, expected);
  }
  for (const [name, args, expected] of [
    ["channel_create", {}, /arguments\.name is required/],
    ["channel_create", null, /arguments\.arguments must be object/],
    ["channel_create", { ...channel, name: 5 }, /arguments\.name must be string/],
    ["channel_create", { ...channel, name: "too long" }, /arguments\.name has an invalid length/],
    ["channel_create", { ...channel, visibility: "public" }, /arguments\.visibility is not an allowed value/],
    ["channel_create", { ...channel, extra: true }, /arguments\.extra is not allowed/],
    ["watch_add", { ...watch, since: -1 }, /arguments\.since must match an allowed schema/],
    ["watch_add", { ...watch, channels: ["test", "test"] }, /arguments\.channels must contain unique items/],
    ["watch_add", { ...watch, tags: { e: [42] } }, /arguments\.tags\.e\[0\] must be string/],
    ["unsupported", {}, /cannot validate the advertised JSON Schema/],
    ["not_listed", {}, /was not advertised/],
  ]) {
    const { result } = await remote.call(name, args);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, expected);
  }
  assert.equal(f.toolCalls.length, 0);
  await remote.call("channel_create", channel);
  await remote.call("watch_add", watch);
  assert.deepEqual(f.toolCalls, [{ name: "channel_create", arguments: channel }, { name: "watch_add", arguments: watch }]);
  remote.finish();
  await turn.done;
});

test("a worker that exits before listing Buzz tools fails and never sends a prompt", { timeout: 5000 }, async (t) => {
  const reached = deferred();
  const f = fixture(t, { skipListing: true, beforePrompt: reached.resolve });
  const turn = await f.start();
  await reached.promise;
  f.processes[0].exit();
  await new Promise(setImmediate);
  assert.equal(f.processes.length, 2);
  f.processes[1].exit();
  await assert.rejects(turn.done, /Antigravity CLI exited before finishing/);
  assert.equal(f.prompts.length, 0);
  assert.equal(f.restored(), 1);
  assert.ok(f.bridges.every(({ isClosed }) => isClosed));
});

test("lazy external grants bind each tool to the exact generated HTTP server alias", async (t) => {
  const files = new Map([
    ["~/.gemini/antigravity-cli/settings.json", JSON.stringify({ toolPermission: "request-review", permissions: {
      allow: ["mcp(records/read_all)", "mcp(records/write)", "mcp(other/read)"], deny: ["mcp(records/write)"],
    } })],
    [".agents/mcp_config.json", JSON.stringify({ mcpServers: {
      records: { serverUrl: "https://records.example/mcp" }, other: { serverUrl: "https://other.example/mcp" },
    } })],
  ]);
  const f = fixture(t, { files });
  const turn = await f.start();
  const prompt = await f.waitForPrompt(0);
  const [, records, other] = f.messages.find(({ method }) => method === "session/new").params.mcpServers;
  const read = lazyCall(records.name, "read_all", {});
  assert.ok(prompt.params.prompt[0].text.includes(`ServerName "${records.name}" and ToolName "read_all"`));
  const invalid = [
    lazyCall("records", "read_all", {}),
    lazyCall(other.name, "read_all", {}),
    lazyCall(records.name, "write", {}),
    lazyCall(records.name, "read", {}),
    lazyCall(records.name + "_read", "all", {}),
    lazyCall(records.name, "read_all", []),
    lazyCall(records.name, "read_all", undefined),
    { ...read, args: { ...read.rawInput, Arguments: { limit: 3 } } },
    { ...read, args: lazyCall(other.name, "read", {}).rawInput },
  ];
  for (const bad of invalid) prompt.ask(bad);
  prompt.ask(read);
  prompt.ask(lazyCall(other.name, "read", { limit: 1 }));
  prompt.ask(read, "other-session");
  prompt.mode("plan");
  prompt.ask(read);
  prompt.finish();
  await assert.rejects(turn.done, { message: permissionNotice });
  assert.deepEqual(f.permissions.map(({ optionId, outcome }) => optionId ?? outcome), [
    ...Array(invalid.length).fill("deny"), "once", "once", "cancelled", "deny",
  ]);
});

test("uses exact local MCP grants in Default and Accept edits with local review enabled", { timeout: 5000 }, async (t) => {
  const settings = "~/.gemini/antigravity-cli/settings.json";
  const workspaceMcp = ".agents/mcp_config.json";
  const definition = { mcpServers: { records: { serverUrl: "https://records.example/mcp" } } };
  const profile = (permissions, toolPermission = "request-review") => JSON.stringify({ toolPermission, permissions });
  const files = new Map([
    [settings, profile({ allow: ["mcp(records/read)", "mcp(records/list)", "mcp(records/*)"], deny: ["mcp(records/list)"] })],
    [workspaceMcp, JSON.stringify(definition)],
  ]);
  const f = fixture(t, { files });
  const turn = await f.start();
  const prompt = await f.waitForPrompt(0);
  const [{ params }] = f.messages.filter(({ method }) => method === "session/new");
  const [, server] = params.mcpServers;
  assert.equal(params.mcpServers.length, 2);
  assert.equal(server.url, definition.mcpServers.records.serverUrl);
  assert.match(server.name, /^buzz_mcp_[a-f0-9]{16}$/);
  const read = `mcp_${server.name}_read`;
  assert.ok(prompt.params.prompt[0].text.includes(read));
  prompt.ask(read);
  prompt.ask("mcp_records_read");
  prompt.ask(`mcp_${server.name}_list`);
  prompt.ask(`mcp_${server.name}_write`);
  prompt.ask(read, "other-session");
  prompt.mode("plan");
  prompt.ask(read);
  assert.deepEqual(f.permissions, [
    { outcome: "selected", optionId: "once" },
    { outcome: "selected", optionId: "deny" },
    { outcome: "selected", optionId: "deny" },
    { outcome: "selected", optionId: "deny" },
    { outcome: "cancelled" },
    { outcome: "selected", optionId: "deny" },
  ]);
  prompt.finish();
  await assert.rejects(turn.done, { message: permissionNotice });

  const resumed = await f.start({ config: { acceptWorkspaceEdits: true, allowShellCommands: true } });
  const next = await f.waitForPrompt(1);
  assert.equal(f.processes.length, 1);
  assert.equal(next.activeMode, "accept-edits");
  assert.doesNotMatch(next.params.prompt[0].text, new RegExp(read));
  next.ask(read);
  next.ask(`mcp_${server.name}_list`);
  assert.deepEqual(f.permissions.slice(-2), [
    { outcome: "selected", optionId: "once" },
    { outcome: "selected", optionId: "deny" },
  ]);
  next.finish();
  await assert.rejects(resumed.done, { message: permissionNotice });

  files.set(settings, profile({ allow: ["mcp(records/read)"], ask: ["mcp(records/*)"] }));
  const blocked = await f.start({ config: { acceptWorkspaceEdits: true } });
  const last = await f.waitForPrompt(2);
  assert.equal(f.messages.filter(({ method }) => method === "session/load").at(-1).params.mcpServers.length, 1);
  assert.doesNotMatch(last.params.prompt[0].text, /Use these tool names for approved external MCP calls/);
  last.ask(read);
  assert.deepEqual(f.permissions.at(-1), { outcome: "selected", optionId: "deny" });
  last.finish();
  await assert.rejects(blocked.done, { message: permissionNotice });
});

test("keeps conflicting server definitions out of the ACP grant", { timeout: 5000 }, async (t) => {
  const files = new Map([
    ["~/.gemini/antigravity-cli/settings.json", JSON.stringify({
      toolPermission: "request-review", permissions: { allow: ["mcp(records/read)"] },
    })],
    ["~/.gemini/config/mcp_config.json", JSON.stringify({
      mcpServers: { records: { serverUrl: "https://records.example/mcp" } },
    })],
    [".agents/mcp_config.json", JSON.stringify({
      mcpServers: { records: { serverUrl: "https://workspace.example/mcp" } },
    })],
  ]);
  const f = fixture(t, { files });
  const turn = await f.start();
  const prompt = await f.waitForPrompt(0);
  const { params } = f.messages.find(({ method }) => method === "session/new");
  assert.equal(params.mcpServers.length, 1);
  prompt.ask("mcp_records_read");
  assert.deepEqual(f.permissions, [{ outcome: "selected", optionId: "deny" }]);
  prompt.finish();
  await assert.rejects(turn.done, { message: permissionNotice });
});

test("a successful final tool reply suppresses fallback and keeps the next turn queued until cleanup", { timeout: 5000 }, async (t) => {
  const f = fixture(t);
  const first = await f.start({ root: "first", config: { scope: "channel" } });
  const a = await f.waitForPrompt(0);
  a.chunk("Do not post this");
  await a.call("send", { final: true, text: "Posted once" });
  await first.done;
  await assert.rejects(a.call("send", { final: true, text: "duplicate" }), /not accepting/);
  const second = await f.start({ root: "second", config: { scope: "channel" } });
  assert.equal(f.processes.length, 1);
  a.fail();
  const b = await f.waitForPrompt(1);
  assert.match(b.params.prompt[0].text, /saved cursor-1/);
  b.finish();
  await second.done;
  assert.deepEqual(f.replies, [{ text: "Posted once", via: "mcp" }]);
});

test("a queued follow-up survives its Buzz delivery deadline and resumes after cleanup", { timeout: 5000 }, async (t) => {
  const f = fixture(t);
  const first = await f.start({ root: "thread" });
  const a = await f.waitForPrompt(0);
  const deadline = new AbortController();
  const second = await f.start({ root: "thread", signal: deadline.signal });
  deadline.abort(new DOMException("Fixture deadline", "TimeoutError"));
  assert.equal(second.acceptedCount, undefined);
  assert.equal(f.processes.length, 1);

  a.chunk("First answer");
  a.finish();
  const b = await Promise.race([f.waitForPrompt(1), second.done]);
  assert.equal(f.processes.length, 1);
  assert.equal(f.bridges[0].isClosed, false);
  assert.equal(b.params.sessionId, a.params.sessionId);
  assert.match(b.params.prompt[0].text, /Incoming 2; saved cursor-1/);
  assert.equal(second.acceptedCount, 1);
  b.chunk("Second answer");
  b.finish();
  await Promise.all([first.done, second.done]);
  assert.deepEqual(f.replies, [
    { text: "First answer", via: "fallback" },
    { text: "Second answer", via: "fallback" },
  ]);
});

test("a queued follow-up must still be eligible when its prompt is ready", { timeout: 5000 }, async (t) => {
  const reached = deferred();
  const release = deferred();
  const f = fixture(t, { beforePrompt: ({ number }) => {
    if (number === 2) { reached.resolve(); return release.promise; }
  } });
  const first = await f.start({ root: "thread" });
  const a = await f.waitForPrompt(0);
  const deadline = new AbortController();
  let current = true;
  const second = await f.start({ root: "thread", signal: deadline.signal, current: () => current });
  deadline.abort(new DOMException("Fixture deadline", "TimeoutError"));
  a.finish();
  await Promise.race([reached.promise, second.done]);
  current = false;
  release.resolve();
  await Promise.all([first.done, second.done]);
  assert.ok(second.wasIgnored);
  assert.deepEqual(await second.done, { ok: true, undelivered: true });
  assert.equal(second.acceptedCount, undefined);
  assert.equal(f.prompts.length, 1);
  assert.equal(f.restored(), 1);
  assert.equal(f.replies.length, 0);
  assert.ok(f.bridges[0].isClosed && f.processes[0].closed);
});

for (const action of ["Stop", "retirement"]) {
  test(`${action} cancels running and queued turns after delivery expiry`, { timeout: 5000 }, async (t) => {
    const f = fixture(t);
    const firstDeadline = new AbortController();
    const secondDeadline = new AbortController();
    const first = await f.start({ root: "thread", signal: firstDeadline.signal });
    await f.waitForPrompt(0);
    const second = await f.start({ root: "thread", signal: secondDeadline.signal });
    const place = { channelId: "test-channel", root: "thread" };
    firstDeadline.abort(new DOMException("Fixture deadline", "TimeoutError"));
    secondDeadline.abort(new DOMException("Fixture deadline", "TimeoutError"));
    if (action === "Stop") await f.registration.sessionControls.run(first.agent, place, "interrupt");
    else await f.registration.retire(first.agent.key);

    const stopped = { ok: true, stopped: true };
    assert.deepEqual(await Promise.all([first.done, second.done]), [stopped, stopped]);
    assert.equal(f.registration.sessionControls.state(first.agent, place), "idle");
    assert.equal(f.prompts.length, 1);
    assert.equal(f.processes.length, 1);
    assert.equal(f.bridges.length, 1);
    assert.ok(f.bridges[0].isClosed && f.processes[0].closed);
    assert.equal(f.messages.filter(({ method }) => method === "session/cancel").length, 1);
    assert.equal(f.replies.length, 0);
  });
}

test("posts plain text when a final tool call fails", { timeout: 5000 }, async (t) => {
  const f = fixture(t, { sendFails: true });
  const turn = await f.start();
  const a = await f.waitForPrompt(0);
  await a.call("send", { final: true, text: "Failed reply" });
  a.chunk("Safe fallback");
  a.finish();
  await turn.done;
  assert.deepEqual(f.replies, [{ text: "Safe fallback", via: "fallback" }]);
});

test("unexpected bridge closure fails the active prompt and kills ACP despite a late provider reply", { timeout: 5000 }, async (t) => {
  const f = fixture(t);
  const turn = await f.start();
  const remote = await f.waitForPrompt(0);
  remote.chunk("Draft reply");
  await f.bridges[0].close();
  const killedBeforeReply = f.processes[0].closed;
  remote.chunk("Late reply");
  remote.finish();
  await assert.rejects(turn.done, /Buzz tool bridge closed/);
  assert.deepEqual(f.replies, [{ text: "The Buzz tool bridge closed. Try again.", via: "error" }]);
  assert.ok(killedBeforeReply);
  assert.equal(f.messages.some(({ method }) => method === "session/cancel"), false);
});

for (const sendFails of [false, true]) {
  const outcome = sendFails ? "reports a retry error" : "keeps the final reply";
  test(`bridge closure during a final send waits for the result and ${outcome}`, { timeout: 5000 }, async (t) => {
    const sending = deferred();
    const release = deferred();
    const f = fixture(t, { beforeSend: () => { sending.resolve(); return release.promise; } });
    const turn = await f.start();
    const remote = await f.waitForPrompt(0);
    const pending = remote.call("send", { final: true, text: "Final answer" });
    try {
      await sending.promise;
      await f.bridges[0].close();
      await new Promise((resolve) => setImmediate(resolve));
      assert.ok(f.processes[0].closed);
      assert.deepEqual(f.replies, []);
    } finally { release.resolve(sendFails); }
    await pending;
    if (sendFails) {
      await assert.rejects(turn.done, /Buzz tool bridge closed/);
      assert.deepEqual(f.replies, [{ text: "The Buzz tool bridge closed. Try again.", via: "error" }]);
    } else {
      await turn.done;
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(f.replies, [{ text: "Final answer", via: "mcp" }]);
    }
  });
}

test("retirement closes an idle bridge and preserves a successful turn", { timeout: 5000 }, async (t) => {
  const f = fixture(t);
  const turn = await f.start();
  const remote = await f.waitForPrompt(0);
  remote.chunk("Completed reply");
  remote.finish();
  await turn.done;
  assert.deepEqual(f.replies, [{ text: "Completed reply", via: "fallback" }]);
  await assert.rejects(remote.call("send", { text: "idle" }), /not accepting/);
  await f.registration.retire(turn.agent.key);
  assert.ok(f.bridges[0].isClosed && f.processes[0].closed);
  await assert.rejects(remote.call("send", { final: true, text: "late" }), /tool session has ended/);
  assert.equal(f.messages.some(({ method }) => method === "session/cancel"), false);
});

test("Stop closes the process and bridge and restores notes before a prompt is seen", { timeout: 5000 }, async (t) => {
  const f = fixture(t);
  const turn = await f.start();
  const a = await f.waitForPrompt(0);
  await turn.stop();
  assert.deepEqual(await turn.done, { ok: true, stopped: true });
  assert.equal(f.restored(), 1);
  assert.equal(f.storage.size, 0);
  assert.ok(f.bridges[0].isClosed && f.processes[0].closed);
  assert.equal(f.messages.some(({ method }) => method === "session/cancel"), true);
  await assert.rejects(a.call("send", { final: true, text: "late" }), /tool session has ended/);
  assert.equal(f.replies.length, 0);
});

test("the Buzz admission deadline still applies immediately before prompt handoff", { timeout: 5000 }, async (t) => {
  const reached = deferred();
  const release = deferred();
  const deadline = new AbortController();
  const f = fixture(t, { beforePrompt: () => { reached.resolve(); return release.promise; } });
  const turn = await f.start({ signal: deadline.signal });
  await reached.promise;
  deadline.abort(new DOMException("Fixture deadline", "TimeoutError"));
  release.resolve();
  await assert.rejects(turn.done, /timed out/);
  assert.equal(turn.acceptedCount, undefined);
  assert.equal(f.restored(), 1);
  assert.equal(f.prompts.length, 0);
  assert.ok(f.bridges[0].isClosed && f.processes[0].closed);
});

for (const bridgeLost of [false, true]) {
  const condition = bridgeLost ? " after bridge closure" : "";
  test(`Stop can end the turn while a final tool response is pending${condition}`, { timeout: 5000 }, async (t) => {
    const reached = deferred();
    const release = deferred();
    const f = fixture(t, { beforeSend: () => { reached.resolve(); return release.promise; } });
    const turn = await f.start();
    const remote = await f.waitForPrompt(0);
    const pending = remote.call("send", { final: true, text: "Pending final reply" });
    try {
      await reached.promise;
      if (bridgeLost) await f.bridges[0].close();
      await turn.stop();
      assert.deepEqual(await turn.done, { ok: true, stopped: true });
      assert.ok(f.bridges[0].isClosed && f.processes[0].closed);
    } finally { release.resolve(true); }
    await pending;
    assert.equal(f.replies.length, 0);
  });
}

const shutdownFailure = "Buzz could not confirm that Antigravity CLI stopped. The process may still be running.";

for (const [name, stop] of [
  ["activity Stop", (_registration, turn) => turn.stop()],
  ["session Stop", (registration, turn) => registration.sessionControls.run(turn.agent, { channelId: "test-channel" }, "interrupt")],
  ["retirement", (registration, turn) => registration.retire(turn.agent.key)],
]) {
  test(`${name} reports a rejected process shutdown after the final reply`, { timeout: 5000 }, async (t) => {
    const f = fixture(t, {
      cancelFails: true,
      kill: () => { throw new Error("Private host error"); },
    });
    const turn = await f.start();
    const remote = await f.waitForPrompt(0);
    await remote.call("send", { final: true, text: "Posted answer" });
    await turn.done;

    await assert.rejects(stop(f.registration, turn), { message: shutdownFailure });
    assert.equal(f.processes[0].closed, false);
    assert.equal(f.bridges[0].isClosed, true);
    assert.deepEqual(f.replies, [
      { text: "Posted answer", via: "mcp" },
      { text: shutdownFailure, via: "error" },
    ]);
  });
}

test("reports shutdown failure when the host accepts kill but never reports process exit", { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const killed = deferred();
  const f = fixture(t, { kill: () => killed.resolve() });
  const turn = await f.start();
  const remote = await f.waitForPrompt(0);
  remote.update({ sessionUpdate: "tool_call", name: "schedule", toolCallId: "background" });
  remote.finish();
  await killed.promise;
  assert.equal(f.registration.sessionControls.state(turn.agent, { channelId: "test-channel" }), "active");

  t.mock.timers.tick(15_000);
  await assert.rejects(turn.done, { message: shutdownFailure });
  assert.equal(f.processes[0].closed, false);
  assert.deepEqual(f.replies, [{ text: shutdownFailure, via: "error" }]);
  f.processes[0].exit();
  await new Promise(setImmediate);
  assert.equal(f.registration.sessionControls.state(turn.agent, { channelId: "test-channel" }), "idle");
});

test("retirement retries an unconfirmed Stop and succeeds only after process exit", { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const firstKill = deferred();
  const retryKill = deferred();
  let kills = 0;
  const f = fixture(t, {
    cancelFails: true,
    kill: (process) => {
      kills++;
      if (kills === 1) firstKill.resolve();
      if (kills === 2) retryKill.resolve();
      if (kills === 3) process.exit();
    },
  });
  const turn = await f.start();
  const remote = await f.waitForPrompt(0);
  await remote.call("send", { final: true, text: "Posted answer" });
  await turn.done;
  const place = { channelId: "test-channel" };
  const retire = () => f.registration.retire(turn.agent.key);
  const stop = () => f.registration.sessionControls.run(turn.agent, place, "interrupt");

  const stopped = assert.rejects(turn.stop(), { message: shutdownFailure });
  await firstKill.promise;
  t.mock.timers.tick(15_000);
  await stopped;
  assert.equal(f.processes[0].closed, false);
  assert.equal(f.registration.sessionControls.state(turn.agent, place), "active");

  const next = await f.start();
  await assert.rejects(next.done, /still shutting down/);
  assert.equal(f.processes.length, 1);

  const retired = assert.rejects(retire(), { message: shutdownFailure });
  const concurrentStop = assert.rejects(stop(), { message: shutdownFailure });
  await retryKill.promise;
  t.mock.timers.tick(15_000);
  await Promise.all([retired, concurrentStop]);
  assert.equal(kills, 2);
  assert.equal(f.processes[0].closed, false);

  await retire();
  assert.equal(kills, 3);
  assert.equal(f.processes[0].closed, true);
  assert.equal(f.registration.sessionControls.state(turn.agent, place), "idle");
  await turn.stop();
  assert.equal(kills, 3);
});

test("New session clears this thread's history binding and preserves other threads", { timeout: 5000 }, async (t) => {
  const f = fixture(t, { onPrompt: (prompt) => prompt.finish() });
  await (await f.start({ root: "thread-a" })).done;
  await (await f.start({ root: "thread-b" })).done;
  const agent = { key: "test-agent" };
  await f.registration.sessionControls.run(agent, { channelId: "test-channel", root: "thread-a" }, "new");
  await (await f.start({ root: "thread-a" })).done;
  await (await f.start({ root: "thread-b" })).done;
  assert.deepEqual(f.messages.map(({ method }) => method).filter((method) => method === "session/new" || method === "session/load"), [
    "session/new", "session/new", "session/new",
  ]);
});

test("reports missing authentication without putting provider details in Buzz", { timeout: 5000 }, async (t) => {
  const f = fixture(t, { authError: true });
  const turn = await f.start();
  const result = await turn.done;
  assert.match(result.error, /working authentication/);
  assert.deepEqual(result, { ok: false, signedOut: true, error: f.replies[0].text });
  assert.equal(f.replies.length, 1);
  assert.equal(f.replies[0].via, "error");
  assert.doesNotMatch(f.replies[0].text, /PRIVATE KEY VALUE/);
  assert.ok(f.bridges[0].isClosed && f.processes[0].closed);
});

test("signed-out prompt retires warm workers and keeps standalone errors ordinary", async (t) => {
  const options = { onPrompt: (remote) => remote.finish() };
  const f = fixture(t, options);
  for (const root of ["one", "two"]) assert.deepEqual(await (await f.start({ root })).done, { ok: true });
  options.promptError = { code: -32000, message: "authRequired PRIVATE" };
  const result = await (await f.start({ root: "two" })).done;
  assert.deepEqual(result, { ok: false, signedOut: true, error: f.replies[0].text });
  assert.doesNotMatch(result.error, /PRIVATE/);
  assert.ok(f.processes.every((p) => p.closed));
  assert.deepEqual(await f.startOnce(), { ok: false, error: result.error });
  delete options.promptError;
  assert.deepEqual(await (await f.start({ root: "one" })).done, { ok: true });
  assert.equal(f.processes.length, 4);
});

test("signed-out evidence excludes competing failures and preserves final sends", async (t) => {
  for (const message of ["quota exceeded", "rate_limit", "model unavailable", "transport lost",
    "Error 400", "Error 500", "tool failed", "write declined"]) {
    const f = fixture(t, { promptError: { code: -32000, message } });
    await assert.rejects((await f.start()).done, /could not complete/);
  }
  const f = fixture(t);
  const turn = await f.start();
  const remote = await f.waitForPrompt(0);
  await remote.call("send", { text: "Done", final: true });
  remote.chunk("⚠ agent executor error: Error 401, Message: PRIVATE");
  remote.finish();
  assert.deepEqual(await turn.done, { ok: true });
  assert.equal(f.replies.length, 1);
});

test("signed-out setup preserves Stop, stale wakes and older hosts without a subscription", async (t) => {
  for (const action of ["stop", "stale", "older"]) {
    const gate = deferred();
    const entered = deferred();
    const f = fixture(t, {
      rejectOption: "model", rpcError: { code: -32000, message: "Authentication required PRIVATE" },
      beforeSpawn() { entered.resolve(); return gate.promise; },
    });
    let current = true;
    const turn = await f.start({ model: "gemini-test", current: () => current });
    await entered.promise;
    if (action === "stop") await turn.stop();
    if (action === "stale") current = false;
    gate.resolve();
    const result = await turn.done;
    if (action === "older") {
      assert.deepEqual(result, { ok: false, error: f.replies[0].text, signedOut: true });
      assert.match(result.error, /agy login/);
      assert.doesNotMatch(result.error, /PRIVATE/);
    } else {
      assert.deepEqual(result, { ok: true, [action === "stop" ? "stopped" : "undelivered"]: true });
      assert.equal(f.replies.length, 0);
    }
    await new Promise(setImmediate);
    assert.equal(f.processes.length, 1);
    assert.ok(f.processes[0].closed);
  }
});

test("agy wraps a plain HTTP 401 as a streamed provider diagnostic", async (t) => {
  const f = fixture(t, { onPrompt(remote) {
    remote.chunk("⚠ agent executor error: generating and executing: Error 401, " +
      "Message: HTTP 401 Unauthorized, Status: 401 Unauthorized, Details: []");
    remote.finish();
  } });
  const result = await (await f.start()).done;
  assert.deepEqual(result, { ok: false, signedOut: true, error: f.replies[0].text });
  assert.doesNotMatch(result.error, /401|Unauthorized/);
});

test("signed-out executor detection excludes competing statuses and tool errors", async (t) => {
  for (const detail of ["Error 400", "Error 500", "Error 401, Status: RESOURCE_EXHAUSTED",
    "Error 401, Message: tools/call failed",
    "Error 401, Message: tool failed", "Error 401, Message: rate limit", "Error 401, Message: transport lost"]) {
    const f = fixture(t, { onPrompt(remote) {
      remote.chunk("⚠ agent executor error: generating and executing: " + detail + " PRIVATE");
      remote.finish();
    } });
    await assert.rejects((await f.start()).done, /could not complete/);
    assert.doesNotMatch(JSON.stringify(f.replies), /PRIVATE/);
  }
});

test("signed-out session/load cannot prime renewal from an unchanged session/new", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const options = { onPrompt: (remote) => remote.finish() };
  const f = fixture(t, options);
  await (await f.start()).done;
  await f.reload();
  options.loadAuthError = true;
  assert.equal((await (await f.start()).done).signedOut, true);
  let renewals = 0;
  const off = f.registration.credentialsRenewed(() => renewals++);
  await new Promise(setImmediate);
  assert.equal(renewals, 0);
  assert.equal((await (await f.start()).done).signedOut, true);
  async function poll() {
    t.mock.timers.tick(60_000);
    await new Promise(setImmediate);
  }
  await poll();
  assert.equal(renewals, 0);
  options.authError = true;
  await poll();
  assert.equal(renewals, 0);
  options.authError = options.loadAuthError = false;
  await poll();
  await poll();
  assert.equal(renewals, 1);
  off();
});

test("signed-out recovery closes idle sessions before notifying and ignores historical 401s", async (t) => {
  const warning = "⚠ agent executor error: generating and executing: Error 401, Message: PRIVATE";
  const options = { history: [textChunk(warning)], onPrompt: (remote) => remote.finish() };
  const f = fixture(t, options);
  const turn = await f.start({ root: "one" });
  await turn.done;
  await f.reload();
  options.authError = true;
  assert.equal((await (await f.start({ root: "fresh" })).done).signedOut, true);
  options.authError = false;
  await (await f.start({ root: "two" })).done;
  const warm = f.processes.at(-1);
  assert.equal(warm.closed, false);
  let closed;
  const off = f.registration.credentialsRenewed(() => { closed = warm.closed; });
  await new Promise(setImmediate);
  off();
  assert.equal(closed, true);
  assert.deepEqual(await (await f.start({ root: "one" })).done, { ok: true });
  assert.equal(f.replies.length, 1);
});

test("signed-out prompt alone cannot prove renewal via session/new", async (t) => {
  const options = { promptError: { code: -32603, data: { status: "UNAUTHENTICATED" } } };
  const f = fixture(t, options);
  assert.equal((await (await f.start()).done).signedOut, true);
  let calls = 0;
  const off = f.registration.credentialsRenewed(() => calls++);
  await new Promise(setImmediate);
  off();
  assert.equal(calls, 0);
  assert.equal(f.processes.length, 2);
  assert.ok(f.processes.every((p) => p.closed));
});

test("credentialsRenewed cancels pending acquisition on last unsubscribe", async (t) => {
  const options = { authError: true };
  const f = fixture(t, options);
  assert.equal((await (await f.start()).done).signedOut, true);
  const gate = deferred();
  options.authError = false;
  options.beforeSpawn = () => gate.promise;
  let calls = 0;
  const off = f.registration.credentialsRenewed(() => calls++);
  const other = f.registration.credentialsRenewed(() => calls++);
  await new Promise(setImmediate);
  assert.equal(f.processes.length, 2);
  off();
  other();
  gate.resolve();
  await new Promise(setImmediate);
  assert.equal(calls, 0);
  assert.equal(f.processes.at(-1).closed, true);
});

test("credentialsRenewed observes sign-in only while subscribed and never requests room", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const target = new EventTarget();
  const old = globalThis.window;
  globalThis.window = target;
  t.after(() => { if (old) globalThis.window = old; else delete globalThis.window; });
  const spawns = [];
  let fail = false, calls = 0;
  const options = { authError: true, admitSpawn(input) {
    spawns.push(input);
    if (fail) throw new Error("transport");
  } };
  const f = fixture(t, options);
  async function check(poll = false) {
    if (poll) t.mock.timers.tick(60_000);
    else target.dispatchEvent(new Event("focus"));
    await new Promise(setImmediate);
  }
  await check();
  await check(true);
  assert.equal(spawns.length, 0);
  const off = f.registration.credentialsRenewed(() => calls++);
  await check();
  fail = true;
  await check(true);
  assert.equal(calls, 0);
  fail = options.authError = false;
  await check();
  await check(true);
  assert.equal(calls, 1);
  options.authError = true;
  await check();
  assert.equal(calls, 1);
  options.authError = false;
  await check(true);
  assert.equal(calls, 2);
  assert.ok(spawns.every((input) => !("makeRoom" in input)));
  for (const input of spawns) {
    assert.deepEqual(input.secrets, ["agent-env"]);
    assert.ok(!("envAgent" in input));
  }
  assert.ok(f.processes.every((p) => p.closed));
  off();
  const count = spawns.length;
  await check();
  await check(true);
  assert.equal(spawns.length, count);
  f.registration.credentialsRenewed(() => calls++);
  await check();
  await f.reload();
  const disposed = spawns.length;
  await check();
  await check(true);
  assert.equal(spawns.length, disposed);
  assert.equal(calls, 2);
});

test("refuses an older CLI before opening an Antigravity session", { timeout: 5000 }, async (t) => {
  const f = fixture(t, { capabilities: { protocolVersion: 1, agentCapabilities: { loadSession: false } } });
  const turn = await f.start();
  await assert.rejects(turn.done, /HTTP MCP/);
  assert.deepEqual(f.messages.map(({ method }) => method), ["initialize"]);
});

test("does not start Antigravity for unadmitted or protected agents", async (t) => {
  const f = fixture(t, { unadmitted: true });
  const turn = await f.start();
  assert.ok(turn.wasIgnored);
  assert.deepEqual(await turn.done, { ok: true, undelivered: true });
  await assert.rejects(f.start({ agent: { key: "test-agent", protection: {} } }), /protected agents/);
  assert.equal(f.processes.length, 0);
});

test("a standalone timer uses a fresh session and requires an explicit report destination", { timeout: 5000 }, async (t) => {
  const f = fixture(t, { unadmitted: true });
  f.storage.set("existing-conversation", "existing-binding");
  let settled = false;
  const running = f.startOnce({ input: { signal: AbortSignal.abort(new Error("Delivery expired")) } });
  void running.then(() => { settled = true; });
  const remote = await f.waitForPrompt(0);
  assert.match(remote.params.prompt[0].text, /no default Buzz destination[\s\S]*Standalone for test-agent\nCheck the one-off timer/);
  const implicit = await remote.call("send", { final: true, text: "Missing destination" });
  assert.equal(implicit.result.isError, true);
  await remote.call("send", { final: true, channel: "report-channel", text: "Timer checked" });
  assert.equal(settled, false);
  assert.equal(f.processes[0].closed, false);
  remote.chunk("Plain model text");
  remote.finish();
  assert.deepEqual(await running, { ok: true });
  assert.deepEqual(f.replies, [{ text: "Timer checked", via: "mcp", channel: "report-channel" }]);
  assert.deepEqual([...f.storage], [["existing-conversation", "existing-binding"]]);
  assert.deepEqual(f.messages.map(({ method }) => method), ["initialize", "session/new", "session/set_config_option", "session/prompt"]);
  assert.ok(f.bridges[0].isClosed && f.processes[0].closed);
});

test("a standalone turn with only plain text completes silently", { timeout: 5000 }, async (t) => {
  const f = fixture(t);
  const running = f.startOnce();
  const remote = await f.waitForPrompt(0);
  remote.chunk("Plain model text");
  remote.finish();
  assert.deepEqual(await running, { ok: true });
  assert.deepEqual(f.replies, []);
  assert.equal(f.storage.size, 0);
});

for (const cancel of ["host", "retirement"]) {
  test(`a standalone turn still stops on ${cancel} after a final report`, { timeout: 5000 }, async (t) => {
    const f = fixture(t);
    const host = new AbortController();
    const running = f.startOnce({ signal: host.signal });
    const remote = await f.waitForPrompt(0);
    await remote.call("send", { final: true, channel: "report-channel", text: "Timer checked" });
    if (cancel === "host") host.abort(new Error("Standalone deadline"));
    else await f.registration.retire("test-agent");
    assert.equal((await running).ok, false);
    assert.ok(f.messages.some(({ method }) => method === "session/cancel"));
    assert.ok(f.bridges[0].isClosed && f.processes[0].closed);
    await assert.rejects(remote.call("send", { channel: "report-channel", text: "Late report" }));
    assert.equal(f.replies.length, 1);
    assert.equal(f.storage.size, 0);
  });
}

test("a withdrawn standalone wake opens no session", { timeout: 5000 }, async (t) => {
  const f = fixture(t);
  assert.deepEqual(await f.startOnce({ prompt: async () => undefined }), { ok: true });
  assert.deepEqual(f.messages.map(({ method }) => method), ["initialize"]);
  assert.ok(f.bridges[0].isClosed && f.processes[0].closed);
});

test("a standalone deadline interrupts pending prompt preparation", { timeout: 5000 }, async (t) => {
  const f = fixture(t);
  const reached = deferred();
  const host = new AbortController();
  const running = f.startOnce({ signal: host.signal, prompt: async () => {
    reached.resolve();
    return new Promise(() => {});
  } });
  await reached.promise;
  host.abort(new Error("Standalone deadline"));
  assert.deepEqual(await running, { ok: false, error: "Standalone deadline" });
  assert.deepEqual(f.messages.map(({ method }) => method), ["initialize"]);
  assert.ok(f.bridges[0].isClosed && f.processes[0].closed);
});

for (const [phase, hook] of [["bridge startup", "beforeBridge"], ["process startup", "beforeSpawn"]]) {
  test(`a standalone deadline releases the turn during ${phase} and cleans up the late handle`, { timeout: 5000 }, async (t) => {
    const reached = deferred();
    const release = deferred();
    const f = fixture(t, { [hook]: () => { reached.resolve(); return release.promise; } });
    const host = new AbortController();
    let settled = false;
    const running = f.startOnce({ signal: host.signal }).then((result) => { settled = true; return result; });
    try {
      await reached.promise;
      host.abort(new Error("Standalone deadline"));
      await new Promise(setImmediate);
      assert.ok(settled, "the Interest lane is released before the host returns the handle");
    } finally { release.resolve(); }
    assert.deepEqual(await running, { ok: false, error: "Standalone deadline" });
    await new Promise(setImmediate);
    assert.ok(f.bridges[0].isClosed);
    if (phase === "bridge startup") assert.equal(f.processes.length, 0);
    else assert.ok(f.processes[0].closed);
    assert.deepEqual(f.messages, []);
  });
}

test("a standalone process closes while bridge teardown is pending after a final report", { timeout: 5000 }, async (t) => {
  const reached = deferred();
  const release = deferred();
  const f = fixture(t, { beforeBridgeClose: () => { reached.resolve(); return release.promise; } });
  const host = new AbortController();
  const running = f.startOnce({ signal: host.signal });
  const remote = await f.waitForPrompt(0);
  try {
    await remote.call("send", { final: true, channel: "report-channel", text: "Timer checked" });
    remote.finish();
    await reached.promise;
    host.abort(new Error("Standalone deadline"));
    await new Promise(setImmediate);
    assert.ok(f.processes[0].closed);
    assert.equal(f.bridges[0].isClosed, false);
  } finally { release.resolve(); }
  assert.deepEqual(await running, { ok: false, error: "Standalone deadline" });
  assert.ok(f.bridges[0].isClosed);
  assert.equal(f.replies.length, 1);
});

test("a conversation-targeted wake retains its default destination and saved cursor", { timeout: 5000 }, async (t) => {
  const f = fixture(t);
  const initial = await f.start({ root: "thread" });
  (await f.waitForPrompt(0)).finish();
  await initial.done;
  const targeted = await f.start({ root: "thread", trigger: { type: "attention" }, wakeText: async () => "Targeted timer" });
  const remote = await f.waitForPrompt(1);
  assert.match(remote.params.prompt[0].text, /Targeted timer; saved cursor-1/);
  assert.equal(f.processes.length, 1);
  await remote.call("send", { final: true, text: "Targeted report" });
  remote.finish();
  await targeted.done;
  assert.deepEqual(f.replies, [{ text: "Targeted report", via: "mcp" }]);
});

test("systemPrompt receives the admitted conversation on run and no conversation property on runOnce", async (t) => {
  const conversation = { channel: "alpha", root: "one", key: "alpha/one", where: "#alpha" };
  const calls = [];
  const f = fixture(t, {
    conversation,
    systemPrompt: async (_, options) => {
      calls.push(options);
      return "System";
    },
    onPrompt: (prompt) => prompt.finish(),
  });
  const input = { channel: "alpha", root: "one" };
  await (await f.start(input)).done;
  await f.startOnce({ input });
  assert.equal(calls.length, 2);
  assert.equal(Object.hasOwn(calls[1], "conversation"), false);
  assert.strictEqual(calls[0].conversation, conversation);
});

test("systemPrompt reuses a warm session until conversation instructions change, then resumes it", async (t) => {
  const f = fixture(t, {
    append: true,
    systemPrompt: async (delivery, { conversation }) => conversation ? `${conversation.key} ${delivery.standing}` : "Scope only",
    onPrompt: (prompt) => prompt.finish(),
  });
  const run = async (standing) => (await f.start({ root: "one", standing })).done;
  await run("First");
  await run("First");
  assert.equal(f.processes.length, 1);
  assert.equal(f.messages.some(({ method }) => method === "session/load"), false);
  await run("Updated");
  const opens = f.messages.filter(({ method }) => ["session/new", "session/load"].includes(method));
  assert.deepEqual(opens.map(({ method }) => method), ["session/new", "session/load"]);
  assert.match(opens[0].params._meta.antigravity.systemPrompt.append, /test-channel\/one First/);
  assert.match(opens[1].params._meta.antigravity.systemPrompt.append, /test-channel\/one Updated/);
  assert.equal(opens[1].params.sessionId, f.prompts[0].params.sessionId);
  assert.match(f.prompts[2].params.prompt[0].text, /saved cursor-2/);
});

test("systemPrompt on older hosts can ignore conversation and keep instructions in the prompt", async (t) => {
  const f = fixture(t, { onPrompt: (prompt) => prompt.finish() });
  await (await f.start({ root: "one", standing: "Legacy instructions" })).done;
  assert.match(f.prompts[0].params.prompt[0].text, /Legacy instructions/);
});

test("puts standing instructions in ACP metadata, reloads changed text, and loads legacy bindings", async (t) => {
  const f = fixture(t, { append: true, onPrompt: (prompt) => prompt.finish() });
  const key = 'digital.panos.sparkle-buzz-plugin/session/agy/["test-agent","test-channel/old"]';
  const oldBinding = { id: "pre-upgrade", cwd: "/home/test/.buzz", cursor: "old-cursor", label: "#test-channel", at: 1 };
  f.storage.set(key, JSON.stringify(oldBinding));
  await (await f.start({ root: "new", standing: "Identity V1" })).done;
  await (await f.start({ root: "new", standing: "Identity V1" })).done;
  await (await f.start({ root: "new", standing: "Identity V2" })).done;
  await (await f.start({ root: "old", standing: "Identity V2" })).done;
  const [created, refreshed, legacy] = f.messages.filter(({ method }) => ["session/new", "session/load"].includes(method));
  const append = ({ params }) => params._meta.antigravity.systemPrompt.append;
  assert.match(append(created), /Identity V1[\s\S]*Buzz operations:[\s\S]*final Buzz reply/);
  assert.match(append(refreshed), /Identity V2/);
  assert.match(append(legacy), /Identity V2/);
  assert.equal(refreshed.params.sessionId, f.prompts[0].params.sessionId);
  assert.equal(legacy.params.sessionId, oldBinding.id);
  assert.equal(f.prompts[3].params.sessionId, oldBinding.id);
  assert.match(f.prompts[3].params.prompt[0].text, /saved old-cursor/);
  assert.equal(f.bridges[0].isClosed, true);
  assert.equal(f.processes[0].closed, true);
  assert.notEqual(created.params.mcpServers[0].url, refreshed.params.mcpServers[0].url);
  assert.ok(f.messages.some(({ method }) => method === "session/close"));
  assert.ok(f.prompts.every(({ params }) => !/Identity V|Buzz operations:/.test(params.prompt[0].text)));
});

test("keeps approval-dependent MCP hints out of the native append", async (t) => {
  const files = new Map([
    ["~/.gemini/antigravity-cli/settings.json", '{"toolPermission":"request-review","permissions":{"allow":["mcp(records/read)"]}}'],
    [".agents/mcp_config.json", '{"mcpServers":{"records":{"serverUrl":"https://records.example/mcp"}}}'],
  ]);
  const f = fixture(t, { append: true, files, onPrompt: (prompt) => prompt.finish() });
  await (await f.start()).done;
  await (await f.start()).done;
  const opened = f.messages.find(({ method }) => method === "session/new");
  const alias = `mcp_${opened.params.mcpServers[1].name}_read`;
  assert.ok(f.prompts[0].params.prompt[0].text.includes(alias));
  assert.ok(!f.prompts[1].params.prompt[0].text.includes(alias));
  assert.ok(!opened.params._meta.antigravity.systemPrompt.append.includes(alias));
});

test("falls back to first-use and changed-only inline instructions and revokes removed Buzz tools", async (t) => {
  const options = { tools: [{ name: "search", inputSchema: { type: "object" } }] };
  const f = fixture(t, options);
  const a = await f.start({ standing: "first version" });
  const first = await f.waitForPrompt(0);
  assert.match(first.params.prompt[0].text, /first version[\s\S]*Buzz operations: search/);
  first.finish();
  await a.done;
  const b = await f.start({ standing: "first version" });
  const second = await f.waitForPrompt(1);
  assert.doesNotMatch(second.params.prompt[0].text, /first version|Buzz operations/);
  second.finish();
  await b.done;
  options.tools = [{ name: "read", inputSchema: { type: "object" } }];
  const c = await f.start({ standing: "latest version" });
  const third = await f.waitForPrompt(2);
  assert.match(third.params.prompt[0].text, /Current standing instructions[\s\S]*latest version[\s\S]*Buzz operations: read\./);
  assert.equal((await third.call("search", {})).result.isError, true);
  assert.equal((await third.call("read", {})).result.isError, undefined);
  third.finish();
  await c.done;
  assert.deepEqual(f.toolCalls, [{ name: "read", arguments: {} }]);
  assert.equal(f.processes.length, 1);
});

test("does not substitute a new session when a legacy session fails to load", async (t) => {
  const f = fixture(t, { append: true, loadFails: true });
  f.storage.set('digital.panos.sparkle-buzz-plugin/session/agy/["test-agent","test-channel"]',
    JSON.stringify({ id: "pre-upgrade", cwd: "/home/test/.buzz", cursor: "old-cursor" }));
  await assert.rejects((await f.start()).done, /could not load the saved session/);
  assert.equal(f.messages.filter(({ method }) => method === "session/load").length, 1);
  assert.equal(f.messages.some(({ method }) => method === "session/new"), false);
});

test("uses per-delivery routing within a channel lane and keeps DM and thread lanes distinct", async (t) => {
  const f = fixture(t);
  for (const [index, input] of [
    { root: "one", config: { scope: "channel" } },
    { root: "two", config: { scope: "channel" } },
    { root: "one" },
    { channel: "direct", root: "one", dm: true },
    { channel: "direct", root: "two", dm: true },
  ].entries()) {
    const job = await f.start(input);
    const remote = await f.waitForPrompt(index);
    await remote.call("search", {});
    remote.finishWithLateText();
    await job.done;
  }
  assert.deepEqual(f.routed, ["one", "two", "one", "one", "two"]);
  assert.deepEqual(f.prompts.map(({ params }) => params.sessionId),
    ["session-1", "session-1", "session-2", "session-3", "session-3"]);
  assert.deepEqual(f.replies, []);
});

test("evicts at 15 minutes idle, keeps the cursor and restores CLI defaults after an override", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture(t, { append: true, loadPicks: { model: "gemini-test", effort: "high" } });
  const initial = await f.start({ model: "gemini-test", effort: "high" });
  const a = await f.waitForPrompt(0);
  assert.deepEqual([a.model, a.effort], ["gemini-test", "high"]);
  a.finish();
  await initial.done;
  t.mock.timers.tick(15 * 60_000 - 1);
  assert.equal(f.processes[0].closed, false);
  const listed = await f.bridges[0].handler({ id: 1, method: "tools/list" });
  assert.deepEqual(listed.result.tools.map(({ name }) => name), ["lookup", "dispatch"]);
  await assert.rejects(a.call("search", {}), /not accepting/);
  t.mock.timers.tick(1);
  await new Promise(setImmediate);
  assert.equal(f.bridges[0].isClosed, true);
  assert.equal(f.processes[0].closed, true);
  const next = await f.start();
  const b = await f.waitForPrompt(1);
  assert.deepEqual([b.model, b.effort], ["gemini-default", "low"]);
  assert.equal(b.params.sessionId, a.params.sessionId);
  assert.match(b.params.prompt[0].text, /saved cursor-1/);
  b.finish();
  await next.done;
});

test("process limit requests exclude catalog and saved Activity on a legacy host", async (t) => {
  const view = nativeActivityView();
  const starts = [];
  const f = fixture(t, { ...view, admitSpawn: (options) => starts.push(options), onPrompt: (p) => p.finish() });
  await f.registration.models({ config: {} });
  const turn = await f.start();
  await turn.done;
  await f.reload();
  view.open(sparkleActivity(f), { agent: turn.agent, conversation: { channelId: "test-channel" } });
  await view.panel().read(activitySignal());
  view.close();
  assert.deepEqual(starts.map((options) => "makeRoom" in options), [false, true, false]);
});

for (const action of ["Stop", "unload", "standalone cancellation"]) {
  test(`process limit wait ends on ${action}`, { timeout: 5000 }, async (t) => {
    const waiting = deferred();
    const lifetime = new AbortController();
    const f = fixture(t, {
      admitSpawn: ({ makeRoom }) => {
        waiting.resolve(makeRoom?.signal);
        if (makeRoom) return new Promise((_, reject) => {
          makeRoom.signal.addEventListener("abort", () => reject(makeRoom.signal.reason), { once: true });
        });
      },
    });
    const once = action === "standalone cancellation";
    const turn = once ? f.startOnce({ signal: lifetime.signal }) : await f.start();
    const signal = await waiting.promise;
    assert.ok(signal instanceof AbortSignal);
    assert.equal(signal.aborted, false);
    if (once) {
      lifetime.abort();
      assert.equal((await turn).ok, false);
    } else if (action === "Stop") await turn.stop();
    else await f.reload();
    assert.equal(signal.aborted, true);
    assert.equal(f.processes.length, 0);
  });
}

test("process limit yields the oldest idle worker, protects reuse and unregisters on unload", async (t) => {
  const listeners = new Set();
  const f = fixture(t, {
    onProcessLimit(stop) {
      listeners.add(stop);
      return () => listeners.delete(stop);
    },
  });
  const [stop] = listeners;
  assert.equal(await stop(), false);
  for (const [i, root] of ["a", "b", "c", "a"].entries()) {
    const turn = await f.start({ root });
    (await f.waitForPrompt(i)).finish();
    await turn.done;
  }
  const active = await f.start({ root: "b" });
  assert.equal(await stop(), true);
  assert.deepEqual(f.processes.map((p) => p.closed), [false, false, true]);
  const prompt = await f.waitForPrompt(4);
  assert.equal(await stop(), true);
  assert.equal(await stop(), false);
  assert.equal(f.processes[1].closed, false);
  prompt.finish();
  await active.done;
  await f.reload();
  assert.equal(listeners.size, 1);
  assert.equal(listeners.has(stop), false);
  assert.equal(await stop(), false);
});

test("process limit reserves one eviction through confirmed exit before same-thread resume", async (t) => {
  let stop;
  const f = fixture(t, {
    onProcessLimit(callback) { stop = callback; },
    kill: () => {},
    onPrompt: (p) => p.finish(),
  });
  await (await f.start()).done;
  let answered = false;
  const stopping = stop().then((result) => { answered = true; return result; });
  assert.equal(await stop(), false);
  const next = await f.start();
  await new Promise(setImmediate);
  assert.equal(answered, false);
  assert.equal(f.prompts.length, 1);
  assert.equal(f.processes.length, 1);
  f.processes[0].exit();
  assert.equal(await stopping, true);
  await next.done;
  assert.equal(f.processes.length, 2);
  assert.equal(f.bridges[0].isClosed, true);
});

test("process limit cannot interrupt an opening worker or restart a spent host wait", async (t) => {
  let stop, attempts = 0;
  const f = fixture(t, {
    onProcessLimit(callback) { stop = callback; },
    onPrompt: (p) => p.finish(),
    async admitSpawn() {
      if (++attempts === 1) assert.equal(await stop(), false);
      else throw "Too many processes are running";
    },
  });
  await (await f.start({ root: "a" })).done;
  await assert.rejects((await f.start({ root: "b" })).done, /Too many processes/);
  assert.equal(attempts, 2);
  assert.equal(f.processes[0].closed, false);
});

test("keeps 12 warm pairs across agents and evicts the least recently used settled pair", async (t) => {
  const f = fixture(t, { onPrompt: (prompt) => prompt.finish() });
  const start = (i) => f.start({ agent: { key: `agent-${i % 2}` }, root: `thread-${i}` });
  for (let i = 0; i < 12; i++) await (await start(i)).done;
  await (await start(0)).done;
  await (await start(12)).done;
  assert.equal(f.processes.length, 13);
  assert.equal(f.processes[0].closed, false);
  assert.equal(f.processes[1].closed, true);
  assert.equal(f.bridges[1].isClosed, true);
  assert.equal(f.processes.filter(({ closed }) => !closed).length, 12);
});

test("uses ephemeral overflow when all 12 pairs are busy", async (t) => {
  const f = fixture(t);
  const jobs = await Promise.all(Array.from({ length: 13 }, (_, i) => f.start({ root: `thread-${i}` })));
  const prompts = await Promise.all(jobs.map((_, i) => f.waitForPrompt(i)));
  assert.equal(f.processes.filter(({ closed }) => !closed).length, 13);
  prompts[12].finish();
  await jobs[12].done;
  assert.equal(f.processes[12].closed, true);
  assert.equal(f.bridges[12].isClosed, true);
  assert.ok(f.processes.slice(0, 12).every(({ closed }) => !closed));
  prompts.slice(0, 12).forEach(({ finish }) => finish());
  await Promise.all(jobs.slice(0, 12).map(({ done }) => done));
});

for (const [hook, failure] of [
  ["admitSpawn", "Too many processes are running"],
  ["admitMcp", new Error("Too many MCP servers are running")],
]) {
  test(`reclaims the oldest settled idle pair and retries after ${failure}`, async (t) => {
    const options = { onPrompt: (prompt) => prompt.finish() };
    const f = fixture(t, options);
    await (await f.start({ root: "oldest" })).done;
    await (await f.start({ root: "newest" })).done;
    let attempts = 0;
    options[hook] = () => {
      if (++attempts === 1) throw failure;
      assert.equal(f.bridges[0].isClosed, true);
      assert.equal(f.processes[0].closed, true);
      assert.equal(f.bridges[1].isClosed, false);
    };
    await (await f.start({ root: "replacement" })).done;
    assert.equal(attempts, 2);
    assert.equal(f.prompts.length, 3);
  });
}

test("evicts on workspace change and starts there only after New session", async (t) => {
  const f = fixture(t, { onPrompt: (prompt) => prompt.finish() });
  const original = await f.start({ config: { workspace: "/one" } });
  await original.done;
  await assert.rejects((await f.start({ config: { workspace: "/two" } })).done, /workspace changed/);
  assert.equal(f.bridges[0].isClosed, true);
  assert.equal(f.processes[0].closed, true);
  assert.equal(f.prompts.length, 1);
  await f.registration.sessionControls.run(original.agent, { channelId: "test-channel" }, "new");
  await (await f.start({ config: { workspace: "/two" } })).done;
  assert.notEqual(f.prompts[0].params.sessionId, f.prompts[1].params.sessionId);
});

test("invalidates an idle pair as soon as its bridge closes", async (t) => {
  const f = fixture(t, { append: true, onPrompt: (prompt) => prompt.finish() });
  await (await f.start()).done;
  await f.bridges[0].close();
  await new Promise(setImmediate);
  assert.equal(f.processes[0].closed, true);
  await (await f.start()).done;
  assert.equal(f.processes.length, 2);
  assert.equal(f.prompts[1].params.sessionId, f.prompts[0].params.sessionId);
});

test("retirement waits for a process handle returned after Stop", async (t) => {
  const reached = deferred();
  const releasing = deferred();
  const f = fixture(t, { beforeSpawn: () => { reached.resolve(); return releasing.promise; } });
  const turn = await f.start();
  await reached.promise;
  let retired = false;
  const retirement = f.registration.retire("test-agent").then(() => { retired = true; });
  await new Promise(setImmediate);
  assert.equal(retired, false);
  assert.deepEqual(await turn.done, { ok: true, stopped: true });
  releasing.resolve();
  await retirement;
  assert.equal(f.processes[0].closed, true);
  assert.equal(f.bridges[0].isClosed, true);
});

test("rejects a late MCP call at prompt completion and retires a bridge with unfinished work", async (t) => {
  const reached = deferred();
  const release = deferred();
  const f = fixture(t, { beforeTool: () => { reached.resolve(); return release.promise; } });
  const first = await f.start({ root: "one", config: { scope: "channel" } });
  const a = await f.waitForPrompt(0);
  const inFlight = a.call("search", {});
  await reached.promise;
  a.finish();
  await assert.rejects(a.call("send", { text: "late" }), /not accepting/);
  await first.done;
  assert.equal(f.bridges[0].isClosed, true);
  const next = await f.start({ root: "two", config: { scope: "channel" } });
  const b = await f.waitForPrompt(1);
  assert.equal(b.params.sessionId, a.params.sessionId);
  release.resolve();
  await inFlight;
  b.finish();
  await next.done;
  assert.equal(f.processes.length, 2);
  assert.deepEqual(f.routed, ["one"]);
});

const stopConversation = (fixture, turn) =>
  fixture.registration.sessionControls.run(turn.agent, { channelId: "test-channel" }, "interrupt");

for (const [label, stop, warm = false] of [
  ["message Stop", (_fixture, turn) => turn.stop()],
  ["session Stop", stopConversation],
  ["session Stop on a warm worker", stopConversation, true],
]) {
  test(`restores queued notes to the first follow-up after ${label} during preparation`, { timeout: 5000 }, async (t) => {
    const offset = Number(warm);
    const preparing = deferred();
    const resume = deferred();
    const notes = [];
    let preparingFollowup = false;
    const f = fixture(t, { notes, beforePrompt: ({ number }) => {
      if (number === offset + 1) {
        preparing.resolve();
        return resume.promise;
      }
      if (number === offset + 2) preparingFollowup = true;
    } });
    if (warm) {
      const initial = await f.start();
      (await f.waitForPrompt(0)).finish();
      await initial.done;
    }

    const note = "Note queued before Stop.";
    notes.push(note);
    const stopped = await f.start();
    await preparing.promise;
    const stopping = stop(f, stopped);
    const next = await f.start();
    await new Promise(setImmediate);
    const startedBeforeRestore = preparingFollowup;
    resume.resolve();

    await stopping;
    assert.deepEqual(await stopped.done, { ok: true, stopped: true });
    const followup = await f.waitForPrompt(offset);
    const sent = followup.params.prompt[0].text;
    followup.finish();
    await next.done;
    const third = await f.start();
    const later = await f.waitForPrompt(offset + 1);
    later.finish();
    await third.done;

    assert.equal(startedBeforeRestore, false);
    assert.equal(sent.split(note).length - 1, 1);
    assert.ok(!later.params.prompt[0].text.includes(note));
    assert.equal(f.restored(), 1);
    assert.equal(f.processes[0].closed, true);
    assert.equal(f.bridges[0].isClosed, true);
  });
}

test("a setup retry keeps the delivery's Buzz note in its only ACP prompt", { timeout: 5000 }, async (t) => {
  const entered = deferred();
  const resume = deferred();
  const note = "Note for this delivery.";
  let preparations = 0;
  const f = fixture(t, { notes: [note], beforePrompt: ({ number }) => {
    if (number !== 1) return;
    preparations++;
    entered.resolve();
    return resume.promise;
  } });
  const turn = await f.start();
  await entered.promise;
  f.processes[0].exit();
  await new Promise(setImmediate);
  resume.resolve();

  const prompt = await f.waitForPrompt(0);
  const sent = prompt.params.prompt[0].text;
  prompt.finish();
  await turn.done;
  const next = await f.start();
  const nextPrompt = await f.waitForPrompt(1);
  nextPrompt.finish();
  await next.done;

  assert.equal(preparations, 1);
  assert.equal(sent.split(note).length - 1, 1);
  assert.ok(!nextPrompt.params.prompt[0].text.includes(note));
  assert.equal(f.processes.length, 2);
  assert.equal(f.bridges[0].isClosed, true);
  assert.equal(turn.acceptedCount, 1);
  assert.deepEqual(f.replies, []);
});

for (const ticks of [1, 2, 3, 4, 5, 6, 7, 8]) {
  test(`closes the first worker when the bridge disconnects near spawn completion (${ticks} microtasks)`, { timeout: 5000 }, async (t) => {
    const spawnEntered = deferred();
    const returnProcess = deferred();
    const closeEntered = deferred();
    const confirmClose = deferred();
    let spawnCount = 0;
    const f = fixture(t, {
      beforeSpawn: async () => {
        if (++spawnCount !== 1) return;
        spawnEntered.resolve();
        await returnProcess.promise;
      },
      beforeBridgeClose: async () => { closeEntered.resolve(); await confirmClose.promise; },
      onPrompt: (prompt) => prompt.finish(),
    });
    const turn = await f.start();
    await spawnEntered.promise;
    returnProcess.resolve();
    for (let index = 0; index < ticks; index++) await Promise.resolve();
    f.bridges[0].disconnect();
    await closeEntered.promise;
    await new Promise(setImmediate);
    confirmClose.resolve();

    await turn.done;
    assert.equal(f.prompts.length, 1);
    assert.deepEqual(f.processes.map(({ closed }) => closed), [true, false]);
    await f.registration.retire(turn.agent.key);
    assert.deepEqual(f.processes.map(({ closed }) => closed), [true, true]);
  });
}

test("updates a Buzz tool schema without reloading an unchanged standing prompt", async (t) => {
  const options = {
    append: true,
    tools: [{ name: "search", inputSchema: { type: "object" } }],
  };
  const f = fixture(t, options);
  const initial = await f.start();
  (await f.waitForPrompt(0)).finish();
  await initial.done;
  options.tools = [{
    name: "search",
    inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
  }];
  const next = await f.start();
  const prompt = await f.waitForPrompt(1);
  const invalid = await prompt.call("search", {});
  assert.equal(invalid.result.isError, true);
  assert.equal((await prompt.call("search", { q: "fixture" })).result.isError, undefined);
  prompt.finish();
  await next.done;
  assert.equal(f.processes.length, 1);
  assert.deepEqual(f.toolCalls, [{ name: "search", arguments: { q: "fixture" } }]);
});
