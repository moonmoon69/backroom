/**
 * Adapter contract tests against a mocked transport (HTTP reads, the WebSocket RPC for commands): request shapes,
 * auth handling, protocol negotiation and response mapping, in the shapes T3's Orchestrator V2 serves.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { HttpT3Adapter } from "../src/adapter/http.ts";
import { memberStatus, statusLine } from "../src/runtime/status.ts";
import { REQUESTED_SCOPES, exchangePairingCredential, missingScopeMessage, parsePairingUrl, sameT3Host } from "../src/adapter/auth.ts";
import { T3CommandRejected, T3OutcomeUnknown, T3ProtocolMismatch, T3ScopeMissing, T3Unavailable, backgroundOf, isPullRequestWatch, openRequests, runForMessage } from "../src/adapter/types.ts";

interface Recorded {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
}

function mockFetch(routes: Record<string, (recorded: Recorded) => { status: number; body: unknown }>) {
  const calls: Recorded[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const recorded: Recorded = {
      url,
      method: init?.method ?? "GET",
      headers: Object.fromEntries(Object.entries((init?.headers as Record<string, string>) ?? {})),
      body: typeof init?.body === "string" ? init.body : init?.body ? String(init.body) : null,
    };
    calls.push(recorded);
    const path = new URL(url).pathname;
    const key = `${recorded.method} ${path}`;
    const handler = routes[key] ?? routes[`${recorded.method} *`];
    if (!handler) return new Response("not found", { status: 404 });
    const result = handler(recorded);
    return new Response(typeof result.body === "string" ? result.body : JSON.stringify(result.body), {
      status: result.status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

/**
 * An RPC socket that answers each request frame from a handler, as T3's WebSocket RPC does (Effect RPC, JSON frames).
 * A handler that returns a promise answers when it settles; `closed` counts the sockets closed. A handler that throws
 * is refused with its message, or with the error it carries as `rpcError`.
 */
function mockSocket(handlers: Record<string, (payload: any) => unknown> = {}) {
  const frames: Array<{ tag: string; payload: any; url: string }> = [];
  const sockets = { opened: 0, closed: 0 };
  class Socket {
    private readonly listeners = new Map<string, Array<(event: any) => void>>();
    readonly url: string;
    constructor(url: string) {
      this.url = url;
      sockets.opened += 1;
      queueMicrotask(() => this.emit("open", {}));
    }
    addEventListener(type: string, listener: (event: any) => void): void {
      this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
    }
    private emit(type: string, event: unknown): void {
      for (const listener of this.listeners.get(type) ?? []) listener(event);
    }
    send(data: string): void {
      const frame = JSON.parse(data) as { id: string; tag: string; payload: unknown };
      frames.push({ tag: frame.tag, payload: frame.payload, url: this.url });
      const answer = (exit: unknown) => this.emit("message", { data: JSON.stringify({ _tag: "Exit", requestId: frame.id, exit }) });
      const failure = (error: unknown) => ({ _tag: "Failure", cause: [{ _tag: "Fail", error: (error as { rpcError?: unknown }).rpcError ?? { _tag: "OrchestrationV2DispatchCommandError", message: (error as Error).message } }] });
      queueMicrotask(() => {
        let value: unknown;
        try {
          value = handlers[frame.tag]?.(frame.payload) ?? null;
        } catch (error) {
          answer(failure(error));
          return;
        }
        if (value instanceof Promise) value.then((late) => answer({ _tag: "Success", value: late ?? null }), (error) => answer(failure(error)));
        else answer({ _tag: "Success", value });
      });
    }
    close(): void {
      sockets.closed += 1;
      this.emit("close", {});
    }
  }
  return { Socket, frames, sockets };
}

const ENVIRONMENT = { environmentId: "env", label: "box", serverVersion: "0.0.46-nightly.20261003.2610", orchestrationProtocolVersion: 2 };
const base = {
  "GET /.well-known/t3/environment": () => ({ status: 200, body: ENVIRONMENT }),
  "POST /api/auth/websocket-ticket": () => ({ status: 200, body: { ticket: "tk" } }),
};

const RUN = "run:thread:thread-1:ordinal:1";
const threadShell = {
  createdBy: "user", creationSource: "web", id: "thread-1", projectId: "proj", title: "t", providerInstanceId: "codex",
  modelSelection: { instanceId: "codex", model: "gpt-6-sol" }, runtimeMode: "full-access", interactionMode: "default", branch: null, worktreePath: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "thread-1" }, forkedFrom: null, activeProviderThreadId: null,
  // T3's shell status is the latest run's: a message queued behind the running run makes it "queued".
  latestRunId: "run:thread:thread-1:ordinal:2", activeRunId: RUN, activityRunStatus: "running", status: "queued", lastError: null,
  pendingRuntimeRequest: { id: "req-2", kind: "user_input", createdAt: "2026-10-03T00:00:02.000Z" }, latestVisibleMessage: null, latestUserMessageAt: "2026-10-03T00:00:00.000Z",
  hasActionableProposedPlan: false, pendingBackgroundTasks: [], itemCount: 3, visibleItemCount: 3, createdAt: "2026-10-03T00:00:00.000Z", updatedAt: "2026-10-03T00:00:02.000Z",
  archivedAt: null, settledOverride: null, settledAt: null, deletedAt: null,
};
const shell = {
  schemaVersion: 2,
  snapshotSequence: 10,
  projects: [{ id: "proj", title: "demo", workspaceRoot: "/tmp/demo", defaultModelSelection: { instanceId: "codex", model: "gpt-6-sol" }, scripts: [] }],
  threads: [threadShell],
  archivedThreads: [{ ...threadShell, id: "thread-old", archivedAt: "2026-10-01T00:00:00.000Z", status: "completed", activeRunId: null, activityRunStatus: null, pendingRuntimeRequest: null }],
};
/** The shell as T3 0.0.46 serves it over HTTP and in its subscribeShell snapshot: the active shell, no archived threads. */
const activeShell = { ...shell, archivedThreads: [] };
/** T3's archived shell, as getArchivedShellSnapshot answers it: the archived threads as `threads`. */
const archivedShell = { schemaVersion: 2, snapshotSequence: 10, projects: shell.projects, threads: shell.archivedThreads };

test("a message is dispatched over the RPC socket with the contract's fields; every request names the protocol", async () => {
  const { fetchImpl, calls } = mockFetch(base);
  const { Socket, frames } = mockSocket({ "orchestration.dispatchCommand": () => ({ sequence: 11 }) });
  const adapter = new HttpT3Adapter({ baseUrl: "http://t3.local:3773/", accessToken: "secret-token", fetchImpl, webSocketImpl: Socket });
  await adapter.sendMessage({ commandId: "cmd-1", threadId: "thread-1", messageId: "msg-1", text: "hello", modelSelection: { instanceId: "codex", model: "gpt-6-sol" }, titleSeed: "sol1: hello", mode: { type: "start" } });
  const frame = frames[0]!;
  assert.equal(frame.tag, "orchestration.dispatchCommand");
  assert.deepEqual(frame.payload, {
    type: "message.dispatch", createdBy: "user", creationSource: "web", commandId: "cmd-1", threadId: "thread-1", messageId: "msg-1", text: "hello", attachments: [],
    modelSelection: { instanceId: "codex", model: "gpt-6-sol" }, titleSeed: "sol1: hello", dispatchMode: { type: "start_immediately" },
  });
  const socketUrl = new URL(frame.url);
  assert.deepEqual([socketUrl.protocol, socketUrl.pathname, socketUrl.searchParams.get("wsTicket"), socketUrl.searchParams.get("orchestrationProtocol")], ["ws:", "/ws", "tk", "2"]);
  for (const call of calls) {
    assert.equal(call.headers.authorization, "Bearer secret-token");
    assert.equal(call.headers["x-t3-orchestration-protocol"], "2");
  }
  // Queued behind the active run, or steered into it: the same command with another dispatch mode.
  await adapter.sendMessage({ commandId: "cmd-2", threadId: "thread-1", messageId: "msg-2", text: "later", mode: { type: "queue" } });
  await adapter.sendMessage({ commandId: "cmd-3", threadId: "thread-1", messageId: "msg-3", text: "also", mode: { type: "steer", runId: RUN } });
  assert.deepEqual(frames.slice(1).map((f) => f.payload.dispatchMode), [{ type: "queue_after_active" }, { type: "steer_active", targetRunId: RUN }]);
  assert.equal(calls.filter((c) => c.url.endsWith("/api/auth/websocket-ticket")).length, 1, "commands share one socket");
  adapter.close();
});

test("the shared socket stays open while a command waits for T3, and closes after a quiet spell once it is answered", async () => {
  // T3 under load answers a settle after 300 ms; the quiet spell is 100 ms. The socket used to close 100 ms after the
  // call started, failing a settle T3 then applied.
  const { fetchImpl } = mockFetch(base);
  const slow = () => new Promise((resolve) => setTimeout(() => resolve({ sequence: 12 }), 300));
  const { Socket, frames, sockets } = mockSocket({ "orchestration.dispatchCommand": slow });
  const adapter = new HttpT3Adapter({ baseUrl: "http://t3.local:3773", accessToken: "tok", fetchImpl, webSocketImpl: Socket, requestTimeoutMs: 2000, commandLinkIdleMs: 100 });
  const first = adapter.setThreadLifecycle({ commandId: "cmd-a", threadId: "thread-1", action: "settle" });
  await new Promise((resolve) => setTimeout(resolve, 50));
  const second = adapter.setThreadLifecycle({ commandId: "cmd-b", threadId: "thread-old", action: "archive" });
  await Promise.all([first, second]);
  assert.deepEqual(frames.map((f) => [f.payload.type, f.payload.threadId]), [["thread.settle", "thread-1"], ["thread.archive", "thread-old"]]);
  assert.deepEqual(sockets, { opened: 1, closed: 0 }, "one socket, still open right after the answers");
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(sockets, { opened: 1, closed: 1 }, "closed after the quiet spell");
  adapter.close();
});

test("a command T3 never answers, and every other one waiting on the socket its limit drops, are unknown, not failed; a refusal stays a refusal", async () => {
  // Dispatches wait twice the request limit: 200 ms here. thread-1's settle is never answered; thread-old's archive is
  // applied by T3, whose answer would come after the drop; thread-busy's is refused at once.
  const { fetchImpl } = mockFetch(base);
  const { Socket, sockets } = mockSocket({
    "orchestration.dispatchCommand": (payload: { threadId: string }) => {
      if (payload.threadId === "thread-busy") throw new Error("thread is busy");
      if (payload.threadId === "thread-1") return new Promise(() => {});
      if (payload.threadId === "thread-old") return new Promise((resolve) => setTimeout(() => resolve({ sequence: 13 }), 400));
      return { sequence: 14 };
    },
  });
  const adapter = new HttpT3Adapter({ baseUrl: "http://t3.local:3773", accessToken: "tok", fetchImpl, webSocketImpl: Socket, requestTimeoutMs: 100 });
  const never = adapter.setThreadLifecycle({ commandId: "cmd-a", threadId: "thread-1", action: "settle" }).catch((error: unknown) => error);
  await new Promise((resolve) => setTimeout(resolve, 50));
  const applied = adapter.setThreadLifecycle({ commandId: "cmd-b", threadId: "thread-old", action: "archive" }).catch((error: unknown) => error);
  const refused = await adapter.setThreadLifecycle({ commandId: "cmd-c", threadId: "thread-busy", action: "settle" }).catch((error: unknown) => error);
  assert.ok(refused instanceof T3CommandRejected && !(refused instanceof T3OutcomeUnknown), String(refused));
  const [first, second] = await Promise.all([never, applied]);
  assert.ok(first instanceof T3OutcomeUnknown, String(first));
  assert.match((first as Error).message, /timed out after \d+ms/);
  assert.ok(second instanceof T3OutcomeUnknown, `the call waiting when the socket was dropped: ${String(second)}`);
  assert.match((second as Error).message, /connection closed before T3 answered/);
  assert.ok(second instanceof T3Unavailable, "still an outage for callers that resend with the same IDs");
  assert.equal(sockets.opened, 1);
  await adapter.setThreadLifecycle({ commandId: "cmd-d", threadId: "thread-2", action: "settle" });
  assert.equal(sockets.opened, 2, "the next command opens a new socket");
  adapter.close();

  // Nothing was sent when the socket cannot be had at all: that is an outage, not an unknown outcome.
  const down = new HttpT3Adapter({ baseUrl: "http://t3.local:3773", accessToken: "tok", fetchImpl: mockFetch({ ...base, "POST /api/auth/websocket-ticket": () => ({ status: 503, body: {} }) }).fetchImpl, webSocketImpl: Socket, requestTimeoutMs: 100 });
  const unsent = await down.setThreadLifecycle({ commandId: "cmd-e", threadId: "thread-1", action: "settle" }).catch((error: unknown) => error);
  assert.ok(unsent instanceof T3Unavailable && !(unsent instanceof T3OutcomeUnknown), String(unsent));
  down.close();
});

test("images are stored in T3 first, and the message names the stored attachments", async () => {
  const { fetchImpl } = mockFetch(base);
  const stored = [{ type: "image", id: "att-1", name: "shot.png", mimeType: "image/png", sizeBytes: 3 }];
  const { Socket, frames } = mockSocket({ "assets.persistChatAttachments": () => ({ attachments: stored }), "orchestration.dispatchCommand": () => ({ sequence: 1 }) });
  const adapter = new HttpT3Adapter({ baseUrl: "http://t3.local:3773", accessToken: "tok", fetchImpl, webSocketImpl: Socket });
  await adapter.sendMessage({ commandId: "c", threadId: "thread-1", messageId: "m", text: "look", images: [{ name: "shot.png", mimeType: "image/png", sizeBytes: 3, dataUrl: "data:image/png;base64,AAAA" }], mode: { type: "start" } });
  assert.deepEqual(frames.map((f) => f.tag), ["assets.persistChatAttachments", "orchestration.dispatchCommand"]);
  assert.deepEqual(frames[0]!.payload, { threadId: "thread-1", messageId: "m", attachments: [{ type: "image", name: "shot.png", mimeType: "image/png", sizeBytes: 3, dataUrl: "data:image/png;base64,AAAA" }] });
  assert.deepEqual(frames[1]!.payload.attachments, stored);
  adapter.close();
});

test("a thread is launched with its workspace and, when given, its first message; other commands use V2's names", async () => {
  const { fetchImpl } = mockFetch({ ...base, "GET /api/orchestration/shell": () => ({ status: 200, body: shell }) });
  const projection = { thread: { ...threadShell, id: "t", branch: "payments/sol1", worktreePath: "/wt/payments-sol1" }, runs: [], messages: [], turnItems: [], runtimeRequests: [] };
  const { Socket, frames } = mockSocket({ "orchestration.launchThread": () => ({ threadId: "t", projection, resumed: false }), "orchestration.dispatchCommand": () => ({ sequence: 1 }), "projects.mutate": () => ({}) });
  const adapter = new HttpT3Adapter({ baseUrl: "http://t3.local:3773", accessToken: "tok", fetchImpl, webSocketImpl: Socket });
  const launched = await adapter.launchThread({
    commandId: "c", threadId: "t", projectId: "proj", title: "room · sol1", modelSelection: { instanceId: "codex", model: "gpt-6-sol" }, runtimeMode: "full-access", interactionMode: "default",
    workspace: { type: "worktree", baseRef: "main", branch: "payments/sol1" },
  });
  assert.deepEqual(frames[0]!.payload, {
    commandId: "c", creationSource: "web", threadId: "t", projectId: "proj", title: "room · sol1", modelSelection: { instanceId: "codex", model: "gpt-6-sol" }, runtimeMode: "full-access", interactionMode: "default",
    workspaceStrategy: { type: "worktree", baseRef: "main", branch: "payments/sol1" },
  });
  assert.deepEqual([launched.id, launched.status, launched.branch, launched.worktreePath], ["t", "idle", "payments/sol1", "/wt/payments-sol1"]);
  await adapter.interruptRun({ commandId: "c1", threadId: "thread-1", runId: RUN });
  await adapter.interruptRun({ commandId: "c2", threadId: "thread-1", runId: null });
  await adapter.respondApproval({ commandId: "c3", threadId: "thread-1", requestId: "req-1", decision: "accept" });
  await adapter.respondUserInput({ commandId: "c4", threadId: "thread-1", requestId: "req-2", answers: { "Proceed?": "yes" } });
  await adapter.dismissUserInput({ commandId: "c5", threadId: "thread-1", requestId: "req-2" });
  await adapter.setThreadModel({ commandId: "c6", threadId: "thread-1", modelSelection: { instanceId: "codex", model: "gpt-6-astra" } });
  await adapter.setRuntimeMode({ commandId: "c7", threadId: "thread-1", runtimeMode: "approval-required" });
  await adapter.setThreadLifecycle({ commandId: "c8", threadId: "thread-1", action: "unsettle" });
  await adapter.createProject({ commandId: "c9", projectId: "p2", title: "new", workspaceRoot: "~/new", createIfMissing: true });
  assert.deepEqual(frames.slice(1).map((f) => [f.tag, f.payload.type]), [
    ["orchestration.dispatchCommand", "run.interrupt"],
    ["orchestration.dispatchCommand", "run.interrupt"],
    ["orchestration.dispatchCommand", "runtime-request.respond"],
    ["orchestration.dispatchCommand", "runtime-request.respond"],
    ["orchestration.dispatchCommand", "thread.user-input.dismiss"],
    ["orchestration.dispatchCommand", "thread.model-selection.set"],
    ["orchestration.dispatchCommand", "thread.runtime-mode.set"],
    ["orchestration.dispatchCommand", "thread.unsettle"],
    ["projects.mutate", "project.create"],
  ]);
  assert.equal(frames[2]!.payload.runId, RUN, "no run named: the thread's active run");
  assert.deepEqual([frames[3]!.payload.decision, frames[4]!.payload.answers, frames[8]!.payload.reason], ["accept", { "Proceed?": "yes" }, "user"]);
  assert.deepEqual(frames[9]!.payload, { type: "project.create", commandId: "c9", projectId: "p2", title: "new", workspaceRoot: "~/new", createWorkspaceRootIfMissing: true });
  adapter.close();
});

test("after a stop T3 took, the approval the stopped run was held on is answered with its own cancel: T3 leaves it pending on a Codex run", async (t) => {
  // As T3 0.1.12 showed it: run.interrupt and thread.stop end a Codex run and leave its command approval pending, and
  // T3 then refuses to settle the thread ("is waiting on an approval or question"); the approval's cancel resolves it.
  const ENDED = "run:thread:thread-1:ordinal:0";
  const item = (requestId: string, runId: string, fields: Record<string, unknown> = {}) => ({ id: `item-${requestId}`, threadId: "thread-1", runId, nodeId: `node-${requestId}`, ordinal: 1, status: "completed", title: null, startedAt: "2026-10-03T00:00:01.000Z", completedAt: null, updatedAt: "2026-10-03T00:00:01.000Z", type: "approval_request", requestId, requestKind: "command", prompt: "rm -rf scratch", ...fields });
  const request = (id: string, kind = "command") => ({ id, nodeId: `node-${id}`, kind, status: "pending", responseCapability: { type: "live" }, createdAt: "2026-10-03T00:00:02.000Z", resolvedAt: null });
  const run = (id: string, ordinal: number, status: string) => ({ id, threadId: "thread-1", ordinal, providerInstanceId: "codex", modelSelection: { instanceId: "codex", model: "gpt-6-sol" }, userMessageId: `msg-${ordinal}`, status, queuePosition: null, requestedAt: "2026-10-03T00:00:00.000Z", startedAt: "2026-10-03T00:00:00.500Z", completedAt: null, checkpointId: null });
  const projection = {
    thread: { ...threadShell },
    runs: [run(ENDED, 0, "interrupted"), run(RUN, 1, "interrupted")],
    messages: [],
    turnItems: [
      item("held", RUN),
      item("earlier", ENDED),
      item("form", RUN, { requestKind: "mcp-elicitation", options: [{ decision: "accept", label: "Approve" }, { decision: "decline", label: "Decline" }] }),
      { ...item("question", RUN), type: "user_input_request", questions: [], responseMode: "live" },
    ],
    runtimeRequests: [request("held"), request("earlier"), request("form", "mcp-elicitation"), request("question", "user_input")],
  };
  let readable = true;
  // Reads still to show the approval pending before T3 is seen to have cancelled it itself; null: it stays pending.
  let pendingReads: number | null = null;
  let reads = 0;
  const read = () => {
    reads += 1;
    const cancelled = pendingReads !== null && pendingReads-- <= 0;
    const requests = cancelled ? projection.runtimeRequests.map((r) => (r.id === "held" ? { ...r, status: "cancelled" } : r)) : projection.runtimeRequests;
    return { status: 200, body: { snapshotSequence: 10 + reads, projection: { ...projection, runtimeRequests: requests } } };
  };
  const { fetchImpl } = mockFetch({
    ...base,
    "GET /api/orchestration/shell": () => ({ status: 200, body: shell }),
    "GET /api/orchestration/threads/thread-1/bounded": () => (readable ? read() : { status: 503, body: { error: "unavailable" } }),
  });
  let refuse: string[] = [];
  const { Socket, frames } = mockSocket({
    "orchestration.dispatchCommand": (payload: { type: string }) => {
      if (refuse.includes(payload.type)) throw new Error(payload.type === "run.interrupt" ? `Run ${RUN} is not interruptible.` : "Runtime request held is cancelled.");
      return { sequence: 11 };
    },
  });
  const warned = t.mock.method(console, "warn", () => {});
  const adapter = new HttpT3Adapter({ baseUrl: "http://t3.local:3773", accessToken: "tok", fetchImpl, webSocketImpl: Socket });
  const sent = () => frames.splice(0).map((f) => [f.payload.type, f.payload.requestId ?? f.payload.runId ?? null, f.payload.decision ?? null]);

  await adapter.interruptRun({ commandId: "c1", threadId: "thread-1", runId: RUN });
  assert.deepEqual(sent(), [["run.interrupt", RUN, null], ["runtime-request.respond", "held", "cancel"]], "the stopped run's approvals that offer cancel; a question is not an approval");

  // Stop everything stops the run the shell names as active: another run's approval is not its to answer.
  await adapter.controlThread({ commandId: "c2", threadId: "thread-1", control: { type: "thread.stop" } });
  assert.deepEqual(sent(), [["thread.stop", null, null], ["runtime-request.respond", "held", "cancel"]]);

  // A stop T3 refuses is refused as before, and nothing is answered.
  refuse = ["run.interrupt"];
  await assert.rejects(adapter.interruptRun({ commandId: "c3", threadId: "thread-1", runId: RUN }), (error: unknown) => error instanceof T3CommandRejected && /is not interruptible/.test(error.message));
  assert.deepEqual(sent().map((f) => f[0]), ["run.interrupt"]);

  assert.equal(warned.mock.callCount(), 0);

  // T3 cancelled the approval itself meanwhile (a Claude run's) and refuses the cancel: nothing is left, nothing said.
  refuse = ["runtime-request.respond"];
  pendingReads = 1;
  await adapter.interruptRun({ commandId: "c4a", threadId: "thread-1", runId: RUN });
  assert.deepEqual(sent().map((f) => f[0]), ["run.interrupt", "runtime-request.respond"]);
  assert.equal(warned.mock.callCount(), 0);

  // T3 refuses the cancel and the approval is still pending: the stop is done, and what it left is said in the log.
  pendingReads = null;
  await adapter.interruptRun({ commandId: "c4", threadId: "thread-1", runId: RUN });
  assert.deepEqual(sent().map((f) => f[0]), ["run.interrupt", "runtime-request.respond"]);
  assert.equal(warned.mock.callCount(), 1);
  assert.match(String(warned.mock.calls[0]!.arguments[0]), new RegExp(`an approval left by the stop of run ${RUN} was not cancelled: .*Runtime request held is cancelled`));

  // The thread cannot be read after the stop: the stop went out and is done, and the log says so.
  refuse = [];
  readable = false;
  await adapter.interruptRun({ commandId: "c5", threadId: "thread-1", runId: RUN });
  await adapter.controlThread({ commandId: "c6", threadId: "thread-1", control: { type: "thread.stop" } });
  assert.deepEqual(sent().map((f) => f[0]), ["run.interrupt", "thread.stop"]);
  assert.equal(warned.mock.callCount(), 3);
  adapter.close();
});

test("a thread launched into a new worktree without a first message is returned once T3 has made the worktree", async () => {
  // T3 answers the launch as soon as the thread exists; the worktree is recorded on it a moment later.
  let reads = 0;
  const fresh = { ...threadShell, id: "t", status: "idle", activeRunId: null, activityRunStatus: null, latestRunId: null, pendingRuntimeRequest: null, branch: "payments/sol1" };
  const { fetchImpl } = mockFetch({
    ...base,
    "GET /api/orchestration/shell": () => {
      reads += 1;
      return { status: 200, body: { ...shell, threads: [{ ...fresh, worktreePath: reads >= 3 ? "/wt/payments-sol1" : null }] } };
    },
  });
  const { Socket } = mockSocket({ "orchestration.launchThread": () => ({ threadId: "t", projection: { thread: { ...fresh, worktreePath: null }, runs: [] }, resumed: false }) });
  const adapter = new HttpT3Adapter({ baseUrl: "http://t3.local:3773", accessToken: "tok", fetchImpl, webSocketImpl: Socket, worktreePollMs: 5 });
  const launch = { commandId: "c", threadId: "t", projectId: "proj", title: "room · sol1", modelSelection: { instanceId: "codex", model: "gpt-6-sol" }, runtimeMode: "full-access" as const, interactionMode: "default" as const };
  const launched = await adapter.launchThread({ ...launch, workspace: { type: "worktree", baseRef: "main", branch: "payments/sol1" } });
  assert.deepEqual([launched.worktreePath, reads], ["/wt/payments-sol1", 3]);
  // With a first message the thread is returned at once: its run waits for the workspace in T3.
  reads = 0;
  const started = await adapter.launchThread({ ...launch, commandId: "c2", workspace: { type: "worktree", baseRef: "main" }, initialMessage: { messageId: "m", text: "go" } });
  assert.deepEqual([started.worktreePath, reads], [null, 0]);
  adapter.close();
});

test("shell snapshot maps projects and thread shells: the active run's status, the pending request, archived threads apart", async () => {
  // T3's HTTP shell lists no archived threads (it builds the active shell only): they are read over the RPC.
  const { fetchImpl, calls } = mockFetch({ ...base, "GET /api/orchestration/shell": () => ({ status: 200, body: activeShell }) });
  const { Socket, frames } = mockSocket({ "orchestration.getArchivedShellSnapshot": () => archivedShell });
  const adapter = new HttpT3Adapter({ baseUrl: "http://t3.local:3773", accessToken: "tok", fetchImpl, webSocketImpl: Socket, shellCacheMs: 10_000 });
  const projects = await adapter.listProjects();
  assert.deepEqual(projects, [{ id: "proj", title: "demo", workspaceRoot: "/tmp/demo", defaultModelSelection: { instanceId: "codex", model: "gpt-6-sol" }, defaultThreadEnvMode: null }]);
  const thread = await adapter.getThreadShell("thread-1");
  assert.deepEqual([thread?.status, thread?.activeRunId, thread?.latestRunId], ["running", RUN, "run:thread:thread-1:ordinal:2"], "the status is the active run's, not the queued one's");
  assert.deepEqual(thread?.pendingRequest, { id: "req-2", kind: "user_input", createdAt: "2026-10-03T00:00:02.000Z" });
  assert.deepEqual((await adapter.listThreads()).map((t) => t.id), ["thread-1"]);
  // T3 keeps listing a question the agent went on without after its run ended; with no run in progress nothing waits.
  const done = adapter["toShell"]({ ...threadShell, status: "completed", activeRunId: null, activityRunStatus: null });
  assert.deepEqual([done.status, done.pendingRequest], ["completed", null]);
  assert.deepEqual((await adapter.listArchivedThreads()).map((t) => t.id), ["thread-old"]);
  assert.deepEqual((await adapter.listArchivedThreads()).map((t) => t.id), ["thread-old"]);
  assert.deepEqual(frames.map((f) => f.tag), ["orchestration.getArchivedShellSnapshot"], "the archived shells are cached like the shell");
  assert.equal(calls.filter((c) => c.url.endsWith("/api/orchestration/shell")).length, 1, "shell snapshot is cached within a tick");
  const catalog = await adapter.listCatalog();
  assert.ok(catalog.some((c) => c.instanceId === "codex" && c.model === "gpt-6-sol" && c.source === "observed"));
  adapter.close();
});

test("shell reads: callers while one is in flight share it, and a slow read is reused for twice its duration (the live service's 144 reads in 42 s)", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  let reads = 0;
  let fail = false;
  const held: Array<() => void> = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const path = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url).pathname;
    if (path === "/.well-known/t3/environment") return new Response(JSON.stringify(ENVIRONMENT), { status: 200 });
    if (path !== "/api/orchestration/shell") return new Response("not found", { status: 404 });
    reads += 1;
    // T3 answers when the test lets it: the read takes as long as the test moves the clock meanwhile.
    await new Promise<void>((resolve) => held.push(resolve));
    if (fail) throw new TypeError("fetch failed (simulated)");
    return new Response(JSON.stringify(shell), { status: 200 });
  }) as typeof fetch;
  const settle = async () => {
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  const answer = async (afterMs: number) => {
    await settle();
    assert.equal(held.length, 1, "one shell read waits on T3");
    t.mock.timers.tick(afterMs);
    held.shift()!();
    await settle();
  };
  // The default cache (750 ms), as the live service runs it.
  const adapter = new HttpT3Adapter({ baseUrl: "http://t3.local:3773", accessToken: "tok", fetchImpl });

  // 1. Twenty callers while T3 takes 5 s to answer: one read, and every caller gets its snapshot.
  const callers = Array.from({ length: 20 }, (_, i) => (i % 2 ? adapter.listThreads().then((threads) => threads.map((x) => x.id)) : adapter.getThreadShell("thread-1").then((x) => [x?.id])));
  await answer(5_000);
  assert.deepEqual(new Set((await Promise.all(callers)).flat()), new Set(["thread-1"]));
  assert.equal(reads, 1, "callers during a read share it");

  // 2. That read took 5 s: its snapshot serves for 10 s from when it started, not 750 ms.
  t.mock.timers.tick(4_900); // 9.9 s after the read started
  await adapter.listThreads();
  await adapter.listProjects();
  assert.equal(reads, 1, "a slow read is reused for twice its duration");
  t.mock.timers.tick(200); // 10.1 s
  const fresh = adapter.listThreads();
  await answer(0);
  await fresh;
  assert.equal(reads, 2, "past twice the read's duration it is read again");

  // 3. A fast read brings the cache back to 750 ms.
  t.mock.timers.tick(700);
  await adapter.listThreads();
  assert.equal(reads, 2);
  t.mock.timers.tick(100);
  const third = adapter.listThreads();
  await answer(0);
  await third;
  assert.equal(reads, 3);

  // 4. A failed read is shared too, cached nowhere: every caller gets the error, and the next call reads again.
  fail = true;
  t.mock.timers.tick(1_000);
  const failing = [adapter.listThreads(), adapter.listThreads(), adapter.getThreadShell("thread-1")].map((x) => x.then(() => "ok", (error: unknown) => error instanceof T3Unavailable));
  await answer(0);
  assert.deepEqual(await Promise.all(failing), [true, true, true]);
  assert.equal(reads, 4);
  fail = false;
  const after = adapter.listThreads();
  await answer(0);
  assert.deepEqual((await after).map((x) => x.id), ["thread-1"]);
  assert.equal(reads, 5);
});

test("shell reads after a command: a read in flight when the command went out is neither shared nor cached", async () => {
  let reads = 0;
  let title = "v1";
  const held: Array<() => void> = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const path = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url).pathname;
    if (path === "/.well-known/t3/environment") return new Response(JSON.stringify(ENVIRONMENT), { status: 200 });
    if (path === "/api/auth/websocket-ticket") return new Response(JSON.stringify({ ticket: "tk" }), { status: 200 });
    if (path !== "/api/orchestration/shell") return new Response("not found", { status: 404 });
    reads += 1;
    // What T3 serves is fixed when the read starts; it answers when the test lets it.
    const body = { ...shell, threads: [{ ...threadShell, title }] };
    await new Promise<void>((resolve) => held.push(resolve));
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
  const settle = async () => {
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  const { Socket } = mockSocket({ "orchestration.dispatchCommand": () => ({ sequence: 12 }) });
  const adapter = new HttpT3Adapter({ baseUrl: "http://t3.local:3773", accessToken: "tok", fetchImpl, webSocketImpl: Socket, shellCacheMs: 60_000 });
  const before = adapter.getThreadShell("thread-1");
  await settle();
  title = "v2";
  await adapter.setThreadTitle({ commandId: "cmd-title", threadId: "thread-1", title: "v2" });
  const after = adapter.getThreadShell("thread-1");
  await settle();
  assert.equal(reads, 2, "the caller after the command reads again instead of sharing the read in flight");
  held.shift()!(); // the read from before the command lands first
  assert.equal((await before)?.title, "v1");
  held.shift()!();
  assert.equal((await after)?.title, "v2");
  assert.equal((await adapter.getThreadShell("thread-1"))?.title, "v2", "the cache holds the read made after the command");
  assert.equal(reads, 2);
  // A read from before the next command lands after the read made after it: it does not replace the cache.
  const slow = adapter["shell"](true);
  await settle();
  title = "v3";
  await adapter.setThreadTitle({ commandId: "cmd-title-2", threadId: "thread-1", title: "v3" });
  const fresh = adapter.getThreadShell("thread-1");
  await settle();
  assert.equal(reads, 4);
  held.splice(1, 1)[0]!(); // the read made after the command
  assert.equal((await fresh)?.title, "v3");
  held.shift()!(); // the one from before it, landing late
  await slow;
  assert.equal((await adapter.getThreadShell("thread-1"))?.title, "v3", "the late pre-command read did not replace the cache");
  assert.equal(reads, 4);
  adapter.close();
});

test("thread detail: runs by the message that started them or was steered into them, and requests with what they ask", async () => {
  const item = (ordinal: number, runId: string, fields: Record<string, unknown>) => ({ id: `item-${ordinal}`, threadId: "thread-1", runId, nodeId: `node-${ordinal}`, providerThreadId: null, providerTurnId: null, nativeItemRef: null, parentItemId: null, ordinal, status: "completed", title: null, startedAt: "2026-10-03T00:00:01.000Z", completedAt: "2026-10-03T00:00:01.000Z", updatedAt: "2026-10-03T00:00:01.000Z", ...fields });
  const message = (id: string, role: string, runId: string, text: string, createdBy = "user") => ({ id, threadId: "thread-1", runId, nodeId: null, role, text, attachments: [], streaming: false, createdAt: "2026-10-03T00:00:00.000Z", updatedAt: "2026-10-03T00:00:00.000Z", createdBy, creationSource: "web" });
  const run = (ordinal: number, userMessageId: string, status: string) => ({ id: `run:thread:thread-1:ordinal:${ordinal}`, threadId: "thread-1", ordinal, providerInstanceId: "codex", modelSelection: { instanceId: "codex", model: "gpt-6-sol" }, userMessageId, status, queuePosition: status === "queued" ? 1 : null, requestedAt: "2026-10-03T00:00:00.000Z", startedAt: status === "queued" ? null : "2026-10-03T00:00:00.500Z", completedAt: null, checkpointId: null });
  const request = (id: string, kind: string, status: string, capability: string) => ({ id, nodeId: `node-${id}`, providerTurnId: null, nativeRequestRef: null, kind, status, responseCapability: { type: capability }, createdAt: "2026-10-03T00:00:02.000Z", resolvedAt: status === "pending" ? null : "2026-10-03T00:00:03.000Z", ...(status === "resolved" && kind !== "user_input" ? { decision: "accept" } : {}) });
  const projection = {
    thread: { ...threadShell },
    runs: [run(1, "msg-1", "running"), run(2, "msg-3", "queued")],
    messages: [message("msg-1", "user", RUN, "hi"), message("msg-2", "user", RUN, "also this"), message("assistant:1", "assistant", RUN, "partial", "agent"), message("msg-3", "user", "run:thread:thread-1:ordinal:2", "next")],
    turnItems: [
      item(1000001, RUN, { type: "user_message", messageId: "msg-1", text: "hi", attachments: [], inputIntent: "turn_start", createdBy: "user", creationSource: "web" }),
      item(1000002, RUN, { type: "approval_request", requestId: "req-1", requestKind: "command", prompt: "npm test" }),
      item(1000003, RUN, { type: "user_message", messageId: "msg-2", text: "also this", attachments: [], inputIntent: "steer", createdBy: "user", creationSource: "web" }),
      item(1000004, RUN, { type: "user_input_request", requestId: "req-2", questions: [{ id: "Proceed?", header: "Confirm", question: "Proceed?", options: [{ label: "yes", description: "Proceed" }] }], responseMode: "message" }),
      item(1000005, RUN, { type: "mystery_item" }),
    ],
    runtimeRequests: [request("req-1", "command", "resolved", "live"), request("req-2", "user_input", "pending", "message"), request("req-3", "dynamic_tool_call", "pending", "live")],
    nodes: [], attempts: [], subagents: [], providerSessions: [], providerTurns: [], plans: [], checkpoints: [], checkpointScopes: [], contextHandoffs: [], contextTransfers: [], visibleTurnItems: [],
    providerThreads: [{ id: "pt", driver: "codex", providerInstanceId: "codex", status: "active", nativeThreadRef: { driver: "codex", nativeId: "codex-session-1", strength: "strong" }, pendingBackgroundTasks: [], contextUsage: { usedTokens: 1000, maxTokens: 258000 }, createdAt: "2026-10-03T00:00:00.000Z", updatedAt: "2026-10-03T00:00:00.000Z" }],
    updatedAt: "2026-10-03T00:00:02.000Z",
  };
  const { fetchImpl, calls } = mockFetch({
    ...base,
    "GET /api/orchestration/shell": () => ({ status: 200, body: shell }),
    "GET /api/orchestration/threads/thread-1": () => ({ status: 200, body: { snapshotSequence: 10, projection } }),
    "GET /api/orchestration/threads/thread-1/bounded": () => ({ status: 200, body: { snapshotSequence: 10, projection, historyCursor: "c", hasMoreHistory: true, latestLocalTurnOrdinal: 1 } }),
    "GET /api/orchestration/threads/missing": () => ({ status: 404, body: { error: "not found" } }),
  });
  const adapter = new HttpT3Adapter({ baseUrl: "http://t3.local:3773", accessToken: "tok", fetchImpl });
  const loaded = await adapter.getThreadDetail("thread-1");
  assert.ok(loaded);
  assert.deepEqual([loaded.shell.status, loaded.shell.activeRunId, loaded.partial], ["running", RUN, false]);
  assert.equal(runForMessage(loaded, "msg-1")?.id, RUN, "the run a message started");
  assert.equal(runForMessage(loaded, "msg-2")?.id, RUN, "the run a message was steered into");
  assert.deepEqual([runForMessage(loaded, "msg-3")?.status, runForMessage(loaded, "nope")], ["queued", null]);
  assert.deepEqual(loaded.runtimeRequests.map((r) => [r.id, r.type, r.status, r.responseMode, r.runId, r.prompt ?? r.questions[0]?.question]), [
    ["req-1", "approval", "resolved", "live", RUN, "npm test"],
    ["req-2", "user-input", "pending", "message", RUN, "Proceed?"],
  ]);
  assert.deepEqual(loaded.turnItems.at(-1), { id: "item-1000005", runId: RUN, nodeId: "node-1000005", providerTurnId: null, ordinal: 1000005, status: "completed", title: null, startedAt: "2026-10-03T00:00:01.000Z", completedAt: "2026-10-03T00:00:01.000Z", updatedAt: "2026-10-03T00:00:01.000Z", type: "other", itemType: "mystery_item" }, "an item type Backroom does not read is kept by name");
  assert.equal(loaded.providerThreads[0]?.nativeId, "codex-session-1");
  assert.deepEqual(openRequests(loaded).map((r) => r.id), ["req-2"], "a question asked in message mode waits while its run is active");
  // The run ends without the answer (Codex goes on): nothing is waiting, whatever T3 still lists as pending.
  const ended = { ...loaded, runs: loaded.runs.map((r) => (r.id === RUN ? { ...r, status: "completed" as const } : r)) };
  assert.deepEqual(openRequests(ended), []);
  const bounded = await adapter.getThreadDetail("thread-1", { bounded: true });
  assert.ok(calls.some((c) => c.url.endsWith("/api/orchestration/threads/thread-1/bounded")));
  assert.equal(bounded?.partial, true, "a bounded read says when T3 holds older history");
  assert.equal(await adapter.getThreadDetail("missing"), null);
});

test("thread detail: T3's watch of a pull request is listed beside the provider thread's tasks, named as T3's shell names it, and never during a run", async () => {
  const run = (status: string) => ({ id: RUN, threadId: "thread-1", ordinal: 1, providerInstanceId: "codex", modelSelection: { instanceId: "codex", model: "gpt-6-sol" }, userMessageId: "msg-1", status, queuePosition: null, requestedAt: "2026-10-03T00:00:00.000Z", startedAt: "2026-10-03T00:00:00.500Z", completedAt: status === "completed" ? "2026-10-03T00:00:01.000Z" : null, checkpointId: null });
  const link = (number: number, fields: Record<string, unknown>) => ({ host: "GitHub.com", repository: "Example-Org/shop", number, url: `https://github.com/example-org/shop/pull/${number}`, source: "created", snapshot: { state: "open" }, ...fields });
  const watch = { startedAt: "2026-10-03T00:00:01.000Z", headSha: "b270406", failedChecks: [], passed: false, passedChecks: [] };
  const command = { taskId: "bnkojxfme", kind: "command", description: "Rerun the gate" };
  let projection: Record<string, unknown> = {};
  const build = (status: string, providerTasks: unknown[], pullRequests: unknown[]) => ({
    thread: { ...threadShell, activeProviderThreadId: "pt", pullRequests },
    runs: [run(status)], messages: [], turnItems: [], runtimeRequests: [], nodes: [], attempts: [], subagents: [], providerSessions: [], providerTurns: [], plans: [], checkpoints: [], checkpointScopes: [], contextHandoffs: [], contextTransfers: [], visibleTurnItems: [],
    providerThreads: [{ id: "pt", driver: "codex", providerInstanceId: "codex", status: "idle", nativeThreadRef: null, pendingBackgroundTasks: providerTasks, contextUsage: null, createdAt: "2026-10-03T00:00:00.000Z", updatedAt: "2026-10-03T00:00:01.000Z" }],
    updatedAt: "2026-10-03T00:00:01.000Z",
  });
  const { fetchImpl } = mockFetch({ ...base, "GET /api/orchestration/shell": () => ({ status: 200, body: shell }), "GET /api/orchestration/threads/thread-1": () => ({ status: 200, body: { snapshotSequence: 10, projection } }) });
  const adapter = new HttpT3Adapter({ baseUrl: "http://t3.local:3773", accessToken: "tok", fetchImpl });
  const tasks = async () => (await adapter.getThreadDetail("thread-1"))!.shell.pendingBackgroundTasks;
  // Watched #59 is a monitor after the harness's own task; merged #58 has no watch; #60's watch is dismissed with its stack.
  const links = [link(58, { snapshot: { state: "merged" } }), link(59, { watch }), link(60, { source: "stack-dismissed", watch })];
  projection = build("completed", [command], links);
  const WATCHING = { taskId: "pull-request-watch:github.com/example-org/shop#59", kind: "monitor", description: "Watching pull request #59", childThreadId: null };
  assert.deepEqual(await tasks(), [{ ...command, childThreadId: null }, WATCHING]);
  assert.equal(backgroundOf({ pendingBackgroundTasks: await tasks() }), "working");
  // The watch alone: monitoring, as the members panel words it; the provider thread's empty list hides nothing.
  projection = build("completed", [], links);
  assert.deepEqual(await tasks(), [WATCHING]);
  assert.equal(backgroundOf({ pendingBackgroundTasks: await tasks() }), "monitoring");
  assert.ok(isPullRequestWatch(WATCHING) && !isPullRequestWatch(command));
  // During a run T3 lists nothing in the background, the watch included.
  projection = build("running", [command], links);
  assert.deepEqual(await tasks(), []);
  adapter.close();
});

test("thread detail: the commands T3's row lists after a failed run are the detail's, though the provider thread lists none (Canvas · Sol)", async () => {
  const failed = { id: RUN, threadId: "thread-1", ordinal: 1, providerInstanceId: "codex", modelSelection: threadShell.modelSelection, userMessageId: "msg-1", status: "failed", queuePosition: null, requestedAt: "2026-10-03T00:00:00.000Z", startedAt: "2026-10-03T00:00:00.500Z", completedAt: "2026-10-03T00:00:01.000Z", checkpointId: null };
  const commands = [{ taskId: "exec-1", kind: "command", description: "node browser-repl.mjs", childThreadId: null }, { taskId: "exec-2", kind: "command", description: "python3 run.py", childThreadId: null }];
  const row = { ...threadShell, activeRunId: null, activityRunStatus: "failed", status: "failed", latestRunId: RUN, lastError: "at capacity", pendingRuntimeRequest: null, pendingBackgroundTasks: commands };
  const projection = {
    thread: { ...threadShell, activeProviderThreadId: "pt", pullRequests: [] },
    runs: [failed], messages: [], turnItems: [], runtimeRequests: [], nodes: [], attempts: [], subagents: [], providerSessions: [], providerTurns: [], plans: [], checkpoints: [], checkpointScopes: [], contextHandoffs: [], contextTransfers: [], visibleTurnItems: [],
    providerThreads: [{ id: "pt", driver: "codex", providerInstanceId: "codex", status: "idle", nativeThreadRef: null, pendingBackgroundTasks: [], contextUsage: null, createdAt: "2026-10-03T00:00:00.000Z", updatedAt: "2026-10-03T00:00:01.000Z" }],
  };
  const { fetchImpl } = mockFetch({ ...base, "GET /api/orchestration/shell": () => ({ status: 200, body: { ...shell, threads: [row] } }), "GET /api/orchestration/threads/thread-1": () => ({ status: 200, body: { snapshotSequence: 10, projection } }) });
  const adapter = new HttpT3Adapter({ baseUrl: "http://t3.local:3773", accessToken: "tok", fetchImpl });
  const detail = (await adapter.getThreadDetail("thread-1"))!;
  assert.deepEqual(detail.shell.pendingBackgroundTasks.map((task) => task.taskId), ["exec-1", "exec-2"]);
  assert.equal(backgroundOf(detail.shell), "working");
  assert.equal(statusLine("sol", memberStatus(detail, null)), '[T3 status of @sol: still running: background task "node browser-repl.mjs", background task "python3 run.py"]', "the status line on its posts names them, not idle");
  adapter.close();
});

test("thread detail: a pull-request watch is not background work for a queued or rolled-back latest run", async (t) => {
  for (const status of ["queued", "rolled_back"]) await t.test(status, async () => {
    const completed = { id: RUN, threadId: "thread-1", ordinal: 1, userMessageId: "msg-1", status: "completed", queueHeld: false, requestedAt: "2026-10-03T00:00:00.000Z", startedAt: "2026-10-03T00:00:00.500Z", completedAt: "2026-10-03T00:00:01.000Z", providerInstanceId: "codex", modelSelection: threadShell.modelSelection };
    const projection = {
      thread: { ...threadShell, activeProviderThreadId: "pt", pullRequests: [{ host: "github.com", repository: "demo/demo", number: 7, source: "created", watch: { startedAt: "2026-10-03T00:00:01.000Z" } }] },
      runs: [completed, { ...completed, id: "run:thread:thread-1:ordinal:2", ordinal: 2, userMessageId: "msg-2", status, startedAt: null, completedAt: null }],
      messages: [], turnItems: [], runtimeRequests: [], nodes: [], attempts: [], subagents: [], providerSessions: [], providerTurns: [], plans: [], checkpoints: [], checkpointScopes: [], contextHandoffs: [], contextTransfers: [], visibleTurnItems: [],
      providerThreads: [{ id: "pt", driver: "codex", providerInstanceId: "codex", status: "idle", pendingBackgroundTasks: [] }],
    };
    const { fetchImpl } = mockFetch({ ...base, "GET /api/orchestration/shell": () => ({ status: 200, body: shell }), "GET /api/orchestration/threads/thread-1": () => ({ status: 200, body: { snapshotSequence: 10, projection } }) });
    const adapter = new HttpT3Adapter({ baseUrl: "http://t3.local:3773", accessToken: "tok", fetchImpl });
    t.after(() => adapter.close());
    assert.deepEqual((await adapter.getThreadDetail("thread-1"))!.shell.pendingBackgroundTasks, []);
  });
});

test("a server on another orchestration protocol is refused with what to do, and can still be asked for its version", async () => {
  const { fetchImpl } = mockFetch({
    ...base,
    // A V1 server: no protocol version in its descriptor, and a shell of another shape.
    "GET /.well-known/t3/environment": () => ({ status: 200, body: { environmentId: "env", label: "box", serverVersion: "0.0.45-nightly.20261002.2595" } }),
    "GET /api/orchestration/shell": () => ({ status: 200, body: { snapshotSequence: 1, projects: [], threads: [] } }),
  });
  const { Socket, frames } = mockSocket({ "server.getConfig": () => ({ environment: { serverVersion: "0.0.45-nightly.20261002.2595", capabilities: { serverSelfUpdate: "boot-service" } }, providers: [] }) });
  const adapter = new HttpT3Adapter({ baseUrl: "http://t3.local:3773", accessToken: "tok", fetchImpl, webSocketImpl: Socket });
  const mismatch = (error: unknown) => error instanceof T3ProtocolMismatch && error instanceof T3Unavailable && /speaks orchestration protocol 1; Backroom needs protocol 2/.test(error.message) && /Update T3/.test(error.message);
  await assert.rejects(adapter.listThreads(), mismatch);
  await assert.rejects(adapter.getThreadDetail("thread-1"), mismatch);
  await assert.rejects(adapter.sendMessage({ commandId: "c", threadId: "thread-1", messageId: "m", text: "x", mode: { type: "start" } }), mismatch);
  assert.equal(frames.length, 0, "no command reaches a server that would misread it");
  assert.deepEqual([(await adapter.versions()).serverVersion, (await adapter.versions()).selfUpdate], ["0.0.45-nightly.20261002.2595", "boot-service"], "its version and update path are still read, so it can be updated from here");
  adapter.close();
});

test("401/403 and network failures are T3Unavailable; 4xx rejections are T3CommandRejected", async () => {
  const { fetchImpl } = mockFetch({
    ...base,
    "GET /api/orchestration/shell": () => ({ status: 401, body: { error: "unauthorized" } }),
  });
  const { Socket } = mockSocket({
    "orchestration.dispatchCommand": () => {
      throw new Error("Run run:nope is not interruptible.");
    },
  });
  const adapter = new HttpT3Adapter({ baseUrl: "http://t3.local:3773", accessToken: "expired", fetchImpl, webSocketImpl: Socket });
  await assert.rejects(adapter.listThreads(), (error: unknown) => error instanceof T3Unavailable && /pair Backroom again/.test(error.message));
  // T3 refuses a command with its reason; the adapter passes the reason on.
  await assert.rejects(
    adapter.interruptRun({ commandId: "c", threadId: "t", runId: "run:nope" }),
    (error: unknown) => error instanceof T3CommandRejected && /T3 refused orchestration.dispatchCommand: Run run:nope is not interruptible\./.test(error.message),
  );
  adapter.close();
  const offline = new HttpT3Adapter({
    baseUrl: "http://t3.local:3773",
    accessToken: "tok",
    fetchImpl: (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch,
  });
  await assert.rejects(offline.describe(), (error: unknown) => error instanceof T3Unavailable);
});

test("pairing URL parsing and the RFC 8693 token exchange request", async () => {
  const parsed = parsePairingUrl("http://192.168.1.10:3773/pair?token=abc123");
  assert.deepEqual(parsed, { baseUrl: "http://192.168.1.10:3773", credential: "abc123" });
  assert.throws(() => parsePairingUrl("http://192.168.1.10:3773/pair"), /does not contain a token/);
  const { fetchImpl, calls } = mockFetch({
    "POST /oauth/token": () => ({ status: 200, body: { access_token: "issued", issued_token_type: "urn:ietf:params:oauth:token-type:access_token", token_type: "Bearer", expires_in: 3600, scope: "orchestration:read orchestration:operate" } }),
  });
  const auth = await exchangePairingCredential(parsed.baseUrl, parsed.credential, fetchImpl);
  const call = calls[0]!;
  assert.equal(call.headers["content-type"], "application/x-www-form-urlencoded");
  const form = new URLSearchParams(call.body!);
  assert.equal(form.get("grant_type"), "urn:ietf:params:oauth:grant-type:token-exchange");
  assert.equal(form.get("subject_token"), "abc123");
  assert.equal(form.get("subject_token_type"), "urn:t3:params:oauth:token-type:environment-bootstrap");
  assert.equal(form.get("requested_token_type"), "urn:ietf:params:oauth:token-type:access_token");
  assert.equal(form.get("scope"), REQUESTED_SCOPES);
  assert.equal(auth.accessToken, "issued");
  assert.equal(auth.tokenType, "Bearer");
  assert.ok(auth.expiresAt && Date.parse(auth.expiresAt) > Date.now());
});

test("Backroom asks T3 for exactly the scopes its calls need, and nothing broader", () => {
  // T3's RPC_REQUIRED_SCOPES (0.1.10): server.updateProvider, provider.install.start and server.updateSettings with
  // an empty patch providers:manage,
  // server.updateServer environment:maintain, server.getUsageSummary diagnostics:read, filesystem.browse
  // filesystem:read; every other call Backroom makes (provider.install.subscribe included) needs orchestration:read or
  // orchestration:operate.
  assert.equal(REQUESTED_SCOPES, "orchestration:read orchestration:operate providers:manage environment:maintain diagnostics:read filesystem:read");
});

test("a call T3 refuses for a permission Backroom's pairing lacks says, in one sentence, to pair again and how", async () => {
  // T3's refusal as it answers it: requiredScope is the permission's legacy parent, requiredPermission the one missing.
  const refusal = (permission: string, parent: string) => () => {
    throw Object.assign(new Error("refused"), {
      rpcError: { _tag: "EnvironmentAuthorizationError", message: `The authenticated token is missing required scope: ${permission}.`, requiredScope: parent, requiredPermission: permission },
    });
  };
  const { fetchImpl } = mockFetch(base);
  const { Socket } = mockSocket({
    "server.updateServer": refusal("environment:maintain", "orchestration:operate"),
    "server.updateProvider": refusal("providers:manage", "orchestration:operate"),
    "server.updateSettings": refusal("providers:manage", "orchestration:operate"),
    "server.getConfig": () => ({ providers: [{ instanceId: "grok", driver: "grok", enabled: false }] }),
    "filesystem.browse": refusal("filesystem:read", "orchestration:read"),
    "orchestration.dispatchCommand": () => {
      throw new Error("Run run:nope is not interruptible.");
    },
  });
  const adapter = new HttpT3Adapter({ baseUrl: "http://t3.local:3773", accessToken: "tok", fetchImpl, webSocketImpl: Socket });
  const sentence =
    'Backroom\'s pairing with T3 does not allow this (it lacks the "environment:maintain" permission): run `t3 pair` on T3\'s machine and paste the link it prints into the T3 panel (the T3 button at the top of the overview) to pair again.';
  assert.equal(missingScopeMessage("environment:maintain"), sentence);
  const refused = await adapter.updateServer({ targetVersion: "0.0.47", continueRunningThreads: false }).catch((error: unknown) => error);
  assert.ok(refused instanceof T3ScopeMissing && refused instanceof T3CommandRejected, String(refused));
  assert.equal(refused.scope, "environment:maintain");
  assert.equal(refused.message, sentence);
  await assert.rejects(adapter.updateHarness({ instanceId: "claudeAgent", driver: "claudeAgent" }), (error: unknown) => error instanceof T3ScopeMissing && error.message === missingScopeMessage("providers:manage"));
  await assert.rejects(adapter.setProviderEnabled({ instanceId: "grok", enabled: true }), (error: unknown) => error instanceof T3ScopeMissing && error.scope === "providers:manage");
  await assert.rejects(adapter.browseFolders("/home/"), (error: unknown) => error instanceof T3ScopeMissing && error.scope === "filesystem:read");
  // Any other refusal is passed on as T3 gave it.
  await assert.rejects(adapter.interruptRun({ commandId: "c", threadId: "t", runId: "run:nope" }), (error: unknown) => error instanceof T3CommandRejected && !(error instanceof T3ScopeMissing));
  adapter.close();
});

test("an update T3 refuses says why in T3's words, for T3 itself and for a harness", async () => {
  // Both errors cross the wire as their tag and a reason, with no message.
  const refusal = (rpcError: unknown) => () => {
    throw Object.assign(new Error("refused"), { rpcError });
  };
  const { fetchImpl } = mockFetch(base);
  const { Socket } = mockSocket({
    "server.getConfig": () => ({ providers: [{ instanceId: "codex", driver: "codex", enabled: true, versionAdvisory: { status: "behind_latest", updateCommand: "codex update", canUpdate: true } }] }),
    "server.updateServer": refusal({ _tag: "ServerSelfUpdateError", reason: "The running service launcher cannot update safely. Update manually on the server." }),
    "server.updateProvider": refusal({ _tag: "ServerProviderUpdateError", provider: "codex", reason: "npm is not installed." }),
  });
  const adapter = new HttpT3Adapter({ baseUrl: "http://t3.local:3773", accessToken: "tok", fetchImpl, webSocketImpl: Socket });
  await assert.rejects(adapter.updateServer({ targetVersion: "0.1.18", continueRunningThreads: false }), { message: "T3 refused server.updateServer: The running service launcher cannot update safely. Update manually on the server." });
  await assert.rejects(adapter.updateHarness({ instanceId: "codex", driver: "codex" }), { message: "T3 refused server.updateProvider: npm is not installed." });
  adapter.close();
});

test("a provider is turned on and off by upserting its instance, and the rest of a stored instance survives both", async () => {
  // T3 0.1.12 as the scratch T3 answered: the upsert replaces the stored instance whole, and getConfig shows the change.
  const stored: Record<string, Record<string, unknown>> = {
    cursor: { driver: "cursor", enabled: true, displayName: "Cursor (work)", accentColor: "#123456", environment: [{ name: "CURSOR_HOME", value: "/srv/cursor" }], config: { binaryPath: "/opt/cursor-agent" } },
    // Stored, but a driver this T3 no longer lists.
    retired: { driver: "retired", enabled: false },
  };
  const listed = ["claudeAgent", "cursor"];
  const providers = () => listed.map((instanceId) => ({ instanceId, driver: instanceId, enabled: stored[instanceId]?.enabled ?? instanceId === "claudeAgent" }));
  const { fetchImpl } = mockFetch(base);
  const { Socket, frames } = mockSocket({
    "server.getConfig": () => ({ providers: providers(), settings: { providerInstances: structuredClone(stored) } }),
    "server.updateSettings": (payload) => {
      const mutation = payload.providerInstanceMutation;
      stored[mutation.instanceId] = mutation.instance;
      return { providerInstances: stored };
    },
  });
  const adapter = new HttpT3Adapter({ baseUrl: "http://t3.local:3773", accessToken: "tok", fetchImpl, webSocketImpl: Socket });
  assert.equal((await adapter.listProviders()).find((p) => p.instanceId === "cursor")?.enabled, true, "read once, so the write must not go by the cache");
  // Changed in T3 after that read: a write from the cached read would send the old colour back.
  stored.cursor!.accentColor = "#654321";
  listed.push("grok");
  const before = structuredClone(stored.cursor);

  await adapter.setProviderEnabled({ instanceId: "cursor", enabled: false });
  assert.deepEqual(frames.filter((f) => f.tag === "server.updateSettings").at(-1)?.payload, { patch: {}, providerInstanceMutation: { operation: "upsert", instanceId: "cursor", instance: { ...before, enabled: false } } });
  assert.equal((await adapter.listProviders()).find((p) => p.instanceId === "cursor")?.enabled, false, "the cached config is dropped after the write");
  await adapter.setProviderEnabled({ instanceId: "cursor", enabled: true });
  assert.deepEqual(stored.cursor, before, "a disable then an enable leaves the stored instance as it was");

  // A provider on T3's defaults has no stored instance: the upsert names its driver.
  await adapter.setProviderEnabled({ instanceId: "claudeAgent", enabled: false });
  assert.deepEqual(stored.claudeAgent, { driver: "claudeAgent", enabled: false });
  // Membership is T3's listed providers in a fresh read: one listed since the cached read is written, one only stored is not.
  await adapter.setProviderEnabled({ instanceId: "grok", enabled: true });
  assert.deepEqual(stored.grok, { driver: "grok", enabled: true });
  for (const instanceId of ["nope", "retired"]) {
    await assert.rejects(adapter.setProviderEnabled({ instanceId, enabled: true }), (error: unknown) => error instanceof T3CommandRejected && error.status === 404 && (error as Error).message === `T3 has no provider ${instanceId}`);
  }
  assert.deepEqual(stored.retired, { driver: "retired", enabled: false });
  assert.equal(frames.filter((f) => f.tag === "server.updateSettings").length, 4, "a provider T3 does not list is not written");
  adapter.close();
});

test("a pairing link may name T3 by another loopback name than Backroom's address for it", () => {
  // `t3 pair` prints http://localhost:3773 while T3's runtime file says http://127.0.0.1:3773.
  assert.ok(sameT3Host("http://127.0.0.1:3773", "http://localhost:3773/pair#token=x"));
  assert.ok(sameT3Host("http://[::1]:3773", "http://localhost:3773"));
  assert.ok(!sameT3Host("http://127.0.0.1:3773", "http://localhost:3774"), "another port is another server");
  assert.ok(!sameT3Host("http://127.0.0.1:3773", "http://box.tailnet.ts.net:3773"));
  assert.ok(sameT3Host("https://box.tailnet.ts.net", "https://box.tailnet.ts.net/pair#token=x"));
});

test("a T3 that accepts a request but never answers counts as unreachable after the time limit, not forever", async () => {
  // Like T3 while it restarts after an update: the connection is accepted, no response ever comes.
  const silent: typeof fetch = (_input, init) =>
    new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true }));
  const adapter = new HttpT3Adapter({ baseUrl: "http://t3.local:3773", accessToken: "tok", fetchImpl: silent, requestTimeoutMs: 50 });
  const started = Date.now();
  await assert.rejects(adapter.listProjects(), (error: Error) => error instanceof T3Unavailable && /did not answer GET \/\.well-known\/t3\/environment within 50ms/.test(error.message));
  assert.ok(Date.now() - started < 2000, "gives up at the limit");
});

test("versions read T3's own version and each harness's, offering an update only where T3 would", async () => {
  const adapter = new HttpT3Adapter({ baseUrl: "http://t3.test", accessToken: "tok" });
  const checkedAt = "2026-09-28T07:23:22.886Z";
  const advisory = (status: string, currentVersion: string, latestVersion: string | null, updateCommand: string | null) => ({ status, currentVersion, latestVersion, updateCommand, canUpdate: updateCommand !== null, checkedAt, message: "Install the update now or review provider settings." });
  // server.getConfig as the running T3 answers it, trimmed to what versions() reads.
  adapter.getServerConfig = async () => ({
    environment: { serverVersion: "0.0.46-nightly.20261003.2610", capabilities: { serverSelfUpdate: "boot-service", serverSelfUpdateProgress: true, serverUpdateThreadContinuation: true } },
    providers: [
      { instanceId: "claudeAgent", driver: "claudeAgent", displayName: "Claude", enabled: true, version: "2.1.282", versionAdvisory: advisory("behind_latest", "2.1.282", "2.1.283", "/home/me/.local/bin/claude update") },
      { instanceId: "codex", driver: "codex", displayName: "Codex", enabled: true, version: "0.157.0", versionAdvisory: advisory("behind_latest", "0.157.0", "0.158.0", null) },
      { instanceId: "cursor", driver: "cursor", displayName: "Cursor", enabled: true, version: "2026.09.23-86fc751", versionAdvisory: advisory("unknown", "2026.09.23-86fc751", null, "/home/me/.local/bin/cursor-agent update") },
      { instanceId: "opencode", driver: "opencode", displayName: "OpenCode", enabled: true, version: "1.2.0", versionAdvisory: advisory("behind_latest", "1.2.0", "1.3.0", "npm i -g opencode-ai"), compatibilityAdvisory: { latestVersionStatus: "broken", message: "OpenCode 1.3.0 breaks T3's session resume." } },
      { instanceId: "grok", driver: "grok", enabled: false, version: null },
    ],
  });
  const versions = await adapter.versions();
  assert.deepEqual([versions.serverVersion, versions.selfUpdate, versions.threadContinuation], ["0.0.46-nightly.20261003.2610", "boot-service", true]);
  const by = Object.fromEntries(versions.harnesses.map((h) => [h.instanceId, h]));
  assert.equal(by.claudeAgent!.updatable, true);
  assert.equal(by.claudeAgent!.latestVersion, "2.1.283");
  assert.equal(by.codex!.updatable, false, "no update command: T3 cannot update it");
  assert.match(by.codex!.note ?? "", /cannot update this install/);
  assert.equal(by.cursor!.updatable, false, "newest unknown");
  assert.equal(by.opencode!.updatable, false, "T3 flags the newest version as broken");
  assert.equal(by.opencode!.note, "OpenCode 1.3.0 breaks T3's session resume.");
  assert.deepEqual([by.grok!.enabled, by.grok!.status, by.grok!.displayName], [false, "unknown", "grok"]);
});

test("a harness T3 installs itself is read from its install stream and updated through it; one with no version says T3 reports none", async (t) => {
  // T3 0.1.10 as it answers: Antigravity is a managed install with no version advisory; Cursor runs from T3's SDK and
  // has neither; Codex here is not a managed install, so T3 refuses to stream one for it.
  const install = (over: Record<string, unknown>) => ({ driver: "antigravity", operationId: null, phase: "idle", downloadedBytes: 0, totalBytes: null, version: "1.5.12", installedVersion: "1.3.0", canRemove: true, message: null, ...over });
  let state = install({});
  const config = {
    environment: { serverVersion: "0.1.10-nightly.20261113.4630", capabilities: {} },
    providers: [
      { instanceId: "antigravity", driver: "antigravity", displayName: "Antigravity", enabled: true, installed: true, version: "1.3.0", setup: { canAuthenticate: true, canInstall: true } },
      { instanceId: "cursor", driver: "cursor", displayName: "Cursor", enabled: true, installed: true, version: null, setup: { canAuthenticate: true, canInstall: false } },
      { instanceId: "codex", driver: "codex", displayName: "Codex", enabled: true, installed: true, version: "0.169.0", setup: { canAuthenticate: false, canInstall: false }, versionAdvisory: { status: "current", currentVersion: "0.169.0", latestVersion: "0.169.0", updateCommand: "codex update", canUpdate: true, checkedAt: null, message: null } },
    ],
  };
  const t3 = streamingT3(() => ({ "provider.install.subscribe": [[state]] }), {
    "server.getConfig": () => config,
    "provider.install.start": () => install({ phase: "downloading", operationId: "op-1", totalBytes: 80_000_000, message: "Downloading Google's official Antigravity runtime." }),
    "server.updateProvider": () => ({}),
  });
  const { adapter } = feedAdapter(t3);
  t.after(() => adapter.close());
  const harnesses = async () => Object.fromEntries((await adapter.versions(true)).harnesses.map((h) => [h.instanceId, h]));
  const frames = () => t3.sockets.flatMap((socket) => socket.sent);

  let by = await harnesses();
  assert.deepEqual([by.antigravity!.version, by.antigravity!.latestVersion, by.antigravity!.status, by.antigravity!.updatable, by.antigravity!.update], ["1.3.0", "1.5.12", "behind_latest", true, null]);
  const subscribed = frames().find((f) => f.tag === "provider.install.subscribe");
  assert.deepEqual(subscribed.payload, { instanceId: "antigravity" });
  assert.ok(frames().some((f) => f._tag === "Interrupt" && f.requestId === subscribed.id), "the stream is let go once its state has come");
  assert.deepEqual([by.cursor!.version, by.cursor!.status, by.cursor!.updatable, by.cursor!.note], [null, "unknown", false, "T3 reports no version for it."]);
  assert.equal(by.codex!.note, null, "a harness with a version advisory is read from it");

  state = install({ version: null });
  assert.deepEqual([(await harnesses()).antigravity!.status, (await harnesses()).antigravity!.updatable], ["unknown", false], "before T3's release check has answered");

  await adapter.updateHarness({ instanceId: "antigravity", driver: "antigravity" });
  await adapter.updateHarness({ instanceId: "codex", driver: "codex" });
  assert.deepEqual(frames().filter((f) => f.tag === "provider.install.start" || f.tag === "server.updateProvider").map((f) => [f.tag, f.payload]), [
    ["provider.install.start", { instanceId: "antigravity" }],
    ["server.updateProvider", { provider: "codex", instanceId: "codex" }],
  ]);

  state = install({ phase: "downloading", operationId: "op-1", downloadedBytes: 20_000_000, totalBytes: 80_000_000, message: "Downloading Google's official Antigravity runtime." });
  by = await harnesses();
  assert.deepEqual([by.antigravity!.update?.status, by.antigravity!.update?.message], ["running", "Downloading Google's official Antigravity runtime. 20 of 80 MB"]);
  state = install({ phase: "downloading", operationId: "op-1", downloadedBytes: 34_500_000, message: "Downloading Google's official Antigravity runtime." });
  assert.equal((await harnesses()).antigravity!.update?.message, "Downloading Google's official Antigravity runtime. 35 MB", "a release T3 knows no size for");
  state = install({ phase: "succeeded", operationId: "op-1", installedVersion: "1.5.12" });
  by = await harnesses();
  assert.deepEqual([by.antigravity!.version, by.antigravity!.status, by.antigravity!.updatable, by.antigravity!.update?.status], ["1.5.12", "current", false, "succeeded"]);
  state = install({ phase: "cancelled", operationId: "op-2", message: "Installation cancelled. The previous runtime is unchanged." });
  by = await harnesses();
  assert.deepEqual([by.antigravity!.update?.status, by.antigravity!.update?.message], ["failed", "Installation cancelled. The previous runtime is unchanged."]);
});

test("an install read T3 does not answer ends alone after its limit: the row is unknown with no button, and the socket and its other calls stay", async (t) => {
  let answerRefresh: () => void = () => {};
  const t3 = streamingT3(() => ({ "provider.install.subscribe": [] }), {
    "server.getConfig": () => ({
      environment: { serverVersion: "0.1.10-nightly.20261113.4630", capabilities: {} },
      providers: [{ instanceId: "antigravity", driver: "antigravity", displayName: "Antigravity", enabled: true, installed: true, version: "1.3.0", setup: { canAuthenticate: true, canInstall: true } }],
    }),
    "server.refreshProviders": () => new Promise<void>((resolve) => (answerRefresh = resolve)),
  });
  const { adapter } = feedAdapter(t3, { requestTimeoutMs: 30_000 });
  t.after(() => adapter.close());
  const refresh = adapter.refreshProviders();
  await settle();
  const started = Date.now();
  const antigravity = (await adapter.versions(true)).harnesses[0]!;
  const waited = Date.now() - started;
  assert.ok(waited >= 2_900 && waited < 5_000, `the view waited ${waited} ms`);
  assert.deepEqual([antigravity.version, antigravity.latestVersion, antigravity.status, antigravity.updatable], ["1.3.0", null, "unknown", false]);
  const frames = t3.sockets.flatMap((socket) => socket.sent);
  const subscribed = frames.find((f) => f.tag === "provider.install.subscribe");
  assert.ok(frames.some((f) => f._tag === "Interrupt" && f.requestId === subscribed.id), "its own stream is interrupted");
  assert.equal(t3.sockets.filter((socket) => socket.closed).length, 0, "the shared socket stays open");
  answerRefresh();
  await refresh;
});

// ---------------- the shell feed: T3's shell streams over the RPC socket ----------------

const settle = async () => {
  for (let i = 0; i < 30; i += 1) await new Promise((resolve) => setImmediate(resolve));
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * T3's WebSocket RPC with its shell streams, as the installed server runs them: a subscription is answered with Chunk
 * frames, the next sent only once the last is acknowledged (Ack); Interrupt ends it with an Exit Failure; a Ping is
 * answered with a Pong (unless the socket is `silent`). Other requests are answered from `handlers`, as mockSocket
 * does. `initial` is what each subscription sends first, chunk by chunk.
 */
function streamingT3(initial: () => Record<string, unknown[][]>, handlers: Record<string, (payload: any) => unknown> = {}) {
  type Subscription = { id: unknown; queue: unknown[][]; awaitingAck: boolean; ended: boolean };
  const sockets: StreamSocket[] = [];
  class StreamSocket {
    readonly url: string;
    readonly sent: any[] = [];
    readonly subscriptions = new Map<string, Subscription>();
    closed = false;
    silent = false;
    private readonly listeners = new Map<string, Array<(event: any) => void>>();
    constructor(url: string) {
      this.url = url;
      sockets.push(this);
      queueMicrotask(() => this.emit("open", {}));
    }
    addEventListener(type: string, listener: (event: any) => void): void {
      this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
    }
    private emit(type: string, event: unknown): void {
      for (const listener of this.listeners.get(type) ?? []) listener(event);
    }
    /** One WebSocket message: a frame, or a list of frames. */
    message(value: unknown): void {
      queueMicrotask(() => {
        if (!this.closed) this.emit("message", { data: JSON.stringify(value) });
      });
    }
    send(data: string): void {
      const frame = JSON.parse(data);
      this.sent.push(frame);
      const subscription = [...this.subscriptions.values()].find((s) => s.id === frame.requestId);
      if (frame._tag === "Ping") {
        if (!this.silent) this.message({ _tag: "Pong" });
      } else if (frame._tag === "Ack") {
        if (subscription) {
          subscription.awaitingAck = false;
          this.flush(subscription);
        }
      } else if (frame._tag === "Interrupt") {
        if (subscription && !subscription.ended) {
          subscription.ended = true;
          this.message({ _tag: "Exit", requestId: frame.requestId, exit: { _tag: "Failure", cause: [{ _tag: "Interrupt", fiberId: 1 }] } });
        }
      } else if (frame._tag === "Request" && frame.tag in initial()) {
        const created = { id: frame.id, queue: [...initial()[frame.tag]!], awaitingAck: false, ended: false };
        this.subscriptions.set(frame.tag, created);
        this.flush(created);
      } else if (frame._tag === "Request") {
        queueMicrotask(() => {
          try {
            const value = handlers[frame.tag]?.(frame.payload) ?? null;
            if (value instanceof Promise) value.then((late) => this.message({ _tag: "Exit", requestId: frame.id, exit: { _tag: "Success", value: late ?? null } }), () => undefined);
            else this.message({ _tag: "Exit", requestId: frame.id, exit: { _tag: "Success", value } });
          } catch (error) {
            this.message({ _tag: "Exit", requestId: frame.id, exit: { _tag: "Failure", cause: [{ _tag: "Fail", error: { _tag: "Refused", message: (error as Error).message } }] } });
          }
        });
      }
    }
    private flush(subscription: Subscription): void {
      if (subscription.awaitingAck || subscription.ended || subscription.queue.length === 0) return;
      subscription.awaitingAck = true;
      this.message({ _tag: "Chunk", requestId: subscription.id, values: subscription.queue.shift() });
    }
    /** T3 streams `values` as one chunk on its subscription to `tag`. */
    push(tag: string, ...values: unknown[]): void {
      const subscription = this.subscriptions.get(tag)!;
      subscription.queue.push(values);
      this.flush(subscription);
    }
    /** T3 ends its subscription to `tag`. */
    end(tag: string, exit: unknown): void {
      const subscription = this.subscriptions.get(tag)!;
      subscription.ended = true;
      this.message({ _tag: "Exit", requestId: subscription.id, exit });
    }
    close(): void {
      if (this.closed) return;
      this.closed = true;
      this.emit("close", {});
    }
  }
  /** The socket subscribed to the shell (the feed's), newest first. */
  const feedSocket = () => [...sockets].reverse().find((socket) => socket.subscriptions.size > 0)!;
  return { Socket: StreamSocket, sockets, feedSocket };
}

const SHELL = "orchestration.subscribeShell";
/** T3's shell stream as it opens: its snapshot. */
const opening = () => ({ [SHELL]: [[{ kind: "snapshot", snapshot: activeShell }]] });
/** T3's archived shell as its RPC answers it. */
const archivedRpc = { "orchestration.getArchivedShellSnapshot": () => archivedShell };

test("Astra review: a waiting read resumes when a removal of a thread not held advances the stream's sequence without changing a row", async (t) => {
  const t3 = streamingT3(opening, { "orchestration.dispatchCommand": () => ({ sequence: 15 }) });
  const held: Array<() => void> = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const path = new URL(String(input)).pathname;
    if (path === "/.well-known/t3/environment") return Response.json(ENVIRONMENT);
    if (path === "/api/auth/websocket-ticket") return Response.json({ ticket: "tk" });
    await new Promise<void>((resolve) => held.push(resolve));
    return Response.json({ ...activeShell, snapshotSequence: 15, threads: [] });
  }) as typeof fetch;
  const adapter = new HttpT3Adapter({ baseUrl: "http://t3.local:3773", accessToken: "tok", fetchImpl, webSocketImpl: t3.Socket, requestTimeoutMs: 5_000 });
  t.after(() => { held.splice(0).forEach((release) => release()); adapter.close(); });
  adapter.startFeed();
  await settle();
  await adapter.setThreadLifecycle({ commandId: "archive", threadId: "thread-1", action: "archive" });
  let answered = false;
  const read = adapter.listThreads().then(() => { answered = true; });
  await settle();
  assert.equal(held.length, 1);
  assert.equal(answered, false, "the stream has not caught up yet");
  t3.feedSocket().push(SHELL, { kind: "thread.removed", sequence: 15, location: "active", threadId: "thread-x" });
  await settle();
  assert.equal(answered, true, "the stream has reached the command's sequence: the pending GET must yield to the feed");
  await read;
});

test("archived threads are read with T3's RPC snapshot while the feed is live, afresh after a command and after a change the feed shows", async (t) => {
  const archived = { ...threadShell, archivedAt: "2026-10-03T00:00:09.000Z", updatedAt: "2026-10-03T00:00:09.000Z" };
  let threads: Array<Record<string, unknown>> = archivedShell.threads;
  const t3 = streamingT3(opening, {
    "orchestration.dispatchCommand": () => ({ sequence: 15 }),
    "orchestration.getArchivedShellSnapshot": () => ({ ...archivedShell, threads }),
  });
  const { adapter, gets } = feedAdapter(t3);
  t.after(() => adapter.close());
  adapter.startFeed();
  await settle();
  const calls = () => t3.sockets.flatMap((socket) => socket.sent).filter((f) => f.tag === "orchestration.getArchivedShellSnapshot").length;
  assert.deepEqual((await adapter.listArchivedThreads()).map((row) => row.id), ["thread-old"]);
  assert.deepEqual((await adapter.listArchivedThreads()).map((row) => row.id), ["thread-old"]);
  assert.equal(calls(), 1, "cached");
  threads = [...archivedShell.threads, archived];
  await adapter.setThreadLifecycle({ commandId: "archive", threadId: "thread-1", action: "archive" });
  assert.deepEqual((await adapter.listArchivedThreads()).map((row) => row.id), ["thread-old", "thread-1"], "read again after the command");
  assert.equal(calls(), 2);
  t3.feedSocket().push(SHELL, { kind: "thread.removed", sequence: 15, location: "active", threadId: "thread-1" });
  await settle();
  threads = archivedShell.threads;
  assert.deepEqual((await adapter.listArchivedThreads()).map((row) => row.id), ["thread-old"], "read again after a change the feed shows");
  assert.deepEqual([calls(), gets()], [3, 0], "never the HTTP shell");
});

test("Astra review: the one-second catch-up deadline releases a read already waiting on HTTP", async (t) => {
  const t3 = streamingT3(opening, { "projects.mutate": () => ({}) });
  const held: Array<() => void> = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const path = new URL(String(input)).pathname;
    if (path === "/.well-known/t3/environment") return Response.json(ENVIRONMENT);
    if (path === "/api/auth/websocket-ticket") return Response.json({ ticket: "tk" });
    await new Promise<void>((resolve) => held.push(resolve));
    return Response.json(activeShell);
  }) as typeof fetch;
  const adapter = new HttpT3Adapter({ baseUrl: "http://t3.local:3773", accessToken: "tok", fetchImpl, webSocketImpl: t3.Socket, requestTimeoutMs: 5_000 });
  t.after(() => { held.splice(0).forEach((release) => release()); adapter.close(); });
  adapter.startFeed();
  await settle();
  await adapter.createProject({ commandId: "project", projectId: "p2", title: "p2", workspaceRoot: "/tmp/p2", createIfMissing: false });
  let answered = false;
  const read = adapter.listThreads().then(() => { answered = true; });
  await settle();
  assert.equal(held.length, 1);
  // The project change has arrived, but its command supplied no sequence, so the floor is held for one second.
  t3.feedSocket().push(SHELL, { kind: "project.updated", sequence: 15, project: { ...shell.projects[0], id: "p2", title: "p2", workspaceRoot: "/tmp/p2" } });
  await settle();
  await sleep(1_150);
  assert.equal(adapter.feed().state, "connected");
  assert.equal(answered, true, "the one-second fallback has expired, but the earlier read remains stuck on HTTP");
  await read;
});

/** An adapter over `t3`, with its feed's timings short; `shellBody` is what T3's HTTP shell answers. */
function feedAdapter(t3: ReturnType<typeof streamingT3>, options: { shellBody?: () => unknown; requestTimeoutMs?: number; pingMs?: number; retryMs?: number } = {}) {
  let tickets = 0;
  const { fetchImpl, calls } = mockFetch({
    ...base,
    "POST /api/auth/websocket-ticket": () => ({ status: 200, body: { ticket: `tk${++tickets}` } }),
    "GET /api/orchestration/shell": () => ({ status: 200, body: options.shellBody?.() ?? activeShell }),
    "GET /api/auth/session": () => ({ status: 200, body: { authenticated: true, auth: { policy: "remote-reachable", bootstrapMethods: ["one-time-token"] }, scopes: [] } }),
  });
  const adapter = new HttpT3Adapter({ baseUrl: "http://t3.local:3773", accessToken: "tok", fetchImpl, webSocketImpl: t3.Socket, requestTimeoutMs: options.requestTimeoutMs ?? 2_000, feed: { pingMs: options.pingMs ?? 1_000, retryMs: options.retryMs ?? 10, retryMaxMs: Math.max(40, options.retryMs ?? 10) } });
  const gets = () => calls.filter((c) => c.url.endsWith("/api/orchestration/shell")).length;
  return { adapter, calls, gets };
}

/** What the adapter's shell reads return, for comparing a feed's with the HTTP snapshot's. */
async function reads(adapter: HttpT3Adapter) {
  return {
    projects: await adapter.listProjects(),
    threads: await adapter.listThreads(),
    inProject: await adapter.listThreads("proj"),
    elsewhere: await adapter.listThreads("other"),
    archived: await adapter.listArchivedThreads(),
    thread: await adapter.getThreadShell("thread-1"),
    archivedOne: await adapter.getThreadShell("thread-old"),
    missing: await adapter.getThreadShell("nope"),
  };
}

test("the shell feed subscribes to T3's shell stream on a socket of its own, acknowledges each chunk, and serves the shell reads with no HTTP snapshot", async () => {
  let archivedThreads: Array<Record<string, unknown>> = archivedShell.threads;
  const t3 = streamingT3(opening, { "orchestration.getArchivedShellSnapshot": () => ({ ...archivedShell, threads: archivedThreads }) });
  const { adapter, gets, calls } = feedAdapter(t3);
  assert.deepEqual(adapter.feed().state, "down", "not started");
  adapter.startFeed();
  assert.equal(adapter.feed().state, "connecting");
  await settle();
  assert.equal(adapter.feed().state, "connected");
  const socket = t3.feedSocket();
  assert.deepEqual(socket.sent.filter((f) => f._tag === "Request" && f.tag === SHELL).map((f) => [f.tag, f.payload, f.headers]), [[SHELL, {}, []]]);
  assert.equal(new URL(socket.url).searchParams.get("wsTicket"), "tk1");

  // The same data as T3's HTTP snapshot reads the same, with no HTTP snapshot.
  const fromFeed = await reads(adapter);
  assert.equal(gets(), 0, "no shell GET while the feed is live");
  const { fetchImpl } = mockFetch({ ...base, "GET /api/orchestration/shell": () => ({ status: 200, body: activeShell }) });
  const { Socket } = mockSocket({ "orchestration.getArchivedShellSnapshot": () => archivedShell });
  const overHttp = new HttpT3Adapter({ baseUrl: "http://t3.local:3773", accessToken: "tok", fetchImpl, webSocketImpl: Socket });
  assert.deepEqual(fromFeed, await reads(overHttp));
  overHttp.close();
  assert.deepEqual([fromFeed.archived.map((t) => t.id), fromFeed.archivedOne], [["thread-old"], null]);

  // T3 sends the next chunk only once the last is acknowledged: three chunks in a row all arrive.
  const later = (thread: Record<string, unknown>, at: string) => ({ ...thread, updatedAt: at });
  socket.push(SHELL, { kind: "thread.updated", sequence: 11, location: "active", thread: later({ ...threadShell, title: "renamed" }, "2026-10-03T00:00:05.000Z") });
  socket.push(SHELL, { kind: "project.updated", sequence: 12, project: { ...shell.projects[0], title: "demo 2" } });
  socket.push(SHELL, { kind: "thread.updated", sequence: 13, location: "active", thread: later({ ...threadShell, id: "thread-2", title: "new" }, "2026-10-03T00:00:06.000Z") });
  await settle();
  assert.deepEqual((await adapter.listThreads()).map((t) => [t.id, t.title]), [["thread-1", "renamed"], ["thread-2", "new"]]);
  assert.equal((await adapter.listProjects())[0]?.title, "demo 2");
  const shellId = socket.subscriptions.get(SHELL)!.id;
  assert.equal(socket.sent.filter((f) => f._tag === "Ack" && f.requestId === shellId).length, 4, "the snapshot's chunk and the three after it");
  // Several frames in one message: each is taken. thread-2 is archived: removed from the stream, listed by the RPC.
  archivedThreads = [...archivedShell.threads, { ...threadShell, id: "thread-2", title: "new", archivedAt: "2026-10-03T00:00:07.000Z", updatedAt: "2026-10-03T00:00:07.000Z" }];
  socket.message([
    { _tag: "Chunk", requestId: shellId, values: [{ kind: "thread.removed", sequence: 14, location: "active", threadId: "thread-2" }] },
    { _tag: "Chunk", requestId: shellId, values: [{ kind: "project.updated", sequence: 15, project: { ...shell.projects[0], title: "demo 3" } }] },
  ]);
  await settle();
  assert.deepEqual([(await adapter.listThreads()).map((t) => t.id), (await adapter.listArchivedThreads()).map((t) => t.id), (await adapter.listProjects())[0]?.title], [["thread-1"], ["thread-old", "thread-2"], "demo 3"]);
  assert.equal(gets(), 0);
  assert.equal(t3.sockets.filter((s) => s.subscriptions.size > 0).length, 1, "one feed socket");
  assert.equal(calls.filter((c) => c.url.endsWith("/api/auth/websocket-ticket")).length, 2, "the feed's socket, and the command link's for the archived read");
  adapter.close();
});

test("the feed's shell holds each thread once, in T3's order, and takes no change the stream has gone past", async () => {
  const { ShellState } = await import("../src/adapter/shellFeed.ts");
  const row = (id: string, updatedAt: string, extra: Record<string, unknown> = {}) => ({ ...threadShell, id, updatedAt, ...extra });
  const project = (id: string, createdAt: string, extra: Record<string, unknown> = {}) => ({ id, title: id, workspaceRoot: `/w/${id}`, createdAt, updatedAt: createdAt, repositoryIdentity: null, ...extra });
  const state = new ShellState();
  const ids = () => {
    const read = state.read();
    return { threads: read.threads.map((t) => t.id), projects: read.projects.map((p) => p.id) };
  };
  // Changes before the snapshot are not taken (T3's client skips them too).
  assert.equal(state.apply({ kind: "thread.updated", sequence: 5, location: "active", thread: row("x", "t0") }), undefined);
  assert.equal(state.whole, false, "not whole until the snapshot is in");
  assert.deepEqual(
    state.apply({ kind: "snapshot", snapshot: { schemaVersion: 2, snapshotSequence: 10, threads: [row("a", "t1"), row("b", "t2"), row("c", "t3")], archivedThreads: [], projects: [project("p2", "c2"), project("p1", "c1")] } }),
    { threadIds: null },
  );
  assert.equal(state.whole, true);
  assert.deepEqual(ids(), { threads: ["a", "b", "c"], projects: ["p1", "p2"] }, "threads by updatedAt then id, projects by createdAt then id");
  assert.deepEqual(state.held("a"), { row: row("a", "t1"), sequence: 10 });

  // An update moves the thread where T3's snapshot would list it; a new thread goes by its updatedAt too.
  assert.deepEqual(state.apply({ kind: "thread.updated", sequence: 11, location: "active", thread: row("a", "t4") }), { threadIds: ["a"] });
  state.apply({ kind: "thread.updated", sequence: 12, location: "active", thread: row("e", "t4") });
  assert.deepEqual(ids().threads, ["b", "c", "a", "e"]);
  assert.deepEqual(state.held("a")?.sequence, 11);
  // A change the stream has gone past changes nothing.
  assert.equal(state.apply({ kind: "thread.updated", sequence: 12, location: "active", thread: row("b", "t9") }), undefined);
  assert.equal(state.apply({ kind: "thread.updated", sequence: 3, location: "active", thread: row("b", "t9") }), undefined);
  assert.deepEqual(ids().threads, ["b", "c", "a", "e"]);

  // Archived or deleted: T3 removes the thread; one not listed changes nothing. Unarchived: it is updated back in.
  assert.deepEqual(state.apply({ kind: "thread.removed", sequence: 13, location: "active", threadId: "b" }), { threadIds: ["b"] });
  assert.equal(state.apply({ kind: "thread.removed", sequence: 14, location: "active", threadId: "nope" }), undefined);
  assert.deepEqual([ids().threads, state.held("b"), state.sequence], [["c", "a", "e"], null, 14]);
  state.apply({ kind: "thread.updated", sequence: 15, location: "active", thread: row("b", "t8") });
  assert.deepEqual(ids().threads, ["c", "a", "e", "b"]);
  // An update placed outside the active list takes the thread out of it, as T3's client reads it.
  assert.deepEqual(state.apply({ kind: "thread.updated", sequence: 16, location: "archive", thread: row("e", "t9") }), { threadIds: ["e"] });
  assert.deepEqual(ids().threads, ["c", "a", "b"]);

  // Projects: updated, removed; an enrichment snapshot only patches the repository identity in.
  assert.deepEqual(state.apply({ kind: "project.updated", sequence: 17, project: project("p0", "c3") }), { threadIds: [] });
  state.apply({ kind: "project.removed", sequence: 18, projectId: "p1" });
  assert.deepEqual(ids().projects, ["p2", "p0"]);
  const identity = { canonicalKey: "github.com/x/p2" };
  assert.deepEqual(state.apply({ kind: "snapshot", snapshot: { schemaVersion: 2, snapshotSequence: 18, threads: [], archivedThreads: [], projects: [project("p2", "c2", { repositoryIdentity: identity })] }, resolvedRepositoryIdentityRoots: ["/w/p2"] }), { threadIds: [] });
  assert.deepEqual([ids().threads, state.read().projects.find((p) => p.id === "p2")?.repositoryIdentity], [["c", "a", "b"], identity], "threads kept");
  assert.equal(state.apply({ kind: "snapshot", snapshot: { snapshotSequence: 18, threads: [], archivedThreads: [], projects: [project("p9", "c9")] }, resolvedRepositoryIdentityRoots: ["/w/p9"] }), undefined, "an enrichment of a project not held patches nothing");
  assert.equal(state.apply({ kind: "synchronized" }), undefined);
  assert.equal(state.apply({ kind: "something.new", sequence: 19 }), undefined);
  assert.deepEqual([state.sequence, state.read().snapshotSequence, state.read().schemaVersion], [19, 19, 2]);
});

test("before the feed's first snapshot, and after its subscription fails, the shell reads go over HTTP without waiting for it", async () => {
  // T3 takes the subscription and sends nothing yet.
  const t3 = streamingT3(() => ({ [SHELL]: [] }), archivedRpc);
  const { adapter, gets } = feedAdapter(t3);
  adapter.startFeed();
  await settle();
  assert.equal(adapter.feed().state, "connecting");
  assert.deepEqual((await adapter.listThreads()).map((t) => t.id), ["thread-1"]);
  assert.deepEqual((await adapter.listArchivedThreads()).map((t) => t.id), ["thread-old"]);
  assert.equal(gets(), 1);
  // T3 refuses the subscription: down, with T3's reason; reads over HTTP; it tries again by itself.
  t3.feedSocket().end(SHELL, { _tag: "Failure", cause: [{ _tag: "Fail", error: { _tag: "Refused", message: "not now" } }] });
  await settle();
  const down = adapter.feed();
  assert.deepEqual([down.state, down.error], ["down", "T3 refused orchestration.subscribeShell: not now"]);
  assert.ok(t3.sockets[0]!.closed, "the failed socket is closed");
  await adapter.listThreads();
  await sleep(30);
  await settle();
  assert.equal(adapter.feed().state, "down", "a retry that brings no snapshot yet leaves it down");
  t3.feedSocket().push(SHELL, { kind: "snapshot", snapshot: activeShell });
  await settle();
  assert.equal(adapter.feed().state, "connected");
  const ticket = (socket: { url: string }) => new URL(socket.url).searchParams.get("wsTicket");
  assert.notEqual(ticket(t3.feedSocket()), ticket(t3.sockets[0]!), "a fresh ticket");
  adapter.close();
});

test("a read waiting on a slow HTTP snapshot is answered from the feed once it is live, not held behind the older read", async () => {
  const t3 = streamingT3(() => ({ [SHELL]: [] }));
  const held: Array<() => void> = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const path = new URL(String(input)).pathname;
    if (path === "/.well-known/t3/environment") return new Response(JSON.stringify(ENVIRONMENT), { status: 200 });
    if (path === "/api/auth/websocket-ticket") return new Response(JSON.stringify({ ticket: "tk" }), { status: 200 });
    // A T3 restarting: the HTTP shell takes its time.
    await new Promise<void>((resolve) => held.push(resolve));
    return new Response(JSON.stringify(activeShell), { status: 200 });
  }) as typeof fetch;
  const adapter = new HttpT3Adapter({ baseUrl: "http://t3.local:3773", accessToken: "tok", fetchImpl, webSocketImpl: t3.Socket, requestTimeoutMs: 5_000 });
  adapter.startFeed();
  await settle();
  const waiting = adapter.listThreads();
  const alsoWaiting = adapter.getThreadShell("thread-1");
  await settle();
  assert.equal(held.length, 1, "one HTTP read, shared");
  t3.feedSocket().push(SHELL, { kind: "snapshot", snapshot: { ...activeShell, snapshotSequence: 11, threads: [{ ...threadShell, title: "from the feed" }] } });
  await settle();
  assert.deepEqual((await waiting).map((t) => t.title), ["from the feed"]);
  assert.equal((await alsoWaiting)?.title, "from the feed");
  assert.equal(held.length, 1, "the HTTP read is still unanswered");
  held.shift()!();
  await settle();
  assert.equal((await adapter.getThreadShell("thread-1"))?.title, "from the feed", "the late HTTP read does not displace the feed");
  adapter.close();
});

test("a dropped feed reconnects with backoff on a fresh ticket and subscribes again; the shell is heard of once its snapshots are in", async () => {
  let snapshotTitle = "first";
  const t3 = streamingT3(() => ({ [SHELL]: [[{ kind: "snapshot", snapshot: { ...activeShell, threads: [{ ...threadShell, title: snapshotTitle }] } }]] }));
  const { adapter, gets, calls } = feedAdapter(t3);
  const heard: unknown[] = [];
  adapter.onShellChange((change) => heard.push(change));
  // Read over HTTP before the feed starts: that snapshot stays cached for 750 ms.
  assert.equal((await adapter.getThreadShell("thread-1"))?.title, "t");
  adapter.startFeed();
  await settle();
  assert.deepEqual([adapter.feed().state, heard], ["connected", [{ threadIds: null }]]);
  assert.equal((await adapter.getThreadShell("thread-1"))?.title, "first");
  const connectedSince = adapter.feed().since;
  // T3 goes away: its side closes the socket.
  snapshotTitle = "second";
  t3.feedSocket().close();
  await settle();
  const down = adapter.feed();
  assert.deepEqual([down.state, down.error], ["down", "T3 closed the connection"]);
  assert.ok(down.since >= connectedSince);
  assert.equal((await adapter.getThreadShell("thread-1"))?.title, "t", "over HTTP meanwhile");
  assert.equal(gets(), 2, "afresh: the HTTP snapshot cached before the feed was live is not reused");
  await sleep(40);
  await settle();
  assert.deepEqual([adapter.feed().state, adapter.feed().error], ["connected", null]);
  assert.equal(t3.sockets.filter((s) => s.subscriptions.size > 0).length, 2);
  assert.deepEqual(t3.feedSocket().sent.filter((f) => f._tag === "Request").map((f) => f.tag), [SHELL], "subscribed again");
  assert.equal(new URL(t3.feedSocket().url).searchParams.get("wsTicket"), "tk2");
  assert.deepEqual(heard, [{ threadIds: null }, { threadIds: null }], "heard of once per connection, nothing on the drop");
  assert.equal((await adapter.getThreadShell("thread-1"))?.title, "second");
  assert.equal(gets(), 2);

  // T3 stays away: the retries back off (10, 20, 40, 40 ms ...), never a tight loop.
  const ticketsBefore = calls.filter((c) => c.url.endsWith("/api/auth/websocket-ticket")).length;
  const failing = new Set<string>(["POST /api/auth/websocket-ticket"]);
  (adapter as unknown as { fetchImpl: typeof fetch }).fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    calls.push({ url: String(input), method: init?.method ?? "GET", headers: {}, body: null });
    if (failing.has(`${init?.method ?? "GET"} ${path}`)) throw new TypeError("fetch failed (connection refused)");
    return new Response(JSON.stringify(ENVIRONMENT), { status: 200 });
  }) as typeof fetch;
  t3.feedSocket().close();
  await sleep(200);
  const attempts = calls.filter((c) => c.url.endsWith("/api/auth/websocket-ticket")).length - ticketsBefore;
  assert.ok(attempts >= 3 && attempts <= 8, `${attempts} attempts in 200 ms`);
  assert.match(adapter.feed().error ?? "", /cannot reach T3/);
  adapter.close();
});

test("a feed socket T3 has gone silent on is given up after three pings, and opened again", async () => {
  const t3 = streamingT3(opening);
  const { adapter } = feedAdapter(t3, { pingMs: 15 });
  adapter.startFeed();
  await settle();
  const first = t3.feedSocket();
  assert.equal(adapter.feed().state, "connected");
  await sleep(40);
  assert.ok(first.sent.some((f) => f._tag === "Ping"), "pinged");
  assert.equal(adapter.feed().state, "connected", "T3 answers its pings");
  first.silent = true;
  await sleep(120);
  await settle();
  assert.ok(first.closed, "the silent socket is closed");
  assert.notEqual(t3.feedSocket(), first);
  assert.equal(adapter.feed().state, "connected");
  adapter.close();
});

test("closing the adapter stops the feed: its subscriptions are interrupted, its socket closed, and nothing reconnects", async () => {
  const t3 = streamingT3(opening);
  const { adapter, gets } = feedAdapter(t3);
  await adapter.listThreads();
  adapter.startFeed();
  await settle();
  const socket = t3.feedSocket();
  adapter.close();
  await settle();
  await adapter.listThreads();
  assert.equal(gets(), 2, "over HTTP afresh: the snapshot cached before the feed was live is not reused");
  assert.deepEqual(socket.sent.filter((f) => f._tag === "Interrupt").map((f) => f.requestId), [socket.subscriptions.get(SHELL)!.id]);
  assert.ok(socket.closed);
  assert.deepEqual([adapter.feed().state, adapter.feed().error], ["down", "stopped"]);
  await sleep(60);
  assert.equal(t3.sockets.length, 1, "no reconnect after close");

  // Closed while waiting to reconnect: the retry is called off.
  const again = streamingT3(opening);
  const second = feedAdapter(again);
  second.adapter.startFeed();
  await settle();
  again.feedSocket().close();
  await settle();
  assert.equal(second.adapter.feed().state, "down");
  second.adapter.close();
  await sleep(60);
  assert.equal(again.sockets.length, 1);
});

test("a new token reopens the feed with a ticket asked for with it", async () => {
  const t3 = streamingT3(opening);
  const { adapter, calls } = feedAdapter(t3);
  adapter.startFeed();
  await settle();
  const first = t3.feedSocket();
  adapter.setAccessToken("tok2");
  assert.equal(adapter.feed().state, "connecting");
  await settle();
  assert.ok(first.closed);
  assert.equal(adapter.feed().state, "connected");
  assert.equal(calls.filter((c) => c.url.endsWith("/api/auth/websocket-ticket")).at(-1)?.headers.authorization, "Bearer tok2");
  adapter.close();
});

test("a shell change is heard of once it is applied, naming its threads; a listener removed hears nothing more", async () => {
  const t3 = streamingT3(opening);
  const { adapter } = feedAdapter(t3);
  const seen: Array<{ threadIds: readonly string[] | null; title: string | undefined }> = [];
  const off = adapter.onShellChange((change) => {
    // A read made by the listener sees the change; the feed answers it at once.
    void adapter.getThreadShell("thread-1").then((thread) => seen.push({ threadIds: change.threadIds, title: thread?.title }));
  });
  adapter.startFeed();
  await settle();
  t3.feedSocket().push(SHELL, { kind: "thread.updated", sequence: 11, location: "active", thread: { ...threadShell, title: "renamed" } }, { kind: "thread.updated", sequence: 12, location: "active", thread: { ...threadShell, id: "thread-2" } });
  await settle();
  t3.feedSocket().push(SHELL, { kind: "project.updated", sequence: 13, project: shell.projects[0] });
  // Nothing changed: not heard of.
  t3.feedSocket().push(SHELL, { kind: "thread.updated", sequence: 9, location: "active", thread: threadShell });
  await settle();
  assert.deepEqual(seen, [
    { threadIds: null, title: "t" },
    { threadIds: ["thread-1", "thread-2"], title: "renamed" },
    { threadIds: [], title: "renamed" },
  ]);
  off();
  t3.feedSocket().push(SHELL, { kind: "thread.updated", sequence: 14, location: "active", thread: { ...threadShell, title: "again" } });
  await settle();
  assert.equal(seen.length, 3);
  adapter.close();
});

test("after a command the reads go over HTTP until the feed shows T3's sequence for it, then to the feed again", async (t) => {
  let title = "before";
  const t3 = streamingT3(opening, { "orchestration.dispatchCommand": () => ({ sequence: 15 }), "projects.mutate": () => ({}) });
  const { adapter, gets } = feedAdapter(t3, { shellBody: () => ({ ...activeShell, snapshotSequence: 15, threads: [{ ...threadShell, title }] }) });
  adapter.startFeed();
  await settle();
  title = "after";
  await adapter.setThreadTitle({ commandId: "c1", threadId: "thread-1", title: "after" });
  assert.equal((await adapter.getThreadShell("thread-1"))?.title, "after", "the read after the command sees it");
  assert.equal(gets(), 1);
  // The feed has a change at sequence 14 only: still behind the command.
  t3.feedSocket().push(SHELL, { kind: "thread.updated", sequence: 14, location: "active", thread: { ...threadShell, title: "before" } });
  await settle();
  assert.equal((await adapter.getThreadShell("thread-1"))?.title, "after");
  t3.feedSocket().push(SHELL, { kind: "thread.updated", sequence: 15, location: "active", thread: { ...threadShell, title: "after" } });
  await settle();
  const gotten = gets();
  assert.equal((await adapter.getThreadShell("thread-1"))?.title, "after");
  assert.equal(gets(), gotten, "caught up: from the feed");
  // A command T3 answers with no sequence: over HTTP for a second at most, then the feed.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  await adapter.createProject({ commandId: "c2", projectId: "p2", title: "p2", workspaceRoot: "/tmp/p2", createIfMissing: false });
  await adapter.listProjects();
  assert.equal(gets(), gotten + 1);
  t.mock.timers.tick(1_001);
  await adapter.listProjects();
  assert.equal(gets(), gotten + 1, "past the catch-up limit: from the feed");
  // A floor past its time holds nothing: a command the feed has already shown reads from the feed at once.
  await adapter.createProject({ commandId: "c3", projectId: "p3", title: "p3", workspaceRoot: "/tmp/p3", createIfMissing: false });
  t.mock.timers.tick(1_001);
  await adapter.setThreadTitle({ commandId: "c4", threadId: "thread-1", title: "after" });
  await adapter.listProjects();
  assert.equal(gets(), gotten + 1, "T3's sequence 15 is shown already: no HTTP read");
  t.mock.timers.reset();
  adapter.close();
});

test("a feed socket that fails to open says why", async () => {
  class Refused {
    private readonly listeners = new Map<string, Array<(event: any) => void>>();
    constructor(_url: string) {
      queueMicrotask(() => {
        for (const type of ["error", "close"]) for (const listener of this.listeners.get(type) ?? []) listener({});
      });
    }
    addEventListener(type: string, listener: (event: any) => void): void {
      this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
    }
    send(): void {}
    close(): void {}
  }
  const { fetchImpl } = mockFetch(base);
  const adapter = new HttpT3Adapter({ baseUrl: "http://t3.local:3773", accessToken: "tok", fetchImpl, webSocketImpl: Refused, feed: { retryMs: 60_000 } });
  adapter.startFeed();
  await settle();
  assert.deepEqual([adapter.feed().state, adapter.feed().error], ["down", "T3 RPC orchestration.subscribeShell: websocket error"]);
  adapter.close();
});

test("T3 reporting a defect on a socket fails what waits on it at once, as unknown", async () => {
  const { fetchImpl } = mockFetch(base);
  let socket: { message: (value: unknown) => void } | null = null;
  const t3 = streamingT3(() => ({}), {
    "orchestration.dispatchCommand": () => {
      queueMicrotask(() => socket?.message({ _tag: "Defect", defect: "Invalid request id" }));
      return new Promise(() => {});
    },
  });
  class Socket extends t3.Socket {
    constructor(url: string) {
      super(url);
      socket = this;
    }
  }
  const adapter = new HttpT3Adapter({ baseUrl: "http://t3.local:3773", accessToken: "tok", fetchImpl, webSocketImpl: Socket, requestTimeoutMs: 10_000 });
  const started = Date.now();
  const error = await adapter.setThreadLifecycle({ commandId: "c", threadId: "thread-1", action: "settle" }).catch((caught: unknown) => caught);
  assert.ok(error instanceof T3OutcomeUnknown, String(error));
  assert.match((error as Error).message, /defect on the connection: "Invalid request id"/);
  assert.ok(Date.now() - started < 1_000, "not left to the time limit");
  adapter.close();
});

test("GET /api/status reports the shell feed under t3", async (t) => {
  const { createStack } = await import("../src/app/bootstrap.ts");
  const { createHttpApp } = await import("../src/server/http.ts");
  const { loadConfig } = await import("../src/config.ts");
  const t3 = streamingT3(opening);
  const { adapter } = feedAdapter(t3);
  const stack = createStack({ dbPath: ":memory:", adapter, briefingBudgetChars: 60_000, latestRelease: async () => null });
  t.after(() => {
    stack.close();
    adapter.close();
  });
  const app = createHttpApp(stack, loadConfig({ ROOMS_DATA_DIR: "/nonexistent/rooms-test-feed", ROOMS_PORT: "0", T3_BASE_URL: "http://t3.local:3773" }), "/nonexistent/dist");
  const status = async () => ((await (await app.request("/api/status")).json()) as { t3: { feed: unknown } }).t3.feed;
  assert.deepEqual(await status(), adapter.feed());
  assert.deepEqual((await status()) as { state: string; error: string }, { ...adapter.feed(), state: "down", error: "not started" });
  adapter.startFeed();
  await settle();
  const live = (await status()) as { state: string; since: string; error: string | null };
  assert.deepEqual([live.state, live.error, live.since], ["connected", null, adapter.feed().since]);
  t3.feedSocket().close();
  await settle();
  assert.deepEqual(((await status()) as { state: string; error: string }).state, "down");
});

// ---------------- review findings (deliverable A review) ----------------

test("the feed's heartbeat holds one timer at a time, however long the socket stays open", async () => {
  const t3 = streamingT3(opening);
  const { adapter } = feedAdapter(t3, { pingMs: 10 });
  adapter.startFeed();
  await settle();
  const timers = () => (adapter as unknown as { shellFeed: { timers: Set<unknown> } }).shellFeed.timers.size;
  await sleep(300);
  assert.equal(adapter.feed().state, "connected");
  assert.ok(t3.feedSocket().sent.filter((f) => f._tag === "Ping").length >= 10, "pinged all along");
  assert.ok(timers() <= 2, `${timers()} timers held after 300 ms of pings`);
  adapter.close();
  assert.equal(timers(), 0);
});

test("during the wait after a command T3 gave no sequence for, a read made after a change is heard of sees it", async () => {
  // T3's HTTP snapshot is T3's state: it has the rename by the time T3 streams it.
  let title = "t";
  const t3 = streamingT3(opening, { "projects.mutate": () => ({}) });
  const { adapter } = feedAdapter(t3, { shellBody: () => ({ ...activeShell, threads: [{ ...threadShell, title }] }) });
  adapter.startFeed();
  await settle();
  await adapter.createProject({ commandId: "c2", projectId: "p2", title: "p2", workspaceRoot: "/tmp/p2", createIfMissing: false });
  assert.equal((await adapter.getThreadShell("thread-1"))?.title, "t", "over HTTP, and cached");
  const seen: string[] = [];
  adapter.onShellChange(() => void adapter.getThreadShell("thread-1").then((thread) => seen.push(thread?.title ?? "none")));
  title = "renamed";
  t3.feedSocket().push(SHELL, { kind: "thread.updated", sequence: 11, location: "active", thread: { ...threadShell, title: "renamed", updatedAt: "2026-10-03T00:00:05.000Z" } });
  await settle();
  assert.deepEqual(seen, ["renamed"]);
  adapter.close();
});

test("a read made after a command is answered from the feed once it shows the command, not held behind a slow HTTP snapshot", async () => {
  // T3 is slow with its snapshot.
  const t3 = streamingT3(opening, { "orchestration.dispatchCommand": () => ({ sequence: 15 }) });
  const held: Array<() => void> = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const path = new URL(String(input)).pathname;
    if (path === "/.well-known/t3/environment") return new Response(JSON.stringify(ENVIRONMENT), { status: 200 });
    if (path === "/api/auth/websocket-ticket") return new Response(JSON.stringify({ ticket: "tk" }), { status: 200 });
    await new Promise<void>((resolve) => held.push(resolve));
    return new Response(JSON.stringify(activeShell), { status: 200 });
  }) as typeof fetch;
  const adapter = new HttpT3Adapter({ baseUrl: "http://t3.local:3773", accessToken: "tok", fetchImpl, webSocketImpl: t3.Socket, requestTimeoutMs: 5_000 });
  adapter.startFeed();
  await settle();
  await adapter.setThreadTitle({ commandId: "c1", threadId: "thread-1", title: "after" });
  let answered: string | undefined;
  const read = adapter.getThreadShell("thread-1").then((thread) => (answered = thread?.title));
  await settle();
  assert.equal(held.length, 1, "over HTTP while the feed has not shown the command");
  t3.feedSocket().push(SHELL, { kind: "thread.updated", sequence: 15, location: "active", thread: { ...threadShell, title: "after" } });
  await settle();
  assert.equal(answered, "after", "answered from the feed while the HTTP snapshot is still unanswered");
  held.splice(0).forEach((release) => release());
  await read;
  adapter.close();
});

test("archived thread reads share one call in flight, and the feed coming live meanwhile does not answer them", async () => {
  let answer!: (value: unknown) => void;
  const t3 = streamingT3(() => ({ [SHELL]: [] }), { "orchestration.getArchivedShellSnapshot": () => new Promise((resolve) => { answer = resolve; }) });
  const { adapter } = feedAdapter(t3);
  adapter.startFeed();
  await settle();
  const first = adapter.listArchivedThreads();
  const second = adapter.listArchivedThreads();
  await settle();
  const calls = () => t3.sockets.flatMap((socket) => socket.sent).filter((f) => f.tag === "orchestration.getArchivedShellSnapshot").length;
  assert.equal(calls(), 1, "one call for both reads");
  t3.feedSocket().push(SHELL, { kind: "snapshot", snapshot: activeShell });
  await settle();
  assert.equal(adapter.feed().state, "connected");
  let settled = false;
  void Promise.all([first, second]).then(() => { settled = true; });
  await settle();
  assert.equal(settled, false, "the feed has no archived list to answer with");
  answer({ ...archivedShell, threads: [{ ...shell.archivedThreads[0], title: "from the RPC" }] });
  assert.deepEqual((await Promise.all([first, second])).map((list) => list.map((t) => t.title)), [["from the RPC"], ["from the RPC"]]);
  assert.equal(calls(), 1);
  adapter.close();
});

test("a new token while the feed's first ticket is still coming leaves one feed socket open, the new token's", async () => {
  const t3 = streamingT3(opening);
  let tickets = 0;
  const fetchImpl = (async (input: string | URL | Request) => {
    const path = new URL(String(input)).pathname;
    if (path === "/.well-known/t3/environment") return new Response(JSON.stringify(ENVIRONMENT), { status: 200 });
    if (path === "/api/auth/websocket-ticket") {
      const n = ++tickets;
      if (n === 1) await sleep(30);
      return new Response(JSON.stringify({ ticket: `tk${n}` }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  const adapter = new HttpT3Adapter({ baseUrl: "http://t3.local:3773", accessToken: "tok", fetchImpl, webSocketImpl: t3.Socket, requestTimeoutMs: 2_000, feed: { pingMs: 1_000, retryMs: 10, retryMaxMs: 40 } });
  adapter.startFeed();
  await sleep(5);
  adapter.setAccessToken("tok2");
  await sleep(60);
  await settle();
  const open = () => t3.sockets.filter((s) => !s.closed).map((s) => new URL(s.url).searchParams.get("wsTicket"));
  assert.equal(adapter.feed().state, "connected");
  assert.deepEqual(open(), ["tk2"]);
  adapter.close();
  await settle();
  assert.deepEqual(open(), []);
});

test("a T3 that takes the subscriptions and never sends its snapshots is given up at the time limit, and asked again", async () => {
  const t3 = streamingT3(() => ({ [SHELL]: [] }));
  const { adapter } = feedAdapter(t3, { requestTimeoutMs: 60 });
  adapter.startFeed();
  await settle();
  assert.equal(adapter.feed().state, "connecting");
  await sleep(80);
  await settle();
  assert.deepEqual([adapter.feed().state, adapter.feed().error], ["down", "T3 did not send its shell within 60 ms"]);
  assert.ok(t3.sockets[0]!.closed);
  await sleep(30);
  assert.ok(t3.sockets.length >= 2, "asked again");
  adapter.close();
});

test("a subscription T3 ends of its own counts as the feed going down, and it is opened again", async () => {
  const t3 = streamingT3(opening);
  const { adapter } = feedAdapter(t3);
  adapter.startFeed();
  await settle();
  const first = t3.feedSocket();
  first.end(SHELL, { _tag: "Success", value: null });
  await settle();
  assert.deepEqual([adapter.feed().state, adapter.feed().error], ["down", "T3 ended orchestration.subscribeShell"]);
  assert.ok(first.closed);
  await sleep(30);
  await settle();
  assert.equal(adapter.feed().state, "connected");
  assert.notEqual(t3.feedSocket(), first);
  adapter.close();
});

test("the reconnect wait starts again from its shortest once the feed was live", async () => {
  const t3 = streamingT3(opening);
  let refusals = 4;
  const fetchImpl = (async (input: string | URL | Request) => {
    const path = new URL(String(input)).pathname;
    if (path === "/.well-known/t3/environment") return new Response(JSON.stringify(ENVIRONMENT), { status: 200 });
    if (path === "/api/auth/websocket-ticket") {
      if (refusals > 0) {
        refusals -= 1;
        return new Response("{}", { status: 503 });
      }
      return new Response(JSON.stringify({ ticket: "tk" }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  const adapter = new HttpT3Adapter({ baseUrl: "http://t3.local:3773", accessToken: "tok", fetchImpl, webSocketImpl: t3.Socket, requestTimeoutMs: 2_000, feed: { pingMs: 1_000, retryMs: 10, retryMaxMs: 1_000 } });
  adapter.startFeed();
  // Four refusals: waits of 10, 20, 40 and 80 ms, then the feed is live.
  for (let i = 0; i < 100 && adapter.feed().state !== "connected"; i += 1) await sleep(10);
  assert.equal(adapter.feed().state, "connected");
  t3.feedSocket().close();
  const dropped = Date.now();
  for (let i = 0; i < 100 && adapter.feed().state !== "connected"; i += 1) await sleep(5);
  const waited = Date.now() - dropped;
  assert.equal(adapter.feed().state, "connected");
  assert.ok(waited < 100, `back after ${waited} ms (the fifth wait in a row would be 160 ms)`);
  adapter.close();
});

// ---------------- the feed wired into the page push (deliverable B's GET /api/events) ----------------

/** An open GET /api/events: its events as they come. */
async function pageEvents(app: { request(path: string): Response | Promise<Response> }) {
  const response = await app.request("/api/events");
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const events: Array<{ event: string; data: any; at: number }> = [];
  let buffer = "";
  let pending: ReturnType<typeof reader.read> | null = null;
  const pump = async (deadline: number) => {
    pending ??= reader.read();
    const chunk = await Promise.race([pending, sleep(Math.max(1, deadline - Date.now())).then(() => null)]);
    if (chunk === null) return;
    pending = null;
    if (chunk.done) return;
    buffer += decoder.decode(chunk.value, { stream: true });
    let end: number;
    while ((end = buffer.indexOf("\n\n")) >= 0) {
      const block = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const event = /^event: (.*)$/m.exec(block)?.[1];
      const data = /^data: (.*)$/m.exec(block)?.[1];
      if (event) events.push({ event, data: data ? JSON.parse(data) : null, at: Date.now() });
    }
  };
  return {
    events,
    /** Read until `done` holds of the events, for `ms` at most. */
    async until(done: (list: typeof events) => boolean, ms = 1_000) {
      const deadline = Date.now() + ms;
      while (!done(events) && Date.now() < deadline) await pump(deadline);
      return done(events);
    },
    close: () => reader.cancel().catch(() => undefined),
  };
}

async function feedService(t: import("node:test").TestContext, t3: ReturnType<typeof streamingT3>, options: { retryMs?: number } = {}) {
  const { createStack } = await import("../src/app/bootstrap.ts");
  const { createHttpApp } = await import("../src/server/http.ts");
  const { loadConfig } = await import("../src/config.ts");
  const { adapter, gets } = feedAdapter(t3, options);
  const stack = createStack({ dbPath: ":memory:", adapter, briefingBudgetChars: 60_000, latestRelease: async () => null, changes: { shellMs: 500, headsMs: 60_000 } });
  const app = createHttpApp(stack, loadConfig({ ROOMS_DATA_DIR: "/nonexistent/rooms-test-feed-push", ROOMS_PORT: "0", T3_BASE_URL: "http://t3.local:3773" }), "/nonexistent/dist");
  t.after(() => {
    stack.close();
    adapter.close();
  });
  const status = async () => ((await (await app.request("/api/status")).json()) as { t3: { error: string | null; feed: { state: string } } }).t3;
  return { adapter, gets, stack, app, status };
}

test("with the HTTP adapter, a change T3 streams reaches open pages as shell at once; a burst, as one more at the end of the spell; no check reads T3's shell", async (t) => {
  const t3 = streamingT3(opening);
  const s = await feedService(t, t3);
  s.adapter.startFeed();
  await settle();
  // Becoming live is a change too: its spell is let pass.
  await sleep(550);
  // What the pages' check would read, were it running.
  let checked = 0;
  const list = s.adapter.listProjects.bind(s.adapter);
  s.adapter.listProjects = async () => {
    checked += 1;
    return list();
  };
  const page = await pageEvents(s.app);
  t.after(page.close);
  await page.until(() => false, 50);
  assert.equal(page.events.length, 0, "nothing to tell while nothing changes");
  const pushed = Date.now();
  t3.feedSocket().push(SHELL, { kind: "thread.updated", sequence: 11, location: "active", thread: { ...threadShell, title: "renamed" } });
  assert.ok(await page.until((list) => list.some((e) => e.event === "shell"), 150), "told at once, not at a check's next round");
  assert.ok(page.events[0]!.at - pushed < 150);
  // T3 goes on streaming (a running turn): one more shell at the end of the spell, not one per change.
  for (let i = 0; i < 5; i += 1) t3.feedSocket().push(SHELL, { kind: "thread.updated", sequence: 12 + i, location: "active", thread: { ...threadShell, title: `item ${i}`, updatedAt: `2026-10-03T00:00:1${i}.000Z` } });
  await page.until(() => false, 200);
  assert.equal(page.events.filter((e) => e.event === "shell").length, 1, "the burst waits for the spell's end");
  await page.until((list) => list.filter((e) => e.event === "shell").length >= 2, 800);
  await page.until(() => false, 600);
  assert.equal(page.events.filter((e) => e.event === "shell").length, 2, "one for the whole burst");
  assert.equal((await s.adapter.getThreadShell("thread-1"))?.title, "item 4");
  assert.deepEqual([checked, s.gets()], [0, 0], "the pages' check of T3's shell does not run: the feed tells");
  assert.deepEqual(page.events.filter((e) => e.event === "status"), [], "T3 answered all along");
});

test("with the HTTP adapter, the feed dropping reaches open pages as status down at once, and its reconnect as status up; GET /api/status says the same", async (t) => {
  const t3 = streamingT3(opening);
  const s = await feedService(t, t3, { retryMs: 300 });
  s.adapter.startFeed();
  await settle();
  assert.deepEqual([(await s.status()).error, (await s.status()).feed.state], [null, "connected"]);
  const page = await pageEvents(s.app);
  t.after(page.close);
  await page.until(() => false, 50);
  const dropped = Date.now();
  t3.feedSocket().close();
  assert.ok(await page.until((list) => list.some((e) => e.event === "status"), 200), "down at once, not at a time limit");
  const down = page.events.find((e) => e.event === "status")!;
  assert.deepEqual([down.data.up, down.data.error], [false, "T3 closed the connection"]);
  assert.ok(down.at - dropped < 200, `told ${down.at - dropped} ms after the drop`);
  assert.deepEqual([(await s.status()).error, (await s.status()).feed.state], ["T3 closed the connection", "down"]);
  // A page opening while it is down is told at once.
  const late = await pageEvents(s.app);
  t.after(late.close);
  assert.ok(await late.until((list) => list.some((e) => e.event === "status" && e.data.up === false), 200));
  // The feed reconnects (after 300 ms here): up, told once.
  assert.ok(await page.until((list) => list.some((e) => e.event === "status" && e.data.up === true), 1_000), "up once it is live again");
  assert.deepEqual(page.events.filter((e) => e.event === "status").map((e) => e.data.up), [false, true]);
  assert.deepEqual([(await s.status()).error, (await s.status()).feed.state], [null, "connected"]);
  assert.equal(s.gets(), 0);
});

test("with the HTTP adapter, a new token reopens the feed with no status blip of a stopped feed", async (t) => {
  const t3 = streamingT3(opening);
  const s = await feedService(t, t3);
  s.adapter.startFeed();
  await settle();
  const seen: unknown[] = [];
  const stop = s.stack.changes.subscribe((event) => seen.push(event.type === "status" ? [event.type, event.status.up, event.status.error] : [event.type]));
  t.after(stop);
  s.adapter.setAccessToken("tok2");
  await settle();
  assert.equal(s.adapter.feed().state, "connected");
  assert.deepEqual(seen.filter((e) => (e as string[])[0] === "status"), [["status", false, "Backroom is connecting to T3"], ["status", true, null]], "connecting, then up: never stopped");
});

// Integration review: the feed knows it is down before the HTTP status probes finish.
test("review integration: a feed outage already pushed reaches GET status without waiting on auth/session", async (t) => {
  const t3 = streamingT3(opening);
  const s = await feedService(t, t3, { retryMs: 60_000 });
  s.adapter.startFeed();
  await settle();
  assert.equal((await s.status()).error, null);
  const page = await pageEvents(s.app);
  t.after(page.close);
  await page.until(() => false, 20);
  t3.feedSocket().close();
  assert.ok(await page.until((events) => events.some((event) => event.event === "status" && event.data.up === false), 200));
  const reach = s.stack.changes.status()!;
  assert.equal(reach.up, false);

  const auth = s.adapter.authSession.bind(s.adapter);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  s.adapter.authSession = async () => { await held; return auth(); };
  const reading = s.status();
  let prompt: boolean;
  try {
    prompt = await Promise.race([reading.then(() => true), sleep(100).then(() => false)]);
  } finally {
    release();
  }
  const status = await reading;
  assert.deepEqual([status.error, status.feed.state], [reach.error, "down"]);
  assert.equal(prompt, true, "the chip must receive the feed outage already pushed to the banner, without waiting for HTTP auth/session");
});

test("while an outage is known, GET /api/status answers at once with what T3 last said of itself, and asks T3 again once it is back", async (t) => {
  const t3 = streamingT3(opening);
  const s = await feedService(t, t3, { retryMs: 300 });
  s.adapter.startFeed();
  await settle();
  const up = await s.status();
  assert.deepEqual([up.error, (up as unknown as { environment: { serverVersion: string } }).environment.serverVersion], [null, ENVIRONMENT.serverVersion]);
  t3.feedSocket().close();
  await settle();
  // T3 holds every request now: none is waited on.
  const describe = s.adapter.describe.bind(s.adapter);
  let asked = 0;
  s.adapter.describe = async () => {
    asked += 1;
    return await new Promise<never>(() => {});
  };
  const started = Date.now();
  const down = (await s.status()) as unknown as { error: string; environment: { serverVersion: string } | null };
  assert.ok(Date.now() - started < 100, `answered in ${Date.now() - started} ms`);
  assert.deepEqual([down.error, down.environment?.serverVersion, asked], ["T3 closed the connection", ENVIRONMENT.serverVersion, 0], "the outage, with what T3 last said of itself; T3 not asked");
  s.adapter.describe = describe;
  await sleep(400);
  await settle();
  const back = await s.status();
  assert.deepEqual([back.error, back.feed.state], [null, "connected"]);
});
