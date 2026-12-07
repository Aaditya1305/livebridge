import assert from "node:assert/strict";
import test from "node:test";
import { createRequestLimiter } from "../src/request-limiter.ts";

test("the request limiter forgets a quiet address after one minute", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 60_000 });
  const requests = new Map<string, number[]>();
  const isLimited = createRequestLimiter(2, requests);
  const quiet = "192.0.2.1";
  const other = "192.0.2.2";

  assert.equal(isLimited(quiet), false);
  assert.equal(isLimited(quiet), false);
  assert.equal(isLimited(quiet), true);
  assert.equal(requests.has(quiet), true);

  t.mock.timers.tick(59_999);
  assert.equal(isLimited(other), false);
  assert.equal(requests.has(quiet), true);

  t.mock.timers.tick(1);
  assert.equal(isLimited(other), false);
  assert.equal(requests.has(quiet), false);
  assert.equal(requests.has(other), true);
  assert.equal(isLimited(quiet), false);
});
