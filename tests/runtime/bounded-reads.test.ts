/**
 * The host on threads T3's bounded read cuts short (`windowed` in helpers.ts): it works from that read while it reaches
 * back to the turn before the seat's standing run, and reads the whole thread when it does not, so nothing typed in T3,
 * said by the member or lost to a compaction is missed.
 */
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { T3TurnItem } from "../../src/adapter/types.ts";
import { Room } from "./helpers.ts";

let room: Room;
afterEach(() => room?.close());

/** In a briefing that carries the standing part; a later one points at `rooms-board rules` instead. */
const STANDING = /^Rules: Messages from other members/m;

/** One request to W, sent, run and answered. */
async function job(text: string): Promise<string> {
  const id = room.user("W", text);
  await room.tick();
  room.complete("W", `Done: ${text}`);
  await room.tick();
  assert.equal(room.state(id), "answered");
  return id;
}

/** A turn typed in T3 and answered there, the host not looking. */
function typedTurn(text: string, reply: string): void {
  room.fake.startExternalRun(room.threadOf("W"), text);
  room.complete("W", reply);
}

const items = () => room.fake.thread(room.threadOf("W")).turnItems;
const wholeReads = () => room.fake.reads.filter((read) => read.threadId === room.threadOf("W") && !read.bounded).length;
/** What the board holds of W's thread besides the answers: the notes and follow-ups, without their status line. */
const imported = () => room.p.events.flatMap((e) => (e.data.kind === "note" || e.data.kind === "progress" ? [e.data.body.replace(/^\[T3 status[^\n]*\n\n/, "")] : []));
const compaction = (runId: string): T3TurnItem => {
  const at = new Date(Date.now() + 60_000).toISOString();
  return { id: `compaction:${runId}`, runId, nodeId: null, providerTurnId: null, ordinal: items().length + 1, status: "completed", title: null, startedAt: at, completedAt: at, updatedAt: at, type: "compaction", summary: "summary", beforeTokenCount: 190_000, afterTokenCount: 20_000 };
};

test("a long thread's turns are sent, steered, followed and imported from its bounded read alone", async () => {
  room = await Room.create({ orchestrator: null });
  for (let i = 0; i < 4; i += 1) await job(`Job ${i}.`);
  room.fake.window = 14;
  const before = wholeReads();
  const asked = room.user("W", "One more.");
  await room.tick();
  const more = room.user("W", "And this, now.");
  await room.tick(2);
  room.complete("W", "Both done.");
  await room.tick();
  assert.deepEqual([asked, more].map((id) => room.state(id)), ["answered", "answered"]);
  typedTurn("Typed in T3.", "Said in T3.");
  await room.tick();
  assert.deepEqual(imported().slice(-2), ["Typed in T3.", "Said in T3."]);
  const last = room.user("W", "The last one.");
  await room.tick();
  assert.doesNotMatch(room.prompt("W"), STANDING, "the thread still holds the standing part");
  await room.cancel("$user", last);
  assert.equal(room.running("W"), false, "a cancel stops the turn at once");
  assert.equal(wholeReads(), before, "never the whole thread");
});

test("turns typed in T3 while Backroom was down are all imported, though the bounded read holds only the last ones", async () => {
  room = await Room.create({ orchestrator: null });
  await job("First.");
  await job("Second.");
  const turns = Array.from({ length: 6 }, (_, i) => [`Typed ${i}.`, `Reply ${i}.`] as const);
  for (const [text, reply] of turns) typedTurn(text, reply);
  room.fake.window = 5;
  room.restart();
  await room.tick();
  assert.deepEqual(new Set(imported()), new Set(turns.flat()));
});

test("an interrupt's request T3 adds from before the window is no sign that the window reaches back to it", async () => {
  room = await Room.create({ orchestrator: null });
  await job("First.");
  room.user("W", "Stopped.");
  await room.tick();
  await room.host.stopSeat(room.room, "W", true);
  await room.tick(2);
  assert.ok(items().some((item) => item.type === "run_interrupt_request"), "T3 keeps the request to stop");
  const asked = room.user("W", "Third.");
  await room.tick();
  // Backroom is down while the user types into the running turn; the window starts later in that turn.
  room.fake.sendUserMessage(room.threadOf("W"), "Typed into the turn.");
  room.complete("W", "All done.", { progress: ["One.", "Two.", "Three."] });
  typedTurn("Typed after it.", "Replied.");
  room.fake.window = items().length - items().findIndex((item) => item.type === "assistant_message" && item.text === "Three.");
  room.restart();
  await room.tick();
  assert.equal(room.state(asked), "answered");
  assert.ok(imported().includes("Typed into the turn."));
});

/** A job of W's, with a turn typed in T3 that T3 runs between the host's last look and its message. */
async function slippedIn(work: () => void = () => undefined): Promise<string> {
  const send = room.fake.sendMessage.bind(room.fake);
  room.fake.sendMessage = async (input) => {
    room.fake.sendMessage = send;
    room.fake.startExternalRun(room.threadOf("W"), "Slipped in.");
    work();
    room.complete("W", "Answered there.");
    return send(input);
  };
  const asked = room.user("W", "The job.");
  await room.tick();
  room.complete("W", "Done.");
  return asked;
}

/** From now on a bounded read starts at the slipped-in turn's reply, inside that turn. */
function windowFromItsReply(): void {
  room.fake.window = items().length - items().findIndex((item) => item.type === "assistant_message" && item.text === "Answered there.");
}

test("a turn T3 ran just before the host's message is imported whole, though the bounded read starts inside it", async () => {
  room = await Room.create({ orchestrator: null });
  await job("First.");
  const asked = await slippedIn();
  windowFromItsReply();
  await room.tick();
  assert.equal(room.state(asked), "answered");
  assert.deepEqual(imported(), ["Slipped in.", "Answered there."]);
});

test("a compaction in a turn T3 ran just before the host's message brings the standing part back, though the turn is imported and the bounded read starts after it", async () => {
  room = await Room.create({ orchestrator: null });
  await job("First.");
  await slippedIn(() => items().push(compaction(room.fake.liveRun(room.threadOf("W"))!.id)));
  await room.tick();
  assert.deepEqual(imported(), ["Slipped in.", "Answered there."]);
  windowFromItsReply();
  room.user("W", "Third.");
  await room.tick();
  assert.match(room.prompt("W"), STANDING);
});

test("a compaction since the standing part was sent is seen, though the bounded read starts after it", async () => {
  room = await Room.create({ orchestrator: null });
  await job("First.");
  await job("Second.");
  const thread = room.threadOf("W");
  room.fake.startSelfRun(thread);
  items().push(compaction(room.fake.liveRun(thread)!.id));
  room.complete("W", "Went on alone.");
  typedTurn("Typed.", "Replied.");
  await room.tick();
  // T3 still lists the run that carried the standing part, just before the window, without its items.
  room.fake.window = items().length - items().findIndex((item) => item.type === "compaction") - 1;
  room.user("W", "Third.");
  await room.tick();
  assert.match(room.prompt("W"), STANDING);
});

/** T3 forgets W's runs: the thread is made again under its ID, and its runs get the old ones' IDs. */
async function countFrom1Again(): Promise<void> {
  const thread = room.threadOf("W");
  room.fake.threads.delete(thread);
  await room.fake.launchThread({ commandId: "relaunch", threadId: thread, projectId: "project_demo", title: "room · W", modelSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" }, runtimeMode: "full-access", interactionMode: "default", workspace: { type: "root" } });
}

test("after T3 counts the thread's runs from 1 again, a run that has a standing run's ID is not taken for it: nothing before the window is missed", async () => {
  room = await Room.create({ orchestrator: null });
  for (const text of ["First.", "Second.", "Third."]) await job(text);
  await countFrom1Again();
  room.user("W", "Fourth.");
  await room.tick();
  assert.match(room.notices().at(-1)!.body, /counted the thread's runs from 1 again/);
  // T3 runs it all the same; Backroom is down until two more turns have run, the last under the third job's ID.
  room.complete("W", "Done: Fourth.");
  typedTurn("Typed.", "Replied.");
  typedTurn("Typed again.", "Replied again.");
  room.fake.window = 7;
  room.restart();
  await room.tick();
  assert.ok(imported().some((body) => body.includes("Done: Fourth.")), "the failed message's reply is a follow-up");
});

test("after T3 counts the thread's runs from 1 again, a turn that slips in under an earlier job's ID is not taken for that job: what was typed is imported", async () => {
  room = await Room.create({ orchestrator: null });
  await job("First.");
  await job("Second.");
  await countFrom1Again();
  typedTurn("Typed.", "Replied.");
  await room.tick();
  const asked = await slippedIn();
  windowFromItsReply();
  await room.tick();
  assert.equal(room.state(asked), "answered");
  assert.deepEqual(imported().slice(-2), ["Slipped in.", "Answered there."]);
});
