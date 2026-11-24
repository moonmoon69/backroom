/** A provider turned on and off in T3 from the T3 panel's Providers list. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { missingScopeMessage } from "../src/adapter/auth.ts";
import { T3ScopeMissing, type T3ProviderInfo } from "../src/adapter/types.ts";
import { AnswerOrder } from "../web/src/answerOrder.ts";
import { loadConfig } from "../src/config.ts";
import { createHttpApp } from "../src/server/http.ts";
import { createTestStack } from "./helpers.ts";

async function setup(t: { after: (fn: () => unknown) => void }) {
  const stack = await createTestStack();
  t.after(() => stack.close());
  const app = createHttpApp(stack, loadConfig({ ROOMS_ADAPTER: "fake", ROOMS_DATA_DIR: "/nonexistent/rooms-test-provider-switch", ROOMS_PORT: "0" }), "/nonexistent/dist");
  const post = (body: unknown) => app.request("/api/t3/providers/enabled", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { stack, post };
}

const find = (providers: T3ProviderInfo[], instanceId: string) => providers.find((provider) => provider.instanceId === instanceId)!;

test("Enable turns a provider on, has T3 check it with its models, and answers with what T3 then says", async (t) => {
  const { stack, post } = await setup(t);
  const before = find(await stack.fake.listProviders(), "grok");
  assert.deepEqual([before.enabled, before.installed, before.status, before.message], [false, false, "disabled", "Grok is disabled in T3 Code settings."]);
  const answer = await post({ instanceId: "grok", enabled: true });
  assert.equal(answer.status, 200);
  const grok = find((await answer.json()) as T3ProviderInfo[], "grok");
  assert.deepEqual([grok.enabled, grok.status, grok.message], [true, "error", "Grok CLI (`grok`) is not installed or not on PATH."]);
  assert.deepEqual(stack.fake.providerRefreshes, [{ instanceId: "grok", refreshModels: true }]);
});

test("Disable turns a provider off without a check, and T3 reports it disabled; its harness leaves the Updates list", async (t) => {
  const { stack, post } = await setup(t);
  const answer = await post({ instanceId: "claudeAgent", enabled: false });
  assert.equal(answer.status, 200);
  const claude = find((await answer.json()) as T3ProviderInfo[], "claudeAgent");
  assert.deepEqual([claude.enabled, claude.status, claude.message], [false, "disabled", "Claude is disabled in T3 Code settings."]);
  assert.deepEqual(stack.fake.providerRefreshes, []);
  assert.equal((await stack.updates.view()).harnesses.some((harness) => harness.instanceId === "claudeAgent"), false);
  await post({ instanceId: "claudeAgent", enabled: true });
  assert.equal(find(await stack.fake.listProviders(), "claudeAgent").status, "ready", "on again, it is as it was");
});

test("the route refuses a request without a provider or a state, and a provider T3 does not have, writing nothing", async (t) => {
  const { stack, post } = await setup(t);
  const refusal = async (body: unknown) => {
    const answer = await post(body);
    return [answer.status, ((await answer.json()) as { error: string }).error];
  };
  assert.deepEqual(await refusal({ enabled: true }), [400, "missing_instance"]);
  assert.deepEqual(await refusal(null), [400, "missing_instance"]);
  assert.deepEqual(await refusal({ instanceId: "grok" }), [400, "missing_enabled"]);
  assert.deepEqual(await refusal({ instanceId: "grok", enabled: "yes" }), [400, "missing_enabled"]);
  assert.deepEqual(await refusal({ instanceId: "nope", enabled: true }), [404, "not_found"]);
  assert.equal(stack.fake.providerSwitches.size, 0);
  assert.deepEqual(stack.fake.providerRefreshes, []);
});

test("a switch T3 refuses for a permission Backroom's pairing lacks shows the sentence that says how to pair again", async (t) => {
  const { stack, post } = await setup(t);
  stack.fake.setProviderEnabled = async () => {
    throw new T3ScopeMissing("providers:manage", null);
  };
  const answer = await post({ instanceId: "grok", enabled: true });
  assert.equal(answer.status, 403);
  assert.deepEqual(await answer.json(), { error: "t3_scope_missing", message: missingScopeMessage("providers:manage") });
  assert.deepEqual(stack.fake.providerRefreshes, [], "nothing is checked after a refusal");
});

test("which providers exist is the adapter's to say: the route checks no list of its own", async (t) => {
  const { stack, post } = await setup(t);
  // The route's lists are all from before T3 listed Grok; the adapter's fresh read has it and writes.
  const stale = (await stack.fake.listProviders()).filter((provider) => provider.instanceId !== "grok");
  stack.fake.listProviders = async () => stale;
  const written: Array<{ instanceId: string; enabled: boolean }> = [];
  stack.fake.setProviderEnabled = async (input) => void written.push(input);
  assert.equal((await post({ instanceId: "grok", enabled: true })).status, 200);
  assert.deepEqual(written, [{ instanceId: "grok", enabled: true }]);
});

test("a poll that began before a write's answer was shown is dropped; one begun after it is shown", () => {
  const order = new AnswerOrder();
  const poll = order.begin();
  assert.equal(order.show(order.begin()), true, "the write's answer");
  assert.equal(order.show(poll), false, "the older poll would put the state before the write back");
  const next = order.begin();
  assert.equal(order.show(next), true);
  assert.equal(order.show(order.begin()), true, "answers in order are all shown");
});
