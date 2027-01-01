/**
 * The message T3 receives for a reserved run: L2's briefing rendered from the run's frozen envelope
 * (src/briefing/envelope.ts, as its interface note says). The host renders once, before the first send, and freezes
 * the text, the image references and the standing record in the journal (the run's `sending` phase); a resend sends
 * the same bytes. What only the app knows (the room, the member, a post's images) comes through `BriefingSource`.
 */
import type { T3ThreadDetail, T3TurnItem, TurnImage } from "../adapter/types.ts";
import { runForMessage } from "../adapter/types.ts";
import type { StandingInput } from "../briefing/assemble.ts";
import { journalDirectory, keepAliveOnly, relatedContext, renderEnvelopeBriefing, standingLost, type SeatStanding } from "../briefing/envelope.ts";
import type { Envelope, Projection, Run } from "../engine/index.ts";
import { frozenDispatch } from "./work.ts";

/** What the host needs from the app to brief a seat: rooms.sqlite's room and member, and the images posts came with. */
export interface BriefingSource {
  /** The standing part's input for a seat: its room, its member and the room's members. */
  standing(roomId: string, seatId: string): StandingInput | Promise<StandingInput>;
  /** How briefings name a seat (its alias); the seat ID when absent. */
  alias?(roomId: string, seatId: string): string | null;
  /** The images a post came with, by its journal event ID: their names go in the text, their bytes to T3. */
  images?(roomId: string, eventId: string): TurnImage[];
  /** True when the envelope carries the request that seats the member (its body is the seat facts; L4b). */
  seatBriefing?(roomId: string, seatId: string, envelope: Envelope): boolean;
}

export type ImageRefs = Array<{ eventId: string; names: string[] }>;

export interface Briefed {
  text: string;
  /** The images this message carries, by the post they came with: attached exactly, on every resend too. */
  images: ImageRefs;
  /** What the seat's thread holds of the standing sections once T3 has this message; null for a keep-alive, which carries none. */
  held: SeatStanding | null;
}

/** The seat's latest run that carried its standing sections, and the record frozen with it: one T3 recorded (a run that never reached the agent does not count), and no keep-alive. */
function standingRun(p: Projection, seatId: string): { run: Run; held: SeatStanding } | null {
  for (const run of [...p.runs.values()].reverse()) {
    if (run.seatId !== seatId || !run.providerRunId) continue;
    const held = frozenDispatch(p, run.id)?.held;
    if (held) return { run, held };
  }
  return null;
}

/**
 * The standing record a seat's thread holds: its standing run's, unless the thread lost it since: a compaction after it,
 * or a rollback past that run.
 */
export function seatStanding(p: Projection, seatId: string, thread: T3ThreadDetail | null): SeatStanding | null {
  const latest = standingRun(p, seatId);
  if (!latest) return null;
  return thread && standingLost(latest.held, thread, latest.run.providerRunId) ? null : latest.held;
}

/** The items T3 adds to a bounded read from before its window: an interrupt's request, and what still waits for the user. */
const OUT_OF_WINDOW: ReadonlySet<T3TurnItem["type"]> = new Set(["run_interrupt_request", "approval_request", "user_input_request"]);

/**
 * Whether a partial read of a seat's thread holds all the host reads of it: everything from the seat's standing run on
 * (the live run, every turn since, a compaction that lost the standing sections), and any turn T3 slipped in before that
 * run once the host had looked. A bounded read is the end of the thread's items, so it does when an item of an
 * earlier run of the seat's comes before the standing run's first item: the seat is only reserved a run once every turn
 * before it is imported (R3). A turn the room did not start proves nothing (it may be the one that slipped in), nor does
 * the run list (T3 lists runs whose items it cut), nor the items T3 adds from before the window.
 */
export function reachesStanding(p: Projection, seatId: string, thread: T3ThreadDetail): boolean {
  const run = standingRun(p, seatId)?.run;
  // T3 gives a run ID again when it counts the thread's runs from 1 again (H4): a run is known by its message too.
  const shown = (r: Run) => runForMessage(thread, r.dispatchMessageId)?.id === r.providerRunId;
  if (!run || !shown(run)) return false;
  const first = thread.turnItems.findIndex((item) => item.runId === run.providerRunId);
  const earlier = new Set(thread.turnItems.slice(0, Math.max(first, 0)).flatMap((item) => (item.runId !== null && !OUT_OF_WINDOW.has(item.type) ? [item.runId] : [])));
  for (const r of p.runs.values()) {
    if (r.id === run.id) break;
    if (r.seatId === seatId && r.providerRunId && earlier.has(r.providerRunId) && shown(r)) return true;
  }
  return false;
}

export async function brief(source: BriefingSource, budgetChars: number, input: { roomId: string; seatId: string; runId: string; envelope: Envelope; projection: Projection; had: SeatStanding | null }): Promise<Briefed> {
  const { roomId, seatId, envelope, projection } = input;
  // H6: a run that brings only keep-alives is sent the smallest briefing there is, the keep-alive itself.
  const keepAlive = keepAliveOnly(envelope);
  if (keepAlive !== null) return { text: keepAlive, images: [], held: null };
  const events = projection.events;
  const directory = journalDirectory(events, {
    alias: (id) => source.alias?.(roomId, id) ?? id,
    attachments: (eventId) => (source.images?.(roomId, eventId) ?? []).map((image) => image.name),
  });
  const briefing = renderEnvelopeBriefing({
    ...(await source.standing(roomId, seatId)),
    envelope,
    directory,
    context: relatedContext(events, envelope, seatId),
    had: input.had,
    runId: input.runId,
    at: new Date().toISOString(),
    budgetChars,
    seatBriefing: source.seatBriefing?.(roomId, seatId, envelope) ?? false,
    orchestrator: projection.orchestrator === seatId,
  });
  return { text: briefing.text, images: briefing.images, held: briefing.held };
}

/** Exactly the images the briefing names as attached, in its order, with their bytes (two of one name are two). */
export function attachImages(source: BriefingSource, roomId: string, refs: ImageRefs): TurnImage[] {
  return refs.flatMap(({ eventId, names }) => {
    const pool = [...(source.images?.(roomId, eventId) ?? [])];
    return names.flatMap((name) => {
      const index = pool.findIndex((image) => image.name === name);
      return index < 0 ? [] : pool.splice(index, 1);
    });
  });
}
