import { test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import worker, {
  secretMatches,
  normalizeNoteEvent,
  isOwner,
  isBotOrSelf,
  authorizeActor,
  dailyRateKey,
  hasDailySlot,
  takeDailySlot,
  isNoteHook,
  isDuplicateMentionEvent,
  config,
} from "../src/worker.js";

const misskey = "https://misskey.example.com";
const baseEnv = {
  GROKBOT_WEBHOOK_URL: "https://grokbot.example.com/webhook",
  GROKBOT_WEBHOOK_SECRET: "grokb-secret",
  MISSKEY_HOOK_SECRET: "hook-secret",
  MISSKEY_HOST: misskey,
  MISSKEY_OWNER_USER_ID: "owner-id",
  MISSKEY_BOT_USER_ID: "bot-id",
  MISSKEY_BOT_USERNAME: "komugi",
};

let calls;
let grokStatus;
const realFetch = globalThis.fetch;

function fakeKv() {
  const data = new Map();
  return {
    async get(key, type) {
      const v = data.get(key);
      if (v == null) return null;
      return type === "json" ? v : String(v);
    },
    async put(key, value) {
      data.set(key, value);
    },
    async delete(key) {
      data.delete(key);
    },
    _data: data,
  };
}

function throttledKv(getNow) {
  const inner = fakeKv();
  const lastWriteMs = new Map();
  return {
    get: (key, type) => inner.get(key, type),
    async put(key, value) {
      const now = getNow();
      const prev = lastWriteMs.get(key);
      if (prev != null && now - prev < 1000) {
        throw new Error("429 Too Many Requests: 1 write per second");
      }
      lastWriteMs.set(key, now);
      return inner.put(key, value);
    },
    async delete(key) {
      const now = getNow();
      const prev = lastWriteMs.get(key);
      if (prev != null && now - prev < 1000) {
        throw new Error("429 Too Many Requests: 1 write per second");
      }
      lastWriteMs.set(key, now);
      return inner.delete(key);
    },
    _data: inner._data,
    _lastWriteMs: lastWriteMs,
  };
}

beforeEach(() => {
  calls = [];
  grokStatus = 200;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).includes("/api/")) {
      if (String(url).endsWith("/users/relation")) {
        return Response.json([{ isFollowing: true, isFollowed: true }]);
      }
      if (String(url).endsWith("/notes/reactions/create")) {
        return new Response(null, { status: 204 });
      }
      return Response.json({});
    }
    return new Response(
      grokStatus === 204 || grokStatus === 205 || grokStatus === 304 ? null : "ok",
      { status: grokStatus },
    );
  };
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

const owner = { id: "owner-id", username: "owner_user", host: null, isBot: false };
const stranger = { id: "alice", username: "alice", host: null, isBot: false };

function notePayload({ type = "mention", user = owner, id = "n1", server = misskey, ...note } = {}) {
  return JSON.stringify({
    server,
    type,
    body: { note: { id, user, visibility: "public", text: "hello", createdAt: "2026-01-01T00:00:00.000Z", ...note } },
  });
}

async function post(body, env = baseEnv, secret = "hook-secret") {
  return worker.fetch(
    new Request("https://relay.example.com/", {
      method: "POST",
      headers: { "X-Misskey-Hook-Secret": secret, "Content-Type": "application/json" },
      body,
    }),
    env,
    { waitUntil() {} },
  );
}

test("secretMatches uses constant-time digest compare", async () => {
  assert.equal(await secretMatches("hook-secret", "hook-secret"), true);
  assert.equal(await secretMatches("wrong", "hook-secret"), false);
  assert.equal(await secretMatches("", "hook-secret"), false);
});

test("normalizeNoteEvent maps fields", () => {
  const payload = {
    type: "reply",
    body: {
      note: {
        id: "n1",
        replyId: "root",
        user: owner,
        text: "hi",
        cw: null,
        visibility: "public",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    },
  };
  assert.deepEqual(normalizeNoteEvent(payload, misskey), {
    eventType: "reply",
    noteId: "n1",
    replyId: "root",
    renoteId: null,
    userId: "owner-id",
    username: "owner_user",
    host: null,
    isOwner: false,
    visibility: "public",
    localOnly: false,
    text: "hi",
    cw: null,
    fileCount: 0,
    files: [],
    hasPoll: false,
    poll: null,
    renote: null,
    url: `${misskey}/notes/n1`,
    createdAt: "2026-01-01T00:00:00.000Z",
  });
});

test("normalizeNoteEvent maps quote renote, localOnly, fileCount, and hasPoll", () => {
  const payload = {
    type: "quote",
    body: {
      note: {
        id: "q1",
        renoteId: "orig1",
        user: owner,
        text: "quoting this",
        cw: "quote cw",
        visibility: "followers",
        localOnly: true,
        files: [{ id: "f1" }, { id: "f2" }],
        poll: { choices: [{ text: "yes" }, { text: "no" }] },
        renote: {
          id: "orig1",
          user: { id: "u2", username: "bob", host: "remote.example.net" },
          visibility: "home",
          localOnly: true,
          cw: "spoiler",
          text: "original body",
          fileIds: ["rf1", "rf2", "rf3"],
          poll: null,
        },
        createdAt: "2026-01-02T00:00:00.000Z",
      },
    },
  };
  assert.deepEqual(normalizeNoteEvent(payload, misskey), {
    eventType: "quote",
    noteId: "q1",
    replyId: null,
    renoteId: "orig1",
    userId: "owner-id",
    username: "owner_user",
    host: null,
    isOwner: false,
    visibility: "followers",
    localOnly: true,
    text: "quoting this",
    cw: "quote cw",
    fileCount: 2,
    files: [
      { name: null, type: null, comment: null, isSensitive: false },
      { name: null, type: null, comment: null, isSensitive: false },
    ],
    hasPoll: true,
    poll: {
      multiple: false,
      choices: [
        { text: "yes", votes: 0 },
        { text: "no", votes: 0 },
      ],
    },
    renote: {
      noteId: "orig1",
      userId: "u2",
      username: "bob",
      host: "remote.example.net",
      visibility: "home",
      localOnly: true,
      cw: "spoiler",
      text: "original body",
      fileCount: 3,
      files: [],
      hasPoll: false,
      poll: null,
    },
    url: `${misskey}/notes/q1`,
    createdAt: "2026-01-02T00:00:00.000Z",
  });

  const fileIdsOnly = {
    type: "mention",
    body: {
      note: {
        id: "m1",
        user: owner,
        fileIds: ["a"],
        renote: {
          id: "orig2",
          user: stranger,
          poll: { choices: [] },
        },
      },
    },
  };
  const norm = normalizeNoteEvent(fileIdsOnly, misskey);
  assert.equal(norm.fileCount, 1);
  assert.equal(norm.hasPoll, false);
  assert.equal(norm.localOnly, false);
  assert.equal(norm.renote.hasPoll, true);
  assert.equal(norm.renote.localOnly, false);
  assert.equal(norm.renote.fileCount, 0);
});

test("isNoteHook accepts quote renotes with body", () => {
  assert.equal(isNoteHook({ type: "mention" }), true);
  assert.equal(isNoteHook({ type: "renote", body: { note: { renoteId: "x" } } }), false);
  assert.equal(
    isNoteHook({ type: "renote", body: { note: { renoteId: "x", text: "quote" } } }),
    true,
  );
  assert.equal(
    isNoteHook({ type: "renote", body: { note: { renoteId: "x", files: [{ id: "f1" }] } } }),
    true,
  );
});

test("rejects non-POST and missing secret", async () => {
  assert.equal((await worker.fetch(new Request("https://relay/", { method: "GET" }), baseEnv)).status, 405);
  assert.equal((await post(notePayload(), baseEnv, "")).status, 401);
});

test("rejects invalid secret before parsing body", async () => {
  const res = await post(notePayload({ server: "https://evil.example.com" }), baseEnv, "wrong");
  assert.equal(res.status, 401);
  assert.equal(calls.length, 0);
});

test("rejects bad json, wrong server, and unsupported type", async () => {
  assert.equal((await post("{")).status, 400);
  assert.equal((await post(notePayload({ server: "https://evil.example.com" }))).status, 403);
  assert.equal((await post(notePayload({ type: "followed" }))).status, 400);
  assert.equal(calls.length, 0);
});

test("owner mention forwards normalized payload with bearer auth", async () => {
  const res = await post(notePayload());
  assert.equal(res.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, baseEnv.GROKBOT_WEBHOOK_URL);
  assert.equal(calls[0].init.headers.Authorization, "Bearer grokb-secret");
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.eventType, "mention");
  assert.equal(body.noteId, "n1");
  assert.equal(body.userId, "owner-id");
  assert.equal(body.isOwner, true);
});

test("forwards isOwner, files metadata, and poll details", async () => {
  const env = {
    ...baseEnv,
    ALLOW_MUTUAL_FOLLOWS: "true",
    MISSKEY_TOKEN: "ms-token",
  };
  const files = [
    { name: "cat.png", type: "image/png", comment: "sleeping cat", isSensitive: true },
    null,
  ];
  const poll = {
    multiple: true,
    choices: [
      { text: "tea", votes: 3 },
      { text: "coffee", votes: 5 },
    ],
  };

  const ownerRes = await post(notePayload({ id: "own1", files, poll }), env);
  assert.equal(ownerRes.status, 200);
  const ownerBody = JSON.parse(calls.at(-1).init.body);
  assert.equal(ownerBody.isOwner, true);
  assert.deepEqual(ownerBody.files, [
    { name: "cat.png", type: "image/png", comment: "sleeping cat", isSensitive: true },
  ]);
  assert.deepEqual(ownerBody.poll, poll);

  const mutualRes = await post(notePayload({ id: "mut1", user: stranger, files, poll }), env);
  assert.equal(mutualRes.status, 200);
  const mutualBody = JSON.parse(calls.at(-1).init.body);
  assert.equal(mutualBody.isOwner, false);
  assert.deepEqual(mutualBody.files, [
    { name: "cat.png", type: "image/png", comment: "sleeping cat", isSensitive: true },
  ]);
  assert.deepEqual(mutualBody.poll, poll);
});

test("non-owner ignored by default", async () => {
  const res = await post(notePayload({ user: stranger }));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, ignored: true, reason: "not-owner" });
  assert.equal(calls.length, 0);
});

test("owner match by local username when user id unset", async () => {
  const { MISSKEY_OWNER_USER_ID: _omit, ...rest } = baseEnv;
  const env = { ...rest, MISSKEY_OWNER_USERNAME: "real_owner" };
  const res = await post(
    notePayload({ user: { ...owner, username: "real_owner" } }),
    env,
  );
  assert.equal(res.status, 200);
  assert.equal(calls[0].url, env.GROKBOT_WEBHOOK_URL);
});

test("owner id takes precedence over matching username", async () => {
  const env = { ...baseEnv, MISSKEY_OWNER_USER_ID: "owner-id", MISSKEY_OWNER_USERNAME: "owner_user" };
  const wrongName = { ...stranger, username: "owner_user", host: null };
  const res = await post(notePayload({ user: wrongName }), env);
  assert.deepEqual(await res.json(), { ok: true, ignored: true, reason: "not-owner" });
});

test("drops duplicate mention when reply event will follow", async () => {
  const payload = notePayload({
    type: "mention",
    reply: { user: { id: "bot-id", username: "komugi", host: null } },
  });
  assert.equal(isDuplicateMentionEvent(JSON.parse(payload), config(baseEnv)), true);
  const res = await post(payload);
  assert.deepEqual(await res.json(), { ok: true, ignored: true, reason: "duplicate-mention" });
  assert.equal(calls.length, 0);
});

test("duplicate mention uses bot username when bot user id unset", async () => {
  const env = { ...baseEnv, MISSKEY_BOT_USER_ID: "bot_user_id" };
  const payload = notePayload({
    type: "mention",
    reply: { user: { username: "komugi", host: null } },
  });
  assert.equal(isDuplicateMentionEvent(JSON.parse(payload), config(env)), true);
});

test("drops duplicate quote or renote when reply targets bot", async () => {
  for (const type of ["quote", "renote"]) {
    const payload = notePayload({
      type,
      renoteId: "orig1",
      reply: { user: { id: "bot-id", username: "komugi", host: null } },
    });
    const res = await post(payload);
    assert.deepEqual(await res.json(), { ok: true, ignored: true, reason: "duplicate-mention" });
  }
  assert.equal(calls.length, 0);
});

test("drops DM notes unless ALLOW_DM is enabled", async () => {
  const res = await post(notePayload({ visibility: "specified" }));
  assert.deepEqual(await res.json(), { ok: true, ignored: true, reason: "dm-not-allowed" });
  const env = { ...baseEnv, ALLOW_DM: "true" };
  const ok = await post(notePayload({ visibility: "specified" }), env);
  assert.equal(ok.status, 200);
  assert.equal(calls[0].url, env.GROKBOT_WEBHOOK_URL);
});

test("drops bots and self", async () => {
  for (const user of [
    { ...stranger, isBot: true },
    { id: "bot-id", username: "komugi", host: null, isBot: false },
    { id: "bot-id", username: "other", host: null, isBot: false },
  ]) {
    const res = await post(notePayload({ user }));
    assert.equal((await res.json()).reason, "bot-or-self");
  }
  assert.equal(calls.length, 0);
});

test("bot user id takes precedence over bot username", () => {
  const cfg = config({
    ...baseEnv,
    MISSKEY_BOT_USER_ID: "real-bot-id",
    MISSKEY_BOT_USERNAME: "komugi",
  });
  assert.equal(isBotOrSelf({ id: "user-komugi", username: "komugi", host: null, isBot: false }, cfg), false);
  assert.equal(isBotOrSelf({ id: "real-bot-id", username: "other", host: null, isBot: false }, cfg), true);
});

test("mutual follow mode with rate limit", async () => {
  const kv = fakeKv();
  const env = {
    ...baseEnv,
    ALLOW_MUTUAL_FOLLOWS: "true",
    MISSKEY_TOKEN: "ms-token",
    RATE_LIMIT: kv,
  };
  for (let i = 0; i < 10; i++) {
    const res = await post(notePayload({ user: stranger, id: `n${i}` }), env);
    assert.equal(res.status, 200);
  }
  const limited = await post(notePayload({ user: stranger, id: "n11" }), env);
  assert.deepEqual(await limited.json(), { ok: true, ignored: true, reason: "rate-limited" });
  assert.equal(calls.filter((c) => c.url === env.GROKBOT_WEBHOOK_URL).length, 10);
});

test("mutual mode rejects non-mutual", async () => {
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).endsWith("/users/relation")) {
      return Response.json([{ isFollowing: true, isFollowed: false }]);
    }
    return new Response("ok", { status: 200 });
  };
  const env = { ...baseEnv, ALLOW_MUTUAL_FOLLOWS: "true", MISSKEY_TOKEN: "ms-token" };
  const res = await post(notePayload({ user: stranger }), env);
  assert.deepEqual(await res.json(), { ok: true, ignored: true, reason: "not-mutual" });
});

test("optional ack reaction after successful forward", async () => {
  const env = {
    ...baseEnv,
    ENABLE_ACK_REACTION: "true",
    MISSKEY_TOKEN: "ms-token",
  };
  let ack;
  const ctx = { waitUntil(p) { ack = p; } };
  await worker.fetch(
    new Request("https://relay/", {
      method: "POST",
      headers: { "X-Misskey-Hook-Secret": "hook-secret" },
      body: notePayload(),
    }),
    env,
    ctx,
  );
  await ack;
  assert.ok(calls.some((c) => String(c.url).endsWith("/notes/reactions/create")));
});

test("passes grokbot error status through without upstream body", async () => {
  grokStatus = 502;
  const res = await post(notePayload());
  assert.equal(res.status, 502);
  const body = await res.json();
  assert.equal(body.ok, false);
  assert.equal(body.upstreamStatus, 502);
});

test("maps upstream 204 to HTTP 200 with upstreamStatus 204", async () => {
  grokStatus = 204;
  const res = await post(notePayload({ id: "n-204" }));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, forwarded: true, upstreamStatus: 204 });
});

test("upstream 502 does not consume mutual follower daily slot", async () => {
  const kv = fakeKv();
  const env = {
    ...baseEnv,
    ALLOW_MUTUAL_FOLLOWS: "true",
    MISSKEY_TOKEN: "ms-token",
    RATE_LIMIT: kv,
  };
  grokStatus = 502;
  const failed = await post(notePayload({ user: stranger, id: "retry-note" }), env);
  assert.equal(failed.status, 502);
  assert.equal(kv._data.get(dailyRateKey(stranger.id)), undefined);
  assert.equal(await hasDailySlot(kv, stranger.id), true);

  grokStatus = 200;
  const succeeded = await post(notePayload({ user: stranger, id: "retry-note" }), env);
  assert.equal(succeeded.status, 200);
  assert.equal(kv._data.get(dailyRateKey(stranger.id)), "1");
});

test("fast 502 followed by immediate retry stays under KV 1-write-per-second limit", async () => {
  let currentNow = Date.parse("2026-12-27T10:00:00.000Z");
  const nowMock = mock.method(Date, "now", () => currentNow);
  const strictKv = throttledKv(() => currentNow);

  try {
    const rateKey = dailyRateKey(stranger.id, currentNow);
    strictKv._data.set(rateKey, "9");
    const env = {
      ...baseEnv,
      ALLOW_MUTUAL_FOLLOWS: "true",
      MISSKEY_TOKEN: "ms-token",
      RATE_LIMIT: strictKv,
    };

    grokStatus = 502;
    const failed = await post(notePayload({ user: stranger, id: "kv-429-retry" }), env);
    assert.equal(failed.status, 502);
    assert.equal(strictKv._data.get(rateKey), "9");
    assert.equal(strictKv._data.get("seen-note:kv-429-retry"), undefined);
    assert.equal(strictKv._lastWriteMs.has(rateKey), false);

    currentNow += 50;
    grokStatus = 200;
    const retried = await post(notePayload({ user: stranger, id: "kv-429-retry" }), env);
    assert.equal(retried.status, 200);
    assert.deepEqual(await retried.json(), { ok: true, forwarded: true, upstreamStatus: 200 });
    assert.equal(strictKv._data.get(rateKey), "10");
    assert.equal(strictKv._data.get("seen-note:kv-429-retry"), "1");
  } finally {
    nowMock.mock.restore();
  }
});

test("consecutive 2xx requests throttled by KV still enforce daily limit", async () => {
  let currentNow = Date.parse("2026-12-27T10:00:00.000Z");
  const nowMock = mock.method(Date, "now", () => currentNow);
  const strictKv = throttledKv(() => currentNow);
  const burstUser = { id: "burst-user", username: "burst", host: null, isBot: false };

  try {
    const rateKey = dailyRateKey(burstUser.id, currentNow);
    strictKv._data.set(rateKey, "8");
    const env = {
      ...baseEnv,
      ALLOW_MUTUAL_FOLLOWS: "true",
      MISSKEY_TOKEN: "ms-token",
      RATE_LIMIT: strictKv,
    };

    const first = await post(notePayload({ user: burstUser, id: "burst-1" }), env);
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), { ok: true, forwarded: true, upstreamStatus: 200 });
    assert.equal(strictKv._data.get(rateKey), "9");

    currentNow += 50;
    const second = await post(notePayload({ user: burstUser, id: "burst-2" }), env);
    assert.equal(second.status, 200);
    assert.deepEqual(await second.json(), { ok: true, forwarded: true, upstreamStatus: 200 });
    assert.equal(strictKv._data.get(rateKey), "9");
    assert.equal(await hasDailySlot(strictKv, burstUser.id, currentNow), false);

    currentNow += 1050;
    const third = await post(notePayload({ user: burstUser, id: "burst-3" }), env);
    assert.equal(third.status, 200);
    assert.deepEqual(await third.json(), { ok: true, ignored: true, reason: "rate-limited" });
    assert.equal(calls.filter((c) => c.url === env.GROKBOT_WEBHOOK_URL).length, 2);
  } finally {
    nowMock.mock.restore();
  }
});

test("throttled 2xx quota commit flushes to KV on the next successful write", async () => {
  let currentNow = Date.parse("2026-12-27T10:00:00.000Z");
  const nowMock = mock.method(Date, "now", () => currentNow);
  const strictKv = throttledKv(() => currentNow);
  const flushUser = { id: "flush-user", username: "flush", host: null, isBot: false };

  try {
    const rateKey = dailyRateKey(flushUser.id, currentNow);
    strictKv._data.set(rateKey, "7");
    const env = {
      ...baseEnv,
      ALLOW_MUTUAL_FOLLOWS: "true",
      MISSKEY_TOKEN: "ms-token",
      RATE_LIMIT: strictKv,
    };

    const first = await post(notePayload({ user: flushUser, id: "flush-1" }), env);
    assert.equal(first.status, 200);
    assert.equal(strictKv._data.get(rateKey), "8");

    currentNow += 50;
    const second = await post(notePayload({ user: flushUser, id: "flush-2" }), env);
    assert.equal(second.status, 200);
    assert.equal(strictKv._data.get(rateKey), "8");

    currentNow += 1050;
    const third = await post(notePayload({ user: flushUser, id: "flush-3" }), env);
    assert.equal(third.status, 200);
    assert.deepEqual(await third.json(), { ok: true, forwarded: true, upstreamStatus: 200 });
    assert.equal(strictKv._data.get(rateKey), "10");

    currentNow += 1100;
    const fourth = await post(notePayload({ user: flushUser, id: "flush-4" }), env);
    assert.equal(fourth.status, 200);
    assert.deepEqual(await fourth.json(), { ok: true, ignored: true, reason: "rate-limited" });
    assert.equal(calls.filter((c) => c.url === env.GROKBOT_WEBHOOK_URL).length, 3);
  } finally {
    nowMock.mock.restore();
  }
});

test("throttled 2xx quota commit persists across fresh worker instance via overflow slot key", async () => {
  let currentNow = Date.parse("2026-12-27T10:00:00.000Z");
  const nowMock = mock.method(Date, "now", () => currentNow);
  const strictKv = throttledKv(() => currentNow);
  const restartUser = { id: "restart-user", username: "restart", host: null, isBot: false };

  try {
    const rateKey = dailyRateKey(restartUser.id, currentNow);
    strictKv._data.set(rateKey, "8");
    const env = {
      ...baseEnv,
      ALLOW_MUTUAL_FOLLOWS: "true",
      MISSKEY_TOKEN: "ms-token",
      RATE_LIMIT: strictKv,
    };

    const first = await post(notePayload({ user: restartUser, id: "restart-1" }), env);
    assert.equal(first.status, 200);
    assert.equal(strictKv._data.get(rateKey), "9");

    currentNow += 50;
    const second = await post(notePayload({ user: restartUser, id: "restart-2" }), env);
    assert.equal(second.status, 200);
    assert.equal(strictKv._data.get(rateKey), "9");
    assert.equal(await hasDailySlot(strictKv, restartUser.id, currentNow), false);

    const freshWorker = (await import("../src/worker.js?fresh-instance-test")).default;
    currentNow += 1050;
    const third = await freshWorker.fetch(
      new Request("https://relay.example.com/", {
        method: "POST",
        headers: { "X-Misskey-Hook-Secret": "hook-secret", "Content-Type": "application/json" },
        body: notePayload({ user: restartUser, id: "restart-3" }),
      }),
      env,
      { waitUntil() {} },
    );
    assert.equal(third.status, 200);
    assert.deepEqual(await third.json(), { ok: true, ignored: true, reason: "rate-limited" });
    assert.equal(calls.filter((c) => c.url === env.GROKBOT_WEBHOOK_URL).length, 2);
  } finally {
    nowMock.mock.restore();
  }
});

test("in-flight 502 crossing JST midnight leaves next day quota untouched", async () => {
  let currentNow = Date.parse("2026-12-27T14:59:59.900Z");
  const afterMidnight = Date.parse("2026-12-27T15:00:00.200Z");
  const nowMock = mock.method(Date, "now", () => currentNow);
  const kv = fakeKv();
  const prevDayKey = dailyRateKey(stranger.id, currentNow);
  const nextDayKey = dailyRateKey(stranger.id, afterMidnight);
  assert.notEqual(prevDayKey, nextDayKey);
  kv._data.set(nextDayKey, "1");

  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).endsWith("/users/relation")) {
      return Response.json([{ isFollowing: true, isFollowed: true }]);
    }
    currentNow = afterMidnight;
    return new Response("bad gateway", { status: 502 });
  };

  try {
    const env = {
      ...baseEnv,
      ALLOW_MUTUAL_FOLLOWS: "true",
      MISSKEY_TOKEN: "ms-token",
      RATE_LIMIT: kv,
    };
    const res = await post(notePayload({ user: stranger, id: "midnight-502" }), env);
    assert.equal(res.status, 502);
    assert.equal(kv._data.get(prevDayKey), undefined);
    assert.equal(kv._data.get(nextDayKey), "1");
    assert.equal(await hasDailySlot(kv, stranger.id, Date.parse("2026-12-27T14:59:59.900Z")), true);
  } finally {
    nowMock.mock.restore();
  }
});

test("concurrent mutual requests cannot bypass daily limit", async () => {
  const kv = fakeKv();
  await kv.put(dailyRateKey(stranger.id), "9");
  const env = {
    ...baseEnv,
    ALLOW_MUTUAL_FOLLOWS: "true",
    MISSKEY_TOKEN: "ms-token",
    RATE_LIMIT: kv,
  };
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    await new Promise((resolve) => setTimeout(resolve, 10));
    if (String(url).endsWith("/users/relation")) {
      return Response.json([{ isFollowing: true, isFollowed: true }]);
    }
    return new Response("ok", { status: 200 });
  };

  const [r1, r2] = await Promise.all([
    post(notePayload({ user: stranger, id: "race-1" }), env),
    post(notePayload({ user: stranger, id: "race-2" }), env),
  ]);
  const bodies = await Promise.all([r1.json(), r2.json()]);
  assert.equal(calls.filter((c) => c.url === env.GROKBOT_WEBHOOK_URL).length, 1);
  assert.equal(bodies.filter((b) => b.forwarded === true).length, 1);
  assert.equal(bodies.filter((b) => b.reason === "rate-limited").length, 1);
  assert.equal(kv._data.get(dailyRateKey(stranger.id)), "10");
});

test("deduplicates retried noteId after 200 but allows retry after 502", async () => {
  const kv = fakeKv();
  const env = { ...baseEnv, RATE_LIMIT: kv };

  grokStatus = 502;
  const first = await post(notePayload({ id: "dedup-1" }), env);
  assert.equal(first.status, 502);
  assert.equal(kv._data.get("seen-note:dedup-1"), undefined);

  grokStatus = 200;
  const second = await post(notePayload({ id: "dedup-1" }), env);
  assert.equal(second.status, 200);
  assert.equal(kv._data.get("seen-note:dedup-1"), "1");

  const duplicate = await post(notePayload({ id: "dedup-1" }), env);
  assert.deepEqual(await duplicate.json(), { ok: true, ignored: true, reason: "duplicate-note" });
  assert.equal(calls.length, 2);
});

test("deduplicates concurrent requests for the same noteId", async () => {
  const kv = fakeKv();
  const env = { ...baseEnv, RATE_LIMIT: kv };
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    await new Promise((resolve) => setTimeout(resolve, 10));
    return new Response("ok", { status: 200 });
  };

  const [r1, r2] = await Promise.all([
    post(notePayload({ id: "conc-1" }), env),
    post(notePayload({ id: "conc-1" }), env),
  ]);
  const bodies = await Promise.all([r1.json(), r2.json()]);
  assert.equal(calls.filter((c) => c.url === env.GROKBOT_WEBHOOK_URL).length, 1);
  assert.equal(bodies.filter((b) => b.forwarded === true).length, 1);
  assert.deepEqual(
    bodies.find((b) => b.ignored === true),
    { ok: true, ignored: true, reason: "duplicate-note" },
  );
});

test("overlapping quota requests across separate worker instances respect daily limit", async () => {
  let currentNow = Date.parse("2026-12-27T10:00:00.000Z");
  const nowMock = mock.method(Date, "now", () => currentNow);
  const strictKv = throttledKv(() => currentNow);
  const crossUser = { id: "cross-quota-user", username: "crossq", host: null, isBot: false };
  const rateKey = dailyRateKey(crossUser.id, currentNow);
  strictKv._data.set(rateKey, "9");
  const env = {
    ...baseEnv,
    ALLOW_MUTUAL_FOLLOWS: "true",
    MISSKEY_TOKEN: "ms-token",
    RATE_LIMIT: strictKv,
  };

  let releaseFirstForward;
  let firstForwardStarted;
  const firstStarted = new Promise((resolve) => {
    firstForwardStarted = resolve;
  });
  const firstGate = new Promise((resolve) => {
    releaseFirstForward = resolve;
  });

  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).endsWith("/users/relation")) {
      return Response.json([{ isFollowing: true, isFollowed: true }]);
    }
    firstForwardStarted();
    await firstGate;
    return new Response("ok", { status: 200 });
  };

  try {
    const workerA = (await import("../src/worker.js?cross-quota-a")).default;
    const workerB = (await import("../src/worker.js?cross-quota-b")).default;
    const makeReq = (id) =>
      new Request("https://relay.example.com/", {
        method: "POST",
        headers: { "X-Misskey-Hook-Secret": "hook-secret", "Content-Type": "application/json" },
        body: notePayload({ user: crossUser, id }),
      });

    const pendingA = workerA.fetch(makeReq("cross-q-1"), env, { waitUntil() {} });
    await firstStarted;

    currentNow += 50;
    const resB = await workerB.fetch(makeReq("cross-q-2"), env, { waitUntil() {} });
    assert.equal(resB.status, 200);
    assert.deepEqual(await resB.json(), { ok: true, ignored: true, reason: "rate-limited" });

    releaseFirstForward();
    const resA = await pendingA;
    assert.equal(resA.status, 200);
    assert.deepEqual(await resA.json(), { ok: true, forwarded: true, upstreamStatus: 200 });
    assert.equal(calls.filter((c) => c.url === env.GROKBOT_WEBHOOK_URL).length, 1);
    assert.equal(strictKv._data.get(rateKey), "10");
  } finally {
    nowMock.mock.restore();
  }
});

test("overlapping same-noteId deliveries across separate worker instances deduplicate", async () => {
  let currentNow = Date.parse("2026-12-27T10:00:00.000Z");
  const nowMock = mock.method(Date, "now", () => currentNow);
  const strictKv = throttledKv(() => currentNow);
  const env = {
    ...baseEnv,
    RATE_LIMIT: strictKv,
  };

  let releaseFirstForward;
  let firstForwardStarted;
  const firstStarted = new Promise((resolve) => {
    firstForwardStarted = resolve;
  });
  const firstGate = new Promise((resolve) => {
    releaseFirstForward = resolve;
  });

  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    firstForwardStarted();
    await firstGate;
    return new Response("ok", { status: 200 });
  };

  try {
    const workerA = (await import("../src/worker.js?cross-dedup-a")).default;
    const workerB = (await import("../src/worker.js?cross-dedup-b")).default;
    const makeReq = () =>
      new Request("https://relay.example.com/", {
        method: "POST",
        headers: { "X-Misskey-Hook-Secret": "hook-secret", "Content-Type": "application/json" },
        body: notePayload({ id: "cross-same-1" }),
      });

    const pendingA = workerA.fetch(makeReq(), env, { waitUntil() {} });
    await firstStarted;

    currentNow += 50;
    const resB = await workerB.fetch(makeReq(), env, { waitUntil() {} });
    assert.equal(resB.status, 200);
    assert.deepEqual(await resB.json(), { ok: true, ignored: true, reason: "duplicate-note" });

    releaseFirstForward();
    const resA = await pendingA;
    assert.equal(resA.status, 200);
    assert.deepEqual(await resA.json(), { ok: true, forwarded: true, upstreamStatus: 200 });
    assert.equal(calls.filter((c) => c.url === env.GROKBOT_WEBHOOK_URL).length, 1);
    assert.equal(strictKv._data.get("seen-note:cross-same-1"), "1");
  } finally {
    nowMock.mock.restore();
  }
});

test("same-second 429 write collision on note-claim deduplicates across separate worker instances", async () => {
  let currentNow = Date.parse("2026-12-27T10:00:00.000Z");
  const nowMock = mock.method(Date, "now", () => currentNow);
  const strictKv = throttledKv(() => currentNow);
  const raceUser = { id: "race-429-user", username: "race429", host: null, isBot: false };
  const targetClaimKey = "note-claim:same:1";

  let emptyReads = 0;
  let releaseBothReads;
  const bothReadEmpty = new Promise((resolve) => {
    releaseBothReads = resolve;
  });
  let putCount = 0;
  let releaseFirstPut;
  const firstPutDone = new Promise((resolve) => {
    releaseFirstPut = resolve;
  });

  const racingKv = {
    async get(key, type) {
      const value = await strictKv.get(key, type);
      if (key === targetClaimKey && value == null && emptyReads < 2) {
        emptyReads += 1;
        if (emptyReads === 2) releaseBothReads();
        await bothReadEmpty;
      }
      return value;
    },
    async put(key, value) {
      if (key === targetClaimKey) {
        putCount += 1;
        if (putCount === 1) {
          await strictKv.put(key, value);
          releaseFirstPut();
          return;
        }
        await firstPutDone;
        currentNow += 50;
        return strictKv.put(key, value);
      }
      return strictKv.put(key, value);
    },
    delete: (key) => strictKv.delete(key),
  };

  const env = {
    ...baseEnv,
    ALLOW_MUTUAL_FOLLOWS: "true",
    MISSKEY_TOKEN: "ms-token",
    RATE_LIMIT: racingKv,
  };

  try {
    const workerA = (await import("../src/worker.js?race-429-a")).default;
    const workerB = (await import("../src/worker.js?race-429-b")).default;
    const makeReq = () =>
      new Request("https://relay.example.com/", {
        method: "POST",
        headers: { "X-Misskey-Hook-Secret": "hook-secret", "Content-Type": "application/json" },
        body: notePayload({ user: raceUser, id: "same" }),
      });

    const [resA, resB] = await Promise.all([
      workerA.fetch(makeReq(), env, { waitUntil() {} }),
      workerB.fetch(makeReq(), env, { waitUntil() {} }),
    ]);
    assert.equal(resA.status, 200);
    assert.equal(resB.status, 200);
    const bodies = [await resA.json(), await resB.json()];
    assert.equal(bodies.filter((b) => b.forwarded === true && b.upstreamStatus === 200).length, 1);
    assert.equal(bodies.filter((b) => b.ignored === true && b.reason === "duplicate-note").length, 1);
    assert.equal(calls.filter((c) => c.url === env.GROKBOT_WEBHOOK_URL).length, 1);
    const quotaClaims = [...strictKv._data.keys()].filter((k) => k.startsWith("quota-claim:"));
    assert.equal(quotaClaims.length, 1);
    assert.equal(strictKv._data.get(dailyRateKey(raceUser.id, currentNow)), "1");
  } finally {
    nowMock.mock.restore();
  }
});

test("429 note-claim collision deduplicates even when follow-up read misses or throws", async () => {
  for (const mode of ["cached-miss", "read-throws"]) {
    let currentNow = Date.parse("2026-12-27T10:00:00.000Z");
    const nowMock = mock.method(Date, "now", () => currentNow);
    const strictKv = throttledKv(() => currentNow);
    const targetClaimKey = `note-claim:${mode}:1`;
    let collided = false;
    let bInitialMissInjected = false;

    const kv = {
      async get(key, type) {
        if (key === targetClaimKey) {
          if (collided) {
            if (mode === "read-throws") throw new Error("kv read failed");
            return null;
          }
          if (!bInitialMissInjected && strictKv._data.has(targetClaimKey)) {
            bInitialMissInjected = true;
            return null;
          }
        }
        return strictKv.get(key, type);
      },
      async put(key, value) {
        if (key === targetClaimKey && strictKv._data.has(targetClaimKey)) {
          collided = true;
          currentNow += 50;
        }
        return strictKv.put(key, value);
      },
      delete: (key) => strictKv.delete(key),
    };

    const env = { ...baseEnv, RATE_LIMIT: kv };
    try {
      const workerA = (await import(`../src/worker.js?neg-${mode}-a`)).default;
      const workerB = (await import(`../src/worker.js?neg-${mode}-b`)).default;
      let releaseFirst;
      const firstStarted = new Promise((r) => {
        releaseFirst = r;
      });
      let holdDone;
      const holdPromise = new Promise((r) => {
        holdDone = r;
      });
      let seenUpstream = 0;
      globalThis.fetch = async (url, init) => {
        calls.push({ url: String(url), init });
        seenUpstream += 1;
        if (seenUpstream === 1) {
          releaseFirst();
          await holdPromise;
        }
        return new Response("ok", { status: 200 });
      };

      const makeReq = () =>
        new Request("https://relay.example.com/", {
          method: "POST",
          headers: { "X-Misskey-Hook-Secret": "hook-secret", "Content-Type": "application/json" },
          body: notePayload({ id: mode }),
        });

      const pendingA = workerA.fetch(makeReq(), env, { waitUntil() {} });
      await firstStarted;
      const resB = await workerB.fetch(makeReq(), env, { waitUntil() {} });
      holdDone();
      const resA = await pendingA;

      assert.equal(collided, true);
      assert.deepEqual(await resA.json(), { ok: true, forwarded: true, upstreamStatus: 200 });
      assert.deepEqual(await resB.json(), { ok: true, ignored: true, reason: "duplicate-note" });
      assert.equal(seenUpstream, 1);
    } finally {
      nowMock.mock.restore();
    }
  }
});

test("same-second 429 write collision on quota-claim across separate worker instances retries at 8/10 and caps at 9/10", async () => {
  for (const [initialCount, expectedForwards, expectedIgnored] of [
    ["8", 2, 0],
    ["9", 1, 1],
  ]) {
    let currentNow = Date.parse("2026-12-27T10:00:00.000Z");
    const nowMock = mock.method(Date, "now", () => currentNow);
    const strictKv = throttledKv(() => currentNow);
    const qUser = { id: `q-429-${initialCount}`, username: `q429_${initialCount}`, host: null, isBot: false };
    const rateKey = dailyRateKey(qUser.id, currentNow);
    strictKv._data.set(rateKey, initialCount);
    const targetBaseKey = `quota-base:${rateKey}`;
    const targetClaimKey = `quota-claim:${rateKey}:1`;

    let emptyReads = 0;
    let releaseBothReads;
    const bothReadEmpty = new Promise((resolve) => {
      releaseBothReads = resolve;
    });
    let putCount = 0;
    let quotaCollisions = 0;
    let releaseFirstPut;
    const firstPutDone = new Promise((resolve) => {
      releaseFirstPut = resolve;
    });

    const racingKv = {
      async get(key, type) {
        const value = await strictKv.get(key, type);
        if (key === targetBaseKey && value == null && emptyReads < 2) {
          emptyReads += 1;
          if (emptyReads === 2) releaseBothReads();
          await bothReadEmpty;
        }
        return value;
      },
      async put(key, value) {
        if (key === targetClaimKey) {
          putCount += 1;
          if (putCount === 1) {
            await strictKv.put(key, value);
            releaseFirstPut();
            return;
          }
          await firstPutDone;
          currentNow += 50;
          try {
            return await strictKv.put(key, value);
          } catch (e) {
            quotaCollisions += 1;
            throw e;
          }
        }
        return strictKv.put(key, value);
      },
      delete: (key) => strictKv.delete(key),
    };

    const env = {
      ...baseEnv,
      ALLOW_MUTUAL_FOLLOWS: "true",
      MISSKEY_TOKEN: "ms-token",
      RATE_LIMIT: racingKv,
    };

    try {
      calls = [];
      const workerA = (await import(`../src/worker.js?q429-${initialCount}-a`)).default;
      const workerB = (await import(`../src/worker.js?q429-${initialCount}-b`)).default;
      const makeReq = (id) =>
        new Request("https://relay.example.com/", {
          method: "POST",
          headers: { "X-Misskey-Hook-Secret": "hook-secret", "Content-Type": "application/json" },
          body: notePayload({ user: qUser, id }),
        });

      const [resA, resB] = await Promise.all([
        workerA.fetch(makeReq(`q-${initialCount}-1`), env, { waitUntil() {} }),
        workerB.fetch(makeReq(`q-${initialCount}-2`), env, { waitUntil() {} }),
      ]);
      const bodies = [await resA.json(), await resB.json()];
      assert.equal(quotaCollisions, 1);
      assert.equal(bodies.filter((b) => b.forwarded === true).length, expectedForwards);
      assert.equal(bodies.filter((b) => b.reason === "rate-limited").length, expectedIgnored);
      assert.equal(calls.filter((c) => c.url === env.GROKBOT_WEBHOOK_URL).length, expectedForwards);
    } finally {
      nowMock.mock.restore();
    }
  }
});

test("same-isolate quota tracking blocks 11th request even when KV returns stale claim read", async () => {
  for (const separateBindingWrapper of [false, true]) {
    let currentNow = Date.parse("2026-12-27T10:00:00.000Z");
    const nowMock = mock.method(Date, "now", () => currentNow);
    const strictKv = throttledKv(() => currentNow);
    const staleUser = {
      id: `stale-user-${separateBindingWrapper}`,
      username: "stale",
      host: null,
      isBot: false,
    };
    const rateKey = dailyRateKey(staleUser.id, currentNow);
    strictKv._data.set(rateKey, "9");

    let hideClaims = false;
    const makeView = () => ({
      async get(key, type) {
        if (hideClaims && (key.startsWith("quota-claim:") || key.startsWith("quota-base:"))) {
          return null;
        }
        return strictKv.get(key, type);
      },
      put: (key, value) => strictKv.put(key, value),
      delete: (key) => strictKv.delete(key),
    });

    const sharedView = makeView();
    const env1 = {
      ...baseEnv,
      ALLOW_MUTUAL_FOLLOWS: "true",
      MISSKEY_TOKEN: "ms-token",
      RATE_LIMIT: sharedView,
    };
    const env2 = {
      ...baseEnv,
      ALLOW_MUTUAL_FOLLOWS: "true",
      MISSKEY_TOKEN: "ms-token",
      RATE_LIMIT: separateBindingWrapper ? makeView() : sharedView,
    };

    try {
      let notifyStarted;
      const firstForwardStarted = new Promise((r) => {
        notifyStarted = r;
      });
      let releaseFirst;
      const holdFirst = new Promise((r) => {
        releaseFirst = r;
      });
      let forwardedCount = 0;
      globalThis.fetch = async (url, init) => {
        calls.push({ url: String(url), init });
        if (String(url).endsWith("/users/relation")) {
          return Response.json([{ isFollowing: true, isFollowed: true }]);
        }
        forwardedCount += 1;
        if (forwardedCount === 1) {
          notifyStarted();
          await holdFirst;
        }
        return new Response("ok", { status: 200 });
      };

      const pending1 = post(notePayload({ user: staleUser, id: `stale-1-${separateBindingWrapper}` }), env1);
      await firstForwardStarted;

      currentNow += 1100;
      hideClaims = true;
      const res2 = await post(notePayload({ user: staleUser, id: `stale-2-${separateBindingWrapper}` }), env2);
      assert.deepEqual(await res2.json(), { ok: true, ignored: true, reason: "rate-limited" });

      hideClaims = false;
      releaseFirst();
      const res1 = await pending1;
      assert.deepEqual(await res1.json(), { ok: true, forwarded: true, upstreamStatus: 200 });
      assert.equal(forwardedCount, 1);
      assert.equal(strictKv._data.get(rateKey), "10");
    } finally {
      nowMock.mock.restore();
    }
  }
});

test("takeDailySlot increments per JST day", async () => {
  const kv = fakeKv();
  const now = Date.parse("2026-12-20T15:00:00.000Z");
  const nowMock = mock.method(Date, "now", () => now);
  try {
    const key = dailyRateKey("user1", now);
    for (let i = 0; i < 10; i++) assert.equal(await takeDailySlot(kv, "user1", now), true);
    assert.equal(await takeDailySlot(kv, "user1", now), false);
    assert.equal(kv._data.get(key), "10");
  } finally {
    nowMock.mock.restore();
  }
});

test("config fails loudly on missing vars and placeholder owner", () => {
  assert.throws(() => config({}), /missing/);
  assert.throws(
    () =>
      config({
        ...baseEnv,
        MISSKEY_OWNER_USER_ID: "owner_user_id",
        MISSKEY_OWNER_USERNAME: "owner_user",
      }),
    /missing owner/,
  );
});

test("config normalizes MISSKEY_HOST and validates webhook URLs", async () => {
  for (const host of [
    "misskey.example.com",
    "misskey.example.com/",
    "https://Misskey.Example.com/",
    "  https://Misskey.Example.com/  ",
  ]) {
    const cfg = config({ ...baseEnv, MISSKEY_HOST: host });
    assert.equal(cfg.misskey, "https://misskey.example.com");
    const res = await post(notePayload(), { ...baseEnv, MISSKEY_HOST: host });
    assert.equal(res.status, 200);
  }
  assert.equal(config({ ...baseEnv, MISSKEY_HOST: "localhost:3000" }).misskey, "https://localhost:3000");

  assert.equal(
    (await post(notePayload({ server: "misskey.example.com" }))).status,
    403,
  );
  assert.throws(() => config({ ...baseEnv, MISSKEY_HOST: "ftp://misskey.example.com" }), /invalid misskey host/);
  assert.throws(() => config({ ...baseEnv, MISSKEY_HOST: "https:/misskey.example.com" }), /invalid misskey host/);
  assert.throws(
    () => config({ ...baseEnv, MISSKEY_HOST: "https://misskey.example.com/subpath" }),
    /invalid misskey host/,
  );
  assert.throws(
    () => config({ ...baseEnv, MISSKEY_HOST: "https://user:pass@misskey.example.com" }),
    /invalid misskey host/,
  );
  assert.throws(
    () => config({ ...baseEnv, GROKBOT_WEBHOOK_URL: "ftp://grokbot.example.com/webhook" }),
    /invalid GROKBOT_WEBHOOK_URL/,
  );
  assert.throws(
    () => config({ ...baseEnv, GROKBOT_WEBHOOK_URL: "https://user:pass@grokbot.example.com/webhook" }),
    /invalid GROKBOT_WEBHOOK_URL/,
  );
  assert.throws(
    () => config({ ...baseEnv, GROKBOT_WEBHOOK_URL: "not-a-url" }),
    /invalid GROKBOT_WEBHOOK_URL/,
  );
});

test("authorizeActor owner bypasses mutual checks", async () => {
  const cfg = config(baseEnv);
  const auth = await authorizeActor(owner, cfg);
  assert.equal(auth.allowed, true);
  assert.equal(calls.length, 0);
});

test("isOwner and isBotOrSelf helpers", () => {
  const cfg = config(baseEnv);
  assert.equal(isOwner(owner, cfg), true);
  assert.equal(isOwner(stranger, cfg), false);
  assert.equal(isBotOrSelf({ id: "bot-id", isBot: false }, cfg), true);
});

test("unauthorized actors do not write KV note claims or cancels", async () => {
  const puts = [];
  const inner = fakeKv();
  const spyKv = {
    get: (k, t) => inner.get(k, t),
    async put(k, v, opts) {
      puts.push(k);
      return inner.put(k, v, opts);
    },
    delete: (k) => inner.delete(k),
  };

  const notOwnerRes = await post(notePayload({ user: stranger, id: "unauth-1" }), {
    ...baseEnv,
    RATE_LIMIT: spyKv,
  });
  assert.deepEqual(await notOwnerRes.json(), { ok: true, ignored: true, reason: "not-owner" });
  assert.deepEqual(puts, []);

  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).endsWith("/users/relation")) {
      return Response.json([{ isFollowing: true, isFollowed: false }]);
    }
    return new Response("ok", { status: 200 });
  };
  const notMutualRes = await post(notePayload({ user: stranger, id: "unauth-2" }), {
    ...baseEnv,
    ALLOW_MUTUAL_FOLLOWS: "true",
    MISSKEY_TOKEN: "ms-token",
    RATE_LIMIT: spyKv,
  });
  assert.deepEqual(await notMutualRes.json(), { ok: true, ignored: true, reason: "not-mutual" });
  assert.deepEqual(puts, []);
});

test("16+ transient 503 relation errors do not exhaust note claims before recovery", async () => {
  const puts = [];
  const inner = fakeKv();
  const spyKv = {
    get: (k, t) => inner.get(k, t),
    async put(k, v, opts) {
      puts.push(k);
      return inner.put(k, v, opts);
    },
    delete: (k) => inner.delete(k),
  };
  let relationAvailable = false;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).endsWith("/users/relation")) {
      if (!relationAvailable) return new Response("service unavailable", { status: 503 });
      return Response.json([{ isFollowing: true, isFollowed: true }]);
    }
    return new Response("ok", { status: 200 });
  };
  const env = {
    ...baseEnv,
    ALLOW_MUTUAL_FOLLOWS: "true",
    MISSKEY_TOKEN: "ms-token",
    RATE_LIMIT: spyKv,
  };

  for (let i = 0; i < 20; i += 1) {
    const res = await post(notePayload({ user: stranger, id: "rel-503-note" }), env);
    assert.equal(res.status, 503);
  }
  assert.deepEqual(puts, []);

  relationAvailable = true;
  const recovered = await post(notePayload({ user: stranger, id: "rel-503-note" }), env);
  assert.equal(recovered.status, 200);
  assert.deepEqual(await recovered.json(), { ok: true, forwarded: true, upstreamStatus: 200 });
  assert.equal(calls.filter((c) => c.url === env.GROKBOT_WEBHOOK_URL).length, 1);
});

test("authorizeActor direct caller still enforces mutual check and reserves daily quota", async () => {
  const kv = fakeKv();
  const now = Date.parse("2026-12-27T10:00:00.000Z");
  await kv.put(dailyRateKey("direct-auth-u", now), "9");
  const cfg = config({
    ...baseEnv,
    ALLOW_MUTUAL_FOLLOWS: "true",
    MISSKEY_TOKEN: "ms-token",
    RATE_LIMIT: kv,
  });
  const directUser = { id: "direct-auth-u", username: "directu", host: null, isBot: false };

  const first = await authorizeActor(directUser, cfg, now);
  assert.equal(first.allowed, true);
  assert.ok(first.reservation);

  const second = await authorizeActor(directUser, cfg, now);
  assert.deepEqual(second, { allowed: false, reason: "rate-limited" });

  await first.reservation.settle(true);
  assert.equal(kv._data.get(dailyRateKey("direct-auth-u", now)), "10");
});

test("stale quota-base read on per-request wrapper does not overwrite quota-base or double-count claims", async () => {
  for (const coldIsolate of [false, true]) {
    let currentNow = Date.parse("2026-12-27T10:00:00.000Z");
    const nowMock = mock.method(Date, "now", () => currentNow);
    const backing = fakeKv();
    const user = { id: `finding-a-${coldIsolate}`, username: "finda", host: null, isBot: false };
    const rateKey = dailyRateKey(user.id, currentNow);
    let hideBase = false;
    const makeWrapper = () => ({
      async get(key, type) {
        if (hideBase && key.startsWith("quota-base:")) return null;
        return backing.get(key, type);
      },
      put: (k, v, opts) => backing.put(k, v, opts),
      delete: (k) => backing.delete(k),
    });

    try {
      const targetWorker = coldIsolate
        ? (await import(`../src/worker.js?finding-a-seed`)).default
        : worker;
      const runReq = (w, id) =>
        w.fetch(
          new Request("https://relay.example.com/", {
            method: "POST",
            headers: { "X-Misskey-Hook-Secret": "hook-secret", "Content-Type": "application/json" },
            body: notePayload({ user, id }),
          }),
          {
            ...baseEnv,
            ALLOW_MUTUAL_FOLLOWS: "true",
            MISSKEY_TOKEN: "ms-token",
            RATE_LIMIT: makeWrapper(),
          },
          { waitUntil() {} },
        );

      for (let i = 1; i <= 5; i += 1) {
        const res = await runReq(targetWorker, `fa-${coldIsolate}-${i}`);
        assert.deepEqual(await res.json(), { ok: true, forwarded: true, upstreamStatus: 200 });
        currentNow += 1100;
      }
      assert.equal(backing._data.get(rateKey), "5");
      const originalBase = backing._data.get(`quota-base:${rateKey}`);

      hideBase = true;
      const secondWorker = coldIsolate
        ? (await import(`../src/worker.js?finding-a-cold`)).default
        : worker;
      const res6 = await runReq(secondWorker, `fa-${coldIsolate}-6`);
      assert.deepEqual(await res6.json(), { ok: true, forwarded: true, upstreamStatus: 200 });
      assert.equal(backing._data.get(`quota-base:${rateKey}`), originalBase);

      hideBase = false;
      for (let i = 7; i <= 10; i += 1) {
        currentNow += 1100;
        const res = await runReq(secondWorker, `fa-${coldIsolate}-${i}`);
        assert.deepEqual(await res.json(), { ok: true, forwarded: true, upstreamStatus: 200 });
      }
      assert.equal(backing._data.get(rateKey), "10");

      currentNow += 1100;
      const res11 = await runReq(secondWorker, `fa-${coldIsolate}-11`);
      assert.deepEqual(await res11.json(), { ok: true, ignored: true, reason: "rate-limited" });
    } finally {
      nowMock.mock.restore();
    }
  }
});

test("settled quota commit persists across per-request wrappers under stale reads without bleeding into separate fakeKv", async () => {
  let currentNow = Date.parse("2026-12-27T10:00:00.000Z");
  const nowMock = mock.method(Date, "now", () => currentNow);
  const backing = throttledKv(() => currentNow);
  const user = { id: "finding-b-user", username: "findb", host: null, isBot: false };
  const rateKey = dailyRateKey(user.id, currentNow);
  backing._data.set(rateKey, "8");

  let staleClaimsAndBase = false;
  const makeWrapper = () => ({
    async get(key, type) {
      if (staleClaimsAndBase && (key.startsWith("quota-claim:") || key.startsWith("quota-base:"))) {
        return null;
      }
      return backing.get(key, type);
    },
    put: (k, v, opts) => backing.put(k, v, opts),
    delete: (k) => backing.delete(k),
  });

  const envWithWrapper = () => ({
    ...baseEnv,
    ALLOW_MUTUAL_FOLLOWS: "true",
    MISSKEY_TOKEN: "ms-token",
    RATE_LIMIT: makeWrapper(),
  });

  try {
    const r1 = await post(notePayload({ user, id: "fb-1" }), envWithWrapper());
    assert.deepEqual(await r1.json(), { ok: true, forwarded: true, upstreamStatus: 200 });
    assert.equal(backing._data.get(rateKey), "9");

    currentNow += 50;
    const r2 = await post(notePayload({ user, id: "fb-2" }), envWithWrapper());
    assert.deepEqual(await r2.json(), { ok: true, forwarded: true, upstreamStatus: 200 });
    assert.equal(backing._data.get(rateKey), "9");
    const claim2Value = backing._data.get(`quota-claim:${rateKey}:2`);
    assert.ok(claim2Value);

    currentNow += 1100;
    staleClaimsAndBase = true;
    const r3 = await post(notePayload({ user, id: "fb-3" }), envWithWrapper());
    assert.deepEqual(await r3.json(), { ok: true, ignored: true, reason: "rate-limited" });
    assert.equal(backing._data.get(`quota-claim:${rateKey}:2`), claim2Value);

    const separateKv = fakeKv();
    const separateRes = await post(notePayload({ user, id: "fb-separate-kv" }), {
      ...baseEnv,
      ALLOW_MUTUAL_FOLLOWS: "true",
      MISSKEY_TOKEN: "ms-token",
      RATE_LIMIT: separateKv,
    });
    assert.deepEqual(await separateRes.json(), { ok: true, forwarded: true, upstreamStatus: 200 });
    assert.equal(separateKv._data.get(rateKey), "1");
  } finally {
    nowMock.mock.restore();
  }
});

test("takeDailySlot reconciles with other instances and never rewinds daily-rate", async () => {
  const now = Date.parse("2026-12-27T10:00:00.000Z");
  const nowMock = mock.method(Date, "now", () => now);
  const kv = fakeKv();
  const userId = "finding-c-user";
  const rateKey = dailyRateKey(userId, now);

  try {
    const modA = await import("../src/worker.js?finding-c-a");
    const modB = await import("../src/worker.js?finding-c-b");

    assert.equal(await modA.takeDailySlot(kv, userId, now), true);
    assert.equal(kv._data.get(rateKey), "1");

    for (let i = 0; i < 9; i += 1) {
      assert.equal(await modB.takeDailySlot(kv, userId, now), true);
    }
    assert.equal(kv._data.get(rateKey), "10");

    assert.equal(await modA.hasDailySlot(kv, userId, now), false);
    assert.equal(await modA.takeDailySlot(kv, userId, now), false);
    assert.equal(kv._data.get(rateKey), "10");

    const user = { id: userId, username: "findc", host: null, isBot: false };
    const limited = await modA.default.fetch(
      new Request("https://relay.example.com/", {
        method: "POST",
        headers: { "X-Misskey-Hook-Secret": "hook-secret", "Content-Type": "application/json" },
        body: notePayload({ user, id: "fc-11" }),
      }),
      {
        ...baseEnv,
        ALLOW_MUTUAL_FOLLOWS: "true",
        MISSKEY_TOKEN: "ms-token",
        RATE_LIMIT: kv,
      },
      { waitUntil() {} },
    );
    assert.deepEqual(await limited.json(), { ok: true, ignored: true, reason: "rate-limited" });
    assert.equal(kv._data.get(rateKey), "10");

    const extKv = fakeKv();
    const extUser = "finding-c-external";
    const extKey = dailyRateKey(extUser, now);
    assert.equal(await modA.takeDailySlot(extKv, extUser, now), true);
    await extKv.put(extKey, "10");
    assert.equal(await modA.hasDailySlot(extKv, extUser, now), false);
    assert.equal(await modA.takeDailySlot(extKv, extUser, now), false);
    assert.equal(extKv._data.get(extKey), "10");
  } finally {
    nowMock.mock.restore();
  }
});

test("64+ failed upstream 502 forwards do not lock out user at 0/10 quota", async () => {
  let currentNow = Date.parse("2026-12-27T10:00:00.000Z");
  const nowMock = mock.method(Date, "now", () => currentNow);
  const kv = throttledKv(() => currentNow);
  const user = { id: "fail-64-user", username: "fail64", host: null, isBot: false };
  const env = {
    ...baseEnv,
    ALLOW_MUTUAL_FOLLOWS: "true",
    MISSKEY_TOKEN: "ms-token",
    RATE_LIMIT: kv,
  };

  try {
    grokStatus = 200;
    for (let i = 1; i <= 3; i += 1) {
      currentNow += 1100;
      const res = await post(notePayload({ user, id: `ok-before-502-${i}` }), env);
      assert.deepEqual(await res.json(), { ok: true, forwarded: true, upstreamStatus: 200 });
    }
    assert.equal(kv._data.get(dailyRateKey(user.id, currentNow)), "3");

    grokStatus = 502;
    for (let i = 1; i <= 70; i += 1) {
      currentNow += 50;
      const res = await post(notePayload({ user, id: `f502-${i}` }), env);
      assert.equal(res.status, 502);
    }
    assert.equal(await hasDailySlot(kv, user.id, currentNow), true);

    grokStatus = 200;
    const freshMod = await import("../src/worker.js?after-70-502s");
    assert.equal(await freshMod.hasDailySlot(kv, user.id, currentNow), true);

    for (let i = 4; i <= 10; i += 1) {
      currentNow += 1100;
      const res = await freshMod.default.fetch(
        new Request("https://relay.example.com/", {
          method: "POST",
          headers: { "X-Misskey-Hook-Secret": "hook-secret", "Content-Type": "application/json" },
          body: notePayload({ user, id: `ok-after-502-${i}` }),
        }),
        env,
        { waitUntil() {} },
      );
      assert.deepEqual(await res.json(), { ok: true, forwarded: true, upstreamStatus: 200 });
    }
    assert.equal(kv._data.get(dailyRateKey(user.id, currentNow)), "10");
    assert.equal(await freshMod.hasDailySlot(kv, user.id, currentNow), false);

    currentNow += 1100;
    const eleventh = await freshMod.default.fetch(
      new Request("https://relay.example.com/", {
        method: "POST",
        headers: { "X-Misskey-Hook-Secret": "hook-secret", "Content-Type": "application/json" },
        body: notePayload({ user, id: "ok-after-502-11" }),
      }),
      env,
      { waitUntil() {} },
    );
    assert.deepEqual(await eleventh.json(), { ok: true, ignored: true, reason: "rate-limited" });

    const zeroUser = { id: "fail-64-zero-user", username: "fail64z", host: null, isBot: false };
    const zeroKv = throttledKv(() => currentNow);
    const zeroEnv = { ...env, RATE_LIMIT: zeroKv };
    grokStatus = 502;
    for (let i = 1; i <= 70; i += 1) {
      currentNow += 50;
      const res = await post(notePayload({ user: zeroUser, id: `z502-${i}` }), zeroEnv);
      assert.equal(res.status, 502);
    }
    assert.equal(await hasDailySlot(zeroKv, zeroUser.id, currentNow), true);
    grokStatus = 200;
    currentNow += 1100;
    const afterZero = await post(notePayload({ user: zeroUser, id: "z-ok-1" }), zeroEnv);
    assert.deepEqual(await afterZero.json(), { ok: true, forwarded: true, upstreamStatus: 200 });
    assert.equal(zeroKv._data.get(dailyRateKey(zeroUser.id, currentNow)), "1");
  } finally {
    nowMock.mock.restore();
  }
});

test("5 concurrent worker instances colliding on quota-claim at 0/10 with negative-cached reads all succeed", async () => {
  for (const negativeCached of [false, true]) {
    let currentNow = Date.parse("2026-12-27T10:00:00.000Z");
    const nowMock = mock.method(Date, "now", () => currentNow);
    const strictKv = throttledKv(() => currentNow);
    const user = {
      id: `burst-5-${negativeCached}`,
      username: "burst5",
      host: null,
      isBot: false,
    };
    const rateKey = dailyRateKey(user.id, currentNow);
    const workerCount = 5;

    let readyCount = 0;
    let releaseBarrier;
    const barrier = new Promise((r) => {
      releaseBarrier = r;
    });

    const makeContendedKv = () => ({
      async get(key, type) {
        if (key === `quota-base:${rateKey}`) {
          if (readyCount < workerCount) {
            readyCount += 1;
            if (readyCount === workerCount) releaseBarrier();
            await barrier;
          }
          if (negativeCached) return null;
        }
        if (negativeCached && key.startsWith(`quota-claim:${rateKey}:`)) {
          return null;
        }
        return strictKv.get(key, type);
      },
      async put(key, value, opts) {
        currentNow += 10;
        return strictKv.put(key, value, opts);
      },
      delete: (key) => strictKv.delete(key),
    });

    try {
      calls = [];
      const workers = await Promise.all(
        Array.from({ length: workerCount }, (_, i) =>
          import(`../src/worker.js?burst-5-${negativeCached}-${i}`).then((m) => m.default),
        ),
      );
      const results = await Promise.all(
        workers.map((w, i) =>
          w.fetch(
            new Request("https://relay.example.com/", {
              method: "POST",
              headers: { "X-Misskey-Hook-Secret": "hook-secret", "Content-Type": "application/json" },
              body: notePayload({ user, id: `burst-5-${negativeCached}-n${i}` }),
            }),
            {
              ...baseEnv,
              ALLOW_MUTUAL_FOLLOWS: "true",
              MISSKEY_TOKEN: "ms-token",
              RATE_LIMIT: makeContendedKv(),
            },
            { waitUntil() {} },
          ),
        ),
      );
      const bodies = await Promise.all(results.map((r) => r.json()));
      assert.equal(bodies.filter((b) => b.forwarded === true).length, workerCount);
      assert.equal(calls.filter((c) => c.url === baseEnv.GROKBOT_WEBHOOK_URL).length, workerCount);

      currentNow += 1100;
      const env = {
        ...baseEnv,
        ALLOW_MUTUAL_FOLLOWS: "true",
        MISSKEY_TOKEN: "ms-token",
        RATE_LIMIT: strictKv,
      };
      for (let i = workerCount; i < 10; i += 1) {
        currentNow += 1100;
        const res = await post(notePayload({ user, id: `burst-5-${negativeCached}-n${i}` }), env);
        assert.deepEqual(await res.json(), { ok: true, forwarded: true, upstreamStatus: 200 });
      }
      currentNow += 1100;
      const eleventh = await post(notePayload({ user, id: `burst-5-${negativeCached}-n10` }), env);
      assert.deepEqual(await eleventh.json(), { ok: true, ignored: true, reason: "rate-limited" });
    } finally {
      nowMock.mock.restore();
    }
  }
});

test("negative-cached 429 quota-claim collision at 9/10 still blocks the 11th request", async () => {
  let currentNow = Date.parse("2026-12-27T10:00:00.000Z");
  const nowMock = mock.method(Date, "now", () => currentNow);
  const strictKv = throttledKv(() => currentNow);
  const user = { id: "neg-9-user", username: "neg9", host: null, isBot: false };
  const rateKey = dailyRateKey(user.id, currentNow);
  strictKv._data.set(rateKey, "9");

  let readyCount = 0;
  let releaseBarrier;
  const barrier = new Promise((r) => {
    releaseBarrier = r;
  });

  const negKv = {
    async get(key, type) {
      if (key === `quota-base:${rateKey}`) {
        if (readyCount < 2) {
          readyCount += 1;
          if (readyCount === 2) releaseBarrier();
          await barrier;
        }
        return null;
      }
      if (key.startsWith(`quota-claim:${rateKey}:`)) return null;
      return strictKv.get(key, type);
    },
    async put(key, value, opts) {
      currentNow += 10;
      return strictKv.put(key, value, opts);
    },
    delete: (key) => strictKv.delete(key),
  };

  try {
    const workerA = (await import("../src/worker.js?neg-9-a")).default;
    const workerB = (await import("../src/worker.js?neg-9-b")).default;
    const env = {
      ...baseEnv,
      ALLOW_MUTUAL_FOLLOWS: "true",
      MISSKEY_TOKEN: "ms-token",
      RATE_LIMIT: negKv,
    };
    const [rA, rB] = await Promise.all([
      workerA.fetch(
        new Request("https://relay.example.com/", {
          method: "POST",
          headers: { "X-Misskey-Hook-Secret": "hook-secret", "Content-Type": "application/json" },
          body: notePayload({ user, id: "neg-9-1" }),
        }),
        env,
        { waitUntil() {} },
      ),
      workerB.fetch(
        new Request("https://relay.example.com/", {
          method: "POST",
          headers: { "X-Misskey-Hook-Secret": "hook-secret", "Content-Type": "application/json" },
          body: notePayload({ user, id: "neg-9-2" }),
        }),
        env,
        { waitUntil() {} },
      ),
    ]);
    const bodies = [await rA.json(), await rB.json()];
    assert.equal(bodies.filter((b) => b.forwarded === true).length, 1);
    assert.equal(bodies.filter((b) => b.reason === "rate-limited").length, 1);
  } finally {
    nowMock.mock.restore();
  }
});

test("claimNote checks higher active slots even when a lower slot has expired", async () => {
  const kv = fakeKv();
  await kv.put("note-claim:exp-note:2", "active-attempt-2");

  const env = { ...baseEnv, RATE_LIMIT: kv };
  const duplicate = await post(notePayload({ id: "exp-note" }), env);
  assert.deepEqual(await duplicate.json(), { ok: true, ignored: true, reason: "duplicate-note" });
  assert.equal(calls.length, 0);
  assert.equal(kv._data.get("note-claim:exp-note:1"), undefined);

  await kv.put("note-cancel:exp-note:active-attempt-2", "1");
  const retried = await post(notePayload({ id: "exp-note" }), env);
  assert.deepEqual(await retried.json(), { ok: true, forwarded: true, upstreamStatus: 200 });
  assert.equal(calls.length, 1);
});

test("MISSKEY_HOST whitespace falls back to MISSKEY_ORIGIN and URL validation rejects malformed inputs", async () => {
  const fallbackCfg = config({
    ...baseEnv,
    MISSKEY_HOST: "   ",
    MISSKEY_ORIGIN: "https://misskey.example.com",
  });
  assert.equal(fallbackCfg.misskey, "https://misskey.example.com");

  const invalidOrigins = [
    "https://misskey.example.com/subpath/..",
    "https://misskey.example.com/.",
    "https://misskey.example.com//",
    "https://misskey.example.com?",
    "https://misskey.example.com#",
    "https://misskey.example.com\\",
    "https://misskey\t.example.com",
    "https://misskey.example.com\n",
    "https://misskey .example.com",
    "https://misskey.example.com/\u0000",
    "https://@misskey.example.com",
    "https://:@misskey.example.com",
  ];
  for (const bad of invalidOrigins) {
    assert.throws(() => config({ ...baseEnv, MISSKEY_HOST: bad }), /invalid misskey host/, bad);
    assert.throws(
      () => config({ ...baseEnv, MISSKEY_HOST: "", MISSKEY_ORIGIN: bad }),
      /invalid misskey host/,
      bad,
    );
    assert.equal((await post(notePayload({ server: bad }))).status, 403, bad);
  }

  const invalidWebhookUrls = [
    "https://grokbot.example.com/subpath/..",
    "https://grokbot.example.com/a/./b",
    "https://grokbot.example.com/subpath/%2e%2e",
    "https://grokbot.example.com//webhook",
    "https://grokbot.example.com/a//b",
    "https://grokbot.example.com/webhook?",
    "https://grokbot.example.com/webhook#",
    "https://grokbot.example.com/webhook\\",
    "https://grokbot.example.com/web\thook",
    "https://grokbot.example.com/webhook\n",
    "https://grokbot.example.com/web hook",
    "https://grokbot.example.com/webhook\u0000",
    "https://@grokbot.example.com/webhook",
    "https://:@grokbot.example.com/webhook",
  ];
  for (const bad of invalidWebhookUrls) {
    assert.throws(
      () => config({ ...baseEnv, GROKBOT_WEBHOOK_URL: bad }),
      /invalid GROKBOT_WEBHOOK_URL/,
      bad,
    );
  }
});