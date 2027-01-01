/**
 * The read API on the rooms' journal (stage 4/5 plan, item L4c): the room routes, the board, the overview and the room's
 * spend. The shapes are in src/domain/engineView.ts.
 *
 * Everything is read from the journal's fold on each request, through the host's projection, and kept nowhere else, so
 * a restart or a rebuild gives the same view. The journal has no clock: times come from T3 by one rule (EngineTime),
 * read once per T3 run or message and remembered (they never change once T3 has them). No answer waits long for them:
 * a page gets the times known by then, and its room is announced when T3 brings the rest. The user's marks (seen, notices
 * dismissed) are journal sequences in rooms.sqlite's kv, next to the threads' seen marks (src/app/seen.ts).
 */
import type { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { T3Adapter, T3ThreadDetail, T3ThreadShell } from "../adapter/types.ts";
import { backgroundOf, isRunActive, runForMessage } from "../adapter/types.ts";
import type { AppStack } from "../app/bootstrap.ts";
import { isPost } from "../app/boardEngine.ts";
import { messageAttachmentIds, messageOf } from "../app/engineMessages.ts";
import { roomStateView } from "../app/roomState.ts";
import { isAfter, seenMarks } from "../app/seen.ts";
import { liveFeed, pauseOf, runningRun } from "../app/threadView.ts";
import { browsersForRoom, effectiveBrowser } from "../browser/catalog.ts";
import { ROOM_NOTE } from "../briefing/envelope.ts";
import type { Repos } from "../db/repos.ts";
import type {
  EngineActivityView, EngineBlockedView, EngineBoardPage, EngineClaim, EngineMemberStatus, EngineNews, EngineNoticeMarks,
  EngineOverview, EngineOverviewMember, EngineOverviewRoom, EngineShelfCount, EngineShelfThread, EnginePost, EnginePostKind, EngineRef, EngineRequestView,
  EngineRoomCosts, EngineRoomCounts, EngineRoomListItem, EngineRoomSnapshot, EngineRunDetail, EngineRunView,
  EngineSeatView, EngineStreamData, EngineT3Ref, EngineTime,
} from "../domain/engineView.ts";
import { RoomError } from "../domain/errors.ts";
import type { Participant, Room } from "../domain/types.ts";
import { isPausedNotice } from "../domain/usageLimit.ts";
import { deliveredInputs, inputTree, unread } from "../engine/index.ts";
import type { Activity, Projection, RoomEvent, Run } from "../engine/index.ts";
import { KEEP_ALIVE_REPLY, backroomRequest, finalTargets } from "../runtime/index.ts";
import { withoutStatusLine } from "../runtime/status.ts";
import { frozenDispatch, oncePerSnapshot } from "../runtime/work.ts";
import type { ThreadCosts } from "../usage/threadCosts.ts";

// ---------------- times from T3 ----------------

/** A T3 time an event is anchored to: a message's createdAt, or one of a run's times. */
export type Anchor =
  | { threadId: string; message: string }
  | { threadId: string; run: string; field: "requestedAt" | "startedAt" | "completedAt" };

interface RunTimes { requestedAt: string | null; startedAt: string | null; completedAt: string | null }

/** A read of one thread for times: the anchors wanted from it, by key, and the rooms whose pages were answered without them. */
interface Job { wanted: Map<string, Anchor>; rooms: Set<string> }

/** One kind of read for times: at most `width` at T3, and per thread one job waiting and one read at a time. */
interface Lane {
  bounded: boolean;
  width: number;
  waiting: Map<string, Job>;
  reading: Set<string>;
  /** Threads whose latest read failed: how often in a row, and until when they are not read. It starts at `retryMs` and doubles up to `retryMaxMs`. */
  failed: Map<string, { times: number; until: number }>;
  retryMs: number;
  retryMaxMs: number;
}

/**
 * T3's times for the anchors the journal names, remembered: a message's or a finished run's times never change. An
 * anchor not known yet is looked for in its thread's bounded read, and in the whole thread when that read does not list
 * it: only a whole read is evidence that a run or message is gone. A long thread's whole read costs T3 seconds and tens
 * of megabytes, and after a restart every time is unknown, so one whole read is at T3 at a time, and four bounded ones:
 * seated threads first, then the others, then those whose latest read failed. An anchor left unknown (T3 down, a queued
 * run's start) is looked for again at most once per `rereadMs`, and a thread whose whole read failed is not read whole
 * for `wholeRetryMs`, doubling up to five minutes.
 */
export class T3Times {
  /** Moves on with each read that brought a time: what was built from the times before it is out of date. */
  version = 0;
  private readonly threads = new Map<string, { runs: Map<string, RunTimes>; messages: Map<string, string> }>();
  /** When an anchor (by key) that was left unknown may be looked for again. */
  private readonly retryAt = new Map<string, number>();
  /** Runs and messages a whole read of their thread did not have (rolled back, deleted): not asked for again. */
  private readonly absent = new Set<string>();
  /** The job each anchor being looked for (by key) is in. */
  private readonly jobs = new Map<string, Job>();
  private readonly bounded: Lane;
  private readonly whole: Lane;
  /** The pages waiting for times now, each for `waitMs` at most: told of every job's end. */
  private readonly pages = new Set<(threadId: string, answered: boolean) => void>();
  /** The seated threads as times were last asked for. */
  private seatedNow: ReadonlySet<string> = new Set();
  private readonly adapter: Pick<T3Adapter, "getThreadDetail">;
  private readonly seated: () => ReadonlySet<string>;
  private readonly late: (roomId: string) => void;
  private readonly now: () => number;
  private readonly rereadMs: number;
  private readonly waitMs: number;

  /** `seated`: the threads seats are on now. `late`: T3 brought times a page of the room was answered without. */
  constructor(adapter: Pick<T3Adapter, "getThreadDetail">, options: { seated?: () => ReadonlySet<string>; late?: (roomId: string) => void; now?: () => number; rereadMs?: number; wholeRetryMs?: number; waitMs?: number } = {}) {
    this.adapter = adapter;
    this.seated = options.seated ?? (() => new Set());
    this.late = options.late ?? (() => undefined);
    this.now = options.now ?? Date.now;
    this.rereadMs = options.rereadMs ?? 2000;
    this.waitMs = options.waitMs ?? 250;
    const lane = (bounded: boolean, width: number, retryMs: number, retryMaxMs: number): Lane => ({ bounded, width, retryMs, retryMaxMs, waiting: new Map(), reading: new Set(), failed: new Map() });
    this.bounded = lane(true, 4, this.rereadMs, this.rereadMs);
    this.whole = lane(false, 1, options.wholeRetryMs ?? 30_000, 5 * 60_000);
  }

  time(a: Anchor): string | null {
    const thread = this.threads.get(a.threadId);
    if (!thread) return null;
    return "message" in a ? (thread.messages.get(a.message) ?? null) : (thread.runs.get(a.run)?.[a.field] ?? null);
  }

  /**
   * Look for the anchors not known yet (a known run whose time is still null, such as a queued run's start, is looked
   * for again), for at most `waitMs`: the reads go on behind the answer, and the room is told of what they bring
   * (`late`). False when T3 failed to answer one of them by then.
   */
  async fill(anchors: Iterable<Anchor>, roomId: string | null = null): Promise<boolean> {
    const wanted = new Map<string, Anchor>();
    for (const a of anchors) {
      if (this.time(a) !== null || this.absent.has(keyOf(a))) continue;
      const key = fieldKey(a);
      if (!this.jobs.has(key)) {
        if (this.now() < (this.retryAt.get(key) ?? -Infinity)) continue;
        this.want(this.bounded, key, a);
      }
      wanted.set(key, a);
    }
    if (wanted.size === 0) return true;
    this.seatedNow = this.seated();
    // Once every page asking now has asked: the order holds from the first read.
    queueMicrotask(() => this.next(this.bounded));
    const threads = new Set([...wanted.values()].map((a) => a.threadId));
    const open = () => [...wanted].filter(([key, a]) => this.time(a) === null && this.jobs.has(key));
    let reachable = true;
    await new Promise<void>((resolve) => {
      const go = () => {
        clearTimeout(timer);
        this.pages.delete(ended);
        resolve();
      };
      const ended = (threadId: string, answered: boolean) => {
        if (!threads.has(threadId)) return;
        if (!answered) reachable = false;
        if (open().length === 0) go();
      };
      const timer = setTimeout(go, this.waitMs);
      this.pages.add(ended);
    });
    if (roomId !== null) for (const [key] of open()) this.jobs.get(key)!.rooms.add(roomId);
    return reachable;
  }

  /** Put an anchor in the lane's waiting job for its thread. */
  private want(lane: Lane, key: string, a: Anchor): Job {
    const job = lane.waiting.get(a.threadId) ?? { wanted: new Map<string, Anchor>(), rooms: new Set<string>() };
    lane.waiting.set(a.threadId, job);
    job.wanted.set(key, a);
    this.jobs.set(key, job);
    return job;
  }

  private next(lane: Lane): void {
    while (lane.reading.size < lane.width) {
      const rank = (threadId: string) => (lane.failed.has(threadId) ? 2 : this.seatedNow.has(threadId) ? 0 : 1);
      const threadId = [...lane.waiting.keys()].filter((id) => !lane.reading.has(id)).sort((a, b) => rank(a) - rank(b))[0];
      if (threadId === undefined) return;
      const job = lane.waiting.get(threadId)!;
      lane.waiting.delete(threadId);
      // Decided now, not when it was asked for: a read of the thread since may have failed, or brought every time.
      const held = this.now() < (lane.failed.get(threadId)?.until ?? -Infinity);
      if (held || [...job.wanted.values()].every((a) => this.time(a) !== null)) this.end(lane, threadId, job, null);
      else void this.read(lane, threadId, job);
    }
  }

  private async read(lane: Lane, threadId: string, job: Job): Promise<void> {
    lane.reading.add(threadId);
    let listed: Set<string> | null = null;
    try {
      const detail = await this.adapter.getThreadDetail(threadId, { bounded: lane.bounded });
      lane.failed.delete(threadId);
      this.remember(threadId, detail);
      listed = new Set([...(detail?.runs ?? []), ...(detail?.messages ?? [])].map((x) => x.id));
    } catch {
      const times = (lane.failed.get(threadId)?.times ?? 0) + 1;
      lane.failed.set(threadId, { times, until: this.now() + Math.min(lane.retryMaxMs, lane.retryMs * 2 ** (times - 1)) });
    }
    lane.reading.delete(threadId);
    this.end(lane, threadId, job, listed, listed !== null);
    this.next(lane);
  }

  /** A job is over: what it leaves unknown goes to the whole read, is gone, or waits. `listed`: the runs and messages its read had, null without one. */
  private end(lane: Lane, threadId: string, job: Job, listed: ReadonlySet<string> | null, answered = true): void {
    for (const [key, a] of job.wanted) {
      this.jobs.delete(key);
      if (this.time(a) !== null) continue;
      if (listed === null || listed.has("message" in a ? a.message : a.run)) this.retryAt.set(key, Math.max(this.now() + this.rereadMs, lane.failed.get(threadId)?.until ?? 0));
      else if (!lane.bounded) this.absent.add(keyOf(a));
      else {
        const whole = this.want(this.whole, key, a);
        for (const roomId of job.rooms) whole.rooms.add(roomId);
      }
    }
    if ([...job.wanted.values()].some((a) => this.time(a) !== null)) for (const roomId of job.rooms) this.late(roomId);
    for (const ended of [...this.pages]) ended(threadId, answered);
    if (lane.bounded) this.next(this.whole);
  }

  /** Keep the read's times; one it does not give yet never takes the place of one known: a slow read can be the older. */
  private remember(threadId: string, detail: T3ThreadDetail | null): void {
    const known = this.threads.get(threadId) ?? { runs: new Map<string, RunTimes>(), messages: new Map<string, string>() };
    for (const run of detail?.runs ?? []) {
      const before = known.runs.get(run.id);
      const now = { requestedAt: run.requestedAt ?? before?.requestedAt ?? null, startedAt: run.startedAt ?? before?.startedAt ?? null, completedAt: run.completedAt ?? before?.completedAt ?? null };
      if (now.requestedAt !== before?.requestedAt || now.startedAt !== before?.startedAt || now.completedAt !== before?.completedAt) this.version += 1;
      known.runs.set(run.id, now);
    }
    for (const message of detail?.messages ?? []) {
      if (known.messages.get(message.id) !== message.createdAt) this.version += 1;
      known.messages.set(message.id, message.createdAt);
    }
    this.threads.set(threadId, known);
  }
}

function keyOf(a: Anchor): string {
  return JSON.stringify("message" in a ? [a.threadId, "message", a.message] : [a.threadId, "run", a.run]);
}
function fieldKey(a: Anchor): string {
  return JSON.stringify("message" in a ? [a.threadId, "message", a.message] : [a.threadId, "run", a.run, a.field]);
}

/** The command an event came from: the journal's command key is [actor, command ID]. */
function commandOf(event: RoomEvent): { actor: string; id: string } {
  const [actor, id] = JSON.parse(event.commandKey) as [string, string];
  return { actor, id };
}

/** The T3 run each host run was matched to: its `providerRunId`, recorded when T3 took it. */
export function t3RunIds(p: Projection): Map<string, string> {
  const out = new Map<string, string>();
  for (const run of p.runs.values()) if (run.providerRunId) out.set(run.id, run.providerRunId);
  return out;
}

/** `t3run:<thread>:<run>` (a turn's note, a continuation's output) and its `:<activity>` siblings: the thread, the run, and whether it is the run's own key. */
function t3RunKey(id: string, threads: ReadonlySet<string>): { threadId: string; runId: string; own: boolean } | null {
  const threadId = id.startsWith("t3run:") ? threadIn(id, threads) : undefined;
  if (threadId === undefined) return null;
  const rest = id.slice(`t3run:${threadId}:`.length);
  // A settle of several background activities keys the earlier outputs `<run key>:bg:<host run>` (host.ts).
  const cut = rest.lastIndexOf(":bg:");
  return cut > 0 ? { threadId, runId: rest.slice(0, cut), own: false } : { threadId, runId: rest, own: true };
}

/** The seats' thread a `t3run:<thread>:…` or `t3msg:<thread>:…` ID names: the longest that fits, as IDs can hold colons. */
function threadIn(id: string, threads: ReadonlySet<string>): string | undefined {
  const start = id.indexOf(":") + 1;
  for (let end = id.lastIndexOf(":"); end > start; end = id.lastIndexOf(":", end - 1)) {
    const threadId = id.slice(start, end);
    if (threads.has(threadId)) return threadId;
  }
  return undefined;
}

const threadsOf = (p: Projection): ReadonlySet<string> => new Set([...p.seats.values()].map((s) => s.threadId));

/** The EngineTime rule (src/domain/engineView.ts): each event's T3 anchor, by the command it came from. */
export const anchorsOf = oncePerSnapshot((p): ReadonlyMap<number, Anchor> => {
  const threads = threadsOf(p);
  const t3 = t3RunIds(p);
  const hostRun = (runId: string, field: "requestedAt" | "startedAt" | "completedAt"): Anchor | null => {
    const run = p.runs.get(runId);
    const threadId = run ? p.seats.get(run.seatId)?.threadId : undefined;
    const id = t3.get(runId);
    return run && threadId && id ? { threadId, run: id, field } : null;
  };
  const out = new Map<number, Anchor>();
  for (const event of p.events) {
    const { actor, id } = commandOf(event);
    let anchor: Anchor | null = null;
    if (id.startsWith("t3msg:")) {
      const threadId = threadIn(id, threads);
      if (threadId) anchor = { threadId, message: id.slice(`t3msg:${threadId}:`.length) };
    } else if (id.startsWith("t3run:")) {
      const key = t3RunKey(id, threads);
      if (key) anchor = { threadId: key.threadId, run: key.runId, field: "completedAt" };
    } else if (actor === "$system") {
      const host = /^(?:output|end|activity:bg):(.+)$/.exec(id);
      const phase = /^phase:(.+):(accepted|running)$/.exec(id);
      if (host) anchor = hostRun(host[1]!, "completedAt");
      else if (phase) anchor = hostRun(phase[1]!, phase[2] === "accepted" ? "requestedAt" : "startedAt");
    }
    if (anchor) out.set(event.seq, anchor);
  }
  return out;
});

/** Each event's time by the rule: exact from its anchor, and the latest exact time before it as a lower bound. */
export function timesOf(p: Projection, anchors: ReadonlyMap<number, Anchor>, time: (a: Anchor) => string | null): EngineTime[] {
  const out: EngineTime[] = [];
  let latest: string | null = null;
  for (const event of p.events) {
    const anchor = anchors.get(event.seq);
    const at = anchor ? time(anchor) : null;
    out.push({ at, after: latest });
    if (at !== null && (latest === null || isAfter(at, latest))) latest = at;
  }
  return out;
}

// ---------------- the journal as the board ----------------

/** The board's #n of an event. The journal seq, as L2's briefings cite it (journalDirectory's default). */
export const boardNumber = (seq: number): number => seq;

/** What an event says on the board, or null for bookkeeping: exactly the posts `rooms-board index` lists (L3's isPost). */
export function postKind(event: RoomEvent): EnginePostKind | null {
  if (!isPost(event)) return null;
  const d = event.data;
  switch (d.kind) {
    case "request": case "correction": case "cancel": case "note": case "progress": case "notice": case "retry": case "transfer":
      return d.kind;
    case "delivery.blocked":
      return "blocked";
    case "output":
      return "output";
    default:
      return null;
  }
}

/**
 * The posts that stand for a turn (EnginePost.turn), each with its thread and T3 run: a run's final (its T3 run, or
 * none when T3 never recorded it), and the follow-up or note a T3 turn the room did not start was imported as (its own
 * `t3run:` key). One post per T3 run: the first wins.
 */
export const turnPosts = oncePerSnapshot((p): ReadonlyMap<string, { threadId: string; t3RunId: string | null }> => {
  const threads = threadsOf(p);
  const t3 = t3RunIds(p);
  const out = new Map<string, { threadId: string; t3RunId: string | null }>();
  const seen = new Set<string>();
  for (const event of p.events) {
    if (!postKind(event)) continue;
    const d = event.data;
    let turn: { threadId: string; t3RunId: string | null } | null = null;
    if (d.kind === "output" && d.sourceKey.startsWith("final:") && d.association.kind === "run") {
      const run = p.runs.get(d.association.id);
      const threadId = run ? p.seats.get(run.seatId)?.threadId : undefined;
      if (threadId) turn = { threadId, t3RunId: t3.get(d.association.id) ?? null };
    } else if (d.kind === "output" || d.kind === "note" || d.kind === "progress") {
      const key = t3RunKey(commandOf(event).id, threads);
      if (key?.own) turn = { threadId: key.threadId, t3RunId: key.runId };
    }
    if (!turn) continue;
    if (turn.t3RunId !== null) {
      const key = JSON.stringify([turn.threadId, turn.t3RunId]);
      if (seen.has(key)) continue;
      seen.add(key);
    }
    out.set(event.id, turn);
  }
  return out;
});

export interface SeatMeta { participantId: string; alias: string }

export interface ViewInput {
  p: Projection;
  meta?: ReadonlyMap<string, SeatMeta>;
  /** Each event's time (timesOf), by seq; none gives null times. */
  times?: readonly EngineTime[];
  /** T3's times as read (T3Times.time): a run's own start and end. */
  t3?: (a: Anchor) => string | null;
  marks?: EngineNoticeMarks;
  /** The attachment IDs of a user message's images (L4a's record); none by default. */
  attachments?: (messageId: string) => string[];
}

/** The whole journal as the read API shows it. Pure: the same projection gives the same view. */
export interface JournalView {
  head: number;
  posts: EnginePost[];
  requests: EngineRequestView[];
  runs: EngineRunView[];
  seats: EngineSeatView[];
  blocked: EngineBlockedView[];
  activities: EngineActivityView[];
  needsYou: EnginePost[];
  counts: Omit<EngineRoomCounts, "needsYou">;
}

const LIVE: ReadonlySet<string> = new Set(["accepted", "running", "uncertain"]);
const isPending = (a: Activity) => a.status === "pending" || a.status === "uncertain";

export function journalView(input: ViewInput): JournalView {
  const { p } = input;
  const meta = input.meta ?? new Map<string, SeatMeta>();
  const marks = input.marks ?? { through: 0, ids: [] };
  const timeOf = (seq: number): EngineTime => input.times?.[seq - 1] ?? { at: null, after: null };
  const seqOf = new Map(p.events.map((e) => [e.id, e.seq]));
  const ref = (requestId: string): EngineRef => {
    const seq = seqOf.get(requestId);
    return { requestId, number: seq === undefined ? null : boardNumber(seq), owner: p.requests.get(requestId)?.owner ?? null };
  };
  const at = (eventId: string | null): { seq: number; number: number } | null => {
    const seq = eventId === null ? undefined : seqOf.get(eventId);
    return seq === undefined ? null : { seq, number: boardNumber(seq) };
  };
  const threads = threadsOf(p);
  const t3 = t3RunIds(p);
  const retried = new Set(p.events.flatMap((e) => (e.data.kind === "retry" ? [e.data.runId] : [])));
  const activityStart = new Map(p.events.flatMap((e) => (e.data.kind === "activity.started" ? [[e.data.activity.id, e.seq] as const] : [])));
  const dismissed = new Set(marks.ids);
  const turns = turnPosts(p);
  const messageRef = (requestId: string) => {
    const ref3 = messageOf(requestId);
    return ref3 ? { id: ref3.messageId, index: ref3.index, attachmentIds: input.attachments?.(ref3.messageId) ?? [] } : null;
  };

  const eventById = (eventId: string | null | undefined): RoomEvent | undefined => {
    const seq = eventId ? seqOf.get(eventId) : undefined;
    return seq === undefined ? undefined : p.events[seq - 1];
  };
  /** Answered before `seq` by `author`: what "after answer" means for a later note or output (plan §5). */
  const answeredBefore = (requestId: string, seq: number, author: string): boolean => {
    const q = p.requests.get(requestId);
    const answer = eventById(q?.answerId);
    return q?.state === "answered" && answer !== undefined && answer.seq < seq && answer.data.kind === "output" && answer.data.author === author;
  };

  const reserved = new Map(p.events.flatMap((e) => (e.data.kind === "run.prepared" ? [[e.data.run.id, e.seq] as const] : [])));
  const inputsOf = new Map([...p.runs.keys()].map((id) => [id, deliveredInputs(p, id).map((i) => i.seq)]));
  /** What a run already going when it was posted took into its turn (M1). */
  const intoTurn = new Set([...inputsOf].flatMap(([id, seqs]) => seqs.filter((seq) => seq > (reserved.get(id) ?? 0))));

  const posts: EnginePost[] = [];
  for (const event of p.events) {
    const kind = postKind(event);
    if (!kind) continue;
    const d = event.data;
    const base = {
      seq: event.seq,
      number: boardNumber(event.seq),
      id: event.id,
      kind,
      author: "author" in d ? d.author : "$system",
      to: "recipients" in d ? [...d.recipients] : [],
      body: "",
      about: [] as EngineRef[],
      turn: turns.has(event.id),
      ...timeOf(event.seq),
    };
    const post: EnginePost = base;
    switch (d.kind) {
      case "request": {
        const q = p.requests.get(d.request.id);
        post.body = d.request.body;
        post.about = [ref(d.request.id)];
        post.request = {
          id: d.request.id, parentId: d.request.parentId, rootId: d.request.rootId,
          owner: q?.owner ?? d.request.owner, returnTo: q?.returnTo ?? d.request.returnTo,
          state: q?.state ?? "open", answer: at(q?.answerId ?? null), corrections: q?.corrections.length ?? 0,
          intoTurn: intoTurn.has(event.seq), message: messageRef(d.request.id),
        };
        break;
      }
      case "correction":
        post.body = d.body;
        post.about = [ref(d.requestId)];
        break;
      case "cancel":
        post.body = d.applied ? "Request cancelled" : "Cancel requested";
        post.about = [ref(d.requestId)];
        post.cancel = { applied: d.applied };
        break;
      case "note": {
        post.body = d.body;
        post.about = d.requestIds.map(ref);
        const { id } = commandOf(event);
        const turn = id.startsWith("t3run:") ? t3RunKey(id, threads) : null;
        const message = id.startsWith("t3msg:") ? threadIn(id, threads) : undefined;
        post.note = {
          source: turn ? "t3-turn" : message ? "t3-message" : id.startsWith("cancel-deferred:") ? "deferred-cancel" : id.startsWith(KEEP_ALIVE_REPLY) ? "keep-alive" : "post",
          room: d.milestone === ROOM_NOTE,
          t3: turn ? { threadId: turn.threadId, runId: turn.runId, messageId: null } : message ? { threadId: message, runId: null, messageId: id.slice(`t3msg:${message}:`.length) } : null,
          afterAnswer: d.author.startsWith("$") ? false : d.requestIds.some((r) => answeredBefore(r, event.seq, d.author)),
        };
        break;
      }
      case "progress": {
        post.body = d.body;
        post.about = d.requestIds.map(ref);
        const { id } = commandOf(event);
        const turn = id.startsWith("t3run:") ? t3RunKey(id, threads) : null;
        post.progress = { milestone: d.milestone, working: d.milestone === "working", t3: turn ? { threadId: turn.threadId, runId: turn.runId, messageId: null } : null };
        break;
      }
      case "output": {
        post.body = d.body;
        const named = "requestIds" in d.disposition ? d.disposition.requestIds : [];
        post.about = named.map(ref);
        const activity = d.association.kind === "activity" ? p.activities.get(d.association.id) : undefined;
        const runId = d.association.kind === "run" ? d.association.id : (activity?.runId ?? null);
        const source = d.sourceKey.startsWith("final:") ? "final" : d.sourceKey.startsWith("answer:") ? "answer" : d.sourceKey.startsWith("t3run:") ? "continuation" : d.sourceKey.startsWith("idle:") ? "idle" : "other";
        const turn = source === "continuation" ? t3RunKey(d.sourceKey, threads) : null;
        const hostT3 = source === "final" && runId ? t3.get(runId) : undefined;
        const seatThread = p.seats.get(d.author)?.threadId;
        const ref3: EngineT3Ref | null = turn ? { threadId: turn.threadId, runId: turn.runId, messageId: null } : hostT3 && seatThread ? { threadId: seatThread, runId: hostT3, messageId: null } : null;
        post.output = {
          disposition: d.disposition.kind === "silent" ? "yield" : d.disposition.kind,
          claims: d.claims.map((c): EngineClaim => ({ ...ref(c.requestId), outcome: c.outcome, returnTo: c.returnTo })),
          source, runId, activityId: activity?.id ?? null, t3: ref3,
          afterAnswer: d.disposition.kind !== "answer" && named.some((r) => answeredBefore(r, event.seq, d.author)),
        };
        break;
      }
      case "notice": {
        post.body = d.body;
        post.about = d.requestIds.map(ref);
        const run = p.runs.get(d.causeId) ?? null;
        // A run woken only by a cancel (a member whose thread keeps failing, given the cancel of the request it failed)
        // that failed: the engine's "Recovery failure", addressed to nobody. There is nothing to send again and nobody
        // waits on it: the failure that matters is the one on the request, so it stays on the board and off every list.
        // A run woken by a notice is not one of these: the Consigliere told of a member's failure whose own thread fails
        // stalls the room, so that failure is the user's, with its Retry.
        const delivered = run ? inputTree(deliveredInputs(p, run.id)) : [];
        const recovery = d.intent === "error" && delivered.length > 0 && delivered.every((i) => i.intent === "cancel");
        const wasRetried = run !== null && retried.has(run.id);
        // Every request the failed run was on is closed (answered or cancelled since): sending it again would do work
        // nobody asks for any more, so it is neither retried from here nor waiting on you.
        const settled = d.requestIds.length > 0 && d.requestIds.every((r) => p.requests.get(r)?.state !== "open");
        const retryable = run !== null && !recovery && !wasRetried && !settled && run.phase === "terminal" && run.failure !== null && p.seats.get(run.seatId)?.status !== "retired";
        // About Backroom's requests alone (a briefing, a reseat's checkpoint or call-off; journals from before B1 hold
        // them in the user's name) and reaching the Consigliere: it is his, whatever its recipients say. It keeps Retry.
        const backroom = d.requestIds.length > 0 && d.requestIds.every((id) => {
          const q = p.requests.get(id);
          return q !== undefined && backroomRequest(q);
        }) && d.recipients.some((r) => !r.startsWith("$"));
        const toUser = !backroom && (d.recipients.includes("$user") || d.recipients.length === 0);
        const isDismissed = event.seq <= marks.through || dismissed.has(event.id);
        // A turn a usage limit paused waits on T3, which continues it at the reset, not on you: it keeps Retry.
        const paused = d.intent === "error" && isPausedNotice(d.body);
        post.notice = {
          intent: d.intent, runId: run?.id ?? null, seatId: run?.seatId ?? null, retryRunId: retryable ? run.id : null, retried: wasRetried, dismissed: isDismissed, backroom,
          needsYou: toUser && !paused && !recovery && !isDismissed && !wasRetried && !settled,
        };
        break;
      }
      case "retry":
        post.body = d.body;
        post.about = d.requestIds.map(ref);
        post.retry = { runId: d.runId };
        break;
      case "transfer":
        post.body = d.body;
        post.about = [...d.owned, ...d.awaited].map(ref);
        post.transfer = { oldSeatId: d.oldSeatId, newSeatId: d.newSeatId, owned: [...d.owned], awaited: [...d.awaited] };
        break;
      case "delivery.blocked": {
        const seq = seqOf.get(d.eventId);
        post.body = `#${seq === undefined ? "?" : boardNumber(seq)} needs ${d.requiredBytes} bytes to reach ${meta.get(d.seatId)?.alias ?? d.seatId}: over the delivery budget.`;
        post.blocked = { seatId: d.seatId, eventId: d.eventId, number: seq === undefined ? null : boardNumber(seq), requiredBytes: d.requiredBytes };
        break;
      }
    }
    posts.push(post);
  }

  const pending = [...p.activities.values()].filter(isPending);
  const activityView = (a: Activity): EngineActivityView => {
    const seq = activityStart.get(a.id);
    return {
      id: a.id, kind: a.id.startsWith("bg:") ? "bg" : a.id.startsWith("work:") ? "work" : "other", seatId: a.seatId, runId: a.runId,
      requestIds: [...a.requestIds], status: a.status, memberHeld: a.id.startsWith("work:"), since: seq === undefined ? { at: null, after: null } : timeOf(seq),
    };
  };
  const activities = pending.map(activityView);

  /** What a run works on: §1's targets and what it marked working while live; what its final named once ended. */
  const workOf = (run: Run): string[] => {
    if (run.phase === "terminal") {
      const output = eventById(p.sourceKeys.get(`final:${run.id}`))?.data;
      return output?.kind === "output" && "requestIds" in output.disposition ? [...output.disposition.requestIds] : [];
    }
    const held = pending.filter((a) => a.runId === run.id && a.id.startsWith("work:")).flatMap((a) => a.requestIds.filter((r) => p.requests.get(r)?.state === "open"));
    return [...new Set([...finalTargets(p, run), ...held])];
  };

  const runs: EngineRunView[] = [];
  for (const run of p.runs.values()) {
    const seat = p.seats.get(run.seatId);
    const t3RunId = t3.get(run.id) ?? null;
    const t3Time = (field: "requestedAt" | "startedAt" | "completedAt") => (t3RunId && seat && input.t3 ? input.t3({ threadId: seat.threadId, run: t3RunId, field }) : null);
    runs.push({
      id: run.id, seatId: run.seatId, threadId: seat?.threadId ?? "", phase: run.phase, t3RunId, reservedSeq: reserved.get(run.id) ?? 0,
      through: run.through, inputs: inputsOf.get(run.id)!, requestIds: workOf(run), failure: run.failure,
      output: at(p.sourceKeys.get(`final:${run.id}`) ?? null), startedAt: t3Time("startedAt") ?? t3Time("requestedAt"), endedAt: t3Time("completedAt"),
    });
  }
  runs.sort((a, b) => a.reservedSeq - b.reservedSeq);

  const blockedEvents = new Map<string, { eventId: string; requiredBytes: number }>();
  for (const event of p.events) if (event.data.kind === "delivery.blocked") blockedEvents.set(event.data.seatId, { eventId: event.data.eventId, requiredBytes: event.data.requiredBytes });
  const blocked: EngineBlockedView[] = [];
  for (const [seatId, eventId] of p.blocked) {
    const seq = seqOf.get(eventId);
    blocked.push({ seatId, eventId, number: seq === undefined ? null : boardNumber(seq), requiredBytes: blockedEvents.get(seatId)?.eventId === eventId ? blockedEvents.get(seatId)!.requiredBytes : 0 });
  }

  const children = new Map<string, string[]>();
  for (const q of p.requests.values()) if (q.parentId && q.state === "open") children.set(q.parentId, [...(children.get(q.parentId) ?? []), q.id]);
  const requests: EngineRequestView[] = [];
  for (const q of p.requests.values()) {
    if (q.state !== "open") continue;
    const seq = seqOf.get(q.id) ?? 0;
    const owner = p.seats.get(q.owner);
    const live = owner?.activeRunId ? p.runs.get(owner.activeRunId) : undefined;
    requests.push({
      id: q.id, number: boardNumber(seq), seq, parentId: q.parentId, rootId: q.rootId, owner: q.owner, returnTo: q.returnTo, state: q.state,
      preview: q.body.slice(0, 400), corrections: q.corrections.length,
      openChildren: children.get(q.id) ?? [],
      activityIds: pending.filter((a) => a.requestIds.includes(q.id)).map((a) => a.id),
      runId: live && LIVE.has(live.phase) && workOf(live).includes(q.id) ? live.id : null,
      messageId: messageOf(q.id)?.messageId ?? null,
    });
  }
  requests.sort((a, b) => a.seq - b.seq);

  // Who held the Consigliere's role at any point of the journal (the fold's own rule), and where each reseat moved a seat's work.
  const held = new Set<string>();
  const reseatedTo = new Map<string, string>();
  let role: string | null = null;
  for (const event of p.events) {
    const d = event.data;
    if (d.kind === "seat.created" && d.orchestrator) role = d.seatId;
    else if (d.kind === "seat.retired" && role === d.seatId) role = null;
    else if (d.kind === "orchestrator.set") role = d.seatId;
    else if (d.kind === "transfer") {
      reseatedTo.set(d.oldSeatId, d.newSeatId);
      if (role === d.oldSeatId) role = d.newSeatId;
    }
    if (role !== null) held.add(role);
  }
  const everHis = (seatId: string): boolean => {
    for (let id: string | undefined = seatId, seen = new Set<string>(); id !== undefined && !seen.has(id); id = reseatedTo.get(id)) {
      if (held.has(id)) return true;
      seen.add(id);
    }
    return false;
  };

  const seats: EngineSeatView[] = [];
  let unreadTotal = 0;
  for (const seat of p.seats.values()) {
    const count = seat.status === "retired" ? 0 : unread(p, seat.id).length;
    unreadTotal += count;
    seats.push({
      seatId: seat.id, participantId: meta.get(seat.id)?.participantId ?? null, alias: meta.get(seat.id)?.alias ?? null, threadId: seat.threadId,
      status: seat.status, orchestrator: p.orchestrator === seat.id, consigliere: everHis(seat.id), cursor: seat.cursor, activeRunId: seat.activeRunId, unread: count,
      blocked: blocked.find((b) => b.seatId === seat.id) ?? null, activities: activities.filter((a) => a.seatId === seat.id),
      owns: requests.filter((q) => q.owner === seat.id).length, awaits: requests.filter((q) => q.returnTo === seat.id).length,
    });
  }

  const live = seats.filter((s) => s.status !== "retired");
  return {
    head: p.events.length,
    posts,
    requests,
    runs,
    seats,
    blocked,
    activities,
    needsYou: posts.filter((post) => post.notice?.needsYou),
    counts: {
      posts: posts.length,
      requests: p.requests.size,
      openRequests: requests.length,
      runs: p.runs.size,
      unresolvedRuns: [...p.runs.values()].filter((r) => r.phase !== "terminal").length,
      notices: posts.filter((post) => post.kind === "notice").length,
      blocked: p.blocked.size,
      pendingActivities: pending.length,
      unread: unreadTotal,
      busy: live.filter((s) => s.activeRunId !== null).length,
      waiting: live.filter((s) => s.activeRunId === null && s.unread > 0).length,
      working: live.filter((s) => s.activities.length > 0).length,
    },
  };
}

/**
 * News: the room's finishes after the seen mark, one per turn (EnginePost.turn): an explicit answer and the same turn's
 * final are one finish, and an idle settle repeats one. In a room with a
 * Consigliere only his (the workers answer him).
 */
export function newsOf(view: JournalView, seenSeq: number, onlySeats: ReadonlySet<string> | null): EngineNews {
  const finishes = view.posts.filter((post) => post.turn && post.seq > seenSeq && !post.author.startsWith("$") && (!onlySeats || onlySeats.has(post.author)));
  const newest = finishes[finishes.length - 1];
  const seat = newest ? view.seats.find((s) => s.seatId === newest.author) : undefined;
  return {
    seenSeq,
    unseen: finishes.length,
    latest: newest
      ? { seq: newest.seq, number: newest.number, at: newest.at, after: newest.after, seatId: newest.author, alias: seat?.alias ?? null, kind: newest.output?.disposition === "error" ? "failed" : "reply", preview: newest.body.slice(0, 400) }
      : null,
  };
}

// ---------------- spend ----------------

/**
 * The replies that carry spend: the turn posts (turnPosts) that have a T3 run, one per T3 run, never per output.
 * Explicit answers and idle settles carry none. Only posts count: a reply with nothing to show leaves its spend to the
 * next one. `at` is the T3 run's completedAt.
 */
export function replyCarriers(p: Projection, time: (a: Anchor) => string | null): Map<string, Array<{ eventId: string; t3RunId: string; at: string | null }>> {
  const out = new Map<string, Array<{ eventId: string; t3RunId: string; at: string | null }>>();
  for (const [eventId, turn] of turnPosts(p)) {
    if (turn.t3RunId === null) continue;
    const at = time({ threadId: turn.threadId, run: turn.t3RunId, field: "completedAt" });
    out.set(turn.threadId, [...(out.get(turn.threadId) ?? []), { eventId, t3RunId: turn.t3RunId, at }]);
  }
  return out;
}

type Cost = ReturnType<ThreadCosts["cost"]>;

/**
 * The room's spend (GET /api/rooms/:roomId/costs), on the journal's replies: a reply's spend
 * is what its thread used after the thread's previous reply up to its own T3 run's end; the open turn is what the
 * thread used since its last reply. A thread with a reply whose T3 time is unknown is left whole, never split by guess.
 */
export function roomCosts(input: {
  costs: ThreadCosts;
  repos: Repos;
  roomId: string;
  p: Projection;
  time: (a: Anchor) => string | null;
  now?: number;
}): EngineRoomCosts<Cost, ReturnType<ThreadCosts["context"]>> {
  const { costs, repos, roomId, p } = input;
  const participants = repos.listParticipants(roomId);
  const bindings = repos.listBindings(participants.map((x) => x.id));
  const threadsOf = (participantId: string) => [...new Set(bindings.filter((b) => b.participantId === participantId).map((b) => b.threadId))];
  const byParticipant: Record<string, Cost> = {};
  for (const participant of participants) byParticipant[participant.id] = costs.cost(threadsOf(participant.id));

  const byReply: Record<string, Cost> = {};
  const openTurns: Record<string, Cost> = {};
  const unsplit: string[] = [];
  const now = input.now ?? Date.now();
  const last = new Map<string, number>();
  for (const [threadId, list] of replyCarriers(p, input.time)) {
    if (list.some((reply) => reply.at === null || !Number.isFinite(Date.parse(reply.at)))) {
      unsplit.push(threadId);
      continue;
    }
    const replies = list.map((reply) => ({ eventId: reply.eventId, at: Date.parse(reply.at!) })).sort((a, b) => a.at - b.at);
    replies.forEach((reply, index) => {
      const part = costs.costBetween([threadId], index === 0 ? 0 : replies[index - 1]!.at + 1, reply.at);
      if (part.available && part.total.calls > 0) byReply[reply.eventId] = part;
    });
    last.set(threadId, replies.reduce((max, reply) => Math.max(max, reply.at), 0));
  }
  for (const participant of participants) {
    if (participant.retiredAt) continue;
    const threadId = repos.currentBinding(participant.id)?.threadId;
    if (!threadId || unsplit.includes(threadId)) continue;
    const part = costs.costBetween([threadId], (last.get(threadId) ?? 0) + 1, now);
    if (part.available && part.total.calls > 0) openTurns[participant.id] = part;
  }
  const contexts: Record<string, ReturnType<ThreadCosts["context"]>> = {};
  for (const participant of participants) {
    if (participant.retiredAt) continue;
    const threadId = repos.currentBinding(participant.id)?.threadId;
    if (threadId) contexts[participant.id] = costs.context([threadId], participant.modelSelection);
  }
  return {
    readAt: new Date(now).toISOString(),
    pricesFetchedAt: costs.pricesFetchedAt(),
    room: costs.cost([...new Set(bindings.map((b) => b.threadId))]),
    withoutEstimate: participants.filter((x) => !byParticipant[x.id]?.available).map((x) => x.id),
    participants: byParticipant,
    replies: byReply,
    openTurns,
    contexts,
    unsplit,
  };
}

// ---------------- the user's marks (rooms.sqlite kv) ----------------

const SEEN = (roomId: string) => `engine.seen.room:${roomId}`;
const NOTICES = (roomId: string) => `engine.notices.room:${roomId}`;

/** The seq the user has seen the room up to; 0 before the first look (Z5's import sets it to the imported head). */
export function seenSeq(repos: Repos, roomId: string): number {
  const value = Number(repos.getKv(SEEN(roomId)) ?? 0);
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

/** A mark only moves forward (another device may have seen more). */
export function markSeenSeq(repos: Repos, roomId: string, seq: number): number {
  const current = seenSeq(repos, roomId);
  if (seq <= current) return current;
  repos.setKv(SEEN(roomId), String(seq));
  return seq;
}

export function noticeMarks(repos: Repos, roomId: string): EngineNoticeMarks {
  try {
    const value = JSON.parse(repos.getKv(NOTICES(roomId)) ?? "null") as EngineNoticeMarks | null;
    if (value && Number.isSafeInteger(value.through) && Array.isArray(value.ids)) return { through: value.through, ids: value.ids.filter((id) => typeof id === "string") };
  } catch {
    // An unreadable mark is no mark.
  }
  return { through: 0, ids: [] };
}

/** Dismiss notices (by ID, or all up to a seq). The kept IDs are only those still needing you: the mark stays small. */
export function dismissNotices(repos: Repos, roomId: string, p: Projection, input: { ids?: string[]; through?: number }): EngineNoticeMarks {
  const marks = noticeMarks(repos, roomId);
  const through = Math.max(marks.through, input.through !== undefined && Number.isSafeInteger(input.through) ? Math.min(input.through, p.events.length) : 0);
  const known = new Set(p.events.filter((e) => e.data.kind === "notice").map((e) => e.id));
  const asked = new Set([...marks.ids, ...(input.ids ?? []).filter((id) => known.has(id))]);
  const view = journalView({ p, marks: { through, ids: [] } });
  const ids = view.needsYou.filter((post) => asked.has(post.id)).map((post) => post.id);
  const next = { through, ids };
  repos.setKv(NOTICES(roomId), JSON.stringify(next));
  return next;
}

// ---------------- member status, from the journal and T3 ----------------

export function memberStatus(input: {
  participant: Participant;
  repos: Repos;
  view: JournalView;
  shells: ReadonlyMap<string, T3ThreadShell> | null;
  native: ReadonlyArray<{ participantId: string; kind: string }>;
}): EngineMemberStatus {
  const { participant, view, shells } = input;
  const binding = input.repos.currentBinding(participant.id);
  const seat = binding ? view.seats.find((s) => s.seatId === binding.id) : undefined;
  const shell = binding && shells ? shells.get(binding.threadId) : undefined;
  const missing = shells !== null && binding !== null && (!shell || shell.deletedAt !== null);
  const run = seat?.activeRunId ? view.runs.find((r) => r.id === seat.activeRunId) : undefined;
  // T3 is running a run the room did not start. A run still being sent may be the room's; and a T3 run any host run of
  // the seat was matched to is the room's whether it is live or has just ended (T3's thread list, read at most once a
  // second, can still show it active right after the host imported its end).
  const hostT3 = new Set(view.runs.filter((r) => r.seatId === seat?.seatId && r.t3RunId !== null).map((r) => r.t3RunId!));
  const ours = (run !== undefined && (run.phase === "prepared" || run.phase === "sending")) || (shell?.activeRunId != null && hostT3.has(shell.activeRunId));
  const active = shell ? isRunActive(shell.status) || shell.activeRunId !== null : false;
  const native = input.native.filter((n) => n.participantId === participant.id);
  return {
    status: shell && !missing ? shell.status : "unknown",
    threadMissing: missing,
    externalActivity: active && !ours,
    pendingApprovals: native.some((n) => n.kind === "approval"),
    pendingUserInput: native.some((n) => n.kind === "user-input"),
    pendingSecret: native.some((n) => n.kind === "secret"),
    activeRunId: seat?.activeRunId ?? null,
    background: shell ? backgroundOf(shell) : null,
    paused: shell?.usageLimit && !missing ? pauseOf(shell.usageLimit) : null,
    seatId: seat?.seatId ?? null,
    working: (seat?.activities.length ?? 0) > 0,
    unread: seat?.unread ?? 0,
  };
}

// ---------------- the routes ----------------

export interface EngineViewOptions {
  /** How often an open stream looks at the journal's head for appends nobody announced (ms). */
  pollMs?: number;
  /** How long T3's thread list is reused between reads (ms). */
  shellsMs?: number;
}

/** The engine's reader as the routes need it: the host's projection and the rooms it serves. */
type Reader = Pick<AppStack["engine"], "view">;

/**
 * Whether the run T3 is running on a member's thread is the room's (the desk's `runningRun.startedByRoom`): its T3 run
 * is a host run's, or a host run still being sent matches it by its dispatch message (T3 took it and the host has not
 * recorded that yet). Otherwise it is a turn typed in T3, or one the member started itself.
 */
export function startedByHost(p: Projection, seatId: string, t3RunId: string, detail: T3ThreadDetail | null): boolean {
  const hostRuns = [...p.runs.values()].filter((r) => r.seatId === seatId);
  const t3 = t3RunIds(p);
  if (hostRuns.some((r) => t3.get(r.id) === t3RunId)) return true;
  return detail !== null && hostRuns.some((r) => (r.phase === "prepared" || r.phase === "sending") && runForMessage(detail, r.dispatchMessageId)?.id === t3RunId);
}

/**
 * Register the read API (call before the app's other routes). POST /api/seen takes a room's mark by journal sequence and
 * passes a thread's mark on to the next handler (src/server/http.ts).
 */
export function mountEngineView(app: Hono, stack: AppStack, costs: ThreadCosts, options: EngineViewOptions = {}): void {
  const engine: Reader = stack.engine;
  const { repos, adapter } = stack;
  /**
   * T3 brought times a page of the room was answered without: the room is announced, so open pages read it again. A
   * second later, for what else comes by then, and at most every ten: after a restart they come for minutes.
   */
  const owed = new Set<string>();
  const announcedAt = new Map<string, number>();
  const late = (roomId: string): void => {
    if (owed.has(roomId)) return;
    owed.add(roomId);
    setTimeout(() => {
      owed.delete(roomId);
      announcedAt.set(roomId, Date.now());
      stack.hub.notify(roomId);
    }, Math.max(1000, (announcedAt.get(roomId) ?? 0) + 10_000 - Date.now())).unref();
  };
  const times = new T3Times(adapter, { late, seated: () => new Set(repos.listActiveBindings().map((binding) => binding.threadId)) });
  const pollMs = options.pollMs ?? 1000;
  const shellsMs = options.shellsMs ?? 1000;
  let shellsMemo: { at: number; value: Promise<Map<string, T3ThreadShell> | null> } | null = null;
  // T3's archived threads, for the shelf's counts: read once per change of T3's threads (archiving, unarchiving and
  // deleting are each one), not on every overview read; null when T3 would not list them, and read again next time.
  let archivedMemo: Promise<T3ThreadShell[] | null> | null = null;
  // A change of T3's threads (or of reaching T3) told to the pages drops the memos first: the read a page makes on it is
  // T3's threads as they are now, not as they were up to a second before.
  stack.changes.observe((event) => {
    if (event.type === "shell" || event.type === "status") {
      shellsMemo = null;
      archivedMemo = null;
    }
  });
  const archivedShells = (): Promise<T3ThreadShell[] | null> => {
    if (archivedMemo) return archivedMemo;
    const read: Promise<T3ThreadShell[] | null> = adapter.listArchivedThreads().then(
      (list) => list,
      () => {
        if (archivedMemo === read) archivedMemo = null;
        return null;
      },
    );
    archivedMemo = read;
    return read;
  };
  const shells = (): Promise<Map<string, T3ThreadShell> | null> => {
    if (shellsMemo && Date.now() - shellsMemo.at < shellsMs) return shellsMemo.value;
    const value = adapter.listThreads().then((list) => new Map(list.map((s) => [s.id, s])), () => null);
    shellsMemo = { at: Date.now(), value };
    return value;
  };

  const requireRoom = (roomId: string): Room => {
    const room = repos.getRoom(roomId);
    if (!room) throw new RoomError("not_found", "room not found", 404);
    return room;
  };
  const metaOf = (roomId: string): Map<string, SeatMeta> => {
    const participants = repos.listParticipants(roomId);
    const byId = new Map(participants.map((x) => [x.id, x]));
    return new Map(repos.listBindings(participants.map((x) => x.id)).map((b) => [b.id, { participantId: b.participantId, alias: byId.get(b.participantId)?.alias ?? b.participantId }]));
  };
  /** Each room's view as last built, and what it was built from: pages ask far more often than any of that changes. */
  const built = new Map<string, { from: readonly unknown[]; view: JournalView }>();
  /** The room's view with the T3 times known now (T3Times.fill: T3 is read only for anchors it has not given yet). */
  const read = async (roomId: string): Promise<{ p: Projection; view: JournalView; reachable: boolean }> => {
    const p = engine.view(roomId);
    const anchors = anchorsOf(p);
    const reachable = await times.fill(anchors.values(), roomId);
    const time = (a: Anchor) => times.time(a);
    const meta = metaOf(roomId);
    const marks = noticeMarks(repos, roomId);
    const from = [p, times.version, JSON.stringify([...meta]), JSON.stringify(marks)];
    const last = built.get(roomId);
    if (last && from.every((part, i) => part === last.from[i])) return { p, view: last.view, reachable };
    const view = journalView({ p, meta, times: timesOf(p, anchors, time), t3: time, marks, attachments: (messageId) => messageAttachmentIds(repos, roomId, messageId) });
    built.set(roomId, { from, view });
    return { p, view, reachable };
  };
  const consigliereSeats = (room: Room): Set<string> | null => {
    if (!room.consigliereId) return null;
    return new Set(repos.listBindings([room.consigliereId]).map((b) => b.id));
  };
  const counted = (room: Room, view: JournalView): Pick<EngineRoomCounts, "needsYou" | "busy" | "waiting" | "working"> => {
    const seated = repos.listActiveParticipants(room.id).map((x) => x.id);
    return { needsYou: view.needsYou.length + repos.listOpenNativeRequests(seated).length, busy: view.counts.busy, waiting: view.counts.waiting, working: view.counts.working };
  };

  // ---- rooms ----
  app.get("/api/rooms", async (c) => {
    const out = await Promise.all(repos.listRooms().map(async (room): Promise<EngineRoomListItem> => {
      const { view } = await read(room.id);
      return { ...room, participantCount: repos.listActiveParticipants(room.id).length, head: view.head, counts: counted(room, view), news: newsOf(view, seenSeq(repos, room.id), consigliereSeats(room)) };
    }));
    return c.json(out);
  });

  app.post("/api/seen", async (c, next) => {
    const body = (await c.req.json().catch(() => null)) as { key?: unknown; seq?: unknown } | null;
    const key = typeof body?.key === "string" ? body.key : "";
    const room = /^room:([A-Za-z0-9_-]{1,80})$/.exec(key);
    // Threads outside rooms are not on a journal: their marks stay times, as before.
    if (!room || body?.seq === undefined) return next();
    const seq = typeof body.seq === "number" && Number.isSafeInteger(body.seq) && body.seq >= 0 ? body.seq : NaN;
    if (Number.isNaN(seq)) throw new RoomError("invalid_seen", "seq must be a journal sequence (a whole number)");
    requireRoom(room[1]!);
    return c.json({ key, seq: markSeenSeq(repos, room[1]!, Math.min(seq, engine.view(room[1]!).events.length)) });
  });

  app.get("/api/rooms/:roomId", async (c) => {
    const roomId = c.req.param("roomId");
    const room = requireRoom(roomId);
    const limit = Math.max(1, Math.min(Number(c.req.query("posts") ?? 500) || 500, 5000));
    const [{ view, reachable }, list] = await Promise.all([read(roomId), shells()]);
    const participants = repos.listParticipants(roomId);
    const native = repos.listOpenNativeRequests(participants.map((x) => x.id));
    const participantStatus: Record<string, EngineMemberStatus> = {};
    for (const participant of participants) participantStatus[participant.id] = memberStatus({ participant, repos, view, shells: list, native });
    const browser = stack.browsers ? effectiveBrowser(repos, room) : null;
    const snapshot: EngineRoomSnapshot = {
      engine: true,
      room,
      participants,
      bindings: repos.listBindings(participants.map((x) => x.id)),
      head: view.head,
      seats: view.seats,
      posts: view.posts.slice(-limit),
      earlier: view.posts.length > limit,
      requests: view.requests,
      runs: view.runs.filter((run) => run.phase !== "terminal"),
      needsYou: view.needsYou,
      blocked: view.blocked,
      nativeRequests: native,
      participantStatus,
      counts: { ...view.counts, needsYou: counted(room, view).needsYou },
      news: newsOf(view, seenSeq(repos, roomId), consigliereSeats(room)),
      notices: noticeMarks(repos, roomId),
      browser: browser && stack.browsers ? { browser, status: stack.browsers.status(browser.id) } : null,
      browsers: stack.browsers ? browsersForRoom(repos, room).map((each) => ({ browser: each, status: stack.browsers!.status(each.id) })) : [],
      state: roomStateView(repos, roomId),
      t3: { reachable: reachable && list !== null },
    };
    return c.json(snapshot);
  });

  // ---- the board ----
  app.get("/api/rooms/:roomId/board", async (c) => {
    const roomId = c.req.param("roomId");
    requireRoom(roomId);
    const { view } = await read(roomId);
    const before = Number(c.req.query("before") ?? Number.MAX_SAFE_INTEGER);
    const limit = Math.max(1, Math.min(Number(c.req.query("limit") ?? 100) || 100, 1000));
    const older = view.posts.filter((post) => post.seq < before);
    const page: EngineBoardPage = { head: view.head, posts: older.slice(-limit), earlier: older.length > limit };
    return c.json(page);
  });

  app.get("/api/rooms/:roomId/board/:number", async (c) => {
    const roomId = c.req.param("roomId");
    requireRoom(roomId);
    const number = Number(c.req.param("number").replace(/^#/, ""));
    const { view } = await read(roomId);
    const post = view.posts.find((x) => x.number === number);
    if (!post) throw new RoomError("not_found", `no post #${c.req.param("number")} in this room`, 404);
    return c.json(post);
  });

  app.get("/api/rooms/:roomId/events", async (c) => {
    const roomId = c.req.param("roomId");
    requireRoom(roomId);
    const from = Number(c.req.query("from") ?? 1);
    const to = Number(c.req.query("to") ?? Number.MAX_SAFE_INTEGER);
    const { view } = await read(roomId);
    return c.json(view.posts.filter((post) => post.seq >= from && post.seq <= to));
  });

  app.get("/api/rooms/:roomId/runs/:runId", async (c) => {
    const roomId = c.req.param("roomId");
    requireRoom(roomId);
    const { p, view } = await read(roomId);
    const run = view.runs.find((r) => r.id === c.req.param("runId"));
    if (!run) throw new RoomError("not_found", "run not found", 404);
    const frozen = frozenDispatch(p, run.id);
    const detail: EngineRunDetail = { ...run, briefing: frozen?.text ?? null, images: frozen?.images ?? [] };
    return c.json(detail);
  });

  app.post("/api/rooms/:roomId/notices/dismiss", async (c) => {
    const roomId = c.req.param("roomId");
    requireRoom(roomId);
    const body = (await c.req.json().catch(() => null)) as { ids?: unknown; through?: unknown } | null;
    const ids = Array.isArray(body?.ids) ? body.ids.filter((id): id is string => typeof id === "string") : undefined;
    const through = typeof body?.through === "number" ? body.through : undefined;
    if (!ids && through === undefined) throw new RoomError("invalid_dismiss", "name the notices (ids) or a journal sequence (through)");
    const marks = dismissNotices(repos, roomId, engine.view(roomId), { ...(ids ? { ids } : {}), ...(through !== undefined ? { through } : {}) });
    stack.hub.notify(roomId);
    return c.json(marks);
  });

  // ---- spend ----
  app.get("/api/rooms/:roomId/costs", async (c) => {
    const roomId = c.req.param("roomId");
    requireRoom(roomId);
    const p = engine.view(roomId);
    await times.fill(replyAnchors(p), roomId);
    return c.json(roomCosts({ costs, repos, roomId, p, time: (a) => times.time(a) }));
  });

  // ---- the overview ----
  app.get("/api/overview", async (c) => {
    const list = await shells();
    const rooms: EngineOverviewRoom[] = await Promise.all(
      repos.listRooms().map(async (room) => {
        const { view } = await read(room.id);
        const participants = repos.listActiveParticipants(room.id);
        const native = repos.listOpenNativeRequests(participants.map((x) => x.id));
        const members = await Promise.all(
          participants.map(async (participant): Promise<EngineOverviewMember> => {
            const status = memberStatus({ participant, repos, view, shells: list, native });
            const binding = repos.currentBinding(participant.id);
            const seatIds = new Set(repos.listBindings([participant.id]).map((b) => b.id));
            let live: string | null = null;
            if (binding && (status.activeRunId !== null || status.externalActivity || (status.status !== "unknown" && isRunActive(status.status)))) {
              live = await liveLine(adapter, binding.threadId);
            }
            const run = status.activeRunId ? view.runs.find((r) => r.id === status.activeRunId) : undefined;
            const doing = run?.requestIds.map((id) => view.posts.find((post) => post.request?.id === id)?.body).find((body) => body !== undefined) ?? null;
            // What it last said: its newest turn (EnginePost.turn, the posts news counts: a run's final, or the follow-up or
            // note a T3 turn the room did not start was imported as, H5), or an output that is no turn and a journal from
            // before H5 holds (an explicit answer, an idle settle: review #16, post #23). A keep-alive's reply is a note with no
            // turn and stays off the tile.
            const reply = [...view.posts].reverse().find((post) => (post.turn || post.output !== undefined || post.note?.source === "t3-turn") && seatIds.has(post.author) && post.body.trim().length > 0);
            return {
              id: participant.id, alias: participant.alias, modelSelection: participant.modelSelection, presetId: participant.presetId,
              consigliere: room.consigliereId === participant.id, status, live, doing,
              lastReply: reply ? { at: reply.at, after: reply.after, text: withoutStatusLine(reply.body).slice(0, 400) } : null,
            };
          }),
        );
        const state = roomStateView(repos, room.id);
        return { id: room.id, projectId: room.projectId, title: room.title, consigliereId: room.consigliereId, needs: counted(room, view).needsYou, members, state: state ? { line: state.line, by: state.by, at: state.at } : null, updatedAt: room.updatedAt };
      }),
    );
    const [threads, archived] = await Promise.all([looseThreads(stack, list), archivedShells()]);
    const shelf = shelfCounts(stack, list, archived);
    const overview: EngineOverview = { rooms, threads, shelf, readAt: new Date().toISOString() };
    return c.json(overview);
  });

  // ---- live updates: every append, whoever wrote it ----
  app.get("/api/rooms/:roomId/stream", (c) => {
    const roomId = c.req.param("roomId");
    return streamSSE(c, async (stream) => {
      let closed = false;
      const head = () => {
        try {
          return engine.view(roomId).events.length;
        } catch {
          return -1;
        }
      };
      let sent = head();
      const send = (event: "hello" | "room.changed", value: number) => {
        const data: EngineStreamData = { roomId, head: value, at: Date.now() };
        return stream.writeSSE({ event, data: JSON.stringify(data) });
      };
      // Any change the app announces (the journal, the roster, approvals, the room state) goes out at once.
      const unsubscribe = stack.hub.subscribe(roomId, () => {
        if (closed) return;
        sent = head();
        void send("room.changed", sent);
      });
      stream.onAbort(() => {
        closed = true;
        unsubscribe();
      });
      await send("hello", sent);
      // Appends nobody announced (a write straight to the store): the head moved since the last event sent.
      let quiet = 0;
      while (!closed) {
        await stream.sleep(pollMs);
        if (closed) break;
        const now = head();
        if (now !== sent && now >= 0) {
          sent = now;
          await send("room.changed", now);
        }
        quiet += pollMs;
        if (quiet >= 15000) {
          quiet = 0;
          await stream.writeSSE({ event: "ping", data: String(Date.now()) });
        }
      }
    });
  });
}

/** The anchors the spend split needs: the T3 runs of the replies. */
function replyAnchors(p: Projection): Anchor[] {
  const out: Anchor[] = [];
  replyCarriers(p, (a) => {
    out.push(a);
    return null;
  });
  return out;
}

/** A member's live line mid-turn, read from T3: its latest message, the tools running, or a notice. */
async function liveLine(adapter: T3Adapter, threadId: string): Promise<string | null> {
  try {
    const detail = await adapter.getThreadDetail(threadId, { bounded: true });
    const running = detail ? runningRun(detail) : null;
    const last = detail && running ? liveFeed(detail, running.id).at(-1) : undefined;
    if (last?.kind === "message") return last.text;
    if (last?.kind === "tools") return last.running.length > 0 ? `running ${last.running.join(", ")}` : `ran ${last.count} tool${last.count === 1 ? "" : "s"}`;
    if (last?.kind === "notice") return last.text;
  } catch {
    // The live line is a decoration.
  }
  return null;
}

/** A thread used on its own: no room seats it, and it is no member's subagent. The overview and its shelf list these. */
export const isLoose = (thread: Pick<T3ThreadShell, "id" | "deletedAt" | "lineage">, bound: ReadonlySet<string>): boolean => !bound.has(thread.id) && !thread.deletedAt && thread.lineage.relationshipToParent !== "subagent";

/** A settled or archived loose thread as the overview's shelf lists it (GET /api/t3/threads?shelf=1). */
export const shelfThread = (thread: T3ThreadShell): EngineShelfThread => ({ id: thread.id, projectId: thread.projectId, title: thread.title, model: thread.modelSelection.model, settledAt: thread.settledAt ?? null, archivedAt: thread.archivedAt, updatedAt: thread.updatedAt });

/** Per project, the settled loose threads among T3's active ones and the archived loose threads; the archived read is best effort. */
function shelfCounts(stack: AppStack, list: Map<string, T3ThreadShell> | null, archivedList: T3ThreadShell[] | null): EngineShelfCount[] {
  const bound = new Set(stack.repos.listActiveBindings().map((b) => b.threadId));
  const archived = archivedList?.filter((t) => isLoose(t, bound)) ?? null;
  const counts = new Map<string, EngineShelfCount>();
  const of = (projectId: string) => counts.get(projectId) ?? counts.set(projectId, { projectId, settled: 0, archived: archived ? 0 : null }).get(projectId)!;
  for (const thread of list?.values() ?? []) if (isLoose(thread, bound) && thread.settledAt && !thread.archivedAt) of(thread.projectId).settled += 1;
  for (const thread of archived ?? []) of(thread.projectId).archived! += 1;
  return [...counts.values()];
}

/** Threads outside rooms (they are on no journal), every one: live line or last words for the first forty, and news. */
async function looseThreads(stack: AppStack, list: Map<string, T3ThreadShell> | null): Promise<unknown[]> {
  const bound = new Set(stack.repos.listActiveBindings().map((b) => b.threadId));
  const loose = [...(list?.values() ?? [])].filter((t) => isLoose(t, bound) && !t.archivedAt && !t.settledAt);
  const seen = seenMarks(stack.repos);
  return Promise.all(
    loose.map(async (thread, index) => {
      let line: string | null = null;
      try {
        // Each line is a read of the thread from T3: forty at most per overview read.
        const detail = index < 40 ? await stack.adapter.getThreadDetail(thread.id, { bounded: true }) : null;
        const running = detail ? runningRun(detail) : null;
        if (detail && running) line = await liveLine(stack.adapter, thread.id);
        else if (detail) {
          const said = [...detail.messages].reverse().find((m) => m.role === "assistant" && !m.streaming && m.text.trim().length > 0);
          line = said ? said.text.slice(0, 400) : null;
        }
      } catch {
        line = null;
      }
      const finishedAt = thread.latestRunCompletedAt;
      const news = finishedAt && (thread.status === "completed" || thread.status === "failed") && isAfter(finishedAt, seen.of(`thread:${thread.id}`))
        ? { at: finishedAt, state: thread.status === "failed" ? ("error" as const) : ("completed" as const) }
        : null;
      return { id: thread.id, projectId: thread.projectId, title: thread.title, modelSelection: thread.modelSelection, status: thread.status, pendingRequest: thread.pendingRequest, backgroundLiveness: backgroundOf(thread), usageLimit: thread.usageLimit, latestRunCompletedAt: thread.latestRunCompletedAt, updatedAt: thread.updatedAt, line, news };
    }),
  );
}
