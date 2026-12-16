// The shared timeout helpers used by the providers, the brain's turn deadline and the channel.
import { test } from "node:test";
import assert from "node:assert/strict";
import { withTimeout, withAbortAfter } from "../src/timeout.mjs";

test("withTimeout passes the value through, or rejects with the message when time runs out", async () => {
  assert.equal(await withTimeout(Promise.resolve(7), 50), 7);
  await assert.rejects(withTimeout(new Promise(() => {}), 10, "brain timeout 10ms"), { message: "brain timeout 10ms" });
  await assert.rejects(withTimeout(new Promise(() => {}), 10), { message: "timeout after 10 ms" });
  await assert.rejects(withTimeout(Promise.reject(new Error("down")), 50), { message: "down" });
});

test("withAbortAfter aborts the signal after the time and leaves it alone when the work ends first", async () => {
  let fast;
  assert.equal(await withAbortAfter(50, async (signal) => { fast = signal; return "ok"; }), "ok");
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(fast.aborted, false, "the timer is cleared once the work ends");
  const slow = withAbortAfter(10, (signal) => new Promise((resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason))));
  await assert.rejects(slow, { name: "AbortError" });
});
