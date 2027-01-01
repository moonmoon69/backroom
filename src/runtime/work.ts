/**
 * What a run works on, read from the journal (stage 4/5 plan, "Lean semantics" §1, as H5 left it: members only answer).
 * Pure functions over a projection: no I/O, no clock. The host uses them to choose which requests a final answers; the
 * engine still decides every outcome.
 */
import type { SeatStanding } from "../briefing/envelope.ts";
import { deliveredInputs, inputTree } from "../engine/index.ts";
import type { Activity, Input, Projection, Request, RoomEvent, Run } from "../engine/index.ts";

/** Inputs that give a seat a request to answer: the request itself, a correction, a retry or a handover. */
export const TARGETING: ReadonlySet<string> = new Set(["request", "correction", "retry", "transfer"]);

/**
 * From a request ID, the first request up the parent chain that the seat owns, if it is still open. Since H5 no post
 * has a parent (only the orchestrator and the user post, and nothing goes under another request), so this is the
 * request itself when the seat owns it and it is open.
 */
export function ownedTarget(p: Projection, requestId: string, seatId: string): Request | null {
  let q = p.requests.get(requestId);
  while (q && q.owner !== seatId) q = q.parentId ? p.requests.get(q.parentId) : undefined;
  return q && q.state === "open" ? q : null;
}

/** The request IDs the engine lets this run's output name: its open requests at the watermark and its delivered inputs'. */
export function allowedIds(p: Projection, run: Run): Set<string> {
  const contexts = [...run.envelope.openRequests, ...run.receipts.filter((r) => r.confirmed).flatMap((r) => r.envelope.openRequests)];
  return new Set([...contexts.map((r) => r.id), ...inputTree(deliveredInputs(p, run.id)).flatMap((i) => i.requestIds)]);
}

/**
 * A reading of the whole journal, made once per snapshot: a busy room's holds tens of thousands of events, and the host
 * asks for each seat on every tick. A snapshot never changes (EngineStore.snapshot); any other projection is read anew.
 * What a reading returns is shared: callers only read it.
 */
export function oncePerSnapshot<T>(read: (p: Projection) => T): (p: Projection) => T {
  const kept = new WeakMap<Projection, { value: T }>();
  return (p) => {
    if (!Object.isFrozen(p)) return read(p);
    const known = kept.get(p) ?? { value: read(p) };
    kept.set(p, known);
    return known.value;
  };
}

/** Where a run's reservation sits in the log; marks made after it are marks made during the run. */
export function reservedSeq(p: Projection, runId: string): number {
  return runRecords(p).get(runId)?.reservedSeq ?? 0;
}

/** §1: a final answers the open requests its run was given: requests, corrections, retries and handovers. */
export function finalTargets(p: Projection, run: Run): string[] {
  const targets = new Set<string>();
  for (const input of inputTree(deliveredInputs(p, run.id))) {
    if (!TARGETING.has(input.intent)) continue;
    for (const id of input.requestIds) {
      const q = ownedTarget(p, id, run.seatId);
      if (q) targets.add(q.id);
    }
  }
  const allowed = allowedIds(p, run);
  const selected = [...targets].filter((id) => allowed.has(id));
  // A reseat's checkpoint run answers the checkpoint only: the seat's other requests stay open for the fresh seat (L4b).
  // The checkpoint is Backroom's request (the user's in journals from before B1).
  const checkpoints = selected.filter((id) => id.startsWith(RESEAT_CHECKPOINT) && ["$system", "$user"].includes(p.requests.get(id)?.returnTo ?? ""));
  return checkpoints.length > 0 ? checkpoints : selected;
}

/** H6: a run that brought only keep-alives: it asks nothing, and its reply is a note. */
export function keepAliveRun(p: Projection, run: Run): boolean {
  const delivered = inputTree(deliveredInputs(p, run.id));
  return delivered.length > 0 && delivered.every((i) => i.intent === "keep-alive");
}

/**
 * The seats busy with a run: one the journal has not ended and T3 has not refused (prepared, sending, accepted, running
 * or uncertain). An alias pool picks another member then, and a room's browser is not stopped for idleness.
 */
export function seatsWithLiveRuns(p: Projection): Set<string> {
  return new Set([...p.runs.values()].filter((run) => run.phase !== "terminal" && run.phase !== "rejected").map((run) => run.seatId));
}

/** The ID prefix of the request that asks a member for its reseat checkpoint (L4b, src/app/engineSeats.ts); reserved. */
export const RESEAT_CHECKPOINT = "reseat:";

/** The ID prefix of a request that seats a member: its body is the standing facts already (L4b, src/app/engineSeats.ts). */
export const SEAT_BRIEFING = "seat-briefing:";
/** The ID prefix of the request that tells a member who the Consigliere is now (src/app/engineSeats.ts). */
export const MOVED = "moved:";
/** The ID prefix of the request that tells the asker a reseat was called off (src/app/engineSeats.ts). */
export const RESEAT_OFF = "reseat-off:";

/**
 * Backroom's own request to a member: its seat briefing, the line naming a new Consigliere, a reseat's checkpoint, or
 * the call-off of a reseat. Backroom asks it (`$system`); journals from before B1 hold it as the user's request, known by
 * its ID. It is nobody's work: the Consigliere may cancel it, and a member leaving the room takes its open one with it.
 * The page has its own copy of the prefixes (backroomRequest in web/src/replyTo.ts): keep the two lists in step.
 */
export function backroomRequest(q: { id: string; returnTo: string }): boolean {
  return q.returnTo === "$system" || (q.returnTo === "$user" && [SEAT_BRIEFING, MOVED, RESEAT_CHECKPOINT, RESEAT_OFF].some((prefix) => q.id.startsWith(prefix)));
}

/** The seat's background work on the journal. The host registers none since H5; the core keeps the commands. */
export function pendingActivities(p: Projection, seatId: string): Activity[] {
  return [...p.activities.values()].filter((a) => a.seatId === seatId && (a.status === "pending" || a.status === "uncertain"));
}

export function openOwned(p: Projection, ids: readonly string[], seatId: string): string[] {
  return ids.filter((id) => {
    const q = p.requests.get(id);
    return q?.state === "open" && q.owner === seatId;
  });
}

/**
 * What a run's `sending` phase froze before the message left: the dispatch command, the exact text and images T3 is
 * sent (on every resend too), and the standing record the seat's thread holds once T3 has it (L2's ledger, read back
 * from the journal).
 */
export interface Dispatch { dispatch: string; text: string; images: Array<{ eventId: string; names: string[] }>; held: SeatStanding | null }

export function frozenDispatch(p: Projection, runId: string): Dispatch | null {
  const frozen = runRecords(p).get(runId)?.frozen;
  return frozen ? (JSON.parse(frozen) as Dispatch) : null;
}

export interface RunRecord { reservedSeq: number; seatId: string; t3: { id: string; ordinal: number } | null; frozen: string | null }

/** Per host run, in one pass over the journal: the T3 run it was matched to (accepted, with T3's ordinal) and what its sending froze (a Dispatch, as written). */
export const runRecords = oncePerSnapshot((p): ReadonlyMap<string, RunRecord> => {
  const records = new Map<string, RunRecord>();
  for (const e of p.events) {
    const d = e.data;
    if (d.kind === "run.prepared") records.set(d.run.id, { reservedSeq: e.seq, seatId: d.run.seatId, t3: null, frozen: null });
    if (d.kind !== "run.phase") continue;
    const record = records.get(d.runId);
    if (!record) continue;
    if (d.phase === "sending") record.frozen ??= d.evidence;
    const ordinal = d.phase === "accepted" && d.providerRunId ? /ordinal:(\d+)/.exec(d.evidence) : null;
    if (ordinal) record.t3 = { id: d.providerRunId!, ordinal: Number(ordinal[1]) };
  }
  return records;
});

/**
 * The requests a seat's turn that answers nothing follows up on: those its latest answer closed, else those its latest
 * output named, whatever the outcome.
 */
export function followedRequests(p: Projection, seatId: string): string[] {
  let named: string[] = [];
  for (let i = p.events.length - 1; i >= 0; i--) {
    const d = p.events[i]!.data;
    if (d.kind !== "output" || d.author !== seatId || d.claims.length === 0) continue;
    const answered = d.claims.filter((c) => c.outcome === "answered").map((c) => c.requestId);
    if (answered.length) return answered;
    if (named.length === 0) named = d.claims.map((c) => c.requestId);
  }
  return named;
}

/** A cancel recorded to apply when its owner's current turn ends (§6, co-batched): which request and the cancel's ID. */
export interface DeferredCancel { requestId: string; cancelId: string; actor: string; noteSeq: number }

export const DEFERRED_CANCEL = "cancel-deferred:";

export const deferredCancels = oncePerSnapshot((p): readonly DeferredCancel[] => {
  const out: DeferredCancel[] = [];
  for (const e of p.events) {
    if (e.data.kind !== "note" || !e.id.startsWith(DEFERRED_CANCEL)) continue;
    const [requestId, cancelId] = JSON.parse(e.id.slice(DEFERRED_CANCEL.length)) as [string, string];
    out.push({ requestId, cancelId, actor: e.data.author, noteSeq: e.seq });
  }
  return out;
});

export function committed(p: Projection, actor: string, id: string): boolean {
  return p.commandKeys.has(JSON.stringify([actor, id]));
}

/** What decides whether a cancel stops a run: applied cancels, ends, and messages a running turn took. */
const cancelsAndEnds = oncePerSnapshot((p): readonly RoomEvent[] => p.events.filter(({ data: d }) => (d.kind === "cancel" && d.applied) || d.kind === "run.ended" || d.kind === "sync.confirmed"));

/**
 * §6: the cancel that stops a run, if any: applied to a request of the run's seat while the run was live (after its
 * reservation, before its end) that left the run nothing to work on: every request it had been given by then (its
 * envelope's, and those a confirmed message brought into it) cancelled. A cancel of one request among others goes into
 * the running turn instead (M1), and so stops nothing; nor does a cancel held to the turn's end (journals from before
 * M1 have those). The host sends its interrupt to T3 with the command ID `interrupt:<cancel ID>`.
 */
export function stoppingCancel(p: Projection, run: Run): string | null {
  const deferred = new Set(deferredCancels(p).map((d) => d.cancelId));
  const from = reservedSeq(p, run.id);
  const asked = (inputs: readonly Input[]) => inputTree(inputs).filter((i) => TARGETING.has(i.intent)).flatMap((i) => i.requestIds).filter((id) => p.requests.get(id)?.owner === run.seatId);
  const work = new Set(asked(run.envelope.inputs));
  const cancelled = new Set<string>();
  for (const e of cancelsAndEnds(p)) {
    const d = e.data;
    if (d.kind === "cancel" && d.applied) cancelled.add(d.requestId);
    if (e.seq <= from) continue;
    if (d.kind === "run.ended" && d.runId === run.id) return null;
    if (d.kind === "sync.confirmed" && d.runId === run.id) for (const id of asked(run.receipts.find((r) => r.id === d.receiptId)?.envelope.inputs ?? [])) work.add(id);
    if (d.kind === "cancel" && d.applied && !deferred.has(e.id) && work.has(d.requestId) && [...work].every((id) => cancelled.has(id))) return e.id;
  }
  return null;
}
