import assert from "node:assert/strict";
import test from "node:test";
import { apply } from "../plugin.js";

const bindingPrefix = "digital.panos.sparkle-buzz-plugin/session/agy/";
const usagePrefix = "digital.panos.sparkle-buzz-plugin/usage/v1/";
const desktop1011 = { paging: false, listing: false, linkCheck: false };
const brain = "/home/test/.gemini/antigravity-cli/brain";
const owner = { key: "a".repeat(64), pubkey: "a".repeat(64) };
const secondCommunity = { ...owner, key: `${owner.key}@other.example` };
const secondAgent = { key: "b".repeat(64), pubkey: "b".repeat(64) };
const root = "c".repeat(64);
const id = (number) => `10000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const generated = (session) => `${brain}/${session}/.system_generated`;
const transcript = (session) => `${generated(session)}/logs/transcript.jsonl`;
const sidecar = (parent, child) => `${generated(parent)}/subagents/${child}.json`;
const date = "2026-12-01T10:00:00Z";
const recent = "2026-12-06T10:00:00Z";
const time = Date.parse(date);
const pageSize = 1024 * 1024;
const bytes = (text) => new TextEncoder().encode(text);
const plan = ({ at = date, step = 1, model = "gemini-3.1-pro-low", ...extra } = {}) => ({
  type: "PLANNER_RESPONSE", status: "DONE", step_index: step, created_at: at, model, ...extra,
});
const wake = (at = date) => ({ type: "USER_INPUT", step_index: 0, created_at: at, content: "Private prompt should stay local" });
const emit = (...rows) => rows.map((row) => JSON.stringify(row) + "\n").join("");
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};

function fixture(t, { readable = true, paging = true, listing = true, linkCheck = true, files = new Map(), overrides = {} } = {}) {
  const bindings = new Map(), starts = new Map(), calls = [], metadata = new Map();
  let registration, dispose;
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const never = () => assert.fail("Usage performed a write or started an agent");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    get length() { return bindings.size; },
    key: (index) => [...bindings.keys()][index], getItem: (key) => bindings.get(key), setItem: never, removeItem: never,
  } });
  t.after(async () => {
    await dispose();
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else delete globalThis.localStorage;
  });
  const contents = (path) => {
    if (!files.has(path)) throw new Error(`${path}: No such file`);
    return bytes(files.get(path));
  };
  const host = {
    spawn: never, serveMcp: never,
    resolveDirectory: async (path, { create }) => {
      assert.equal(create, false);
      calls.push(["dir", path]);
      return path.replace(/^~/, "/home/test");
    },
    readFile: async (path) => { calls.push(["whole", path]); return contents(path); },
    ...(linkCheck && { readLink: async () => null }),
    ...(paging && {
      stat: async (path) => ({ size: contents(path).length, fileId: path, mtimeMs: 1, ctimeMs: 1, ...metadata.get(path) }),
      readFilePage: async (path, start, end) => {
        calls.push(["page", path, start, end]);
        const data = contents(path);
        return { bytes: data.subarray(start, end), size: data.length };
      },
    }),
    ...(listing && {
      listEntries: async (path) => {
        calls.push(["list", path]);
        return [...files.keys()].filter((name) => name.startsWith(`${path}/`)).map((name) => name.slice(path.length + 1));
      },
      listFiles: async (directory, { suffix }) => [...files.keys()]
        .filter((path) => path.startsWith(`${directory}/`) && path.endsWith(suffix)).map((path) => ({ path })),
    }),
    ...overrides,
  };
  apply({ host, react: {}, effect: (fn) => { dispose = fn(); }, agents: {
    harness: Object.fromEntries(["conversation", "systemPrompt", "turnPrompt", "standalonePrompt", "tools", "reply"].map((name) => [name, never])),
    register: (spec) => { registration = spec; }, storage: { keys: () => [...starts.keys()], get: (key) => starts.get(key), set: never },
    ...(readable !== null && { conversationReads: (key) => ({ ownerReadable: (channel) => typeof readable === "function" ? readable(key, channel) : readable }) }),
  } });
  return {
    calls, files, metadata,
    reads: () => calls.splice(0).filter(([kind]) => kind === "page" || kind === "whole").map(([, path]) => path),
    bind(agent, session, place = `channel/${root}`, label = "#Owner title", at = time) {
      const key = bindingPrefix + JSON.stringify([agent.key, place]);
      bindings.set(key, JSON.stringify({ id: session, at, label, cwd: "/work", cursor: "opaque" }));
    },
    index(agent, session) {
      const at = Date.now();
      starts.set(`${usagePrefix}${agent.key}/${Math.floor(at / 86_400_000)}`, JSON.stringify([{ id: session, at }]));
    },
    log: (session, ...rows) => files.set(transcript(session), emit(...rows)),
    edge: (parent, child, patch = {}) => files.set(sidecar(parent, child), JSON.stringify({ conversationId: child, spawnStepIndex: 2, ...patch })),
    usage: (agent = owner, since = time, signal = new AbortController().signal) => registration.usage(agent, { since, signal }),
  };
}

test("reads bound active transcripts and folds verified descendants into one snapshot", async (t) => {
  const f = fixture(t);
  f.bind(owner, id(1));
  f.log(id(1), wake(), plan({ input_tokens: 792, output_tokens: 136, cache_read_tokens: 211, thinking: "Private trace" }));
  f.edge(id(1), id(2));
  f.edge(id(2), id(3));
  f.edge(id(1), id(3));
  f.log(id(2), plan({ at: recent, model: "gemini-3.1-flash-lite-preview", input_tokens: 0, output_tokens: 7 }));
  f.log(id(3), plan({ at: recent, model: "gemini-4-neon-high" }));
  const [snapshot] = await f.usage(owner, Date.parse(recent));
  assert.deepEqual(snapshot, {
    id: id(1), revision: snapshot.revision, gaps: [], startedAt: time, lastAt: Date.parse(recent),
    channelId: "channel", root, title: "#Owner title", observations: [
      { at: time, model: "gemini-3.1-pro-low", tokens: { input: 792, output: 136, cacheRead: 211 } },
      { at: Date.parse(recent), model: "gemini-3.1-flash-lite-preview", tokens: { input: 0, output: 7 } },
      { at: Date.parse(recent), model: "gemini-4-neon-high", tokens: {} },
    ],
  });
  assert.deepEqual(await f.usage(owner, Date.parse(recent) + 1), []);
  assert.equal((await f.usage())[0].revision, snapshot.revision);
  f.log(id(3), plan({ at: recent, model: "gemini-4-neon-high", output_tokens: 1 }));
  assert.notEqual((await f.usage())[0].revision, snapshot.revision);
});

test("warm trees reuse file contents across windows and return independent snapshots", async (t) => {
  const f = fixture(t);
  f.bind(owner, id(1));
  f.log(id(1), plan({ input_tokens: 7 }));
  for (const child of [id(2), id(3)]) {
    f.edge(id(1), child);
    f.log(child, plan({ at: recent, output_tokens: 5 }));
  }
  f.files.set(transcript(id(3)), f.files.get(transcript(id(3))) + "{");
  const cold = await f.usage();
  assert.match(cold[0].gaps.join(), /Unfinished transcript record/);
  assert.deepEqual(f.reads(), [transcript(id(1)), sidecar(id(1), id(2)), sidecar(id(1), id(3)), transcript(id(2)), transcript(id(3))]);
  const [warm, inclusive, excluded] = await Promise.all([f.usage(), f.usage(owner, Date.parse(recent)), f.usage(owner, Date.parse(recent) + 1)]);
  assert.deepEqual(warm, cold);
  assert.deepEqual(inclusive, cold);
  assert.deepEqual(excluded, []);
  warm[0].observations[0].tokens.input = 99;
  warm[0].observations[1].model = "edited";
  assert.equal(cold[0].observations[0].tokens.input, 7);
  assert.deepEqual(await f.usage(), cold);
  assert.deepEqual(f.reads(), []);
});

test("invalidates appended, rewritten, replaced, truncated and deleted transcripts", async (t) => {
  const f = fixture(t);
  const path = transcript(id(1));
  f.bind(owner, id(1));
  async function check(...expected) {
    const [snapshot] = await f.usage();
    assert.deepEqual(snapshot.observations.map(({ tokens }) => tokens.input), expected);
    assert.deepEqual(f.reads(), [path]);
    assert.deepEqual(await f.usage(), [snapshot]);
    assert.deepEqual(f.reads(), []);
  }
  const row = (n) => plan({ input_tokens: n });
  f.log(id(1), row(1));
  await check(1);
  const second = plan({ step: 2, input_tokens: 8 });
  f.log(id(1), row(1), second);
  await check(1, 8);
  const stat = {};
  f.metadata.set(path, stat);
  for (const [field, value, n] of [["mtimeMs", 2, 2], ["ctimeMs", 3, 3], ["fileId", "replacement", 4]]) {
    stat[field] = value;
    f.log(id(1), row(n), second);
    await check(n, 8);
  }
  f.log(id(1), row(5));
  await check(5);
  f.files.delete(path);
  const [missing] = await f.usage();
  assert.deepEqual(missing.observations, []);
  assert.match(missing.gaps.join(), /could not be read/);
  f.log(id(1), row(6));
  await check(6);
});

test("relists old trees and revalidates changed, removed and recreated edges", async (t) => {
  const f = fixture(t);
  const edge = sidecar(id(1), id(2));
  const read = () => f.usage(owner, Date.parse(recent));
  f.bind(owner, id(1));
  f.log(id(1), plan());
  f.log(id(2), plan({ at: recent, output_tokens: 8 }));
  assert.deepEqual(await read(), []);
  assert.deepEqual(f.reads(), [transcript(id(1))]);
  f.edge(id(1), id(2));
  const linked = await read();
  assert.equal(linked[0].observations.length, 2);
  assert.deepEqual(f.reads(), [edge, transcript(id(2))]);
  f.metadata.set(edge, { ctimeMs: 2 });
  f.edge(id(1), id(2), { conversationId: id(3) });
  const [invalid] = await f.usage();
  assert.equal(invalid.observations.length, 1);
  assert.match(invalid.gaps.join(), /could not be verified/);
  assert.deepEqual(f.reads(), [edge]);
  f.edge(id(1), id(2));
  assert.deepEqual(await read(), linked);
  assert.deepEqual(f.reads(), [edge]);
  f.files.delete(edge);
  assert.deepEqual(await read(), []);
  f.edge(id(1), id(2));
  assert.deepEqual(await read(), linked);
  assert.deepEqual(f.reads(), [edge]);
});

test("drops an edge replaced during verification and retries it on the next request", async (t) => {
  const edge = sidecar(id(1), id(2));
  let version = "original", replace = false;
  const f = fixture(t, { overrides: { stat: async (path) => {
    const fileId = path === edge ? version : path;
    if (path === edge && replace) version = "replacement";
    return { fileId, size: bytes(f.files.get(path)).length, mtimeMs: 1, ctimeMs: 1 };
  } } });
  f.bind(owner, id(1));
  f.log(id(1), plan());
  f.log(id(2), plan());
  f.edge(id(1), id(2));
  const cold = await f.usage();
  assert.equal(cold[0].observations.length, 2);
  f.reads();
  replace = true;
  const [changed] = await f.usage();
  assert.equal(changed.observations.length, 1);
  assert.match(changed.gaps.join(), /could not be verified/);
  assert.deepEqual(await f.usage(), cold);
  assert.deepEqual(f.reads(), [edge]);
});

test("evicts the oldest session while retaining recently reused parses", async (t) => {
  const f = fixture(t, { overrides: { listEntries: async () => [] } });
  async function visit(n) {
    f.bind(owner, id(n));
    f.log(id(n), plan());
    assert.equal((await f.usage())[0].id, id(n));
  }
  for (let n = 1; n <= 2048; n++) await visit(n);
  f.reads();
  await visit(1);
  await visit(2049);
  await visit(1);
  await visit(2);
  assert.deepEqual(f.reads(), [transcript(id(2049)), transcript(id(2))]);
});

test("warm reads refuse linked directories, transcripts and edges and recheck other memberships", async (t) => {
  let link;
  const f = fixture(t, { overrides: {
    resolveDirectory: async (path) => path === link ? "/outside" : path.replace(/^~/, "/home/test"),
    readLink: async (path) => path === link ? "/outside" : null,
  } });
  f.bind(owner, id(1));
  f.log(id(1), plan());
  f.edge(id(1), id(2));
  f.log(id(2), plan({ input_tokens: 9 }));
  const cold = await f.usage();
  assert.equal(cold[0].observations.length, 2);
  for (const path of [brain, generated(id(2)) + "/logs", transcript(id(2)), generated(id(1)) + "/subagents", sidecar(id(1), id(2))]) {
    link = path;
    const [blocked] = await f.usage();
    assert.ok(blocked.gaps.length);
    assert.equal(blocked.observations.length, link === brain ? 0 : 1);
    link = undefined;
    assert.deepEqual(await f.usage(), cold);
  }
  f.bind(secondCommunity, id(2));
  const [restricted] = await f.usage();
  assert.equal(restricted.observations.length, 1);
  assert.match(restricted.gaps.join(), /root session/);
  f.reads();
  assert.equal((await f.usage(secondCommunity))[0].observations[0].tokens.input, 9);
  assert.deepEqual(f.reads(), [transcript(id(2))]);
  f.index(secondAgent, id(1));
  assert.deepEqual(await f.usage(), []);
  assert.deepEqual(f.reads(), []);
});

test("retries transient failures and bypasses reuse without trustworthy metadata or path checks", async (t) => {
  let failed = true;
  const data = bytes(emit(plan()));
  let pages = 0;
  const f = fixture(t, { overrides: { readFilePage: async () => {
    pages++;
    if (failed) throw new Error("interrupted");
    return { bytes: data, size: data.length };
  } } });
  f.bind(owner, id(1));
  f.log(id(1), plan());
  assert.match((await f.usage())[0].gaps.join(), /could not be read/);
  failed = false;
  const recovered = await f.usage();
  assert.deepEqual(recovered[0].gaps, []);
  assert.deepEqual(await f.usage(), recovered);
  assert.equal(pages, 2);
  f.metadata.set(transcript(id(1)), { ctimeMs: undefined });
  assert.deepEqual(await f.usage(), recovered);
  assert.deepEqual(await f.usage(), recovered);
  assert.equal(pages, 4);
  await t.test("directory-only checks", async (t) => {
    const legacy = fixture(t, { listing: false, linkCheck: false });
    legacy.bind(owner, id(1));
    legacy.log(id(1), plan());
    await legacy.usage();
    await legacy.usage();
    assert.deepEqual(legacy.reads(), [transcript(id(1)), transcript(id(1))]);
  });
});

test("filters exact memberships, refuses protected agents before I/O, and ignores unbound transcripts", async (t) => {
  const f = fixture(t);
  for (const [index, agent] of [owner, secondCommunity, secondAgent].entries()) {
    f.bind(agent, id(index + 1));
    f.log(id(index + 1), plan({ input_tokens: index + 1 }));
  }
  f.log(id(4), { ...wake(), content: `<context>\nAgent: ${owner.key}\n</context>` }, plan());
  f.edge(id(1), id(2));
  await assert.rejects(f.usage({ ...owner, protection: {} }), /protected agents/);
  assert.deepEqual(await f.usage({ ...owner, pubkey: secondAgent.pubkey }), []);
  assert.deepEqual(f.calls, []);
  for (const [index, agent] of [owner, secondCommunity, secondAgent].entries()) {
    f.calls.length = 0;
    const [session, ...extra] = await f.usage(agent);
    assert.deepEqual(extra, []);
    assert.equal(session.id, id(index + 1));
    assert.equal(session.observations[0].tokens.input, index + 1);
    assert.deepEqual(f.calls.filter(([kind]) => kind === "page").map(([, path]) => path), [transcript(session.id)]);
    if (index === 0) assert.match(session.gaps.join(), /root session/);
  }
});

test("projects place and title only for the owner with confirmed channel access", async (t) => {
  let readable = true;
  const f = fixture(t, { readable: (key, channel) => {
    assert.equal(key, secondCommunity.key);
    assert.equal(channel, "channel");
    return readable;
  } });
  f.bind(secondCommunity, id(1));
  f.log(id(1), plan());
  const [visible] = await f.usage(secondCommunity);
  assert.equal(visible.title, "#Owner title");
  readable = false;
  const [hidden] = await f.usage(secondCommunity);
  assert.notEqual(hidden.revision, visible.revision);
  const { title, channelId, root: thread, revision, ...rest } = visible;
  assert.deepEqual(hidden, { ...rest, revision: hidden.revision });
  readable = undefined;
  assert.deepEqual(await f.usage(secondCommunity), [hidden]);
});

test("reports missing children, rejects malformed edges, and deduplicates conflicting trees", async (t) => {
  const f = fixture(t);
  f.bind(owner, id(1));
  f.bind(owner, id(2), "other-channel");
  f.log(id(1), plan());
  f.log(id(2), plan());
  f.edge(id(1), id(3));
  f.edge(id(1), "../escape");
  f.edge(id(1), id(5), { conversationId: "../../escape", logAbsoluteUri: "file:///outside" });
  f.edge(id(1), id(6));
  f.edge(id(2), id(6));
  f.log(id(6), plan({ input_tokens: 999 }));
  const [first, second] = await f.usage();
  assert.match(first.gaps.join(), /Subagent: Transcript could not be read/);
  assert.match(first.gaps.join(), /Subagent records could not be verified/);
  assert.match(first.gaps.join(), /multiple session trees/);
  assert.match(second.gaps.join(), /multiple session trees/);
  assert.equal(first.observations.length, 1);
  assert.equal(second.observations.length, 1);
  assert.equal(f.calls.filter(([, path]) => path === transcript(id(6))).length, 1);
  assert.equal(f.calls.some(([, path]) => /escape|outside/.test(path)), false);
});

test("Desktop 1.0.11 reads a transcript and verifies its child hint against the on-disk edge", async (t) => {
  const f = fixture(t, { ...desktop1011, readable: null });
  f.bind(owner, id(1));
  f.log(id(1), plan({ tool_calls: [{ name: "invoke_subagent" }] }), {
    type: "GENERIC", source: "MODEL", step_index: 2, created_at: date,
    content: `Created the following subagent:\n{\n  "conversationId": "${id(2)}",\n  "logAbsoluteUri": "file:///outside"\n}`,
  });
  f.edge(id(1), id(2));
  f.log(id(2), plan({ input_tokens: 10 }));
  const [snapshot] = await f.usage();
  assert.deepEqual(snapshot.gaps, []);
  assert.equal(snapshot.observations[1].tokens.input, 10);
  assert.equal(snapshot.channelId, undefined);
  assert.ok(f.calls.some(([kind, path]) => kind === "whole" && path === transcript(id(2))));
  assert.ok(f.calls.some(([kind, path]) => kind === "dir" && path === `${generated(id(1))}/subagents`));
  assert.ok(f.calls.every(([, path]) => !path.includes("outside")));
});

test("Desktop 1.0.11 reads bound and indexed transcripts with membership and owner checks", async (t) => {
  const f = fixture(t, { ...desktop1011, readable: (key) => key === owner.key });
  f.bind(owner, id(1));
  f.index(owner, id(2));
  f.bind(secondCommunity, id(3));
  f.log(id(2), plan({ input_tokens: 92 }));
  f.log(id(1), plan({ input_tokens: 91 }));
  f.log(id(3), plan({ input_tokens: 93 }));
  await assert.rejects(f.usage({ ...owner, protection: {} }), /protected agents/);
  assert.deepEqual(await f.usage({ ...owner, pubkey: secondAgent.pubkey }), []);
  assert.deepEqual(f.calls, []);
  const snapshots = await f.usage();
  assert.deepEqual(snapshots.map(({ id, channelId, observations }) => [id, channelId, observations[0].tokens.input]), [
    [id(1), "channel", 91], [id(2), undefined, 92],
  ]);
  assert.ok(snapshots.every(({ gaps }) => !gaps.length));
  assert.deepEqual(f.calls.filter(([kind]) => kind === "whole").map(([, path]) => path).sort(), [transcript(id(1)), transcript(id(2))]);
  const [other] = await f.usage(secondCommunity);
  assert.equal(other.observations[0].tokens.input, 93);
  assert.equal(other.channelId, undefined);
  assert.equal(other.title, undefined);
});

test("rejects a resolved brain directory outside the canonical home profile", async (t) => {
  for (const [label, profile] of [["paged", {}], ["Desktop 1.0.11", desktop1011]]) await t.test(label, async (t) => {
    const directories = [];
    const f = fixture(t, { ...profile, overrides: { resolveDirectory: async (path) => {
      directories.push(path);
      return path === "~" ? "/canonical/home" : "/outside/linked-brain";
    } } });
    f.bind(owner, id(1));
    const [snapshot] = await f.usage();
    assert.deepEqual(directories, ["~", "/canonical/home/.gemini/antigravity-cli/brain"]);
    assert.deepEqual(snapshot.observations, []);
    assert.match(snapshot.gaps.join(), /folder is unavailable or linked/);
    assert.deepEqual(f.calls, []);
  });
});

test("refuses linked logs and subagent directories on both Desktop host profiles", async (t) => {
  for (const [label, profile] of [["paged", {}], ["Desktop 1.0.11", desktop1011]]) await t.test(label, async (t) => {
    const linkedLogs = `${generated(id(1))}/logs`;
    const linkedSubagents = `${generated(id(2))}/subagents`;
    const f = fixture(t, { ...profile, overrides: { resolveDirectory: async (path) =>
      path === linkedLogs || path === linkedSubagents ? "/outside/linked-directory" : path.replace(/^~/, "/home/test") } });
    f.bind(owner, id(1), "first");
    f.bind(owner, id(2), "second");
    f.log(id(1), plan({ input_tokens: 91 }));
    f.log(id(2), plan({ input_tokens: 16 }));
    f.log(id(3), plan({ input_tokens: 87 }));
    f.edge(id(2), id(3));
    const [linked, parent] = await f.usage();
    assert.deepEqual(linked.observations, []);
    assert.deepEqual(parent.observations.map(({ tokens }) => tokens.input), [16]);
    assert.match(linked.gaps.join(), /could not be read/);
    assert.match(parent.gaps.join(), /Subagent records could not be verified/);
    assert.ok(f.calls.every(([, path]) => ![linkedSubagents, transcript(id(1)), sidecar(id(2), id(3)), transcript(id(3))].includes(path)));
  });
});

test("refuses linked transcripts and subagent records before reading them", async (t) => {
  for (const paging of [true, false]) await t.test(paging ? "paged" : "whole-file", async (t) => {
    const linkedTranscript = transcript(id(1)), linkedEdge = sidecar(id(2), id(3));
    const f = fixture(t, { paging, overrides: { readLink: async (path) =>
      path === linkedTranscript || path === linkedEdge ? "/outside/target" : null } });
    f.bind(owner, id(1), "first");
    f.bind(owner, id(2), "second");
    f.log(id(1), plan({ input_tokens: 91 }));
    f.log(id(2), plan({ input_tokens: 16 }));
    f.log(id(3), plan({ input_tokens: 87 }));
    f.edge(id(2), id(3));
    const [linked, parent] = await f.usage();
    assert.deepEqual(linked.observations, []);
    assert.deepEqual(parent.observations.map(({ tokens }) => tokens.input), [16]);
    assert.match(linked.gaps.join(), /could not be read/);
    assert.match(parent.gaps.join(), /Subagent records could not be verified/);
    assert.equal(f.calls.some(([, path]) => [linkedTranscript, linkedEdge, transcript(id(3))].includes(path)), false);
  });
});

test("uses a link-skipping native listing for whole-file reads when readLink is unavailable", async (t) => {
  const direct = transcript(id(1));
  const f = fixture(t, { paging: false, listing: false, linkCheck: false, overrides: {
    listFiles: async (directory) => direct.startsWith(`${directory}/`) ? [{ path: direct }] : [],
  } });
  f.bind(owner, id(1), "first");
  f.bind(owner, id(2), "second");
  f.log(id(1), plan({ input_tokens: 12 }));
  f.log(id(2), plan({ input_tokens: 98 }));
  const [verified, unverified] = await f.usage();
  assert.deepEqual(verified.observations.map(({ tokens }) => tokens.input), [12]);
  assert.deepEqual(unverified.observations, []);
  assert.match(unverified.gaps.join(), /could not be read/);
  assert.deepEqual(f.calls.filter(([kind]) => kind === "whole"), [["whole", direct]]);
});

test("paginates across UTF-8 boundaries and keeps known records before a truncated tail", async (t) => {
  const files = new Map();
  const f = fixture(t, { files });
  f.bind(owner, id(1));
  const prefix = emit(wake());
  // Place the first byte of a multibyte model label at the end of page one.
  const first = JSON.stringify(plan({ model: "🛋", input_tokens: 3 }));
  const pad = pageSize - 1 - bytes(prefix + first.slice(0, first.indexOf("🛋"))).length;
  files.set(transcript(id(1)), `${prefix}${"\n".repeat(pad)}${first}\n{"type":`);
  const [snapshot] = await f.usage();
  assert.deepEqual(snapshot.observations, [{ at: time, model: "🛋", tokens: { input: 3 } }]);
  assert.match(snapshot.gaps.join(), /Unfinished transcript record/);
  assert.equal(f.calls.filter(([kind]) => kind === "page").length, 2);
});

test("keeps complete records after an oversized line and before an interrupted page", async (t) => {
  const first = emit(plan({ input_tokens: 7 }));
  const twoPages = bytes(first + "\n".repeat(pageSize - first.length) + emit(plan({ step: 2, input_tokens: 31 })));
  const idWithOversizedLine = id(2);
  const oversized = `${"a".repeat(pageSize + 1)}\n${emit(plan({ input_tokens: 61 }))}`;
  const data = (path) => path === transcript(idWithOversizedLine) ? bytes(oversized) : twoPages;
  const f = fixture(t, { overrides: {
    stat: async (path) => ({ size: data(path).length, fileId: path }),
    readFilePage: async (path, start, end) => {
      if (path === transcript(id(1)) && start > 0) throw new Error("Native read interrupted");
      const source = data(path);
      return { bytes: source.subarray(start, end), size: source.length };
    },
  } });
  f.bind(owner, id(1), "first");
  f.bind(owner, idWithOversizedLine, "second");
  const [interrupted, limited] = await f.usage();
  assert.deepEqual(interrupted.observations.map(({ tokens }) => tokens.input), [7]);
  assert.match(interrupted.gaps.join(), /could not be read/);
  assert.deepEqual(limited.observations.map(({ tokens }) => tokens.input), [61]);
  assert.match(limited.gaps.join(), /line limit/);
});

test("bounds oversized transcripts on paged and 50 MiB fallback hosts", async (t) => {
  await t.test("paged size from stat", async (t) => {
    const f = fixture(t, { overrides: { stat: async () => ({ size: 129 * pageSize, fileId: "over" }) } });
    f.bind(owner, id(1));
    const [snapshot] = await f.usage();
    assert.match(snapshot.gaps.join(), /size limit/);
    assert.equal(f.calls.some(([kind]) => kind === "page"), false);
  });
  await t.test("legacy native error", async (t) => {
    const f = fixture(t, { ...desktop1011, overrides: { readFile: async (path) => { throw new Error(`${path} is larger than 50 MB`); } } });
    f.bind(owner, id(1));
    const [snapshot] = await f.usage();
    assert.match(snapshot.gaps.join(), /size limit/);
    assert.deepEqual(snapshot.observations, []);
  });
});

test("discards a replaced or shortened transcript without mixing pages", async (t) => {
  for (const change of ["fileId", "size", "mtimeMs"]) await t.test(change, async (t) => {
    const data = bytes(emit(plan({ input_tokens: 9 })));
    const before = { size: data.length, fileId: "first", mtimeMs: 1 };
    const after = { ...before, [change]: change === "fileId" ? "next" : 2 };
    let stats = 0;
    const f = fixture(t, { overrides: {
      stat: async () => stats++ ? after : before,
      readFilePage: async () => ({ bytes: data, size: data.length }),
    } });
    f.bind(owner, id(1));
    const [snapshot] = await f.usage();
    assert.deepEqual(snapshot.observations, []);
    assert.match(snapshot.gaps.join(), /changed during the read/);
  });
});

test("aborts a pending host page and keeps native reads bounded across usage requests", async (t) => {
  const stalled = deferred(), entered = deferred();
  let active = 0, max = 0, received = 0;
  const data = bytes(emit(plan()));
  const f = fixture(t, { overrides: {
    stat: async () => ({ size: data.length, fileId: "same" }),
    readFilePage: async () => {
      active++;
      max = Math.max(active, max);
      if (++received === 4) entered.resolve();
      await stalled.promise;
      active--;
      return { bytes: data, size: data.length };
    },
  } });
  for (let i = 1; i <= 8; i++) f.bind(owner, id(i), `channel-${i}`);
  const controller = new AbortController();
  const cancelled = f.usage(owner, time, controller.signal);
  await entered.promise;
  const second = f.usage();
  controller.abort(new Error("Leave Usage"));
  await assert.rejects(cancelled, { message: "Leave Usage" });
  assert.equal(active, 4);
  stalled.resolve();
  assert.equal((await second).length, 8);
  assert.equal(max, 4);
});
