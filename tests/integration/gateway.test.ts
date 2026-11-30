// Gateway behaviour over a real WebSocket with FAKE providers (placeholder text, test tones). No real API is called.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import WebSocket from "ws";
import {
  FLAG_END_OF_TURN,
  type ServerMessage,
} from "../../packages/protocol/src/index.ts";
import { SAME_LANGUAGE_MARK, toSpeakable } from "../../services/gateway/src/prompt.ts";
import {
  createFakeProviders,
  FAKE_VOICES,
  type FakeOptions,
} from "../../services/gateway/src/providers/fake.ts";
import {
  ProviderError,
  type ProviderFactory,
  type StreamingSTT,
  type SttOptions,
} from "../../services/gateway/src/providers/types.ts";
import { createSiteClient, type SiteClient } from "../../services/gateway/src/site.ts";
import {
  ACCESS_TOKEN,
  issueSession,
  listVoices,
  requestSession,
  silence,
  sleep,
  speech,
  startFakeSite,
  startGateway,
  TestClient,
  type FakeSiteReply,
} from "./helpers.ts";

type Started = Awaited<ReturnType<typeof startGateway>>;
let running: Started | undefined;
const start = async (options?: Parameters<typeof startGateway>[0]) =>
  (running = await startGateway(options));
afterEach(async () => {
  await running?.gateway.close();
  running = undefined;
});

const errors = (client: TestClient) =>
  client.messages.filter(
    (m): m is Extract<ServerMessage, { type: "error" }> => m.type === "error",
  );

/** One push-to-talk turn on the outgoing direction: hold, speak, release. */
async function pushToTalk(
  client: TestClient,
  generation: number,
  sequence = 0,
  ms = 600,
) {
  client.send({ v: 1, type: "capture.start", direction: "out", generation });
  const next = client.sendAudio("out", generation, speech(ms), sequence);
  client.send({ v: 1, type: "turn.commit", direction: "out" });
  client.send({ v: 1, type: "capture.pause", direction: "out" });
  return next;
}

test("health needs no credentials; sessions need the access token", async () => {
  const { base } = await start();
  assert.deepEqual(await (await fetch(`${base}/healthz`)).json(), { ok: true });
  assert.equal((await issueSession(base, "wrong-token")).status, 401);
  assert.equal((await issueSession(base, "")).status, 401);
  const issued = await issueSession(base);
  assert.equal(issued.status, 201);
  assert.ok(issued.body.token && issued.body.session_id);
  assert.notEqual(issued.body.token, ACCESS_TOKEN);
});

test("GET /v1/voices needs the access token", async () => {
  const { base } = await start();
  assert.equal((await listVoices(base, "")).status, 401);
  assert.equal((await listVoices(base, "wrong-token")).status, 401);
  const listed = await listVoices(base);
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body, { voices: FAKE_VOICES });
  assert.equal(FAKE_VOICES.length, 4);
});

/** Fake providers whose voice list counts its calls and fails on demand. */
function countingVoices() {
  const state = { calls: 0, fail: false };
  const factory = {
    ...createFakeProviders({ delayMs: 2 }),
    voices: async () => {
      state.calls++;
      if (state.fail)
        throw new ProviderError("voices_unavailable", "fake refusal");
      return FAKE_VOICES;
    },
  };
  return { state, factory };
}

test("GET /v1/voices is cached", async () => {
  const { state, factory } = countingVoices();
  const { base } = await start({ factory });
  assert.equal((await listVoices(base)).status, 200);
  assert.deepEqual((await listVoices(base)).body, { voices: FAKE_VOICES });
  assert.equal(state.calls, 1);
});

test("GET /v1/voices serves the stale list when the provider fails, 502 when it never succeeded", async () => {
  const { state, factory } = countingVoices();
  const { base, logLines } = await start({ factory, voicesCacheMs: 0 });
  state.fail = true;
  const never = await listVoices(base);
  assert.equal(never.status, 502);
  assert.deepEqual(never.body, { error: "voices_unavailable" });
  state.fail = false;
  assert.equal((await listVoices(base)).status, 200);
  state.fail = true;
  const stale = await listVoices(base);
  assert.equal(stale.status, 200);
  assert.deepEqual(stale.body, { voices: FAKE_VOICES });
  // Every request reached the provider: nothing was served from a fresh cache.
  assert.equal(state.calls, 3);
  assert.equal(
    logLines.filter((l) => l.includes('"voices.failed"')).length,
    2,
  );
  assert.ok(logLines.some((l) => l.includes('"code":"voices_unavailable"')));
});

/** A voice-list request as the reverse proxy forwards it: from loopback, the caller's address in X-Forwarded-For. */
const viaProxy = (base: string, caller?: string) =>
  fetch(`${base}/v1/voices`, {
    headers: {
      authorization: `Bearer ${ACCESS_TOKEN}`,
      ...(caller ? { "x-forwarded-for": caller } : {}),
    },
  }).then((r) => r.status);

test("behind the reverse proxy the request limit is per caller, not one bucket for everyone", async () => {
  const { base } = await start();
  for (let i = 0; i < 20; i++) assert.equal(await viaProxy(base, "203.0.113.5"), 200);
  assert.equal(await viaProxy(base, "203.0.113.5"), 429);
  // Someone else behind the same proxy is not locked out by the first caller.
  assert.equal(await viaProxy(base, "203.0.113.9"), 200);
  // When a proxy appends instead of overwriting, the last entry is the one it added; the rest came from the client.
  assert.equal(await viaProxy(base, "203.0.113.5, 198.51.100.7"), 200);
});

test("without a forwarding proxy the request limit is per connecting address", async () => {
  const { base } = await start();
  for (let i = 0; i < 20; i++) assert.equal(await viaProxy(base), 200);
  assert.equal(await viaProxy(base), 429);
  // The limit covers session creation too: one budget per caller for both routes.
  assert.equal((await issueSession(base)).status, 429);
});

test("realtime socket rejects missing, unknown and reused session tokens", async () => {
  const { base } = await start({ env: { MAX_SESSIONS: "2" } });
  await assert.rejects(TestClient.open(base, ""), /401/);
  await assert.rejects(TestClient.open(base, "made-up-token"), /401/);
  // The long-lived access token is not a session token.
  await assert.rejects(TestClient.open(base, ACCESS_TOKEN), /401/);
  const { body } = await issueSession(base);
  const client = await TestClient.open(base, body.token!);
  await assert.rejects(TestClient.open(base, body.token!), /401/);
  await client.close();
});

test("session concurrency is bounded and the slot is released on disconnect", async () => {
  const { base } = await start();
  const client = await TestClient.connect(base);
  assert.equal((await issueSession(base)).status, 429);
  await client.close();
  await sleep(20);
  assert.equal((await issueSession(base)).status, 201);
});

test("session.ready reports mock providers and per-direction readiness", async () => {
  const { base } = await start();
  const client = await TestClient.connect(base);
  const ready = await client.configure();
  assert.equal(ready.providers.mock, true);
  assert.deepEqual(ready.directions.out, {
    enabled: true,
    ready: true,
    speak: true,
    synth_sample_rate: 24000,
  });
  assert.equal(ready.directions.in.ready, true);
});

test("push-to-talk turn: caption, translation, owner-voice audio on OUT only, then metrics", async () => {
  const { base } = await start({
    fake: { transcripts: ["Salom, ishlar qalay?"] },
  });
  const client = await TestClient.connect(base);
  await client.configure();
  await pushToTalk(client, 1);

  const metrics = await client.message("metrics");
  const final = await client.message("caption.final");
  assert.deepEqual(
    [final.direction, final.turn_id, final.text, final.lang],
    ["out", 1, "Salom, ishlar qalay?", "uz"],
  );
  const deltas = client.messages.filter((m) => m.type === "translation.delta");
  const translation = await client.message("translation.final");
  assert.equal(deltas.map((d) => d.text).join(""), translation.text);
  assert.equal(translation.text, "(uz→en) Salom, ishlar qalay?");
  assert.equal(translation.lang, "en");

  assert.ok(client.frames.length >= 2);
  for (const frame of client.frames) {
    assert.deepEqual(
      [frame.kind, frame.direction, frame.generation, frame.turnId],
      ["synthesized", "out", 1, 1],
    );
  }
  const sequences = client.frames.map((f) => f.sequence);
  assert.deepEqual(
    sequences,
    [...sequences].sort((a, b) => a - b),
  );
  const last = client.frames.at(-1)!;
  assert.equal(last.flags, FLAG_END_OF_TURN);
  assert.equal(
    client.frames.filter((f) => f.flags === FLAG_END_OF_TURN).length,
    1,
  );
  const audioMs =
    (client.frames.reduce((n, f) => n + f.payload.byteLength, 0) / 2 / 24000) *
    1000;
  assert.equal(metrics.audio_ms, Math.round(audioMs));
  assert.ok(
    metrics.stt_commit_ms !== undefined &&
      metrics.translate_total_ms !== undefined,
  );
  assert.ok(
    metrics.tts_first_audio_ms !== undefined &&
      metrics.tts_first_audio_ms <= metrics.tts_total_ms!,
  );
  // The answering translation model is reported per turn (for the local analytics log).
  assert.equal(metrics.model, "gemini-3.5-flash-lite");
  assert.deepEqual(errors(client), []);
});

test("very short turn and release with no speech: nothing is invented", async () => {
  const { base } = await start();
  const client = await TestClient.connect(base);
  await client.configure();
  // Released without speaking.
  client.send({ v: 1, type: "capture.start", direction: "out", generation: 1 });
  const next = client.sendAudio("out", 1, silence(400));
  client.send({ v: 1, type: "turn.commit", direction: "out" });
  await client.sync();
  await sleep(60);
  assert.equal(
    client.messages.filter((m) => m.type === "caption.final").length,
    0,
  );
  assert.equal(client.frames.length, 0);
  // A 60 ms blip is still one turn, exactly once.
  client.sendAudio("out", 1, speech(60), next);
  client.send({ v: 1, type: "turn.commit", direction: "out" });
  await client.message("metrics");
  assert.equal(
    client.messages.filter((m) => m.type === "caption.final").length,
    1,
  );
});

test("two releases produce two turns in order, never a duplicate", async () => {
  const { base } = await start({ fake: { transcripts: ["bir", "bir"] } });
  const client = await TestClient.connect(base);
  await client.configure();
  const next = await pushToTalk(client, 1);
  await pushToTalk(client, 1, next);
  await client.waitFor(
    (c) => c.messages.filter((m) => m.type === "metrics").length === 2,
    "two metrics",
  );
  const finals = client.messages.filter((m) => m.type === "caption.final");
  // The same sentence said twice is two turns with distinct ids.
  assert.deepEqual(
    finals.map((f) => [f.turn_id, f.text]),
    [
      [1, "bir"],
      [2, "bir"],
    ],
  );
  const turnOrder = client.frames.map((f) => f.turnId);
  assert.deepEqual(
    turnOrder,
    [...turnOrder].sort((a, b) => a - b),
  );
  // An extra commit with nothing pending adds nothing.
  client.send({ v: 1, type: "turn.commit", direction: "out" });
  await client.sync();
  await sleep(60);
  assert.equal(
    client.messages.filter((m) => m.type === "caption.final").length,
    2,
  );
});

test("incoming direction commits by silence and never produces OUT audio", async () => {
  const { base } = await start({ fake: { transcripts: ["How are you?"] } });
  const client = await TestClient.connect(base);
  await client.configure();
  client.send({ v: 1, type: "capture.start", direction: "in", generation: 1 });
  const next = client.sendAudio("in", 1, speech(700));
  // Speech arrives over time in reality; give the partial caption a moment before the pause that ends the turn.
  await sleep(30);
  client.sendAudio("in", 1, silence(400), next);
  const metrics = await client.message("metrics");
  assert.equal(metrics.direction, "in");
  const translation = await client.message("translation.final");
  assert.deepEqual(
    [translation.direction, translation.lang, translation.text],
    ["in", "uz", "(en→uz) How are you?"],
  );
  assert.ok(
    client.messages.some(
      (m) => m.type === "caption.partial" && m.direction === "in",
    ),
  );
  assert.ok(
    client.frames.length > 0 &&
      client.frames.every((f) => f.direction === "in"),
  );
  assert.ok(
    client.messages.every((m) => !("direction" in m) || m.direction === "in"),
  );
});

test("captions-only direction transcribes and translates but synthesizes nothing", async () => {
  const { base } = await start();
  const client = await TestClient.connect(base);
  const ready = await client.configure({
    out: { speak: false },
    in: { enabled: false },
  });
  assert.equal(ready.directions.out.speak, false);
  assert.equal(ready.directions.in.enabled, false);
  await pushToTalk(client, 1);
  const metrics = await client.message("metrics");
  await client.message("translation.final");
  assert.equal(metrics.audio_ms, undefined);
  assert.equal(client.frames.length, 0);
  // Audio for a direction that is off is refused, not silently processed.
  client.sendFrame({
    direction: "in",
    generation: 1,
    sequence: 0,
    payload: speech(20),
  });
  await client.waitFor(
    (c) => errors(c).some((e) => e.code === "bad_state"),
    "bad_state error",
  );
});

test("cancel fences the old generation: no further audio, no end-of-turn, no metrics", async () => {
  const { base } = await start({
    fake: {
      delayMs: 15,
      transcripts: ["a long sentence that takes a while to synthesize, really"],
    },
  });
  const client = await TestClient.connect(base);
  await client.configure();
  await pushToTalk(client, 1);
  await client.waitFor((c) => c.frames.length >= 2, "first synthesized frames");
  client.send({ v: 1, type: "turn.cancel", direction: "out", generation: 2 });
  await client.sync();
  const framesAtCancel = client.frames.length;
  await sleep(250);
  assert.equal(client.frames.length, framesAtCancel);
  assert.ok(client.frames.every((f) => f.flags === 0));
  assert.equal(client.messages.filter((m) => m.type === "metrics").length, 0);

  // The next turn runs normally in the new generation.
  await pushToTalk(client, 2);
  const metrics = await client.message("metrics");
  assert.equal(metrics.generation, 2);
  assert.ok(
    client.frames
      .slice(framesAtCancel)
      .every((f) => f.generation === 2 && f.turnId === metrics.turn_id),
  );
});

test("cancel before translation finishes drops the turn entirely", async () => {
  const { base } = await start({ fake: { delayMs: 40 } });
  const client = await TestClient.connect(base);
  await client.configure();
  await pushToTalk(client, 1);
  await client.message("caption.final");
  client.send({ v: 1, type: "turn.cancel", direction: "out", generation: 2 });
  await client.sync();
  await sleep(300);
  assert.equal(
    client.messages.filter((m) => m.type === "translation.final").length,
    0,
  );
  assert.equal(client.frames.length, 0);
});

test("cancel fences speech-to-text too: a transcript that arrives after it is never shown, translated or spoken", async () => {
  const { base } = await start({
    fake: { delayMs: 40, transcripts: ["cancelled words", "the next turn"] },
  });
  const client = await TestClient.connect(base);
  await client.configure();
  // Released, then cancelled while speech-to-text is still working on the turn.
  await pushToTalk(client, 1);
  client.send({ v: 1, type: "turn.cancel", direction: "out", generation: 2 });
  await client.sync();
  await sleep(250);
  assert.deepEqual(
    client.messages.filter((m) => m.type === "caption.final" || m.type === "translation.final"),
    [],
  );
  assert.equal(client.frames.length, 0);

  // The next turn is not swallowed by the fence.
  await pushToTalk(client, 2);
  const final = await client.message("caption.final");
  assert.deepEqual([final.generation, final.text], [2, "the next turn"]);
  assert.equal((await client.message("metrics")).generation, 2);
});

test("stale-generation, duplicate, reordered and out-of-window frames never reach speech-to-text", async () => {
  const { base } = await start();
  const client = await TestClient.connect(base);
  await client.configure();
  const chunk = speech(20);
  // Outside a capture window.
  client.sendFrame({
    direction: "out",
    generation: 1,
    sequence: 0,
    payload: chunk,
  });
  client.send({ v: 1, type: "capture.start", direction: "out", generation: 5 });
  // Old generation.
  for (let i = 0; i < 10; i++)
    client.sendFrame({
      direction: "out",
      generation: 4,
      sequence: i,
      payload: chunk,
    });
  client.send({ v: 1, type: "turn.commit", direction: "out" });
  await client.sync();
  await sleep(60);
  assert.equal(
    client.messages.filter((m) => m.type === "caption.final").length,
    0,
  );

  // 10 good frames, each sent twice, plus one that arrives out of order.
  for (let i = 0; i < 10; i++) {
    client.sendFrame({
      direction: "out",
      generation: 5,
      sequence: i,
      payload: chunk,
    });
    client.sendFrame({
      direction: "out",
      generation: 5,
      sequence: i,
      payload: chunk,
    });
  }
  client.sendFrame({
    direction: "out",
    generation: 5,
    sequence: 3,
    payload: chunk,
  });
  client.send({ v: 1, type: "turn.commit", direction: "out" });
  const final = await client.message("caption.final");
  // The fake STT reports how much speech it actually received: 10 × 20 ms, not 21 × 20 ms.
  assert.match(final.text, /\(200 ms\)/);
  assert.equal(
    (await client.message("metrics")).dropped_frames,
    1 + 10 + 10 + 1,
  );
  // A generation cannot move backwards.
  client.send({ v: 1, type: "capture.start", direction: "out", generation: 4 });
  client.send({ v: 1, type: "turn.cancel", direction: "out", generation: 5 });
  await client.waitFor(
    (c) => errors(c).filter((e) => e.code === "bad_state").length === 2,
    "two bad_state errors",
  );
});

test("malformed input is rejected without killing the session; a flood of bad frames closes it", async () => {
  const { base } = await start();
  const client = await TestClient.connect(base);
  // Audio and controls before configuration.
  client.sendFrame({
    direction: "out",
    generation: 1,
    sequence: 0,
    payload: speech(20),
  });
  client.send({ v: 1, type: "turn.commit", direction: "out" });
  await client.waitFor(
    (c) => errors(c).filter((e) => e.code === "bad_state").length === 2,
    "bad_state before configure",
  );
  await client.configure();
  client.sendRaw('{"v":1,"type":"capture.start"}');
  client.sendRaw("not json at all");
  client.sendRaw(new Uint8Array([1, 2, 3]));
  client.sendRaw(Buffer.concat([Buffer.from([9]), Buffer.alloc(40)]));
  // A synthesized-kind frame is not something a client may send.
  client.sendFrame({
    kind: "synthesized",
    direction: "out",
    generation: 1,
    sequence: 0,
    payload: speech(20),
  });
  client.send({ v: 1, type: "session.configure" } as never);
  await client.waitFor(
    (c) => errors(c).filter((e) => e.code === "bad_frame").length === 3,
    "three bad_frame errors",
  );
  await client.waitFor(
    (c) => errors(c).filter((e) => e.code === "bad_message").length === 3,
    "three bad_message errors",
  );
  assert.ok(errors(client).every((e) => !e.fatal));
  // Still usable.
  await pushToTalk(client, 1);
  await client.message("metrics");

  for (let i = 0; i < 60; i++) client.sendRaw(new Uint8Array([0]));
  await client.waitFor((c) => c.closed, "socket closed after bad-frame flood");
  assert.ok(errors(client).some((e) => e.code === "bad_frame" && e.fatal));
});

test("oversized frames are refused at the socket", async () => {
  const { base } = await start();
  const client = await TestClient.connect(base);
  await client.configure();
  client.sendRaw(Buffer.alloc(400_000));
  await client.waitFor((c) => c.closed, "socket closed");
});

test("a translation model outside the allowed list is refused", async () => {
  const { base } = await start();
  const client = await TestClient.connect(base);
  client.send({
    v: 1,
    type: "session.configure",
    capture_format: { encoding: "pcm_s16le", sample_rate: 16000, channels: 1 },
    directions: {
      out: {
        enabled: true,
        source_lang: "uz",
        target_lang: "en",
        speak: true,
        commit: "manual",
      },
      in: {
        enabled: false,
        source_lang: "en",
        target_lang: "uz",
        speak: false,
        commit: "vad",
      },
    },
    translation_model: "some-other-model",
  });
  await client.waitFor(
    (c) => errors(c).some((e) => e.code === "bad_message"),
    "bad_message",
  );
  assert.equal(
    client.messages.filter((m) => m.type === "session.ready").length,
    0,
  );
  assert.equal(
    (await client.configure({ translation_model: "gemini-3.5-flash-lite" }))
      .directions.out.ready,
    true,
  );
});

test("a malformed voice id is refused as bad_message", async () => {
  const { base } = await start();
  const client = await TestClient.connect(base);
  client.send({
    v: 1,
    type: "session.configure",
    capture_format: { encoding: "pcm_s16le", sample_rate: 16000, channels: 1 },
    directions: {
      out: {
        enabled: true,
        source_lang: "uz",
        target_lang: "en",
        speak: true,
        commit: "manual",
      },
      in: {
        enabled: true,
        source_lang: "en",
        target_lang: "uz",
        speak: true,
        commit: "vad",
      },
    },
    voices: { out: "bad id" },
  });
  await client.waitFor(
    (c) => errors(c).some((e) => e.code === "bad_message"),
    "bad_message",
  );
  // No direction becomes ready: the message was refused whole, not configured without the voice.
  await sleep(50);
  await client.sync();
  assert.equal(
    client.messages.filter((m) => m.type === "session.ready").length,
    0,
  );
});

for (const [name, output, reason] of [
  ["empty", "   ", "empty"],
  ["runaway", "word ".repeat(200), "excessive"],
  ["structured", '{"answer": "4"}', "malformed"],
] as const) {
  test(`${name} translation output is rejected: original caption stays, nothing is spoken`, async () => {
    const { base } = await start({ fake: { translate: () => output } });
    const client = await TestClient.connect(base);
    await client.configure();
    await pushToTalk(client, 1);
    const error = await client.waitFor(
      (c) => errors(c).find((e) => e.code === "translation_rejected"),
      "translation_rejected",
    );
    assert.match(error.message, new RegExp(reason));
    assert.equal(error.turn_id, 1);
    await client.sync();
    assert.equal(
      client.messages.filter((m) => m.type === "caption.final").length,
      1,
    );
    assert.equal(
      client.messages.filter((m) => m.type === "translation.final").length,
      0,
    );
    assert.equal(client.frames.length, 0);
  });
}

test("translator failure: explicit error, caption kept, no audio, next turn still works", async () => {
  let calls = 0;
  const { base } = await start({
    fake: {
      translate: (req) => {
        if (++calls === 1) throw new Error("boom");
        return `ok ${req.text}`;
      },
    },
  });
  const client = await TestClient.connect(base);
  await client.configure();
  const next = await pushToTalk(client, 1);
  await client.waitFor(
    (c) => errors(c).find((e) => e.code === "translation_failed"),
    "translation_failed",
  );
  assert.equal(client.frames.length, 0);
  await pushToTalk(client, 1, next);
  assert.equal((await client.message("metrics")).turn_id, 2);
});

test("speech already in the target language is captioned but neither translated nor spoken; the next turn works", async () => {
  // The other participant's English reached the owner's microphone: the model answers with the mark.
  const { base, logLines } = await start({
    fake: {
      transcripts: ["What about those projects?", "Narxi qancha?"],
      translate: (req) =>
        req.text === "Narxi qancha?" ? "How much is it?" : SAME_LANGUAGE_MARK,
    },
  });
  const client = await TestClient.connect(base);
  await client.configure();
  const next = await pushToTalk(client, 1);
  const skipped = await client.message("turn.skipped");
  assert.deepEqual(
    [skipped.direction, skipped.turn_id, skipped.reason],
    ["out", 1, "same_language"],
  );
  assert.equal(
    (await client.message("caption.final")).text,
    "What about those projects?",
  );
  await client.sync();
  // The mark itself is never shown, and nothing was synthesized or measured for the turn.
  assert.ok(
    !client.messages.some((m) =>
      ["translation.delta", "translation.final", "metrics"].includes(m.type),
    ),
  );
  assert.equal(client.frames.length, 0);

  await pushToTalk(client, 1, next);
  assert.equal((await client.message("metrics")).turn_id, 2);
  assert.equal(
    (await client.message("translation.final")).text,
    "How much is it?",
  );
  assert.ok(client.frames.every((f) => f.turnId === 2));
  assert.deepEqual(errors(client), []);
  assert.ok(logLines.some((l) => l.includes('"turn.skipped"') && l.includes("same_language")));
});

test("our own translated speech coming back on the other direction is not translated again", async () => {
  const { base } = await start({
    fake: {
      transcripts: [
        "Narxi qancha?",
        // The far end plays our translation on loudspeakers and its microphone sends it back.
        "How much does it cost?",
        "It costs ten dollars.",
      ],
      translate: (req) =>
        req.source === "uz" ? "How much does it cost?" : `uz: ${req.text}`,
    },
  });
  const client = await TestClient.connect(base);
  await client.configure();
  await pushToTalk(client, 1);
  await client.message("metrics", (m) => m.direction === "out");
  const outFrames = client.frames.length;

  client.send({ v: 1, type: "capture.start", direction: "in", generation: 1 });
  let next = client.sendAudio("in", 1, speech(700));
  await sleep(30);
  next = client.sendAudio("in", 1, silence(400), next);
  const skipped = await client.message("turn.skipped");
  assert.deepEqual(
    [skipped.direction, skipped.turn_id, skipped.reason],
    ["in", 1, "echo"],
  );
  assert.equal(
    (await client.message("caption.final", (m) => m.direction === "in")).text,
    "How much does it cost?",
  );
  await client.sync();
  assert.equal(client.frames.length, outFrames);

  // A real reply right after it is interpreted as usual.
  next = client.sendAudio("in", 1, speech(700), next);
  await sleep(30);
  client.sendAudio("in", 1, silence(400), next);
  const translation = await client.message(
    "translation.final",
    (m) => m.direction === "in",
  );
  assert.deepEqual(
    [translation.turn_id, translation.text],
    [2, "uz: It costs ten dollars."],
  );
  assert.deepEqual(errors(client), []);
});

test("audio tags and stage directions in a translation are captioned but not sent to synthesis", async () => {
  const { base } = await start({
    fake: { translate: () => "Hello there. [laughs]" },
  });
  const client = await TestClient.connect(base);
  await client.configure();
  await pushToTalk(client, 1);
  const metrics = await client.message("metrics");
  assert.equal(
    (await client.message("translation.final")).text,
    "Hello there. [laughs]",
  );
  // The fake TTS speaks 40 ms per character: "Hello there." is 12 characters, the tag adds nothing.
  assert.equal(metrics.audio_ms, 500);
});

test("unavailable providers: direction is reported not ready, never as connected", async () => {
  const { base } = await start({ fake: { failOpen: { tts: true } } });
  const client = await TestClient.connect(base);
  const ready = await client.configure({ in: { enabled: false } });
  assert.equal(ready.directions.out.ready, false);
  assert.ok(
    errors(client).some(
      (e) => e.code === "provider_unavailable" && e.direction === "out",
    ),
  );
  // Captured audio has nowhere to go and is reported as dropped, not buffered forever.
  client.send({ v: 1, type: "capture.start", direction: "out", generation: 1 });
  client.sendAudio("out", 1, speech(100));
  await client.waitFor(
    (c) => errors(c).some((e) => e.code === "capture_overflow"),
    "capture_overflow",
  );
});

test("no transcript, translation or token ever appears in the logs", async () => {
  const secretSentence = "Maoshim oyiga uch ming dollar";
  const { base, logLines } = await start({
    fake: { transcripts: [secretSentence] },
  });
  const { body } = await issueSession(base);
  const client = await TestClient.open(base, body.token!);
  await client.configure();
  await pushToTalk(client, 1);
  await client.message("metrics");
  client.send({
    v: 1,
    type: "playback.end",
    direction: "out",
    turn_id: 1,
    generation: 1,
  });
  await client.close();
  await sleep(20);
  const log = logLines.join("\n");
  assert.ok(logLines.length >= 3);
  for (const forbidden of [
    secretSentence,
    "Maoshim",
    "(uz→en)",
    body.token!,
    ACCESS_TOKEN,
  ]) {
    assert.ok(!log.includes(forbidden), `log leaked: ${forbidden}`);
  }
});

test("closing the session stops all work: no frames after close, provider sessions released", async () => {
  const { base, gateway } = await start({
    fake: { delayMs: 15, transcripts: ["x".repeat(60)] },
  });
  const client = await TestClient.connect(base);
  await client.configure();
  await pushToTalk(client, 1);
  await client.waitFor((c) => c.frames.length >= 1, "first frame");
  await client.close();
  const frames = client.frames.length;
  await sleep(200);
  assert.equal(client.frames.length, frames);
  // The gateway shuts down promptly with nothing left open.
  await gateway.close();
  running = undefined;
  await assert.rejects(fetch(`${base}/healthz`));
});

test("a raw WebSocket without the upgrade path or token gets no session", async () => {
  const { port } = await start();
  const ws = new WebSocket(`ws://127.0.0.1:${port}/elsewhere`);
  const status = await new Promise((resolve) => {
    ws.once("unexpected-response", (_req, res) => resolve(res.statusCode));
    ws.once("error", () => resolve("error"));
  });
  assert.equal(status, 404);
});

// ---- turn mode: a direction's commit strategy changes during the running session ----

const readiness = (client: TestClient) =>
  client.messages.flatMap((m) => (m.type === "session.ready" ? [m.directions.out.ready] : []));

/** Fake providers that record the commit strategy of every speech-to-text session, and can fail the next open. */
function strategyFactory(fake: FakeOptions = {}) {
  const inner = createFakeProviders({ delayMs: 2, ...fake });
  const strategies: string[] = [];
  const control = { failNextOpen: false };
  const factory: ProviderFactory = {
    ...inner,
    stt: (options) => {
      strategies.push(options.commit);
      const session = inner.stt(options);
      if (control.failNextOpen) {
        control.failNextOpen = false;
        session.open = async () => {
          throw new ProviderError("timeout", "fake STT did not start in time");
        };
      }
      return session;
    },
  };
  return { strategies, control, factory };
}

/** A speech-to-text session the test drives by hand: it opens at once (or when released) and answers only when told to. */
class ScriptedSTT implements StreamingSTT {
  readonly options: SttOptions;
  commits = 0;
  closed = false;
  private opened: Promise<void> = Promise.resolve();
  release = () => {};
  constructor(options: SttOptions, held = false) {
    this.options = options;
    if (held) this.opened = new Promise((resolve) => (this.release = resolve));
  }
  open() {
    return this.opened;
  }
  sendAudio() {
    return 0;
  }
  commit() {
    this.commits++;
  }
  discardPending() {}
  fence() {}
  close() {
    this.closed = true;
  }
  /** A committed transcript, as the provider would send it. */
  answer(text: string) {
    this.options.events.onCommitted(text);
  }
}

function scriptedFactory() {
  const sessions: ScriptedSTT[] = [];
  /** While set, new sessions open only when released. */
  const control = { holdOpens: false };
  const factory: ProviderFactory = {
    ...createFakeProviders({ delayMs: 2 }),
    stt: (options) => {
      const session = new ScriptedSTT(options, control.holdOpens);
      sessions.push(session);
      return session;
    },
  };
  return { sessions, control, factory };
}

test("session.ready lists the optional messages this gateway accepts", async () => {
  const { base } = await start();
  const client = await TestClient.connect(base);
  const ready = await client.configure();
  assert.deepEqual(ready.features, ["turn.mode"]);
});

test("turn.mode before session.ready or for a disabled direction is bad_state", async () => {
  const { base } = await start();
  const client = await TestClient.connect(base);
  client.send({ v: 1, type: "turn.mode", direction: "out", commit: "vad" });
  await client.waitFor(
    (c) => errors(c).some((e) => e.code === "bad_state" && e.message === "turn.mode before session.ready"),
    "bad_state before session.ready",
  );
  await client.configure({ in: { enabled: false } });
  client.send({ v: 1, type: "turn.mode", direction: "in", commit: "manual" });
  await client.waitFor(
    (c) => errors(c).some((e) => e.code === "bad_state" && e.message === "direction in is not enabled"),
    "bad_state for a disabled direction",
  );
});

test("turn.mode manual -> vad: afterwards a pause ends the turn without turn.commit, and the direction stays ready", async () => {
  const { base, logLines } = await start({ fake: { transcripts: ["after the switch"] } });
  const client = await TestClient.connect(base);
  const ready = await client.configure({ in: { enabled: false } });
  client.send({ v: 1, type: "turn.mode", direction: "out", commit: "vad" });
  await client.sync();
  await sleep(30);
  client.send({ v: 1, type: "capture.start", direction: "out", generation: 1 });
  const next = client.sendAudio("out", 1, speech(600));
  client.sendAudio("out", 1, silence(400), next);
  const final = await client.message("caption.final");
  assert.deepEqual([final.direction, final.text], ["out", "after the switch"]);
  await client.message("metrics");
  assert.deepEqual(errors(client), []);
  // Make before break: readiness never changed, so it was never announced again.
  assert.deepEqual(readiness(client), [true]);
  const switched = logLines.map((line) => JSON.parse(line)).find((l) => l.event === "turn.mode");
  assert.deepEqual(
    [switched?.session, switched?.direction, switched?.commit],
    [ready.session_id, "out", "vad"],
  );
});

test("turn.mode vad -> manual: afterwards speech waits for turn.commit, however long the pause", async () => {
  const { base } = await start({ fake: { transcripts: ["held until released"] } });
  const client = await TestClient.connect(base);
  await client.configure({ out: { enabled: false } });
  client.send({ v: 1, type: "turn.mode", direction: "in", commit: "manual" });
  await client.sync();
  await sleep(30);
  client.send({ v: 1, type: "capture.start", direction: "in", generation: 1 });
  let next = client.sendAudio("in", 1, speech(600));
  next = client.sendAudio("in", 1, silence(600), next);
  await client.sync();
  await sleep(60);
  assert.equal(client.messages.filter((m) => m.type === "caption.final").length, 0);
  client.send({ v: 1, type: "turn.commit", direction: "in" });
  const final = await client.message("caption.final");
  assert.deepEqual([final.direction, final.text], ["in", "held until released"]);
  await client.message("metrics");
  assert.deepEqual(errors(client), []);
});

test("turn.mode: what came before it is the old session's turn; audio and a commit sent while the new session opens wait for it", async () => {
  const { base } = await start({ fake: { delayMs: 40 } });
  const client = await TestClient.connect(base);
  await client.configure({ out: { commit: "vad" }, in: { enabled: false } });
  // Automatic: speaking, then the switch to hold to talk (the host pauses the hands-free window first).
  client.send({ v: 1, type: "capture.start", direction: "out", generation: 1 });
  const next = client.sendAudio("out", 1, speech(300));
  client.send({ v: 1, type: "capture.pause", direction: "out" });
  client.send({ v: 1, type: "turn.mode", direction: "out", commit: "manual" });
  // The talk button pressed and let go while the new session is still opening.
  client.send({ v: 1, type: "capture.start", direction: "out", generation: 1 });
  client.sendAudio("out", 1, speech(400), next);
  client.send({ v: 1, type: "turn.commit", direction: "out" });
  client.send({ v: 1, type: "capture.pause", direction: "out" });
  await client.waitFor((c) => c.messages.filter((m) => m.type === "caption.final").length === 2, "two turns");
  const finals = client.messages.flatMap((m) => (m.type === "caption.final" ? [m.text] : []));
  assert.deepEqual(
    finals.map((t) => t.replace(/^fake transcript \d+ /, "")),
    ["(300 ms)", "(400 ms)"],
  );
  await sleep(150);
  assert.equal(client.messages.filter((m) => m.type === "caption.final").length, 2);
  assert.deepEqual(errors(client), []);
});

test("turn.mode with the strategy already in use opens no speech-to-text session; another strategy opens exactly one", async () => {
  const { strategies, factory } = strategyFactory();
  const { base } = await start({ factory });
  const client = await TestClient.connect(base);
  await client.configure();
  assert.equal(strategies.length, 2);
  client.send({ v: 1, type: "turn.mode", direction: "out", commit: "manual" });
  client.send({ v: 1, type: "turn.mode", direction: "in", commit: "vad" });
  await client.sync();
  await sleep(30);
  assert.equal(strategies.length, 2);
  client.send({ v: 1, type: "turn.mode", direction: "out", commit: "turn_prediction" });
  await client.sync();
  await sleep(30);
  assert.deepEqual(strategies.slice(2), ["turn_prediction"]);
  assert.deepEqual(errors(client), []);
});

test("turn.mode then turn.cancel: the replaced session's late transcript is never shown, translated or spoken", async () => {
  const { sessions, factory } = scriptedFactory();
  const { base } = await start({ factory });
  const client = await TestClient.connect(base);
  await client.configure({ in: { enabled: false } });
  client.send({ v: 1, type: "turn.mode", direction: "out", commit: "vad" });
  await client.sync();
  const old = sessions[0]!;
  // Replaced: asked to commit what was said under the old strategy, and still open for the answer.
  assert.equal(sessions.length, 2);
  assert.deepEqual([old.commits, old.closed], [1, false]);
  client.send({ v: 1, type: "turn.cancel", direction: "out", generation: 2 });
  await client.sync();
  assert.equal(old.closed, true);
  old.answer("said before the cancel");
  await sleep(30);
  assert.deepEqual(
    client.messages.filter((m) => m.type === "caption.final" || m.type === "translation.final"),
    [],
  );
  assert.equal(client.frames.length, 0);
});

test("turn.cancel while the new session opens: nothing said before it is delivered, and the new strategy takes over", async () => {
  const { strategies, factory } = strategyFactory({ delayMs: 40, transcripts: ["after the cancel"] });
  const { base } = await start({ factory });
  const client = await TestClient.connect(base);
  await client.configure({ in: { enabled: false } });
  client.send({ v: 1, type: "capture.start", direction: "out", generation: 1 });
  client.sendAudio("out", 1, speech(600));
  client.send({ v: 1, type: "turn.mode", direction: "out", commit: "vad" });
  client.send({ v: 1, type: "turn.cancel", direction: "out", generation: 2 });
  await sleep(150);
  assert.deepEqual(client.messages.filter((m) => m.type === "caption.final"), []);
  assert.deepEqual(strategies, ["manual", "vad"]);
  client.send({ v: 1, type: "capture.start", direction: "out", generation: 2 });
  const next = client.sendAudio("out", 2, speech(600));
  client.sendAudio("out", 2, silence(400), next);
  const final = await client.message("caption.final");
  assert.equal(final.generation, 2);
  await sleep(100);
  // The only turn is the one said after the cancel.
  assert.equal(client.messages.filter((m) => m.type === "caption.final").length, 1);
});

test("turn.cancel while the new session opens drops the audio and the commit waiting for it", async () => {
  const { base } = await start({ fake: { delayMs: 40 } });
  const client = await TestClient.connect(base);
  await client.configure({ in: { enabled: false } });
  client.send({ v: 1, type: "turn.mode", direction: "out", commit: "vad" });
  // Waiting for the new session: speech and a release, then a cancel (mute) before it opens.
  client.send({ v: 1, type: "capture.start", direction: "out", generation: 1 });
  client.sendAudio("out", 1, speech(400));
  client.send({ v: 1, type: "turn.commit", direction: "out" });
  client.send({ v: 1, type: "turn.cancel", direction: "out", generation: 2 });
  await sleep(250);
  assert.deepEqual(client.messages.filter((m) => m.type === "caption.final"), []);
  assert.deepEqual(errors(client), []);
});

test("turn.mode: a replaced push-to-talk session is closed once it has answered every commit it was sent, in whatever order", async () => {
  const { sessions, factory } = scriptedFactory();
  const { base } = await start({ factory });
  const client = await TestClient.connect(base);
  await client.configure({ in: { enabled: false } });
  // Released (its commit still unanswered), then switched.
  client.send({ v: 1, type: "capture.start", direction: "out", generation: 1 });
  client.send({ v: 1, type: "turn.commit", direction: "out" });
  client.send({ v: 1, type: "turn.mode", direction: "out", commit: "vad" });
  await client.sync();
  const old = sessions[0]!;
  assert.equal(old.commits, 2);
  // The switch's own commit had nothing left to finalise and is answered first.
  old.answer("");
  assert.equal(old.closed, false);
  old.answer("the released phrase");
  assert.equal(old.closed, true);
  const final = await client.message("caption.final");
  assert.equal(final.text, "the released phrase");
  await client.message("metrics");
});

test("turn.mode: a replaced automatic session delivers every answer it still gives until a cancel closes it", async () => {
  const { sessions, factory } = scriptedFactory();
  const { base } = await start({ factory });
  const client = await TestClient.connect(base);
  await client.configure({ out: { commit: "vad" }, in: { enabled: false } });
  client.send({ v: 1, type: "capture.start", direction: "out", generation: 1 });
  client.send({ v: 1, type: "capture.pause", direction: "out" });
  client.send({ v: 1, type: "turn.mode", direction: "out", commit: "manual" });
  await client.sync();
  const old = sessions[0]!;
  assert.equal(old.commits, 1);
  old.answer("the phrase");
  // The provider's own end of turn, late: still delivered.
  old.answer("a late end of turn");
  const late = await client.message("caption.final", (m) => m.text === "a late end of turn");
  assert.ok(client.messages.some((m) => m.type === "caption.final" && m.text === "the phrase"));
  assert.ok(late.turn_id > 0);
  assert.equal(old.closed, false);
  client.send({ v: 1, type: "turn.cancel", direction: "out", generation: 2 });
  await client.sync();
  assert.equal(old.closed, true);
});

test("turn.mode vad -> manual: the phrase said before the switch is committed at once, not when the new session opens", async () => {
  const { sessions, control, factory } = scriptedFactory();
  const { base } = await start({ factory });
  const client = await TestClient.connect(base);
  await client.configure({ out: { commit: "vad" }, in: { enabled: false } });
  control.holdOpens = true;
  client.send({ v: 1, type: "capture.start", direction: "out", generation: 1 });
  client.send({ v: 1, type: "capture.pause", direction: "out" });
  client.send({ v: 1, type: "turn.mode", direction: "out", commit: "manual" });
  await client.sync();
  assert.equal(sessions.length, 2);
  assert.equal(sessions[0]!.commits, 1, "committed while the new session is still opening");
  sessions[0]!.answer("said before the switch");
  assert.equal((await client.message("caption.final")).text, "said before the switch");
  sessions[1]!.release();
});

test("turn.mode: a new session that cannot open still lets the replaced one deliver what was said before the switch", async () => {
  const { strategies, control, factory } = strategyFactory();
  const { base } = await start({ factory });
  const client = await TestClient.connect(base);
  await client.configure({ out: { commit: "vad" }, in: { enabled: false } });
  client.send({ v: 1, type: "capture.start", direction: "out", generation: 1 });
  client.sendAudio("out", 1, speech(300));
  client.send({ v: 1, type: "capture.pause", direction: "out" });
  control.failNextOpen = true;
  client.send({ v: 1, type: "turn.mode", direction: "out", commit: "manual" });
  const final = await client.message("caption.final");
  assert.match(final.text, /\(300 ms\)$/);
  await client.waitFor((c) => readiness(c).join() === "true,false,true", "ready -> not ready -> ready");
  assert.deepEqual(strategies, ["vad", "manual", "manual"]);
});

test("turn.mode: two releases while the new session opens stay two turns, in order", async () => {
  const { base } = await start({ fake: { delayMs: 40 } });
  const client = await TestClient.connect(base);
  await client.configure({ out: { commit: "vad" }, in: { enabled: false } });
  client.send({ v: 1, type: "turn.mode", direction: "out", commit: "manual" });
  client.send({ v: 1, type: "capture.start", direction: "out", generation: 1 });
  const next = client.sendAudio("out", 1, speech(300));
  client.send({ v: 1, type: "turn.commit", direction: "out" });
  client.send({ v: 1, type: "capture.pause", direction: "out" });
  client.send({ v: 1, type: "capture.start", direction: "out", generation: 1 });
  client.sendAudio("out", 1, speech(500), next);
  client.send({ v: 1, type: "turn.commit", direction: "out" });
  client.send({ v: 1, type: "capture.pause", direction: "out" });
  await client.waitFor((c) => c.messages.filter((m) => m.type === "caption.final").length === 2, "two turns");
  const finals = client.messages.flatMap((m) => (m.type === "caption.final" ? [m.text] : []));
  assert.deepEqual(finals.map((t) => t.replace(/^fake transcript \d+ /, "")), ["(300 ms)", "(500 ms)"]);
});

test("turn.mode: switching back while a new session opens closes it at once; at most two replaced sessions are kept", async () => {
  const { sessions, control, factory } = scriptedFactory();
  const { base } = await start({ factory });
  const client = await TestClient.connect(base);
  await client.configure({ out: { commit: "vad" }, in: { enabled: false } });
  control.holdOpens = true;
  client.send({ v: 1, type: "turn.mode", direction: "out", commit: "manual" });
  client.send({ v: 1, type: "turn.mode", direction: "out", commit: "vad" });
  await client.sync();
  assert.equal(sessions.length, 3);
  assert.equal(sessions[1]!.closed, true, "the superseded session is closed before it opens");
  control.holdOpens = false;
  sessions[2]!.release();
  await sleep(20);
  // Two more switches: S0 (vad), S2 (vad) and S3 (manual) are replaced in turn; only two may stay.
  client.send({ v: 1, type: "turn.mode", direction: "out", commit: "manual" });
  await client.sync();
  await sleep(20);
  client.send({ v: 1, type: "turn.mode", direction: "out", commit: "vad" });
  await client.sync();
  await sleep(20);
  assert.equal(sessions[0]!.closed, true, "the oldest replaced session made room");
  assert.deepEqual([sessions[2]!.closed, sessions[3]!.closed], [false, false]);
  assert.deepEqual(errors(client), []);
});

test("turn.mode: when the new session cannot open, the direction goes through provider-down and reconnects with the new strategy", async () => {
  const { strategies, control, factory } = strategyFactory();
  const { base } = await start({ factory });
  const client = await TestClient.connect(base);
  await client.configure({ in: { enabled: false } });
  control.failNextOpen = true;
  client.send({ v: 1, type: "turn.mode", direction: "out", commit: "vad" });
  await client.waitFor((c) => readiness(c).join() === "true,false,true", "ready -> not ready -> ready");
  assert.ok(errors(client).some((e) => e.code === "provider_unavailable" && e.direction === "out" && !e.fatal));
  assert.deepEqual(strategies, ["manual", "vad", "vad"]);
  // The reconnected session ends turns by itself.
  client.send({ v: 1, type: "capture.start", direction: "out", generation: 1 });
  const next = client.sendAudio("out", 1, speech(600));
  client.sendAudio("out", 1, silence(400), next);
  await client.message("caption.final");
});

// ---- session modes: static token, account (authorized by the owner's site), own provider keys ----

const SITE_SECRET = "site-secret-" + "Z9".repeat(20);
const ACCOUNT_TOKEN = "lba_account-token-Q7vX2mKp9sLw4RtY8nBc";
const OTHER_ACCOUNT_TOKEN = "lba_other-account-token-H3jD6fZq1uVe";
const REFUSED_TOKEN = "lba_refused-token-Pz5Nq8Wc3Jt6Xs1Gh";
const ELEVENLABS_KEY = "sk_el-own-key-Wq8Zr2Tn5Yp1Lm4Kx7Vb";
const GEMINI_KEY = "AIza-own-gemini-key-Fj3Hs9Dk2Ga6Pq0Rt";
const KEYS_REQUEST = {
  mode: "keys",
  elevenlabs_api_key: ELEVENLABS_KEY,
  gemini_api_key: GEMINI_KEY,
};
const TOKEN_REPLY_KEYS = ["session_id", "token", "expires_in", "ws_path"];

type Account = { account_id: string; balance_units: number; has_purchase: boolean };
const ACCOUNTS: Record<string, Account> = {
  [ACCOUNT_TOKEN]: { account_id: "acc-1", balance_units: 500, has_purchase: true },
  [OTHER_ACCOUNT_TOKEN]: { account_id: "acc-2", balance_units: 300, has_purchase: false },
};

/** A site that knows the given access tokens and refuses every other one, as the real one does. */
const authorizeFrom =
  (accounts: Record<string, Account>) =>
  (_path: string, body: any): FakeSiteReply => {
    const account = accounts[body?.access_token];
    return account
      ? { status: 200, body: account }
      : { status: 401, body: { error: "invalid_token" } };
  };

let runningSite: Awaited<ReturnType<typeof startFakeSite>> | undefined;
afterEach(async () => {
  await runningSite?.close();
  runningSite = undefined;
});

/** A gateway whose accounts are authorized by a fake site. */
async function startWithSite(
  handle: (path: string, body: any) => FakeSiteReply = authorizeFrom(ACCOUNTS),
  options: Parameters<typeof startGateway>[0] = {},
) {
  const site = (runningSite = await startFakeSite({ secret: SITE_SECRET, handle }));
  const client = createSiteClient({
    socketPath: site.socketPath,
    host: site.host,
    secret: SITE_SECRET,
  });
  return { site, ...(await start({ ...options, site: client })) };
}

/** Fake providers that count what each session builds from them. */
function countingFactory() {
  const built = { stt: 0, tts: 0, translator: 0 };
  const inner = createFakeProviders({ delayMs: 2 });
  const factory: ProviderFactory = {
    ...inner,
    stt: (options) => (built.stt++, inner.stt(options)),
    tts: (options) => (built.tts++, inner.tts(options)),
    translator: () => (built.translator++, inner.translator()),
  };
  return { built, factory };
}

test("token mode: no body or {mode:token} with the static token is today's reply, byte for byte", async () => {
  const { base } = await start({ env: { MAX_SESSIONS: "3" } });
  for (const body of [undefined, "", { mode: "token" }]) {
    const issued = await requestSession(base, body, ACCESS_TOKEN);
    assert.equal(issued.status, 201);
    assert.match(
      issued.text,
      /^\{"session_id":"[0-9a-f-]{36}","token":"[A-Za-z0-9_-]{43}","expires_in":60,"ws_path":"\/v1\/realtime"\}$/,
    );
  }
  const wrong = await requestSession(base, { mode: "token" }, "wrong-token");
  assert.equal(wrong.status, 401);
  assert.deepEqual(wrong.body, { error: "unauthorized" });
});

test("token mode: with no static token configured, sessions and the voice list are refused", async () => {
  const { base } = await start({ env: { GATEWAY_ACCESS_TOKEN: "" } });
  for (const token of [undefined, "", "anything"]) {
    const refused = await requestSession(base, undefined, token);
    assert.equal(refused.status, 401);
    assert.deepEqual(refused.body, { error: "unauthorized" });
  }
  assert.equal((await listVoices(base, "")).status, 401);
  assert.equal((await listVoices(base, "anything")).status, 401);
});

test("account mode: the site authorizes it; the reply and the socket carry the balance", async () => {
  const { base, site } = await startWithSite();
  const issued = await requestSession(base, { mode: "account" }, ACCOUNT_TOKEN);
  assert.equal(issued.status, 201);
  assert.deepEqual(Object.keys(issued.body), [...TOKEN_REPLY_KEYS, "account"]);
  assert.deepEqual(issued.body.account, { balance_units: 500 });
  assert.deepEqual(site.failures, []);
  assert.deepEqual(
    site.requests.map((r) => [r.path, r.body]),
    [["/internal/livebridge/v1/authorize/", { access_token: ACCOUNT_TOKEN }]],
  );

  const client = await TestClient.open(base, issued.body.token!);
  await client.configure();
  const balance = await client.message("account.balance");
  assert.equal(balance.balance_units, 500);
  await client.sync();
  const types = client.messages.map((m) => m.type);
  // Right after the first session.ready, and only once.
  assert.equal(types.indexOf("account.balance"), types.indexOf("session.ready") + 1);
  assert.equal(types.filter((t) => t === "account.balance").length, 1);
});

test("account mode: a token the site refuses is 401 invalid_token; no token at all never reaches the site", async () => {
  const { base, site } = await startWithSite();
  const refused = await requestSession(base, { mode: "account" }, REFUSED_TOKEN);
  assert.equal(refused.status, 401);
  assert.deepEqual(refused.body, { error: "invalid_token" });
  assert.equal(site.requests.length, 1);
  for (const token of [undefined, ""]) {
    const missing = await requestSession(base, { mode: "account" }, token);
    assert.equal(missing.status, 401);
    assert.deepEqual(missing.body, { error: "invalid_token" });
  }
  assert.equal(site.requests.length, 1);
  assert.deepEqual(site.failures, []);
});

test("account mode: an empty balance is 402 balance_empty and holds no slot", async () => {
  const { base } = await startWithSite(
    authorizeFrom({
      [ACCOUNT_TOKEN]: { account_id: "acc-1", balance_units: 0, has_purchase: true },
      [OTHER_ACCOUNT_TOKEN]: { account_id: "acc-2", balance_units: -5, has_purchase: true },
    }),
  );
  for (const token of [ACCOUNT_TOKEN, OTHER_ACCOUNT_TOKEN]) {
    const empty = await requestSession(base, { mode: "account" }, token);
    assert.equal(empty.status, 402);
    assert.deepEqual(empty.body, { error: "balance_empty" });
  }
  // MAX_SESSIONS=1 and the refusals took nothing.
  assert.equal((await issueSession(base)).status, 201);
});

test("account mode: a missing site socket is 503 billing_unavailable, well within the site timeout", async () => {
  const site = createSiteClient({
    socketPath: join(tmpdir(), `lbs-none-${randomBytes(4).toString("hex")}`, "s"),
    host: "site.test",
    secret: SITE_SECRET,
  });
  const { base } = await start({ site });
  const began = performance.now();
  const unreachable = await requestSession(base, { mode: "account" }, ACCOUNT_TOKEN);
  const elapsed = performance.now() - began;
  assert.equal(unreachable.status, 503);
  assert.deepEqual(unreachable.body, { error: "billing_unavailable" });
  assert.ok(elapsed < 3500, `took ${Math.round(elapsed)} ms`);
  // MAX_SESSIONS=1 and the failure took nothing.
  assert.equal((await issueSession(base)).status, 201);
});

test("account mode: any other site failure is 503 billing_unavailable", async () => {
  const { base, site } = await startWithSite(() => ({ status: 500, body: "<html>oops</html>" }));
  const failed = await requestSession(base, { mode: "account" }, ACCOUNT_TOKEN);
  assert.equal(failed.status, 503);
  assert.deepEqual(failed.body, { error: "billing_unavailable" });
  assert.deepEqual(site.failures, []);
});

test("account mode: without a site the gateway answers 503 accounts_unavailable", async () => {
  const { base } = await start();
  const off = await requestSession(base, { mode: "account" }, ACCOUNT_TOKEN);
  assert.equal(off.status, 503);
  assert.deepEqual(off.body, { error: "accounts_unavailable" });
});

/** A site that authorizes ACCOUNTS and answers usage reports with the given balances, one per report. */
const chargingFrom =
  (balances: number[]) =>
  (path: string, body: any): FakeSiteReply =>
    path.endsWith("/usage/")
      ? { status: 200, body: { charged_units: 20, balance_units: balances.shift() } }
      : authorizeFrom(ACCOUNTS)(path, body);

const usageReports = (site: Awaited<ReturnType<typeof startFakeSite>>) =>
  site.requests.filter((r) => r.path.endsWith("/usage/")).map((r) => r.body);

test("account mode: usage is reported while the call runs, each balance reaches the client, and none left ends it", async () => {
  const { base, site, logLines } = await startWithSite(chargingFrom([480, 0]), {
    env: { USAGE_REPORT_SECONDS: "2" },
    fake: { transcripts: ["Salom, ishlar qalay?", "Rahmat, yaxshi."] },
  });
  const issued = await requestSession(base, { mode: "account" }, ACCOUNT_TOKEN);
  const client = await TestClient.open(base, issued.body.token!);
  await client.configure();
  const balances = () =>
    client.messages
      .filter((m): m is Extract<ServerMessage, { type: "account.balance" }> => m.type === "account.balance")
      .map((m) => m.balance_units);
  const report = (seq: number, sttMsOut: number, sttMsIn: number, spoken: string) => ({
    account_id: "acc-1",
    session_id: issued.body.session_id,
    seq,
    stt_ms_out: sttMsOut,
    stt_ms_in: sttMsIn,
    tts_chars: [...toSpeakable(spoken)].length,
  });

  // 600 ms on the outgoing lane, translated and spoken; 300 ms on the incoming lane that never ends a turn.
  await pushToTalk(client, 1);
  client.send({ v: 1, type: "capture.start", direction: "in", generation: 1 });
  client.sendAudio("in", 1, speech(300));
  const first = await client.message("translation.final");
  await client.message("metrics");
  await client.waitFor(() => balances().length === 2, "a second account.balance", 5000);
  assert.deepEqual(usageReports(site), [report(0, 600, 300, first.text)]);
  assert.deepEqual(balances(), [500, 480]);
  assert.ok(!client.closed);

  await pushToTalk(client, 2);
  const second = await client.message("translation.final", (m) => m.turn_id === 2);
  const exhausted = await client.waitFor(
    (c) => errors(c).find((e) => e.code === "balance_exhausted"),
    "balance_exhausted",
    5000,
  );
  assert.equal(exhausted.fatal, true);
  await client.waitFor((c) => c.closed, "socket closed");
  assert.deepEqual(balances(), [500, 480, 0]);
  const types = client.messages.map((m) => m.type);
  assert.ok(types.lastIndexOf("account.balance") < types.indexOf("error"));
  await sleep(50);
  // Everything was already reported, so the session's end sent nothing more.
  assert.deepEqual(usageReports(site), [report(0, 600, 300, first.text), report(1, 600, 0, second.text)]);
  assert.deepEqual(site.failures, []);
  // The journal says why the session ended: its id and the code, nothing about the account.
  assert.deepEqual(billingLog(logLines), [
    { level: "warn", event: "billing.fatal", session: issued.body.session_id, code: "balance_exhausted" },
  ]);
  assert.ok(!logLines.join("\n").includes(ACCOUNT_TOKEN));
});

/** The log's billing lines, without their timestamp. */
const billingLog = (logLines: string[]) =>
  logLines
    .map((line) => JSON.parse(line))
    .filter((line) => line.event.startsWith("billing."))
    .map(({ t, ...rest }) => rest);

/** A busy site: each usage answer comes 100 ms after the request. `answered` lists the seq of each one answered. */
async function startSlowSite(balances: number[]) {
  const fakeSite = (runningSite = await startFakeSite({ secret: SITE_SECRET, handle: chargingFrom(balances) }));
  const real = createSiteClient({ socketPath: fakeSite.socketPath, host: fakeSite.host, secret: SITE_SECRET });
  const answered: number[] = [];
  const site: SiteClient = {
    authorize: real.authorize,
    usage: async (report) => {
      const answer = await real.usage(report);
      await sleep(100);
      answered.push(report.seq);
      return answer;
    },
  };
  return { fakeSite, site, answered };
}

test("account mode: shutting the gateway down waits for each session's final usage report", async () => {
  const { fakeSite, site, answered } = await startSlowSite([480]);
  const { base, gateway } = await start({ site });
  const issued = await requestSession(base, { mode: "account" }, ACCOUNT_TOKEN);
  const client = await TestClient.open(base, issued.body.token!);
  await client.configure();
  await pushToTalk(client, 1);
  await client.message("metrics");
  // The interval (10 s by default) never came: the only report is the one sent at the end.
  await gateway.close();
  running = undefined;
  assert.deepEqual(answered, [0]);
  assert.deepEqual(
    usageReports(fakeSite).map((r) => [r.seq, r.stt_ms_out, r.stt_ms_in]),
    [[0, 600, 0]],
  );
});

test("account mode: a session that closed just before shutdown still has its final report delivered", async () => {
  const { fakeSite, site, answered } = await startSlowSite([480]);
  const { base, gateway } = await start({ site });
  const issued = await requestSession(base, { mode: "account" }, ACCOUNT_TOKEN);
  const client = await TestClient.open(base, issued.body.token!);
  await client.configure();
  await pushToTalk(client, 1);
  await client.message("metrics");
  await client.close();
  await sleep(20);
  // The session is gone, but its final report is still on its way when the gateway is told to stop.
  assert.deepEqual(answered, []);
  await gateway.close();
  running = undefined;
  assert.deepEqual(answered, [0]);
  assert.deepEqual(
    usageReports(fakeSite).map((r) => [r.seq, r.stt_ms_out, r.stt_ms_in]),
    [[0, 600, 0]],
  );
});

test("keys mode: the session's providers are built by providersFor from exactly those keys", async () => {
  const own = countingFactory();
  const gatewayOwn = countingFactory();
  const asked: { elevenlabs: string; gemini: string }[] = [];
  const { base } = await start({
    env: { MAX_SESSIONS: "2", MAX_KEYS_SESSIONS: "2" },
    factory: gatewayOwn.factory,
    providersFor: (keys) => {
      asked.push({ ...keys });
      return own.factory;
    },
  });
  const issued = await requestSession(base, KEYS_REQUEST);
  assert.equal(issued.status, 201);
  assert.deepEqual(Object.keys(issued.body), TOKEN_REPLY_KEYS);
  assert.deepEqual(asked, [{ elevenlabs: ELEVENLABS_KEY, gemini: GEMINI_KEY }]);
  // Any Authorization header is ignored in keys mode.
  assert.equal((await requestSession(base, KEYS_REQUEST, "not-a-token", "203.0.113.20")).status, 201);

  const client = await TestClient.open(base, issued.body.token!);
  await client.configure();
  await pushToTalk(client, 1);
  await client.message("metrics");
  assert.equal(own.built.stt, 2);
  assert.ok(own.built.tts >= 1 && own.built.translator >= 1);
  assert.deepEqual(gatewayOwn.built, { stt: 0, tts: 0, translator: 0 });
  assert.ok(!client.messages.some((m) => m.type === "account.balance"));
});

test("keys mode: a missing or malformed key is 400 bad_request", async () => {
  const asked: unknown[] = [];
  const { base } = await start({
    env: { MAX_KEYS_SESSIONS: "1" },
    providersFor: (keys) => (asked.push(keys), createFakeProviders()),
  });
  for (const body of [
    { mode: "keys" },
    { mode: "keys", elevenlabs_api_key: ELEVENLABS_KEY },
    { mode: "keys", gemini_api_key: GEMINI_KEY },
    { mode: "keys", elevenlabs_api_key: "short", gemini_api_key: GEMINI_KEY },
    { mode: "keys", elevenlabs_api_key: `${ELEVENLABS_KEY} x`, gemini_api_key: GEMINI_KEY },
  ]) {
    const bad = await requestSession(base, body);
    assert.equal(bad.status, 400);
    assert.deepEqual(bad.body, { error: "bad_request" });
  }
  assert.deepEqual(asked, []);
});

test("a body over 4 KB or that is not a session request is 400 bad_request", async () => {
  const { base } = await start();
  const oversized = await requestSession(
    base,
    JSON.stringify({ mode: "token", pad: "x".repeat(5 * 1024) }),
    ACCESS_TOKEN,
  );
  assert.equal(oversized.status, 400);
  assert.deepEqual(oversized.body, { error: "bad_request" });
  assert.equal(
    (await requestSession(base, '{"mode":"token"}'.padEnd(4097), ACCESS_TOKEN)).status,
    400,
  );
  for (const body of ["not json", "[]", '{"mode":"nope"}']) {
    const bad = await requestSession(base, body, ACCESS_TOKEN);
    assert.equal(bad.status, 400);
    assert.deepEqual(bad.body, { error: "bad_request" });
  }
  // Exactly 4 KB is accepted.
  assert.equal(
    (await requestSession(base, '{"mode":"token"}'.padEnd(4096), ACCESS_TOKEN)).status,
    201,
  );
});

test("the same account twice: the first socket gets session_replaced and closes, the second runs, no slot leaks", async () => {
  const { base } = await startWithSite();
  const first = await requestSession(base, { mode: "account" }, ACCOUNT_TOKEN);
  const one = await TestClient.open(base, first.body.token!);
  await one.configure();

  // MAX_SESSIONS=1 is full, yet the account's new session takes over its old slot.
  const second = await requestSession(base, { mode: "account" }, ACCOUNT_TOKEN);
  assert.equal(second.status, 201);
  const replaced = await one.waitFor(
    (c) => errors(c).find((e) => e.code === "session_replaced"),
    "session_replaced",
  );
  assert.equal(replaced.fatal, true);
  await one.waitFor((c) => c.closed, "first socket closed");

  const two = await TestClient.open(base, second.body.token!);
  await two.configure();
  await two.message("account.balance");
  assert.ok(!two.closed);
  await two.close();
  await sleep(20);

  // Both are gone and the only slot is free again: another account gets it, and then it is full.
  assert.equal(
    (await requestSession(base, { mode: "account" }, OTHER_ACCOUNT_TOKEN)).status,
    201,
  );
  assert.equal((await issueSession(base)).status, 429);
});

test("a replaced account session's final report goes out under its own session id, the newer one's under its own", async () => {
  const { base, site, gateway } = await startWithSite(chargingFrom([480, 460]), {
    fake: { transcripts: ["bir", "ikki"] },
  });
  const first = await requestSession(base, { mode: "account" }, ACCOUNT_TOKEN);
  const one = await TestClient.open(base, first.body.token!);
  await one.configure();
  await pushToTalk(one, 1);
  await one.message("metrics");
  const second = await requestSession(base, { mode: "account" }, ACCOUNT_TOKEN);
  await one.waitFor((c) => c.closed, "first socket closed");
  const two = await TestClient.open(base, second.body.token!);
  await two.configure();
  await pushToTalk(two, 1);
  await two.message("metrics");
  await two.close();
  // Shutting down waits for every final report still under way.
  await gateway.close();
  running = undefined;
  assert.deepEqual(site.failures, []);
  assert.deepEqual(
    usageReports(site).map((r) => [r.account_id, r.session_id, r.seq, r.stt_ms_out]),
    [
      ["acc-1", first.body.session_id, 0, 600],
      ["acc-1", second.body.session_id, 0, 600],
    ],
  );
});

test("replacing an account session that has not connected yet voids its token", async () => {
  const { base } = await startWithSite();
  const first = await requestSession(base, { mode: "account" }, ACCOUNT_TOKEN);
  const second = await requestSession(base, { mode: "account" }, ACCOUNT_TOKEN);
  assert.equal(second.status, 201);
  await assert.rejects(TestClient.open(base, first.body.token!), /401/);
  const client = await TestClient.open(base, second.body.token!);
  await client.configure();
});

test("a full cap is 429 session_limit: per mode and in total", async () => {
  const { base } = await startWithSite(undefined, {
    env: { MAX_SESSIONS: "2", MAX_KEYS_SESSIONS: "1", MAX_ACCOUNT_SESSIONS: "1" },
  });
  assert.equal((await requestSession(base, KEYS_REQUEST)).status, 201);
  const keysFull = await requestSession(base, KEYS_REQUEST, undefined, "203.0.113.20");
  assert.equal(keysFull.status, 429);
  assert.deepEqual(keysFull.body, { error: "session_limit" });
  assert.equal((await requestSession(base, { mode: "account" }, ACCOUNT_TOKEN)).status, 201);
  const accountsFull = await requestSession(base, { mode: "account" }, OTHER_ACCOUNT_TOKEN);
  assert.equal(accountsFull.status, 429);
  assert.deepEqual(accountsFull.body, { error: "session_limit" });
  const totalFull = await issueSession(base);
  assert.equal(totalFull.status, 429);
  assert.deepEqual(totalFull.body, { error: "session_limit" });
});

test("a WebSocket handshake that fails after taking the session token gives the slot back", async () => {
  const { base, port } = await start();
  const { body } = await issueSession(base);
  // A valid session token on an upgrade the socket server cannot accept (no Sec-WebSocket-Key).
  const status = await new Promise((resolve, reject) => {
    const req = request({
      port,
      path: "/v1/realtime",
      headers: {
        connection: "Upgrade",
        upgrade: "websocket",
        authorization: `Bearer ${body.token}`,
      },
    });
    req.on("response", (res) => (res.resume(), resolve(res.statusCode)));
    req.on("error", reject);
    req.end();
  });
  assert.equal(status, 400);
  await sleep(20);
  // MAX_SESSIONS=1: the slot came back.
  assert.equal((await issueSession(base)).status, 201);
});

test("a failure while starting a session is 500 internal; the gateway keeps serving and holds no slot", async () => {
  const { base, logLines } = await start({
    env: { MAX_KEYS_SESSIONS: "1" },
    providersFor: () => {
      throw new Error(`could not use ${ELEVENLABS_KEY}`);
    },
  });
  const failed = await requestSession(base, KEYS_REQUEST);
  assert.equal(failed.status, 500);
  assert.deepEqual(failed.body, { error: "internal" });
  assert.ok(logLines.some((l) => l.includes('"session.issue_failed"')));
  // The error's message is never logged: it may carry what the caller sent.
  assert.ok(!logLines.join("\n").includes(ELEVENLABS_KEY));
  // Still serving, and MAX_SESSIONS=1 is free.
  assert.equal((await issueSession(base)).status, 201);
});

test("an unused session token expires on its own: its slot (and a keys session's keys) go without another request", async () => {
  const { base, logLines } = await start({ sessionTokenTtlMs: 100, env: { MAX_KEYS_SESSIONS: "1" } });
  const issued = await requestSession(base, KEYS_REQUEST);
  assert.equal(issued.status, 201);
  assert.equal(issued.body.expires_in, 0.1);
  assert.equal((await issueSession(base)).status, 429);
  await sleep(250);
  // Nothing reached the gateway in the meantime, so the expiry was the token's own timer.
  assert.ok(
    logLines.some(
      (l) => l.includes('"session.token_expired"') && l.includes(issued.body.session_id!),
    ),
  );
  assert.equal((await issueSession(base)).status, 201);
  await assert.rejects(TestClient.open(base, issued.body.token!), /401/);
});

test("no access token, provider key, static token or site secret reaches the log in any mode", async () => {
  // The site refuses usage reports, so the account session's final report fails, is dropped, and says so in the log.
  const refusingUsage = (path: string, body: any): FakeSiteReply =>
    path.endsWith("/usage/") ? { status: 503, body: { error: "unavailable" } } : authorizeFrom(ACCOUNTS)(path, body);
  const { base, logLines, site, gateway } = await startWithSite(refusingUsage, {
    env: { MAX_SESSIONS: "3", MAX_KEYS_SESSIONS: "1" },
    fake: { transcripts: ["bir", "ikki", "uch"] },
  });
  const issued = [
    await requestSession(base, undefined, ACCESS_TOKEN),
    await requestSession(base, { mode: "account" }, ACCOUNT_TOKEN),
    await requestSession(base, KEYS_REQUEST),
  ];
  assert.equal((await requestSession(base, { mode: "account" }, REFUSED_TOKEN)).status, 401);
  for (const { status, body } of issued) {
    assert.equal(status, 201);
    const client = await TestClient.open(base, body.token!);
    await client.configure();
    await pushToTalk(client, 1);
    await client.message("metrics");
    await client.close();
  }
  // Shutting down waits for the account session's final report: three refused attempts, then it is dropped.
  await gateway.close();
  running = undefined;
  assert.deepEqual(site.failures, []);
  const log = logLines.join("\n");
  for (const mode of ["token", "account", "keys"])
    assert.ok(log.includes(`"mode":"${mode}"`), `no ${mode} session in the log`);
  const session = issued[1]!.body.session_id;
  const failed = (failures: number) =>
    ({ level: "warn", event: "billing.report_failed", session, seq: 0, failures, code: "unavailable" });
  assert.deepEqual(billingLog(logLines), [
    failed(1),
    failed(2),
    failed(3),
    { level: "warn", event: "billing.final_dropped", session, seq: 0 },
  ]);
  for (const forbidden of [
    ACCESS_TOKEN,
    ACCOUNT_TOKEN,
    REFUSED_TOKEN,
    ELEVENLABS_KEY,
    GEMINI_KEY,
    SITE_SECRET,
    ...issued.map((i) => i.body.token!),
  ]) {
    assert.ok(!log.includes(forbidden), `log leaked: ${forbidden}`);
  }
});

test("a ready session with no speech ends with idle_timeout and gives its slot back", async () => {
  const { base } = await start({ idleTimeoutMs: 200 });
  const client = await TestClient.connect(base);
  await client.configure();
  // MAX_SESSIONS=1 and it is taken.
  assert.equal((await issueSession(base)).status, 429);
  const fatal = await client.message("error", (m) => m.fatal);
  assert.equal(fatal.code, "idle_timeout");
  await client.waitFor((c) => c.closed, "socket close");
  await sleep(20);
  assert.equal((await issueSession(base)).status, 201);
});

test("a session that connects but never configures is also ended when idle", async () => {
  const { base } = await start({ idleTimeoutMs: 150 });
  const client = await TestClient.connect(base);
  const fatal = await client.message("error", (m) => m.fatal);
  assert.equal(fatal.code, "idle_timeout");
  await sleep(20);
  assert.equal((await issueSession(base)).status, 201);
});

test("speech pushes the idle deadline out by a full idle period", async () => {
  const { base } = await start({ idleTimeoutMs: 600 });
  const client = await TestClient.connect(base);
  const startedAt = Date.now();
  await client.configure();
  await sleep(450);
  // Speech at ~0.75 of the period: the original deadline (600) is no longer the deadline.
  client.send({ v: 1, type: "capture.start", direction: "out", generation: 1 });
  client.sendAudio("out", 1, speech(600));
  await client.message("caption.partial", (m) => m.text !== "");
  const spokeAt = Date.now() - startedAt;
  await sleep(startedAt + 700 - Date.now());
  assert.equal(client.closed, false, "ended at the old deadline");
  assert.equal(errors(client).filter((e) => e.fatal).length, 0);
  const fatal = await client.message("error", (m) => m.fatal);
  assert.equal(fatal.code, "idle_timeout");
  assert.ok(Date.now() - startedAt >= spokeAt + 500, "ended before a full idle period after the speech");
});

test("IDLE_TIMEOUT_MINUTES=0 turns the idle timeout off", async () => {
  const { base } = await start({ env: { IDLE_TIMEOUT_MINUTES: "0" } });
  const client = await TestClient.connect(base);
  await client.configure();
  await sleep(300);
  assert.equal(client.closed, false);
  assert.equal(errors(client).length, 0);
  // An explicit 0 is the same.
  await client.close();
  await sleep(20);
  const other = await startGateway({ idleTimeoutMs: 0 });
  try {
    const c = await TestClient.connect(other.base);
    await c.configure();
    await sleep(300);
    assert.equal(c.closed, false);
    assert.equal(errors(c).length, 0);
    await c.close();
  } finally {
    await other.gateway.close();
  }
});

// ---- GET /v1/voices by connection mode ----

const CLONED = (id: string, name: string) => ({ id, name, category: "cloned" });
const OWNER_CLONE = "ownerclone000000001";
const LISTED_CLONE = "listedclone00000001";
const STRANGER_CLONE = "strangerclone0000001";
const SERVICE_VOICES = [...FAKE_VOICES, CLONED(OWNER_CLONE, "Owner"), CLONED(LISTED_CLONE, "Listed"), CLONED(STRANGER_CLONE, "Stranger")];
const premadeIds = FAKE_VOICES.map((v) => v.id);
const INCOMING_DEFAULT = premadeIds[0]!;
const VOICE_ENV = { ELEVENLABS_OWNER_VOICE_ID: OWNER_CLONE, ELEVENLABS_INCOMING_VOICE_ID: INCOMING_DEFAULT };

/** The gateway's own factory with a voice list that includes cloned voices, counting its calls. */
function serviceVoices() {
  const state = { calls: 0 };
  const factory: ProviderFactory = {
    ...createFakeProviders({ delayMs: 2 }),
    voices: async () => (state.calls++, SERVICE_VOICES),
  };
  return { state, factory };
}

/** A session.configure that is expected to be refused, so there is no session.ready to wait for. */
const sendConfigure = (client: TestClient, voices: { out?: string; in?: string }) =>
  client.send({
    v: 1,
    type: "session.configure",
    capture_format: { encoding: "pcm_s16le", sample_rate: 16000, channels: 1 },
    directions: {
      out: { enabled: true, source_lang: "uz", target_lang: "en", speak: true, commit: "manual" },
      in: { enabled: true, source_lang: "en", target_lang: "uz", speak: true, commit: "vad" },
    },
    voices,
  });

/** Stops what this test started so far, to start a differently configured gateway in the same test. */
const stopAll = async () => {
  await running?.gateway.close();
  running = undefined;
  await runningSite?.close();
  runningSite = undefined;
};

let caller = 0;
const voicesWith = async (base: string, headers: Record<string, string>) => {
  // Each request comes from its own address, so the request limit stays out of the way.
  headers = { "x-forwarded-for": `10.9.${Math.floor(++caller / 250)}.${caller % 250}`, ...headers };
  const response = await fetch(`${base}/v1/voices`, { headers });
  return { status: response.status, body: (await response.json()) as { voices?: { id: string }[]; error?: string } };
};
const idsOf = (reply: { body: { voices?: { id: string }[] } }) => reply.body.voices?.map((v) => v.id);

test("voices, account: only the approved ids and the two default voices; a cloned voice outside them is absent", async () => {
  const { factory } = serviceVoices();
  const { base } = await startWithSite(undefined, { factory, env: { ...VOICE_ENV, ACCOUNT_VOICE_IDS: LISTED_CLONE } });
  const reply = await voicesWith(base, { authorization: `Bearer ${ACCOUNT_TOKEN}` });
  assert.equal(reply.status, 200);
  assert.deepEqual(idsOf(reply), [INCOMING_DEFAULT, OWNER_CLONE, LISTED_CLONE]);
});

test("voices, account: with no approved ids, the provider's stock voices plus the two defaults", async () => {
  const { factory } = serviceVoices();
  const { base } = await startWithSite(undefined, { factory, env: { ...VOICE_ENV, ACCOUNT_VOICE_IDS: "" } });
  const reply = await voicesWith(base, { authorization: `Bearer ${ACCOUNT_TOKEN}` });
  assert.deepEqual(idsOf(reply), [...premadeIds, OWNER_CLONE]);
});

test("voices, account: a token the site refuses is 401 invalid_token; any other site trouble or no site is 502", async () => {
  const refused = await startWithSite();
  assert.deepEqual(
    (await voicesWith(refused.base, { authorization: `Bearer ${REFUSED_TOKEN}` })).body,
    { error: "invalid_token" },
  );
  assert.equal((await voicesWith(refused.base, { authorization: `Bearer ${REFUSED_TOKEN}` })).status, 401);
  await stopAll();
  const down = await startWithSite(() => ({ status: 503, body: { error: "unavailable" } }));
  const failed = await voicesWith(down.base, { authorization: `Bearer ${ACCOUNT_TOKEN}` });
  assert.equal(failed.status, 502);
  assert.deepEqual(failed.body, { error: "voices_unavailable" });
  await stopAll();
  const noSite = await start();
  const none = await voicesWith(noSite.base, { authorization: `Bearer ${ACCOUNT_TOKEN}` });
  assert.equal(none.status, 502);
  assert.deepEqual(none.body, { error: "voices_unavailable" });
});

test("voices, keys: that key's own list from a factory built with exactly that key; cached 10 minutes per key", async () => {
  const asked: { elevenlabs: string; gemini: string }[] = [];
  let calls = 0;
  const own = { ...createFakeProviders({ delayMs: 2 }), voices: async () => (calls++, [CLONED("ownvoice0000000001", "Mine")]) };
  const { base, logLines } = await start({
    env: { MAX_KEYS_SESSIONS: "1" },
    providersFor: (keys) => (asked.push({ ...keys }), own),
  });
  const headers = { "x-elevenlabs-api-key": ELEVENLABS_KEY };
  const first = await voicesWith(base, headers);
  assert.equal(first.status, 200);
  assert.deepEqual(idsOf(first), ["ownvoice0000000001"]);
  assert.deepEqual(asked, [{ elevenlabs: ELEVENLABS_KEY, gemini: "" }]);
  assert.deepEqual(idsOf(await voicesWith(base, headers)), ["ownvoice0000000001"]);
  assert.equal(calls, 1);
  assert.equal(asked.length, 1);
  await voicesWith(base, { "x-elevenlabs-api-key": ELEVENLABS_KEY + "-other" });
  assert.equal(calls, 2);
  // The key and its hash never reach the log.
  const log = logLines.join("\n");
  for (const key of [ELEVENLABS_KEY, ELEVENLABS_KEY + "-other"]) {
    assert.ok(!log.includes(key), "log leaked a key");
    assert.ok(!log.includes(createHash("sha256").update(key).digest("hex")), "log leaked a key hash");
  }
});

test("voices, keys: the key's list expires with the cache time, and at most 50 keys are kept", async () => {
  let calls = 0;
  const own = { ...createFakeProviders({ delayMs: 2 }), voices: async () => (calls++, [CLONED("ownvoice0000000001", "Mine")]) };
  const { base } = await start({ providersFor: () => own, voicesCacheMs: 150, env: { MAX_KEYS_SESSIONS: "1" } });
  const headers = { "x-elevenlabs-api-key": ELEVENLABS_KEY };
  await voicesWith(base, headers);
  await voicesWith(base, headers);
  assert.equal(calls, 1);
  await sleep(200);
  await voicesWith(base, headers);
  assert.equal(calls, 2);

  await stopAll();
  const many = await start({ providersFor: () => own, env: { MAX_KEYS_SESSIONS: "1" } });
  calls = 0;
  const keyOf = (n: number) => `key-number-${String(n).padStart(4, "0")}-padding`;
  for (let n = 0; n < 51; n++) await voicesWith(many.base, { "x-elevenlabs-api-key": keyOf(n) });
  assert.equal(calls, 51);
  await voicesWith(many.base, { "x-elevenlabs-api-key": keyOf(50) });
  assert.equal(calls, 51, "the newest key is still cached");
  await voicesWith(many.base, { "x-elevenlabs-api-key": keyOf(0) });
  assert.equal(calls, 52, "the oldest key was evicted");
});

test("voices, keys: a refused key is 401 invalid_key, a malformed one never reaches the provider, other failures are 502; none is cached", async () => {
  let built = 0;
  let calls = 0;
  let failure: ProviderError = new ProviderError("invalid_key", "refused", true);
  const own = {
    ...createFakeProviders({ delayMs: 2 }),
    voices: async () => {
      calls++;
      throw failure;
    },
  };
  const { base } = await start({ providersFor: () => (built++, own), env: { MAX_KEYS_SESSIONS: "1" } });
  const headers = { "x-elevenlabs-api-key": ELEVENLABS_KEY };
  const refused = await voicesWith(base, headers);
  assert.equal(refused.status, 401);
  assert.deepEqual(refused.body, { error: "invalid_key" });
  await voicesWith(base, headers);
  assert.equal(calls, 2, "a failure is not cached");

  for (const bad of ["short", "has a space in it 1234567", ""]) {
    const reply = await voicesWith(base, { "x-elevenlabs-api-key": bad });
    assert.equal(reply.status, 401);
    assert.deepEqual(reply.body, { error: "invalid_key" });
  }
  assert.equal(built, 2, "a malformed key builds nothing");

  failure = new ProviderError("voices_unavailable", "down");
  const down = await voicesWith(base, headers);
  assert.equal(down.status, 502);
  assert.deepEqual(down.body, { error: "voices_unavailable" });
});

test("keys mode is off unless MAX_KEYS_SESSIONS is set: sessions are 429 session_limit, a key's voice list is 401 and asks no provider", async () => {
  let calls = 0;
  const own = { ...createFakeProviders({ delayMs: 2 }), voices: async () => (calls++, [CLONED("ownvoice0000000001", "Mine")]) };
  for (const env of [{}, { MAX_KEYS_SESSIONS: "" }, { MAX_KEYS_SESSIONS: "0" }] as Record<string, string>[]) {
    const { base } = await start({ env: { MAX_SESSIONS: "2", ...env }, providersFor: () => own });
    const refused = await requestSession(base, KEYS_REQUEST);
    assert.equal(refused.status, 429);
    assert.deepEqual(refused.body, { error: "session_limit" });
    const voices = await voicesWith(base, { "x-elevenlabs-api-key": ELEVENLABS_KEY });
    assert.equal(voices.status, 401);
    assert.deepEqual(voices.body, { error: "unauthorized" });
    // Token sessions and the static token's voice list are unaffected.
    assert.equal((await issueSession(base)).status, 201);
    assert.equal((await voicesWith(base, { authorization: `Bearer ${ACCESS_TOKEN}` })).status, 200);
    await stopAll();
  }
  assert.equal(calls, 0);
});

test("voices: without a header or an account token, only the static token is accepted", async () => {
  const { base } = await start();
  assert.equal((await voicesWith(base, { authorization: "Bearer wrong" })).status, 401);
  assert.deepEqual((await voicesWith(base, {})).body, { error: "unauthorized" });
  assert.equal((await voicesWith(base, { authorization: `Bearer ${ACCESS_TOKEN}` })).status, 200);
});

test("account session: configure naming a voice outside the list is bad_message and the session does not start; a listed one does", async () => {
  const { factory, state } = serviceVoices();
  const { base } = await startWithSite(undefined, { factory, env: { ...VOICE_ENV, ACCOUNT_VOICE_IDS: LISTED_CLONE } });
  const issued = await requestSession(base, { mode: "account" }, ACCOUNT_TOKEN);
  const client = await TestClient.open(base, issued.body.token!);
  await client.configure();
  await client.message("session.ready");
  assert.equal(state.calls, 0, "no voice named, no list fetched");
  await client.close();

  for (const voices of [{ out: STRANGER_CLONE }, { in: STRANGER_CLONE }, { out: LISTED_CLONE, in: STRANGER_CLONE }]) {
    const second = await requestSession(base, { mode: "account" }, OTHER_ACCOUNT_TOKEN);
    const refused = await TestClient.open(base, second.body.token!);
    sendConfigure(refused, voices);
    await refused.waitFor((c) => errors(c).some((e) => e.code === "bad_message"), "bad_message");
    await sleep(50);
    await refused.sync();
    assert.equal(refused.messages.filter((m) => m.type === "session.ready").length, 0);
    // Still unconfigured: configuring again with an allowed voice starts it.
    await refused.configure({ voices: { out: LISTED_CLONE, in: OWNER_CLONE } });
    await refused.message("session.ready");
    await refused.close();
  }
});

test("account session: with no approved ids a stock voice is allowed; if the list cannot be read, only the configured voices are", async () => {
  const { factory } = serviceVoices();
  const { base } = await startWithSite(undefined, { factory, env: { ...VOICE_ENV, ACCOUNT_VOICE_IDS: "" } });
  const stock = await TestClient.open(base, (await requestSession(base, { mode: "account" }, ACCOUNT_TOKEN)).body.token!);
  await stock.configure({ voices: { out: premadeIds[1]!, in: INCOMING_DEFAULT } });
  await stock.message("session.ready");
  await stock.close();
  const clone = await TestClient.open(base, (await requestSession(base, { mode: "account" }, OTHER_ACCOUNT_TOKEN)).body.token!);
  sendConfigure(clone, { out: STRANGER_CLONE });
  await clone.waitFor((c) => errors(c).some((e) => e.code === "bad_message"), "bad_message");
  clone.close();
  await stopAll();

  const failing: ProviderFactory = {
    ...createFakeProviders({ delayMs: 2 }),
    voices: async () => {
      throw new ProviderError("voices_unavailable", "down");
    },
  };
  const down = await startWithSite(undefined, { factory: failing, env: { ...VOICE_ENV, ACCOUNT_VOICE_IDS: "" } });
  const premade = await TestClient.open(down.base, (await requestSession(down.base, { mode: "account" }, ACCOUNT_TOKEN)).body.token!);
  sendConfigure(premade, { out: premadeIds[1]! });
  await premade.waitFor((c) => errors(c).some((e) => e.code === "bad_message"), "bad_message");
  await premade.configure({ voices: { out: OWNER_CLONE } });
  await premade.message("session.ready");
});

test("account session: once a list was fetched, a voice check never waits for the provider; a stale list is refreshed in the background, once", async () => {
  let calls = 0;
  let release: (() => void) | undefined;
  const factory: ProviderFactory = {
    ...createFakeProviders({ delayMs: 2 }),
    // The first list comes at once; every later request hangs until released.
    voices: () =>
      ++calls === 1
        ? Promise.resolve(SERVICE_VOICES)
        : new Promise((resolve) => (release = () => resolve(SERVICE_VOICES))),
  };
  const { base } = await startWithSite(undefined, {
    factory,
    voicesCacheMs: 50,
    env: { ...VOICE_ENV, ACCOUNT_VOICE_IDS: "", MAX_SESSIONS: "2" },
  });
  const configured = async (token: string) => {
    const client = await TestClient.open(base, (await requestSession(base, { mode: "account" }, token)).body.token!);
    await client.configure({ voices: { out: premadeIds[1]!, in: INCOMING_DEFAULT } });
    return client;
  };
  // No list yet: the first check waits for one.
  await (await configured(ACCOUNT_TOKEN)).close();
  assert.equal(calls, 1);
  await sleep(80);
  // The list is stale and the provider hangs, yet configure answers from the stale list and asks for a fresh one.
  const began = performance.now();
  const stale = await configured(OTHER_ACCOUNT_TOKEN);
  assert.ok(performance.now() - began < 1000, `took ${Math.round(performance.now() - began)} ms`);
  assert.equal(calls, 2);
  // Another check while that refresh is under way starts no second one.
  const again = await configured(ACCOUNT_TOKEN);
  assert.equal(calls, 2);
  release!();
  await stale.close();
  await again.close();
});

test("token and keys sessions may name any voice, as before", async () => {
  const { factory, state } = serviceVoices();
  const { base } = await start({ factory });
  const client = await TestClient.connect(base);
  await client.configure({ voices: { out: STRANGER_CLONE } });
  await client.message("session.ready");
  assert.equal(state.calls, 0);
});

// ---- a slot is for a working session: unconfigured sockets, refused keys, one own-keys session per caller ----

const fatalError = (client: TestClient) =>
  client.waitFor(
    () =>
      client.messages.find(
        (m): m is Extract<ServerMessage, { type: "error" }> => m.type === "error" && m.fatal,
      ),
    "a fatal error",
    5000,
  );

test("a connected socket that never configures is closed, and its slot is free again", async () => {
  const { base } = await start({
    env: { MAX_SESSIONS: "2", MAX_KEYS_SESSIONS: "1" },
    providersFor: () => createFakeProviders({ delayMs: 2 }),
    configureTimeoutMs: 150,
  });
  const issued = await requestSession(base, KEYS_REQUEST);
  const squatter = await TestClient.open(base, issued.body.token!);
  assert.equal((await requestSession(base, KEYS_REQUEST, undefined, "203.0.113.20")).status, 429);
  const fatal = await fatalError(squatter);
  assert.equal(fatal.code, "session_expired");
  await squatter.waitFor(() => squatter.closed, "the socket to close", 2000);
  assert.equal((await requestSession(base, KEYS_REQUEST, undefined, "203.0.113.20")).status, 201);
});

test("a session that configures in time is not closed by the configure deadline", async () => {
  const { base } = await start({ configureTimeoutMs: 150 });
  const client = await TestClient.connect(base);
  await client.configure();
  await sleep(300);
  assert.equal(client.closed, false);
  assert.ok(!client.messages.some((m) => m.type === "error" && m.fatal));
});

test("keys mode: a session whose provider refuses every direction ends, and its slot is free again", async () => {
  const { base } = await start({
    env: { MAX_SESSIONS: "2", MAX_KEYS_SESSIONS: "1" },
    providersFor: () => createFakeProviders({ delayMs: 2, failOpen: { stt: true, tts: true } }),
  });
  const issued = await requestSession(base, KEYS_REQUEST);
  const client = await TestClient.open(base, issued.body.token!);
  // The session may end before or after it announces itself; either way the fatal error follows.
  client.configure().catch(() => {});
  const fatal = await fatalError(client);
  assert.equal(fatal.code, "provider_unavailable");
  // The direction said why before the session ended.
  assert.ok(client.messages.some((m) => m.type === "error" && !m.fatal && m.code === "provider_unavailable"));
  await client.waitFor(() => client.closed, "the socket to close", 2000);
  assert.equal((await requestSession(base, KEYS_REQUEST, undefined, "203.0.113.20")).status, 201);
});

test("token mode: a session whose provider gave up stays open, as before", async () => {
  const { base } = await start({ fake: { failOpen: { stt: true, tts: true } } });
  const client = await TestClient.connect(base);
  await client.configure();
  await sleep(400);
  assert.equal(client.closed, false);
  assert.ok(!client.messages.some((m) => m.type === "error" && m.fatal));
});

test("keys mode: a caller's newer session replaces its older one; another caller gets its own slot", async () => {
  const { base } = await start({
    env: { MAX_SESSIONS: "3", MAX_KEYS_SESSIONS: "2" },
    providersFor: () => createFakeProviders({ delayMs: 2 }),
  });
  const first = await requestSession(base, KEYS_REQUEST, undefined, "203.0.113.7");
  const older = await TestClient.open(base, first.body.token!);
  await older.configure();
  const second = await requestSession(base, KEYS_REQUEST, undefined, "203.0.113.7");
  assert.equal(second.status, 201);
  const fatal = await fatalError(older);
  assert.equal(fatal.code, "session_replaced");
  const newer = await TestClient.open(base, second.body.token!);
  await newer.configure();
  // One caller holds one slot: the second keys slot is still there for someone else.
  assert.equal((await requestSession(base, KEYS_REQUEST, undefined, "203.0.113.8")).status, 201);
  assert.equal((await requestSession(base, KEYS_REQUEST, undefined, "203.0.113.9")).status, 429);
});

test("account mode: synthesis that fails before any audio is not charged", async () => {
  const inner = createFakeProviders({ delayMs: 2, transcripts: ["Salom, ishlar qalay?"] });
  const factory: ProviderFactory = {
    ...inner,
    tts: (options) => {
      const tts = inner.tts(options);
      return Object.assign(Object.create(Object.getPrototypeOf(tts)), tts, {
        synthesize: async () => {
          throw new ProviderError("synthesis_down", "the provider refused the turn");
        },
      });
    },
  };
  const { base, site } = await startWithSite(chargingFrom([480, 470]), {
    env: { USAGE_REPORT_SECONDS: "2" },
    factory,
  });
  const issued = await requestSession(base, { mode: "account" }, ACCOUNT_TOKEN);
  const client = await TestClient.open(base, issued.body.token!);
  await client.configure();
  await pushToTalk(client, 1);
  await client.waitFor(
    () => client.messages.some((m) => m.type === "error" && m.code === "tts_failed"),
    "tts_failed",
    5000,
  );
  await client.waitFor(
    () => usageReports(site).length >= 1,
    "a usage report",
    5000,
  );
  assert.deepEqual(usageReports(site)[0], {
    account_id: "acc-1",
    session_id: issued.body.session_id,
    seq: 0,
    stt_ms_out: 600,
    stt_ms_in: 0,
    tts_chars: 0,
  });
});

test("account mode: a device signed out on the site ends its running session with invalid_token", async () => {
  const signedOut = { now: false };
  const { base, site } = await startWithSite(
    (path, body) =>
      path.endsWith("/usage/")
        ? { status: 200, body: { charged_units: 20, balance_units: 480, revoked: signedOut.now } }
        : { status: 200, body: { ...ACCOUNTS[ACCOUNT_TOKEN], device: "17" } },
    { env: { USAGE_REPORT_SECONDS: "2" } },
  );
  const issued = await requestSession(base, { mode: "account" }, ACCOUNT_TOKEN);
  const client = await TestClient.open(base, issued.body.token!);
  await client.configure();
  signedOut.now = true;
  await pushToTalk(client, 1);
  const fatal = await fatalError(client);
  assert.equal(fatal.code, "invalid_token");
  assert.equal((usageReports(site)[0] as { device?: string }).device, "17");
  // The balance of that last report still reached the client before the session ended.
  const at = (type: string) => client.messages.findLastIndex((m) => m.type === type);
  assert.ok(at("account.balance") < client.messages.indexOf(fatal));
  await client.waitFor(() => client.closed, "the socket to close", 2000);
});
