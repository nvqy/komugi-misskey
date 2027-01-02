import { test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import worker, {
  secretMatches,
  normalizeNoteEvent,
  isOwner,
  isBotOrSelf,
  isBotAccount,
  authorizeActor,
  checkActorPermission,
  processNoteEvent,
  dailyRateKey,
  hasDailySlot,
  takeDailySlot,
  isNoteHook,
  isDuplicateMentionEvent,
  isNonMutualMentionEligible,
  consumeOtherBurstSlot,
  resetOtherBurstWindowsForTests,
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
  resetOtherBurstWindowsForTests();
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

/** ALLOW_NON_MUTUAL_MENTIONS テスト用（MISSKEY_HOST とローカル host:null を misskey.example.com として許可） */
const nonMutualOtherEnv = {
  ALLOW_NON_MUTUAL_MENTIONS: "true",
  ALLOWED_NON_MUTUAL_HOSTS: "misskey.example.com,remote.example.net",
};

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
    actorRelation: "mutual",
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
    actorRelation: "mutual",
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
  assert.equal(body.actorRelation, "owner");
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
  assert.equal(ownerBody.actorRelation, "owner");
  assert.deepEqual(ownerBody.files, [
    { name: "cat.png", type: "image/png", comment: "sleeping cat", isSensitive: true },
  ]);
  assert.deepEqual(ownerBody.poll, poll);

  const mutualRes = await post(notePayload({ id: "mut1", user: stranger, files, poll }), env);
  assert.equal(mutualRes.status, 200);
  const mutualBody = JSON.parse(calls.at(-1).init.body);
  assert.equal(mutualBody.isOwner, false);
  assert.equal(mutualBody.actorRelation, "mutual");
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

function responseWithCancelSpy(status, headers = {}) {
  let cancelled = false;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("body"));
    },
    cancel() {
      cancelled = true;
    },
  });
  const res = new Response(stream, { status, headers });
  return { res, isCancelled: () => cancelled };
}

test("upstream 302 and 307 redirects are not followed, cancel body, return 502, and preserve quota and dedup", async () => {
  for (const redirectStatus of [302, 307]) {
    calls = [];
    const kv = fakeKv();
    const env = {
      ...baseEnv,
      ALLOW_MUTUAL_FOLLOWS: "true",
      MISSKEY_TOKEN: "ms-token",
      RATE_LIMIT: kv,
    };
    const spy = responseWithCancelSpy(redirectStatus, {
      Location: "https://evil.example.com/steal",
    });
    let attempt = 0;
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), init });
      if (String(url).endsWith("/users/relation")) {
        return Response.json([{ isFollowing: true, isFollowed: true }]);
      }
      attempt += 1;
      if (attempt === 1) return spy.res;
      return new Response("ok", { status: 200 });
    };

    const noteId = `redir-${redirectStatus}`;
    const res = await post(notePayload({ user: stranger, id: noteId }), env);
    assert.equal(res.status, 502);
    assert.deepEqual(await res.json(), {
      ok: false,
      forwarded: false,
      upstreamStatus: redirectStatus,
    });
    const grokCall = calls.find((c) => c.url === env.GROKBOT_WEBHOOK_URL);
    assert.equal(grokCall.init.redirect, "manual");
    assert.equal(spy.isCancelled(), true);
    assert.equal(kv._data.get(`seen-note:${noteId}`), undefined);
    assert.equal(kv._data.get(dailyRateKey(stranger.id)), undefined);
    assert.equal(await hasDailySlot(kv, stranger.id), true);

    const retry = await post(notePayload({ user: stranger, id: noteId }), env);
    assert.equal(retry.status, 200);
    assert.deepEqual(await retry.json(), { ok: true, forwarded: true, upstreamStatus: 200 });
    assert.equal(kv._data.get(`seen-note:${noteId}`), "1");
    assert.equal(kv._data.get(dailyRateKey(stranger.id)), "1");
  }
});

test("forwardToGrokBot still succeeds when response body cancel throws", async () => {
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return {
      ok: true,
      status: 200,
      body: {
        async cancel() {
          throw new Error("cancel failed");
        },
      },
    };
  };
  const res = await post(notePayload({ id: "cancel-throws" }));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, forwarded: true, upstreamStatus: 200 });
});

test("misskeyApi uses redirect manual, cancels non-ok and redirect bodies, and logs sanitized warning", async () => {
  for (const status of [302, 500]) {
    calls = [];
    const warns = [];
    const warnMock = mock.method(console, "warn", (msg) => warns.push(String(msg)));
    const spy = responseWithCancelSpy(status, { Location: "https://evil.example.com" });
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), init });
      return spy.res;
    };
    const env = {
      ...baseEnv,
      ALLOW_MUTUAL_FOLLOWS: "true",
      MISSKEY_TOKEN: "secret-misskey-token-xyz",
    };
    try {
      const res = await post(notePayload({ user: stranger, id: `ms-err-${status}` }), env);
      assert.equal(res.status, 503);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].init.redirect, "manual");
      assert.equal(spy.isCancelled(), true);
      assert.ok(warns.some((w) => w.includes("relation-check-failed")));
      assert.ok(warns.every((w) => !w.includes("secret-misskey-token-xyz")));
    } finally {
      warnMock.mock.restore();
    }
  }

  const warns = [];
  const warnMock = mock.method(console, "warn", (msg) => warns.push(String(msg)));
  try {
    const res = await post(notePayload({ user: stranger, id: "missing-tok" }), {
      ...baseEnv,
      ALLOW_MUTUAL_FOLLOWS: "true",
    });
    assert.deepEqual(await res.json(), {
      ok: true,
      ignored: true,
      reason: "mutual-mode-missing-token",
    });
    assert.ok(warns.some((w) => w.includes("mutual-mode-missing-token")));
  } finally {
    warnMock.mock.restore();
  }
});

test("rejects non-loopback http URLs and allows loopback http URLs", async () => {
  const rejectedHosts = [
    "http://misskey.example.com",
    "http://192.168.1.10:3000",
    "http://127.0.0.1.evil.com",
    "http://localhost.evil.com",
    "http://[::2]:3000",
    "http://0.0.0.0:3000",
  ];
  for (const bad of rejectedHosts) {
    assert.throws(() => config({ ...baseEnv, MISSKEY_HOST: bad }), /invalid misskey host/, bad);
    assert.throws(
      () => config({ ...baseEnv, MISSKEY_HOST: "", MISSKEY_ORIGIN: bad }),
      /invalid misskey host/,
      bad,
    );
    assert.throws(
      () => config({ ...baseEnv, GROKBOT_WEBHOOK_URL: `${bad}/webhook` }),
      /invalid GROKBOT_WEBHOOK_URL/,
      bad,
    );
    assert.equal((await post(notePayload({ server: bad }))).status, 403, bad);
  }

  const loopbackOrigins = [
    "http://127.0.0.1:3000",
    "http://127.1.2.3:3000",
    "http://localhost:3000",
    "http://[::1]:3000",
  ];
  for (const origin of loopbackOrigins) {
    const env = {
      ...baseEnv,
      MISSKEY_HOST: origin,
      GROKBOT_WEBHOOK_URL: `${origin}/webhook`,
    };
    const cfg = config(env);
    assert.equal(cfg.misskey, origin);
    assert.equal(cfg.grokbUrl, `${origin}/webhook`);
    const res = await post(notePayload({ id: `loop-${origin}`, server: origin }), env);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, forwarded: true, upstreamStatus: 200 });
  }
});

test("config normalizes IDs and usernames, rejects host undefined, YOUR_ROUTINE_ID, and malformed secrets without leaking", async () => {
  const normalizedCfg = config({
    ...baseEnv,
    MISSKEY_OWNER_USER_ID: "   ",
    MISSKEY_OWNER_USERNAME: " @Alice ",
    MISSKEY_BOT_USER_ID: "   ",
    MISSKEY_BOT_USERNAME: " @komugi ",
  });
  assert.equal(normalizedCfg.ownerUserId, "");
  assert.equal(normalizedCfg.ownerUsername, "alice");
  assert.equal(normalizedCfg.botUserId, "");
  assert.equal(normalizedCfg.botUsername, "komugi");

  assert.equal(isOwner({ id: "u1", username: "Alice", host: null }, normalizedCfg), true);
  assert.equal(isOwner({ id: "u1", username: "Alice" }, normalizedCfg), false);
  assert.equal(
    isOwner({ id: "u1", username: "Alice", host: "remote.example.net" }, normalizedCfg),
    false,
  );
  assert.equal(isBotOrSelf({ id: "b1", username: "Komugi", host: null, isBot: false }, normalizedCfg), true);
  assert.equal(isBotOrSelf({ id: "b1", username: "Komugi", isBot: false }, normalizedCfg), false);
  assert.equal(isBotAccount({ id: "b1", username: "Komugi", host: null }, normalizedCfg), true);
  assert.equal(isBotAccount({ id: "b1", username: "Komugi" }, normalizedCfg), false);
  assert.equal(
    isBotAccount({ id: "b1", username: "Komugi", host: "remote.example.net" }, normalizedCfg),
    false,
  );

  assert.throws(
    () =>
      config({
        ...baseEnv,
        MISSKEY_OWNER_USER_ID: "   ",
        MISSKEY_OWNER_USERNAME: " @owner_user ",
      }),
    /missing owner/,
  );

  for (const placeholderUrl of [
    "https://cursor.com/api/webhooks/YOUR_ROUTINE_ID",
    "https://cursor.com/api/webhooks/YOUR_ROUTINE_ID/",
    "https://cursor.com/api/webhooks/YOUR_ROUTINE_ID/trigger",
  ]) {
    assert.throws(
      () => config({ ...baseEnv, GROKBOT_WEBHOOK_URL: placeholderUrl }),
      /invalid GROKBOT_WEBHOOK_URL/,
      placeholderUrl,
    );
  }

  for (const key of ["GROKBOT_WEBHOOK_SECRET", "MISSKEY_HOOK_SECRET"]) {
    for (const empty of [undefined, null, 123, "", "   "]) {
      assert.throws(() => config({ ...baseEnv, [key]: empty }), new RegExp(`missing ${key}`));
    }
    for (const bad of [
      " secret-value-xyz",
      "secret-value-xyz ",
      "secret-value-xyz\n",
      "secret\r\nvalue-xyz",
      "secret\u0000value-xyz",
      "a b",
      "a\u009bb",
      "a\u2028b",
      "a\u2029b",
      "秘密",
    ]) {
      assert.throws(
        () => config({ ...baseEnv, [key]: bad }),
        (err) => {
          assert.equal(err.message, `invalid ${key}`);
          assert.ok(!err.message.includes("secret-value-xyz"));
          assert.ok(!err.message.includes("value-xyz"));
          assert.ok(!err.message.includes(bad));
          return true;
        },
      );
    }
  }

  assert.equal(config({ ...baseEnv, MISSKEY_TOKEN: "" }).misskeyToken, "");
  assert.equal(config({ ...baseEnv, MISSKEY_TOKEN: undefined }).misskeyToken, "");
  for (const bad of [
    "   ",
    " tok-leak-xyz",
    "tok-leak-xyz ",
    "tok-leak-xyz\n",
    "tok\u0007leak-xyz",
    "a b",
    "a\u009bb",
    "a\u2028b",
    "a\u2029b",
    "秘密",
  ]) {
    assert.throws(
      () => config({ ...baseEnv, MISSKEY_TOKEN: bad }),
      (err) => {
        assert.equal(err.message, "invalid MISSKEY_TOKEN");
        assert.ok(!err.message.includes("tok-leak-xyz"));
        assert.ok(!err.message.includes(bad));
        return true;
      },
    );
  }

  const errors = [];
  const errMock = mock.method(console, "error", (msg) => errors.push(String(msg)));
  try {
    const res = await post(notePayload(), {
      ...baseEnv,
      GROKBOT_WEBHOOK_SECRET: "super-secret-leak\n",
    });
    assert.equal(res.status, 500);
    const body = await res.text();
    assert.equal(body, "server misconfigured");
    assert.ok(!body.includes("super-secret-leak"));
    assert.equal(errors.length, 1);
    const parsed = JSON.parse(errors[0]);
    assert.equal(parsed.error, "invalid-config");
    assert.equal(parsed.detail, "invalid GROKBOT_WEBHOOK_SECRET");
    assert.ok(!errors[0].includes("super-secret-leak"));
  } finally {
    errMock.mock.restore();
  }
});

test("processNoteEvent masks raw secrets and Bearer tokens in error logs on invalid header exceptions", async () => {
  const warns = [];
  const warnMock = mock.method(console, "warn", (msg) => warns.push(String(msg)));
  globalThis.fetch = async (_url, init) => {
    new Headers(init.headers);
    return new Response("ok", { status: 200 });
  };
  try {
    const badGrokCfg = {
      ...config(baseEnv),
      grokbSecret: "grok-leak-value\nnext",
    };
    const grokRes = await processNoteEvent(
      badGrokCfg,
      JSON.parse(notePayload({ id: "mask-grok" })),
      { waitUntil() {} },
    );
    assert.equal(grokRes.status, 502);

    const badMsCfg = {
      ...config({ ...baseEnv, ALLOW_MUTUAL_FOLLOWS: "true" }),
      misskeyToken: "ms-leak-value\nnext",
    };
    const msRes = await processNoteEvent(
      badMsCfg,
      JSON.parse(notePayload({ user: stranger, id: "mask-ms" })),
      { waitUntil() {} },
    );
    assert.equal(msRes.status, 503);

    globalThis.fetch = async () => {
      throw new Error("upstream failed with Authorization: Bearer raw-bearer-token-999");
    };
    const bearerRes = await processNoteEvent(
      config(baseEnv),
      JSON.parse(notePayload({ id: "mask-bearer" })),
      { waitUntil() {} },
    );
    assert.equal(bearerRes.status, 502);

    assert.equal(warns.length, 3);
    for (const w of warns) {
      assert.ok(!w.includes("grok-leak-value"), w);
      assert.ok(!w.includes("ms-leak-value"), w);
      assert.ok(!w.includes("raw-bearer-token-999"), w);
    }
    assert.ok(warns[2].includes("Bearer [REDACTED]"));
  } finally {
    warnMock.mock.restore();
  }
});

test("forwardToGrokBot returns HTTP 504 on timeout and budgets timeout within 4.5s webhook deadline", async () => {
  for (const errName of ["TimeoutError", "AbortError"]) {
    const kv = fakeKv();
    const env = {
      ...baseEnv,
      ALLOW_MUTUAL_FOLLOWS: "true",
      MISSKEY_TOKEN: "ms-token",
      RATE_LIMIT: kv,
    };
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), init });
      if (String(url).endsWith("/users/relation")) {
        return Response.json([{ isFollowing: true, isFollowed: true }]);
      }
      throw new DOMException("timed out", errName);
    };

    const res = await post(notePayload({ user: stranger, id: `to-${errName}` }), env);
    assert.equal(res.status, 504);
    assert.deepEqual(await res.json(), { ok: false, forwarded: false, upstreamStatus: 504 });
    assert.equal(kv._data.get(`seen-note:to-${errName}`), undefined);
    assert.equal(kv._data.get(dailyRateKey(stranger.id)), undefined);
  }

  let currentNow = Date.parse("2026-12-27T10:00:00.000Z");
  const nowMock = mock.method(Date, "now", () => currentNow);
  const timeouts = [];
  const timeoutMock = mock.method(AbortSignal, "timeout", (ms) => {
    timeouts.push(ms);
    return new AbortController().signal;
  });
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/users/relation")) {
      currentNow += 1_400;
      return Response.json([{ isFollowing: true, isFollowed: true }]);
    }
    return new Response("ok", { status: 200 });
  };
  try {
    const env = {
      ...baseEnv,
      ALLOW_MUTUAL_FOLLOWS: "true",
      MISSKEY_TOKEN: "ms-token",
    };
    const res = await post(notePayload({ user: stranger, id: "budget-1" }), env);
    assert.equal(res.status, 200);
    assert.deepEqual(timeouts, [1_500, 3_100]);

    timeouts.length = 0;
    globalThis.fetch = async (url) => {
      if (String(url).endsWith("/users/relation")) {
        currentNow += 4_200;
        return Response.json([{ isFollowing: true, isFollowed: true }]);
      }
      return new Response("ok", { status: 200 });
    };
    const tightRes = await post(notePayload({ user: stranger, id: "budget-tight" }), env);
    assert.equal(tightRes.status, 200);
    assert.deepEqual(timeouts, [1_500, 300]);

    for (const elapsedMs of [4_500, 4_700]) {
      timeouts.length = 0;
      calls = [];
      const warns = [];
      const warnMock = mock.method(console, "warn", (msg) => warns.push(String(msg)));
      const kv = fakeKv();
      const kvEnv = { ...env, RATE_LIMIT: kv };
      const noteId = `budget-exceeded-${elapsedMs}`;
      globalThis.fetch = async (url, init) => {
        calls.push({ url: String(url), init });
        if (String(url).endsWith("/users/relation")) {
          currentNow += elapsedMs;
          return Response.json([{ isFollowing: true, isFollowed: true }]);
        }
        return new Response("ok", { status: 200 });
      };
      try {
        const exceededRes = await post(notePayload({ user: stranger, id: noteId }), kvEnv);
        assert.equal(exceededRes.status, 504);
        assert.deepEqual(await exceededRes.json(), {
          ok: false,
          forwarded: false,
          upstreamStatus: 504,
        });
        assert.deepEqual(timeouts, [1_500]);
        assert.equal(calls.filter((c) => c.url === env.GROKBOT_WEBHOOK_URL).length, 0);
        assert.ok(
          warns.some((w) => {
            const parsed = JSON.parse(w);
            return (
              parsed.error === "grokb-forward-failed" &&
              parsed.detail === "webhook deadline exceeded before forward"
            );
          }),
        );
        assert.equal(kv._data.get(`seen-note:${noteId}`), undefined);
        assert.equal(kv._data.get(dailyRateKey(stranger.id, currentNow)), undefined);
        assert.equal(await hasDailySlot(kv, stranger.id, currentNow), true);
      } finally {
        warnMock.mock.restore();
      }
    }

    timeouts.length = 0;
    calls = [];
    const warns = [];
    const warnMock = mock.method(console, "warn", (msg) => warns.push(String(msg)));
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), init });
      return new Response("ok", { status: 200 });
    };
    const bodyBytes = new TextEncoder().encode(notePayload({ id: "budget-body-delay" }));
    let bodySent = false;
    const slowBodyStream = new ReadableStream({
      pull(controller) {
        if (!bodySent) {
          bodySent = true;
          currentNow += 4_500;
          controller.enqueue(bodyBytes);
        } else {
          controller.close();
        }
      },
    });
    try {
      const slowBodyRes = await worker.fetch(
        new Request("https://relay.example.com/", {
          method: "POST",
          headers: { "X-Misskey-Hook-Secret": "hook-secret", "Content-Type": "application/json" },
          body: slowBodyStream,
          duplex: "half",
        }),
        baseEnv,
        { waitUntil() {} },
      );
      assert.equal(slowBodyRes.status, 504);
      assert.equal(calls.length, 0);
      assert.deepEqual(timeouts, []);
    } finally {
      warnMock.mock.restore();
    }
  } finally {
    timeoutMock.mock.restore();
    nowMock.mock.restore();
  }
});

test("real-timer KV read delay and slow upstream stay under 5s Misskey webhook limit with HTTP 504", async () => {
  const inner = fakeKv();
  let delayed = false;
  let upstreamAttempt = 0;
  const slowReadKv = {
    async get(key, type) {
      if (!delayed) {
        delayed = true;
        await new Promise((resolve) => setTimeout(resolve, 4_200));
      }
      return inner.get(key, type);
    },
    async put(key, value, opts) {
      if (key.startsWith("note-cancel:")) {
        await new Promise((resolve) => setTimeout(resolve, 700));
      }
      return inner.put(key, value, opts);
    },
    delete: (key) => inner.delete(key),
  };

  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    upstreamAttempt += 1;
    if (upstreamAttempt > 1) {
      return new Response("ok", { status: 200 });
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(new Response("ok", { status: 200 })), 1_800);
      if (init?.signal) {
        if (init.signal.aborted) {
          clearTimeout(timer);
          reject(init.signal.reason);
          return;
        }
        init.signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(init.signal.reason);
          },
          { once: true },
        );
      }
    });
  };

  const waitUntilPromises = [];
  const ctx = {
    waitUntil(p) {
      waitUntilPromises.push(p);
    },
  };
  const env = { ...baseEnv, RATE_LIMIT: slowReadKv };
  const started = Date.now();
  const res = await worker.fetch(
    new Request("https://relay.example.com/", {
      method: "POST",
      headers: { "X-Misskey-Hook-Secret": "hook-secret", "Content-Type": "application/json" },
      body: notePayload({ id: "real-timer-504" }),
    }),
    env,
    ctx,
  );
  const elapsed = Date.now() - started;

  assert.equal(res.status, 504);
  assert.deepEqual(await res.json(), { ok: false, forwarded: false, upstreamStatus: 504 });
  assert.ok(elapsed < 5_000, `expected < 5000ms, got ${elapsed}ms`);
  assert.equal(waitUntilPromises.length, 1);
  assert.equal(inner._data.get("seen-note:real-timer-504"), undefined);

  await Promise.all(waitUntilPromises);
  assert.equal(
    [...inner._data.keys()].some((k) => k.startsWith("note-cancel:real-timer-504:")),
    true,
  );

  const retry = await post(notePayload({ id: "real-timer-504" }), env);
  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.json(), { ok: true, forwarded: true, upstreamStatus: 200 });
  assert.equal(inner._data.get("seen-note:real-timer-504"), "1");
});

test("owner notifications fail open on KV daily write limit 429 and worker subrequest errors while mutual rate limit returns HTTP 503", async () => {
  const storageErrors = [
    new Error("429 Too Many Requests: daily write limit exceeded"),
    new Error("429 Too Many Requests: write limit per day"),
    new Error("429 Too Many Requests"),
    new Error("Too many API requests by single worker invocation"),
  ];
  for (let i = 0; i < storageErrors.length; i += 1) {
    const err = storageErrors[i];
    const warns = [];
    const warnMock = mock.method(console, "warn", (msg) => warns.push(String(msg)));
    const failingPutKv = {
      async get() {
        return null;
      },
      async put() {
        throw err;
      },
      async delete() {},
    };

    try {
      const ownerRes = await post(notePayload({ id: `owner-kv-err-${i}` }), {
        ...baseEnv,
        RATE_LIMIT: failingPutKv,
      });
      assert.equal(ownerRes.status, 200);
      assert.deepEqual(await ownerRes.json(), { ok: true, forwarded: true, upstreamStatus: 200 });
      assert.ok(warns.some((w) => w.includes("dedup-storage-write")));

      const mutualEnv = {
        ...baseEnv,
        ALLOW_MUTUAL_FOLLOWS: "true",
        MISSKEY_TOKEN: "ms-token",
        RATE_LIMIT: failingPutKv,
      };
      const mutualRes = await post(
        notePayload({ user: stranger, id: `mutual-kv-err-${i}` }),
        mutualEnv,
      );
      assert.equal(mutualRes.status, 503);
      assert.equal(await mutualRes.text(), "rate limit check unavailable");

      const auth = await authorizeActor(stranger, config(mutualEnv));
      assert.deepEqual(auth, {
        allowed: false,
        reason: "rate-limit-unavailable",
        status: 503,
      });
      assert.equal(await takeDailySlot(failingPutKv, stranger.id), false);
    } finally {
      warnMock.mock.restore();
    }
  }

  const failingGetKv = {
    async get() {
      throw new Error("KV 503 Service Unavailable");
    },
    async put() {},
    async delete() {},
  };
  const mutual503Env = {
    ...baseEnv,
    ALLOW_MUTUAL_FOLLOWS: "true",
    MISSKEY_TOKEN: "ms-token",
    RATE_LIMIT: failingGetKv,
  };
  const res503 = await post(notePayload({ user: stranger, id: "mutual-kv-get-503" }), mutual503Env);
  assert.equal(res503.status, 503);
  assert.equal(await res503.text(), "rate limit check unavailable");
  assert.deepEqual(await authorizeActor(stranger, config(mutual503Env)), {
    allowed: false,
    reason: "rate-limit-unavailable",
    status: 503,
  });

  for (const sameKeyErr of [
    "429 Too Many Requests: 1 write per second",
    "429 Too Many Requests: 1 write per second exceeded on same key",
  ]) {
    const warns = [];
    const warnMock = mock.method(console, "warn", (msg) => warns.push(String(msg)));
    try {
      const throttledOnlyKv = {
        async get() {
          return null;
        },
        async put() {
          throw new Error(sameKeyErr);
        },
        async delete() {},
      };
      const throttledRes = await post(notePayload({ id: `owner-same-key-429-${sameKeyErr.length}` }), {
        ...baseEnv,
        RATE_LIMIT: throttledOnlyKv,
      });
      assert.deepEqual(await throttledRes.json(), {
        ok: true,
        ignored: true,
        reason: "duplicate-note",
      });
      assert.ok(warns.some((w) => w.includes("dedup-write-throttled")));
    } finally {
      warnMock.mock.restore();
    }
  }

  const inner = fakeKv();
  const collideUser = { id: "same-key-exceeded-u", username: "skeu", host: null, isBot: false };
  const collideKey = dailyRateKey(collideUser.id);
  let collidedOnce = false;
  const collideKv = {
    get: (k, t) => inner.get(k, t),
    async put(k, v, opts) {
      if (!collidedOnce && k === `quota-claim:${collideKey}:1`) {
        collidedOnce = true;
        throw new Error("429 Too Many Requests: 1 write per second exceeded on same key");
      }
      return inner.put(k, v, opts);
    },
    delete: (k) => inner.delete(k),
  };
  const collideRes = await post(notePayload({ user: collideUser, id: "same-key-exceeded-q" }), {
    ...baseEnv,
    ALLOW_MUTUAL_FOLLOWS: "true",
    MISSKEY_TOKEN: "ms-token",
    RATE_LIMIT: collideKv,
  });
  assert.equal(collidedOnce, true);
  assert.equal(collideRes.status, 200);
  assert.deepEqual(await collideRes.json(), { ok: true, forwarded: true, upstreamStatus: 200 });
  assert.ok(inner._data.has(`quota-claim:${collideKey}:2`));
});

test("claimNote and quota inspection use Cloudflare KV bulk array get returning a Map", async () => {
  const data = new Map();
  const getCalls = [];
  const bulkKv = {
    async get(keyOrKeys, type) {
      getCalls.push(keyOrKeys);
      if (Array.isArray(keyOrKeys)) {
        const result = new Map();
        for (const k of keyOrKeys) {
          const v = data.get(k);
          result.set(k, v == null ? null : type === "json" ? v : String(v));
        }
        return result;
      }
      const v = data.get(keyOrKeys);
      if (v == null) return null;
      return type === "json" ? v : String(v);
    },
    async put(key, value) {
      data.set(key, value);
    },
    async delete(key) {
      data.delete(key);
    },
  };

  const ownerRes = await post(notePayload({ id: "bulk-1" }), {
    ...baseEnv,
    RATE_LIMIT: bulkKv,
  });
  assert.equal(ownerRes.status, 200);
  assert.equal(getCalls.length, 1);
  assert.ok(Array.isArray(getCalls[0]));
  assert.equal(getCalls[0].length, 33);
  assert.equal(getCalls[0][0], "seen-note:bulk-1");
  assert.equal(getCalls[0][1], "note-claim:bulk-1:1");
  assert.equal(getCalls[0][32], "note-claim:bulk-1:32");

  getCalls.length = 0;
  data.set("note-claim:bulk-2:1", "old-1");
  data.set("note-claim:bulk-2:2", "old-2");
  data.set("note-cancel:bulk-2:old-1", "1");
  data.set("note-cancel:bulk-2:old-2", "1");
  const ownerRes2 = await post(notePayload({ id: "bulk-2" }), {
    ...baseEnv,
    RATE_LIMIT: bulkKv,
  });
  assert.equal(ownerRes2.status, 200);
  assert.equal(getCalls.length, 2);
  assert.equal(getCalls[0].length, 33);
  assert.deepEqual(getCalls[1], ["note-cancel:bulk-2:old-1", "note-cancel:bulk-2:old-2"]);

  getCalls.length = 0;
  const bulkUser = { id: "bulk-mutual-user", username: "bulkm", host: null, isBot: false };
  const mutualRes = await post(notePayload({ user: bulkUser, id: "bulk-mutual-1" }), {
    ...baseEnv,
    ALLOW_MUTUAL_FOLLOWS: "true",
    MISSKEY_TOKEN: "ms-token",
    RATE_LIMIT: bulkKv,
  });
  assert.equal(mutualRes.status, 200);
  assert.ok(getCalls.length >= 3);
  assert.ok(getCalls.every((arg) => Array.isArray(arg)));
  assert.ok(getCalls.some((arg) => arg.length === 33));
  assert.ok(getCalls.some((arg) => arg.length === 3));
  assert.ok(getCalls.some((arg) => arg.length === 4));
  assert.ok(getCalls.some((arg) => arg.length === 2));

  getCalls.length = 0;
  const ckptKey = dailyRateKey("bulk-ckpt-user");
  data.set(`quota-ckpt:${ckptKey}:0`, "2:0:ledger-1");
  data.set(`quota-ckpt:${ckptKey}:1`, "3:0:ledger-1");
  assert.equal(await hasDailySlot(bulkKv, "bulk-ckpt-user"), true);
  assert.ok(getCalls.every((arg) => Array.isArray(arg)));
  assert.ok(getCalls.some((arg) => arg.length === 8));
});

test("rejects payloads over 64KB via Content-Length and streaming body, and accepts POST /webhook", async () => {
  const clRes = await worker.fetch(
    new Request("https://relay.example.com/", {
      method: "POST",
      headers: {
        "X-Misskey-Hook-Secret": "hook-secret",
        "Content-Type": "application/json",
        "Content-Length": String(64 * 1024 + 1),
      },
      body: "{}",
    }),
    baseEnv,
    { waitUntil() {} },
  );
  assert.equal(clRes.status, 413);

  const chunk = new Uint8Array(16 * 1024).fill(0x61);
  let chunksSent = 0;
  const bigStream = new ReadableStream({
    pull(controller) {
      if (chunksSent < 5) {
        chunksSent += 1;
        controller.enqueue(chunk);
      } else {
        controller.close();
      }
    },
  });
  const streamRes = await worker.fetch(
    new Request("https://relay.example.com/", {
      method: "POST",
      headers: {
        "X-Misskey-Hook-Secret": "hook-secret",
        "Content-Type": "application/json",
      },
      body: bigStream,
      duplex: "half",
    }),
    baseEnv,
    { waitUntil() {} },
  );
  assert.equal(streamRes.status, 413);
  assert.equal(calls.length, 0);

  const webhookRes = await worker.fetch(
    new Request("https://relay.example.com/webhook", {
      method: "POST",
      headers: {
        "X-Misskey-Hook-Secret": "hook-secret",
        "Content-Type": "application/json",
      },
      body: notePayload({ id: "webhook-path-1" }),
    }),
    baseEnv,
    { waitUntil() {} },
  );
  assert.equal(webhookRes.status, 200);
  assert.deepEqual(await webhookRes.json(), { ok: true, forwarded: true, upstreamStatus: 200 });
  assert.equal(calls.length, 1);
});

test("recovery retry after quota-base read failure or simultaneous quota-claim and note-cancel write failures is forwarded instead of duplicate-note", async () => {
  const readUser = { id: "recover-read-u", username: "recread", host: null, isBot: false };
  const readInner = fakeKv();
  let failQuotaBaseRead = true;
  const readOutageKv = {
    async get(key, type) {
      if (failQuotaBaseRead) {
        const keys = Array.isArray(key) ? key : [key];
        if (keys.some((k) => k.startsWith("quota-base:"))) {
          throw new Error("KV 503 offline on quota-base read");
        }
      }
      return readInner.get(key, type);
    },
    put: (k, v, opts) => readInner.put(k, v, opts),
    delete: (k) => readInner.delete(k),
  };
  const readEnv = {
    ...baseEnv,
    ALLOW_MUTUAL_FOLLOWS: "true",
    MISSKEY_TOKEN: "ms-token",
    RATE_LIMIT: readOutageKv,
  };

  const firstRead503 = await post(notePayload({ user: readUser, id: "outage-read-1" }), readEnv);
  assert.equal(firstRead503.status, 503);
  assert.equal(await firstRead503.text(), "rate limit check unavailable");
  assert.equal(
    [...readInner._data.keys()].some((k) => k.startsWith("note-claim:outage-read-1:")),
    false,
  );
  assert.equal(calls.filter((c) => c.url === baseEnv.GROKBOT_WEBHOOK_URL).length, 0);

  failQuotaBaseRead = false;
  const recoveredRead = await post(notePayload({ user: readUser, id: "outage-read-1" }), readEnv);
  assert.equal(recoveredRead.status, 200);
  assert.deepEqual(await recoveredRead.json(), { ok: true, forwarded: true, upstreamStatus: 200 });
  assert.equal(readInner._data.get(dailyRateKey(readUser.id)), "1");

  const limitedUser = { id: "precheck-limited-u", username: "prelim", host: null, isBot: false };
  const limitedKv = fakeKv();
  await limitedKv.put(dailyRateKey(limitedUser.id), "10");
  const limitedRes = await post(notePayload({ user: limitedUser, id: "precheck-limited-1" }), {
    ...baseEnv,
    ALLOW_MUTUAL_FOLLOWS: "true",
    MISSKEY_TOKEN: "ms-token",
    RATE_LIMIT: limitedKv,
  });
  assert.deepEqual(await limitedRes.json(), { ok: true, ignored: true, reason: "rate-limited" });
  assert.equal(
    [...limitedKv._data.keys()].some((k) => k.startsWith("note-claim:precheck-limited-1:")),
    false,
  );

  const writeUser = { id: "recover-write-u", username: "recwrite", host: null, isBot: false };
  const writeInner = fakeKv();
  let failQuotaAndCancelPuts = true;
  const writeOutageKv = {
    get: (k, t) => writeInner.get(k, t),
    async put(k, v, opts) {
      if (
        failQuotaAndCancelPuts &&
        (k.startsWith("quota-claim:") || k.startsWith("note-cancel:"))
      ) {
        throw new Error("KV 503 offline on write");
      }
      return writeInner.put(k, v, opts);
    },
    delete: (k) => writeInner.delete(k),
  };
  const writeEnv = {
    ...baseEnv,
    ALLOW_MUTUAL_FOLLOWS: "true",
    MISSKEY_TOKEN: "ms-token",
    RATE_LIMIT: writeOutageKv,
  };

  calls = [];
  const firstWrite503 = await post(notePayload({ user: writeUser, id: "outage-write-1" }), writeEnv);
  assert.equal(firstWrite503.status, 503);
  assert.equal(await firstWrite503.text(), "rate limit check unavailable");
  assert.equal(writeInner._data.has("note-claim:outage-write-1:1"), true);
  assert.equal(calls.filter((c) => c.url === baseEnv.GROKBOT_WEBHOOK_URL).length, 0);

  failQuotaAndCancelPuts = false;
  const recoveredWrite = await post(
    notePayload({ user: writeUser, id: "outage-write-1" }),
    writeEnv,
  );
  assert.equal(recoveredWrite.status, 200);
  assert.deepEqual(await recoveredWrite.json(), { ok: true, forwarded: true, upstreamStatus: 200 });
  assert.equal(calls.filter((c) => c.url === baseEnv.GROKBOT_WEBHOOK_URL).length, 1);
  assert.equal(writeInner._data.has("note-claim:outage-write-1:2"), true);
  assert.equal(writeInner._data.get(dailyRateKey(writeUser.id)), "1");

  let currentNow = Date.parse("2026-12-27T10:00:00.000Z");
  const nowMock = mock.method(Date, "now", () => currentNow);
  try {
    const sameMsUser = {
      id: "recover-throttle-same-ms-u",
      username: "recthr0",
      host: null,
      isBot: false,
    };
    const sameMsInner = throttledKv(() => currentNow);
    let failSameMs = true;
    const sameMsKv = {
      get: (k, t) => sameMsInner.get(k, t),
      async put(k, v, opts) {
        if (failSameMs && (k.startsWith("quota-claim:") || k.startsWith("note-cancel:"))) {
          throw new Error("KV 503 offline on throttled write");
        }
        return sameMsInner.put(k, v, opts);
      },
      delete: (k) => sameMsInner.delete(k),
    };
    const sameMsEnv = {
      ...baseEnv,
      ALLOW_MUTUAL_FOLLOWS: "true",
      MISSKEY_TOKEN: "ms-token",
      RATE_LIMIT: sameMsKv,
    };

    calls = [];
    const sameMs503 = await post(
      notePayload({ user: sameMsUser, id: "outage-throttle-same-ms" }),
      sameMsEnv,
    );
    assert.equal(sameMs503.status, 503);
    assert.equal(sameMsInner._data.has("note-claim:outage-throttle-same-ms:1"), true);
    assert.equal(
      [...sameMsInner._data.keys()].some((k) => k.startsWith("note-cancel:outage-throttle-same-ms:")),
      false,
    );
    assert.equal(calls.filter((c) => c.url === baseEnv.GROKBOT_WEBHOOK_URL).length, 0);

    failSameMs = false;
    const sameMsRecovered = await post(
      notePayload({ user: sameMsUser, id: "outage-throttle-same-ms" }),
      sameMsEnv,
    );
    assert.equal(sameMsRecovered.status, 200);
    assert.deepEqual(await sameMsRecovered.json(), {
      ok: true,
      forwarded: true,
      upstreamStatus: 200,
    });
    assert.equal(calls.filter((c) => c.url === baseEnv.GROKBOT_WEBHOOK_URL).length, 1);
    assert.equal(sameMsInner._data.get(dailyRateKey(sameMsUser.id, currentNow)), "1");
    assert.equal(sameMsInner._data.get("seen-note:outage-throttle-same-ms"), "1");

    const sameMsDup = await post(
      notePayload({ user: sameMsUser, id: "outage-throttle-same-ms" }),
      sameMsEnv,
    );
    assert.deepEqual(await sameMsDup.json(), { ok: true, ignored: true, reason: "duplicate-note" });

    const crossUser = {
      id: "recover-throttle-cross-u",
      username: "recthr1",
      host: null,
      isBot: false,
    };
    const crossInner = throttledKv(() => currentNow);
    let failCross = true;
    const crossKv = {
      get: (k, t) => crossInner.get(k, t),
      async put(k, v, opts) {
        if (failCross && (k.startsWith("quota-claim:") || k.startsWith("note-cancel:"))) {
          throw new Error("KV 503 offline on cross-isolate throttled write");
        }
        return crossInner.put(k, v, opts);
      },
      delete: (k) => crossInner.delete(k),
    };
    const crossEnv = {
      ...baseEnv,
      ALLOW_MUTUAL_FOLLOWS: "true",
      MISSKEY_TOKEN: "ms-token",
      RATE_LIMIT: crossKv,
    };
    const workerA = (await import("../src/worker.js?outage-throttle-a")).default;
    const workerB = (await import("../src/worker.js?outage-throttle-b")).default;
    const makeCrossReq = (id) =>
      new Request("https://relay.example.com/", {
        method: "POST",
        headers: { "X-Misskey-Hook-Secret": "hook-secret", "Content-Type": "application/json" },
        body: notePayload({ user: crossUser, id }),
      });

    calls = [];
    const cross503 = await workerA.fetch(makeCrossReq("outage-throttle-cross"), crossEnv, {
      waitUntil() {},
    });
    assert.equal(cross503.status, 503);
    const crossSlot1Value = crossInner._data.get("note-claim:outage-throttle-cross:1");
    assert.ok(crossSlot1Value);
    assert.equal(calls.filter((c) => c.url === baseEnv.GROKBOT_WEBHOOK_URL).length, 0);

    failCross = false;
    currentNow += 1_100;
    const crossTooEarly1 = await workerB.fetch(makeCrossReq("outage-throttle-cross"), crossEnv, {
      waitUntil() {},
    });
    assert.deepEqual(await crossTooEarly1.json(), {
      ok: true,
      ignored: true,
      reason: "duplicate-note",
    });

    currentNow += 3_300;
    const crossTooEarly2 = await workerB.fetch(makeCrossReq("outage-throttle-cross"), crossEnv, {
      waitUntil() {},
    });
    assert.deepEqual(await crossTooEarly2.json(), {
      ok: true,
      ignored: true,
      reason: "duplicate-note",
    });
    assert.equal(calls.filter((c) => c.url === baseEnv.GROKBOT_WEBHOOK_URL).length, 0);

    currentNow += 600;
    const crossRecovered = await workerB.fetch(makeCrossReq("outage-throttle-cross"), crossEnv, {
      waitUntil() {},
    });
    assert.equal(crossRecovered.status, 200);
    assert.deepEqual(await crossRecovered.json(), {
      ok: true,
      forwarded: true,
      upstreamStatus: 200,
    });
    assert.equal(calls.filter((c) => c.url === baseEnv.GROKBOT_WEBHOOK_URL).length, 1);
    assert.equal(crossInner._data.get("note-claim:outage-throttle-cross:1"), crossSlot1Value);
    assert.equal(crossInner._data.has("note-claim:outage-throttle-cross:2"), true);
    assert.equal(crossInner._data.get(dailyRateKey(crossUser.id, currentNow)), "1");
    assert.equal(crossInner._data.get("seen-note:outage-throttle-cross"), "1");

    const crossDup = await workerB.fetch(makeCrossReq("outage-throttle-cross"), crossEnv, {
      waitUntil() {},
    });
    assert.deepEqual(await crossDup.json(), { ok: true, ignored: true, reason: "duplicate-note" });

    let notifyLiveStarted;
    const liveStarted = new Promise((resolve) => {
      notifyLiveStarted = resolve;
    });
    let releaseLive;
    const holdLive = new Promise((resolve) => {
      releaseLive = resolve;
    });
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), init });
      if (String(url).endsWith("/users/relation")) {
        return Response.json([{ isFollowing: true, isFollowed: true }]);
      }
      notifyLiveStarted();
      await holdLive;
      return new Response("ok", { status: 200 });
    };
    try {
      calls = [];
      currentNow += 1_000;
      const pendingLive = workerA.fetch(makeCrossReq("live-mutual-slow"), crossEnv, {
        waitUntil() {},
      });
      await liveStarted;
      currentNow += 1_500;
      const liveDupEarly = await workerB.fetch(makeCrossReq("live-mutual-slow"), crossEnv, {
        waitUntil() {},
      });
      assert.deepEqual(await liveDupEarly.json(), {
        ok: true,
        ignored: true,
        reason: "duplicate-note",
      });
      currentNow += 4_000;
      const liveDupLate = await workerB.fetch(makeCrossReq("live-mutual-slow"), crossEnv, {
        waitUntil() {},
      });
      assert.deepEqual(await liveDupLate.json(), {
        ok: true,
        ignored: true,
        reason: "duplicate-note",
      });
      releaseLive();
      const liveDone = await pendingLive;
      assert.deepEqual(await liveDone.json(), {
        ok: true,
        forwarded: true,
        upstreamStatus: 200,
      });
      assert.equal(calls.filter((c) => c.url === baseEnv.GROKBOT_WEBHOOK_URL).length, 1);
    } finally {
      globalThis.fetch = origFetch;
    }
  } finally {
    nowMock.mock.restore();
  }
});

test("17th recovery retry succeeds after 16 consecutive 503 and 502 failures on the same note", async () => {
  const user = { id: "retry-17-u", username: "retry17", host: null, isBot: false };
  const inner = fakeKv();
  let failQuotaClaim = false;
  const kv = {
    get: (k, t) => inner.get(k, t),
    async put(k, v, opts) {
      if (failQuotaClaim && k.startsWith("quota-claim:")) {
        throw new Error("KV 503 temporary write failure");
      }
      return inner.put(k, v, opts);
    },
    delete: (k) => inner.delete(k),
  };
  const env = {
    ...baseEnv,
    ALLOW_MUTUAL_FOLLOWS: "true",
    MISSKEY_TOKEN: "ms-token",
    RATE_LIMIT: kv,
  };

  for (let i = 0; i < 8; i += 1) {
    failQuotaClaim = true;
    const res = await post(notePayload({ user, id: "retry-17-note" }), env);
    assert.equal(res.status, 503);
  }
  failQuotaClaim = false;
  grokStatus = 502;
  for (let i = 0; i < 8; i += 1) {
    const res = await post(notePayload({ user, id: "retry-17-note" }), env);
    assert.equal(res.status, 502);
  }

  for (let slot = 1; slot <= 16; slot += 1) {
    assert.ok(inner._data.has(`note-claim:retry-17-note:${slot}`), `slot ${slot} occupied`);
  }
  const slot1Before = inner._data.get("note-claim:retry-17-note:1");

  grokStatus = 200;
  calls = [];
  const recovered = await post(notePayload({ user, id: "retry-17-note" }), env);
  assert.equal(recovered.status, 200);
  assert.deepEqual(await recovered.json(), { ok: true, forwarded: true, upstreamStatus: 200 });
  assert.equal(calls.filter((c) => c.url === baseEnv.GROKBOT_WEBHOOK_URL).length, 1);
  assert.equal(inner._data.get("note-claim:retry-17-note:1"), slot1Before);
  assert.equal(inner._data.has("note-claim:retry-17-note:17"), true);

  const dup = await post(notePayload({ user, id: "retry-17-note" }), env);
  assert.deepEqual(await dup.json(), { ok: true, ignored: true, reason: "duplicate-note" });
  assert.equal(calls.filter((c) => c.url === baseEnv.GROKBOT_WEBHOOK_URL).length, 1);
});

test("quota-done write failure after successful forward still returns 200 and deduplicates retries", async () => {
  const user = { id: "done-fail-u", username: "donefail", host: null, isBot: false };
  const inner = fakeKv();
  const kv = {
    get: (k, t) => inner.get(k, t),
    async put(k, v, opts) {
      if (k.startsWith("quota-done:")) {
        throw new Error("KV 503 quota-done failed");
      }
      return inner.put(k, v, opts);
    },
    delete: (k) => inner.delete(k),
  };
  const env = {
    ...baseEnv,
    ALLOW_MUTUAL_FOLLOWS: "true",
    MISSKEY_TOKEN: "ms-token",
    RATE_LIMIT: kv,
  };

  calls = [];
  const first = await post(notePayload({ user, id: "done-fail-note" }), env);
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { ok: true, forwarded: true, upstreamStatus: 200 });
  assert.equal(calls.filter((c) => c.url === baseEnv.GROKBOT_WEBHOOK_URL).length, 1);

  const retry = await post(notePayload({ user, id: "done-fail-note" }), env);
  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.json(), { ok: true, ignored: true, reason: "duplicate-note" });
  assert.equal(calls.filter((c) => c.url === baseEnv.GROKBOT_WEBHOOK_URL).length, 1);
});

test("masks MISSKEY_TOKEN, GROKBOT_WEBHOOK_URL, and URL credentials across KV and fetch error logs", async () => {
  const secretToken = "ms-super-secret-token-777";
  const secretRoutineId = "rt_secret_routine_98765";
  const secretWebhookUrl = `https://cursor.com/api/webhooks/${secretRoutineId}`;
  const env = {
    ...baseEnv,
    GROKBOT_WEBHOOK_URL: secretWebhookUrl,
    ALLOW_MUTUAL_FOLLOWS: "true",
    MISSKEY_TOKEN: secretToken,
  };

  const warns = [];
  const warnMock = mock.method(console, "warn", (msg) => warns.push(String(msg)));
  try {
    const failGetKv = {
      async get() {
        throw new Error(`KV get failed for token=${secretToken} url=${secretWebhookUrl}`);
      },
      async put() {},
      async delete() {},
    };
    const kvReadMutual = await post(notePayload({ user: stranger, id: "mask-kv-get-mut" }), {
      ...env,
      RATE_LIMIT: failGetKv,
    });
    assert.equal(kvReadMutual.status, 503);

    const kvReadOwner = await post(notePayload({ id: "mask-kv-get-own" }), {
      ...env,
      RATE_LIMIT: failGetKv,
    });
    assert.equal(kvReadOwner.status, 200);

    const failPutKv = {
      async get() {
        return null;
      },
      async put() {
        throw new Error(
          `KV put failed for ${secretToken} and ${encodeURIComponent(secretWebhookUrl)}`,
        );
      },
      async delete() {},
    };
    const kvPutMutual = await post(notePayload({ user: stranger, id: "mask-kv-put-mut" }), {
      ...env,
      RATE_LIMIT: failPutKv,
    });
    assert.equal(kvPutMutual.status, 503);

    const authFail = await authorizeActor(stranger, config({ ...env, RATE_LIMIT: failPutKv }));
    assert.equal(authFail.status, 503);

    const fetchErrors = [
      `connect failed to ${secretWebhookUrl}`,
      `connect failed to https://CURSOR.COM/api/webhooks/${secretRoutineId}?retry=1`,
      `connect failed to https://CURSOR.COM/api/webhooks/${secretRoutineId}: ECONNREFUSED`,
      `proxy error target=${encodeURIComponent(secretWebhookUrl)}`,
      `json error "${secretWebhookUrl.replaceAll("/", "\\/")}"`,
    ];
    for (let i = 0; i < fetchErrors.length; i += 1) {
      globalThis.fetch = async () => {
        throw new Error(fetchErrors[i]);
      };
      const res = await post(notePayload({ id: `mask-fetch-url-${i}` }), env);
      assert.equal(res.status, 502);
    }

    const credKv = {
      async get() {
        throw new Error(
          "KV error Authorization: Bearer raw-public-tok-555 https://kvuser:kvpass-999@kv.example.com/v1",
        );
      },
      async put() {},
      async delete() {},
    };
    assert.equal(await hasDailySlot(credKv, "pub-user"), false);
    assert.equal(await takeDailySlot(credKv, "pub-user"), false);

    assert.ok(warns.length >= 10);
    for (const w of warns) {
      assert.ok(!w.includes(secretToken), w);
      assert.ok(!w.includes(secretRoutineId), w);
      assert.ok(!w.includes(secretWebhookUrl), w);
      assert.ok(!w.includes(encodeURIComponent(secretWebhookUrl)), w);
      assert.ok(!w.includes("raw-public-tok-555"), w);
      assert.ok(!w.includes("kvpass-999"), w);
      assert.ok(!w.includes("kvuser"), w);
    }
    const pubWarns = warns.slice(-2);
    for (const w of pubWarns) {
      assert.ok(w.includes("Bearer [REDACTED]"), w);
      assert.ok(w.includes("https://[REDACTED]@kv.example.com/v1"), w);
    }
  } finally {
    warnMock.mock.restore();
  }
});

test("append-only note claims hold cross-isolate grace for 5s and guard expired claims before forward", async () => {
  let currentNow = Date.parse("2026-12-29T01:00:00.000Z");
  const nowMock = mock.method(Date, "now", () => currentNow);
  const { processNoteEvent: runA } = await import("../src/worker.js?verify-own-a");
  const { processNoteEvent: runB } = await import("../src/worker.js?verify-own-b");
  const { processNoteEvent: runC } = await import("../src/worker.js?verify-own-c");

  try {
    const user1 = { id: "orphan-takeover-u1", username: "ot1", host: null, isBot: false };
    const rateKey1 = dailyRateKey(user1.id, currentNow);
    const inner1 = throttledKv(() => currentNow);
    inner1._data.set(rateKey1, "8");
    let holdA = true;
    const heldA = Promise.withResolvers();
    const releaseA = Promise.withResolvers();
    const deletedKeys1 = [];
    const kv1 = {
      async get(key, type) {
        if (holdA && inner1._data.has("note-claim:orphan-live-1:1")) {
          holdA = false;
          heldA.resolve();
          await releaseA.promise;
        }
        return inner1.get(key, type);
      },
      put: (k, v, opts) => inner1.put(k, v, opts),
      async delete(k) {
        deletedKeys1.push(k);
        return inner1.delete(k);
      },
    };
    const cfg1 = config({
      ...baseEnv,
      ALLOW_MUTUAL_FOLLOWS: "true",
      MISSKEY_TOKEN: "ms-token",
      RATE_LIMIT: kv1,
    });
    const makePayload = (user, id) => ({
      type: "mention",
      body: { note: { id, user, visibility: "public", text: "hi" } },
    });

    calls = [];
    const aPromise = runA(cfg1, makePayload(user1, "orphan-live-1"), { waitUntil() {} });
    await heldA.promise;
    currentNow += 1_100;
    const bEarly1 = await runB(cfg1, makePayload(user1, "orphan-live-1"), { waitUntil() {} });
    assert.equal(bEarly1.status, 200);
    assert.deepEqual(await bEarly1.json(), { ok: true, ignored: true, reason: "duplicate-note" });

    currentNow += 3_000;
    const bEarly2 = await runB(cfg1, makePayload(user1, "orphan-live-1"), { waitUntil() {} });
    assert.equal(bEarly2.status, 200);
    assert.deepEqual(await bEarly2.json(), { ok: true, ignored: true, reason: "duplicate-note" });

    releaseA.resolve();
    const aRes = await aPromise;
    assert.equal(aRes.status, 200);
    assert.deepEqual(await aRes.json(), { ok: true, forwarded: true, upstreamStatus: 200 });
    assert.equal(calls.filter((c) => c.url === baseEnv.GROKBOT_WEBHOOK_URL).length, 1);
    assert.equal(inner1._data.get(rateKey1), "9");
    assert.deepEqual(deletedKeys1, []);

    currentNow += 1_100;
    const tenthRes = await runA(cfg1, makePayload(user1, "orphan-live-next"), { waitUntil() {} });
    assert.equal(tenthRes.status, 200);
    assert.deepEqual(await tenthRes.json(), { ok: true, forwarded: true, upstreamStatus: 200 });

    currentNow += 1_100;
    const eleventhRes = await runA(cfg1, makePayload(user1, "orphan-live-limit"), {
      waitUntil() {},
    });
    assert.deepEqual(await eleventhRes.json(), { ok: true, ignored: true, reason: "rate-limited" });

    const user2 = { id: "orphan-takeover-u2", username: "ot2", host: null, isBot: false };
    const rateKey2 = dailyRateKey(user2.id, currentNow);
    const inner2 = throttledKv(() => currentNow);
    let holdA2 = true;
    const heldA2 = Promise.withResolvers();
    const releaseA2 = Promise.withResolvers();
    const bForwardStarted = Promise.withResolvers();
    const releaseBForward = Promise.withResolvers();
    const deletedKeys2 = [];
    const kv2 = {
      async get(key, type) {
        if (holdA2 && inner2._data.has("note-claim:orphan-inflight:1")) {
          holdA2 = false;
          heldA2.resolve();
          await releaseA2.promise;
        }
        return inner2.get(key, type);
      },
      async put(k, v, opts) {
        if (k.startsWith("note-cancel:orphan-inflight:")) {
          throw new Error("KV 503 note-cancel blocked");
        }
        return inner2.put(k, v, opts);
      },
      async delete(k) {
        deletedKeys2.push(k);
        return inner2.delete(k);
      },
    };
    const cfg2 = config({
      ...baseEnv,
      ALLOW_MUTUAL_FOLLOWS: "true",
      MISSKEY_TOKEN: "ms-token",
      RATE_LIMIT: kv2,
    });
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), init });
      if (String(url).endsWith("/users/relation")) {
        return Response.json([{ isFollowing: true, isFollowed: true }]);
      }
      bForwardStarted.resolve();
      await releaseBForward.promise;
      return new Response("ok", { status: 200 });
    };
    try {
      calls = [];
      const a2Promise = runA(cfg2, makePayload(user2, "orphan-inflight"), { waitUntil() {} });
      await heldA2.promise;
      const slot1Value = inner2._data.get("note-claim:orphan-inflight:1");
      assert.ok(slot1Value);

      currentNow += 5_100;
      const b2Promise = runB(cfg2, makePayload(user2, "orphan-inflight"), { waitUntil() {} });
      await bForwardStarted.promise;
      assert.equal(inner2._data.get("note-claim:orphan-inflight:1"), slot1Value);
      assert.equal(inner2._data.has("note-claim:orphan-inflight:2"), true);

      currentNow += 400;
      releaseA2.resolve();
      const a2Res = await a2Promise;
      assert.equal(a2Res.status, 504);
      assert.deepEqual(await a2Res.json(), { ok: false, forwarded: false, upstreamStatus: 504 });
      assert.deepEqual(deletedKeys2, []);
      assert.equal(inner2._data.get("note-claim:orphan-inflight:1"), slot1Value);
      assert.equal(inner2._data.has("note-claim:orphan-inflight:2"), true);

      const c2Res = await runC(cfg2, makePayload(user2, "orphan-inflight"), { waitUntil() {} });
      assert.deepEqual(await c2Res.json(), { ok: true, ignored: true, reason: "duplicate-note" });

      releaseBForward.resolve();
      const b2Res = await b2Promise;
      assert.deepEqual(await b2Res.json(), { ok: true, forwarded: true, upstreamStatus: 200 });
      assert.equal(calls.filter((c) => c.url === baseEnv.GROKBOT_WEBHOOK_URL).length, 1);
      assert.equal(inner2._data.get(rateKey2), "1");
    } finally {
      globalThis.fetch = origFetch;
    }

    const user3 = { id: "orphan-takeover-u3", username: "ot3", host: null, isBot: false };
    const rateKey3 = dailyRateKey(user3.id, currentNow);
    const inner3 = throttledKv(() => currentNow);
    inner3._data.set(rateKey3, "9");
    let holdA3 = true;
    const heldA3 = Promise.withResolvers();
    const releaseA3 = Promise.withResolvers();
    const kv3 = {
      async get(key, type) {
        if (holdA3 && inner3._data.has("note-claim:orphan-last-slot:1")) {
          holdA3 = false;
          heldA3.resolve();
          await releaseA3.promise;
        }
        return inner3.get(key, type);
      },
      put: (k, v, opts) => inner3.put(k, v, opts),
      delete: (k) => inner3.delete(k),
    };
    const cfg3 = config({
      ...baseEnv,
      ALLOW_MUTUAL_FOLLOWS: "true",
      MISSKEY_TOKEN: "ms-token",
      RATE_LIMIT: kv3,
    });
    calls = [];
    const a3Promise = runA(cfg3, makePayload(user3, "orphan-last-slot"), { waitUntil() {} });
    await heldA3.promise;
    currentNow += 5_100;
    releaseA3.resolve();
    const a3Res = await a3Promise;
    assert.equal(a3Res.status, 504);
    assert.deepEqual(await a3Res.json(), { ok: false, forwarded: false, upstreamStatus: 504 });
    const b3Res = await runB(cfg3, makePayload(user3, "orphan-last-slot"), { waitUntil() {} });
    assert.equal(b3Res.status, 200);
    assert.deepEqual(await b3Res.json(), { ok: true, forwarded: true, upstreamStatus: 200 });
    assert.equal(calls.filter((c) => c.url === baseEnv.GROKBOT_WEBHOOK_URL).length, 1);
    assert.equal(inner3._data.get(rateKey3), "10");
  } finally {
    nowMock.mock.restore();
  }
});

test("releases inFlightNotes immediately on failed 503 with deferred settleWork while keeping it held during deferred 2xx settleWork", async () => {
  let currentNow = Date.parse("2026-12-29T02:00:00.000Z");
  const nowMock = mock.method(Date, "now", () => currentNow);
  const { processNoteEvent: runA } = await import("../src/worker.js?inflight-503-a");

  try {
    const user = { id: "inflight-503-u", username: "if503", host: null, isBot: false };
    const inner = throttledKv(() => currentNow);
    const jobs = [];
    const cancelGate = Promise.withResolvers();
    const retryForwardStarted = Promise.withResolvers();
    const releaseRetryForward = Promise.withResolvers();
    const deletedKeys = [];
    let fail = true;
    const kv = {
      get: (key, type) => inner.get(key, type),
      async put(key, value, opts) {
        if (fail && key.startsWith("quota-claim:")) {
          currentNow += 4_750;
          throw new Error("503");
        }
        if (key.startsWith("note-cancel:")) {
          await cancelGate.promise;
          throw new Error("503");
        }
        return inner.put(key, value, opts);
      },
      async delete(key) {
        deletedKeys.push(key);
        return inner.delete(key);
      },
    };
    const cfg = config({
      ...baseEnv,
      ALLOW_MUTUAL_FOLLOWS: "true",
      MISSKEY_TOKEN: "ms-token",
      RATE_LIMIT: kv,
    });
    const payload = {
      type: "mention",
      body: { note: { id: "retry-503-note", user, visibility: "public", text: "retry me" } },
    };
    const ctx = { waitUntil: (p) => jobs.push(p) };

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), init });
      if (String(url).endsWith("/users/relation")) {
        return Response.json([{ isFollowing: true, isFollowed: true }]);
      }
      retryForwardStarted.resolve();
      await releaseRetryForward.promise;
      return new Response("ok", { status: 200 });
    };

    try {
      calls = [];
      const first = await runA(cfg, payload, ctx);
      assert.equal(first.status, 503);
      assert.equal(jobs.length, 1);
      assert.equal(calls.filter((c) => c.url === baseEnv.GROKBOT_WEBHOOK_URL).length, 0);

      fail = false;
      currentNow += 50;
      const retryPromise = runA(cfg, payload, ctx);
      await retryForwardStarted.promise;

      currentNow += 100;
      cancelGate.resolve();
      await Promise.all(jobs);
      assert.deepEqual(deletedKeys, []);

      const concurrentDup = await runA(cfg, payload, ctx);
      assert.deepEqual(await concurrentDup.json(), {
        ok: true,
        ignored: true,
        reason: "duplicate-note",
      });

      releaseRetryForward.resolve();
      const retry = await retryPromise;
      assert.equal(retry.status, 200);
      assert.deepEqual(await retry.json(), { ok: true, forwarded: true, upstreamStatus: 200 });
      assert.equal(calls.filter((c) => c.url === baseEnv.GROKBOT_WEBHOOK_URL).length, 1);

      const control = await runA(cfg, payload, ctx);
      assert.deepEqual(await control.json(), { ok: true, ignored: true, reason: "duplicate-note" });
      assert.equal(calls.filter((c) => c.url === baseEnv.GROKBOT_WEBHOOK_URL).length, 1);
    } finally {
      globalThis.fetch = origFetch;
    }

    const commitInner = fakeKv();
    const commitJobs = [];
    const seenGate = Promise.withResolvers();
    let delayCommitForward = true;
    const commitKv = {
      get: (k, t) => commitInner.get(k, t),
      async put(k, v, opts) {
        if (k === "seen-note:commit-deferred-note") {
          await seenGate.promise;
        }
        return commitInner.put(k, v, opts);
      },
      delete: (k) => commitInner.delete(k),
    };
    const commitCfg = config({
      ...baseEnv,
      RATE_LIMIT: commitKv,
    });
    const commitPayload = {
      type: "mention",
      body: { note: { id: "commit-deferred-note", user: owner, visibility: "public", text: "ok" } },
    };
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), init });
      if (delayCommitForward) {
        delayCommitForward = false;
        currentNow += 4_750;
      }
      return new Response("ok", { status: 200 });
    };
    try {
      calls = [];
      const okRes = await runA(commitCfg, commitPayload, {
        waitUntil: (p) => commitJobs.push(p),
      });
      assert.equal(okRes.status, 200);
      assert.deepEqual(await okRes.json(), { ok: true, forwarded: true, upstreamStatus: 200 });
      assert.equal(commitJobs.length, 1);

      const dupDuringSettle = await runA(commitCfg, commitPayload, {
        waitUntil: (p) => commitJobs.push(p),
      });
      assert.deepEqual(await dupDuringSettle.json(), {
        ok: true,
        ignored: true,
        reason: "duplicate-note",
      });
      assert.equal(calls.filter((c) => c.url === baseEnv.GROKBOT_WEBHOOK_URL).length, 1);

      seenGate.resolve();
      await Promise.all(commitJobs);

      const dupAfterSettle = await runA(commitCfg, commitPayload, { waitUntil() {} });
      assert.deepEqual(await dupAfterSettle.json(), {
        ok: true,
        ignored: true,
        reason: "duplicate-note",
      });
      assert.equal(calls.filter((c) => c.url === baseEnv.GROKBOT_WEBHOOK_URL).length, 1);
    } finally {
      globalThis.fetch = origFetch;
    }
  } finally {
    nowMock.mock.restore();
  }
});

test("handles all six concurrency cases (live, late, error, miss, delete, last) without double forward or lost last slot", async () => {
  const { processNoteEvent: runA } = await import("../src/worker.js?race6-a");
  const { processNoteEvent: runB } = await import("../src/worker.js?race6-b");
  const origFetch = globalThis.fetch;

  let now = Date.UTC(2026, 11, 29);
  const nowMock = mock.method(Date, "now", () => now);
  try {
    const expected = {
      live: { first: "-", a: "sent", b: "duplicate-note", sent: 1, quota: "9" },
      late: { first: "-", a: "sent", b: "duplicate-note", sent: 1, quota: "9" },
      error: { first: "-", a: "sent", b: "duplicate-note", sent: 1, quota: "9" },
      miss: { first: "-", a: "sent", b: "-", sent: 1, quota: "9" },
      delete: { first: 503, a: "sent", b: "duplicate-note", sent: 1, quota: "9" },
      last: { first: 503, a: "sent", b: "-", sent: 2, quota: "10" },
    };

    for (const id of ["live", "late", "error", "miss", "delete", "last"]) {
      now = Date.UTC(2026, 11, 29);
      let hold = ["live", "late", "error"].includes(id);
      let fail = id === "delete";
      let sent = 0;
      let deletes = 0;
      const key = dailyRateKey(id, now);
      const note = `note-claim:${id}:1`;
      const data = new Map([[key, id === "last" ? "9" : "8"]]);
      const jobs = [];
      const [ready, go, started, finish] = Array.from({ length: 4 }, () => Promise.withResolvers());
      const kv = {
        async get(k) {
          if (hold && data.has(note)) {
            hold = false;
            ready.resolve();
            await go.promise;
          }
          if (Array.isArray(k) && k.length === 2 && k.includes(note)) {
            if (id === "error" && sent) throw new Error("KV 503");
            if (id === "miss") return new Map(k.map((x) => [x, null]));
          }
          return Array.isArray(k) ? new Map(k.map((x) => [x, data.get(x) ?? null])) : (data.get(k) ?? null);
        },
        async put(k, v) {
          if (id === "late" && k === note && data.has(k)) {
            go.resolve();
            await started.promise;
          }
          if (fail && k.startsWith("quota-claim:")) {
            now += 4_790;
            throw new Error("503");
          }
          if (fail && k.startsWith("note-cancel:")) throw new Error("503");
          if (id === "last" && k.startsWith("quota-cancel:")) await go.promise;
          data.set(k, v);
        },
        async delete(k) {
          deletes += 1;
          await go.promise;
          data.delete(k);
        },
      };
      globalThis.fetch = async (u) => {
        if (String(u).endsWith("/relation")) {
          return Response.json({ isFollowing: true, isFollowed: true });
        }
        if (++sent === 1) {
          if (id === "last") return new Response(null, { status: 503 });
          if (["late", "delete"].includes(id)) {
            started.resolve();
            await finish.promise;
          }
        }
        return new Response();
      };
      const run = async (fn, age = 0) => {
        const res = await fn(
          {
            allowMutual: true,
            misskeyToken: "x",
            misskey: "https://m.test",
            grokbUrl: "https://g.test",
            rateLimit: kv,
          },
          { type: "mention", body: { note: { id, user: { id } } } },
          { waitUntil: (p) => jobs.push(p) },
          now - age,
        );
        return res.ok ? ((await res.json()).reason ?? "sent") : res.status;
      };

      let a;
      let b = "-";
      let first = "-";
      if (hold) {
        a = run(runA);
        await ready.promise;
        now += 1_100;
        b = await run(runB);
        now += 1_100;
        go.resolve();
        finish.resolve();
      } else if (id === "delete") {
        first = await run(runA);
        fail = false;
        now += 50;
        a = run(runA);
        await started.promise;
        now += 1_100;
        go.resolve();
        await Promise.all(jobs);
        now += 1_100;
        b = await run(runB);
        now += 1_100;
        finish.resolve();
      } else if (id === "last") {
        first = await run(runA, 4_400);
        a = await run(runA);
        go.resolve();
        await Promise.all(jobs);
      } else {
        a = run(runA);
      }

      assert.deepEqual(
        { first, a: await a, b, sent, quota: data.get(key) },
        expected[id],
        `case ${id}`,
      );
      assert.equal(deletes, 0, `case ${id} should not call storage.delete`);
    }
  } finally {
    globalThis.fetch = origFetch;
    nowMock.mock.restore();
  }
});

test("enforces noteClaim createdAt deadline before forward even when startedAt is skewed", async () => {
  let currentNow = Date.parse("2026-12-29T03:00:00.000Z");
  const nowMock = mock.method(Date, "now", () => currentNow);
  const inner = fakeKv();
  let advancedAfterClaim = false;
  const kv = {
    get: (k, t) => inner.get(k, t),
    async put(k, v, opts) {
      await inner.put(k, v, opts);
      if (!advancedAfterClaim && k === "note-claim:skew-note:1") {
        advancedAfterClaim = true;
        currentNow += 4_500;
      }
    },
    delete: (k) => inner.delete(k),
  };
  const cfg = config({ ...baseEnv, RATE_LIMIT: kv });
  try {
    calls = [];
    const res = await processNoteEvent(
      cfg,
      { type: "mention", body: { note: { id: "skew-note", user: owner, visibility: "public" } } },
      { waitUntil() {} },
      currentNow + 4_500,
    );
    assert.equal(res.status, 504);
    assert.deepEqual(await res.json(), { ok: false, forwarded: false, upstreamStatus: 504 });
    assert.equal(calls.length, 0);
  } finally {
    nowMock.mock.restore();
  }
});

test("claimNote detects active upper slots 16, 17, and 32 when lower slots have expired", async () => {
  const makeBulkKv = (m) => ({
    async get(keyOrKeys, type) {
      if (Array.isArray(keyOrKeys)) {
        const result = new Map();
        for (const k of keyOrKeys) {
          const v = m.get(k);
          result.set(k, v == null ? null : type === "json" ? v : String(v));
        }
        return result;
      }
      const v = m.get(keyOrKeys);
      if (v == null) return null;
      return type === "json" ? v : String(v);
    },
    async put(key, value) {
      m.set(key, value);
    },
    async delete(key) {
      m.delete(key);
    },
  });

  for (const i of [16, 17, 32]) {
    calls = [];
    const m = new Map([[`note-claim:n:${i}`, "live"]]);
    const res = await post(notePayload({ id: "n" }), {
      ...baseEnv,
      RATE_LIMIT: makeBulkKv(m),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, ignored: true, reason: "duplicate-note" });
    assert.equal(m.has("note-claim:n:1"), false);
    assert.equal(calls.length, 0);
  }

  calls = [];
  const cancelled17 = new Map([
    ["note-claim:n-cancelled-17:17", "old-17"],
    ["note-cancel:n-cancelled-17:old-17", "1"],
  ]);
  const res18 = await post(notePayload({ id: "n-cancelled-17" }), {
    ...baseEnv,
    RATE_LIMIT: makeBulkKv(cancelled17),
  });
  assert.equal(res18.status, 200);
  assert.deepEqual(await res18.json(), { ok: true, forwarded: true, upstreamStatus: 200 });
  assert.equal(calls.length, 1);
  assert.equal(cancelled17.has("note-claim:n-cancelled-17:1"), false);
  assert.equal(cancelled17.get("note-claim:n-cancelled-17:17"), "old-17");
  assert.equal(cancelled17.has("note-claim:n-cancelled-17:18"), true);

  calls = [];
  const exhausted32 = new Map([
    ["note-claim:n-exhausted-32:32", "old-32"],
    ["note-cancel:n-exhausted-32:old-32", "1"],
  ]);
  const res33 = await post(notePayload({ id: "n-exhausted-32" }), {
    ...baseEnv,
    RATE_LIMIT: makeBulkKv(exhausted32),
  });
  assert.equal(res33.status, 200);
  assert.deepEqual(await res33.json(), { ok: true, ignored: true, reason: "duplicate-note" });
  assert.equal(calls.length, 0);
  assert.equal(exhausted32.has("note-claim:n-exhausted-32:1"), false);
  assert.equal(exhausted32.get("note-claim:n-exhausted-32:32"), "old-32");
  assert.equal(exhausted32.has("note-claim:n-exhausted-32:33"), false);
});

test("isNonMutualMentionEligible allows public/home mention and reply only", () => {
  const notePublic = { visibility: "public" };
  assert.equal(isNonMutualMentionEligible({ type: "mention" }, notePublic), true);
  assert.equal(isNonMutualMentionEligible({ type: "reply" }, notePublic), true);
  assert.equal(isNonMutualMentionEligible({ type: "quote" }, notePublic), false);
  assert.equal(isNonMutualMentionEligible({ type: "mention" }, { visibility: "home" }), true);
  assert.equal(isNonMutualMentionEligible({ type: "mention" }, { visibility: "followers" }), false);
});

test("ALLOW_NON_MUTUAL_MENTIONS forwards other actor without mutual token", async () => {
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response("ok", { status: 200 });
  };
  const env = { ...baseEnv, ...nonMutualOtherEnv };
  const res = await post(notePayload({ user: stranger, id: "other-1", type: "reply" }), env);
  assert.equal(res.status, 200);
  assert.equal(calls.filter((c) => c.url === env.GROKBOT_WEBHOOK_URL).length, 1);
  const body = JSON.parse(calls.at(-1).init.body);
  assert.equal(body.actorRelation, "other");
  assert.equal(body.isOwner, false);
  assert.equal(
    calls.some((c) => String(c.url).includes("/users/relation")),
    false,
  );
});

test("non-mutual quote on public is ignored", async () => {
  const env = { ...baseEnv, ...nonMutualOtherEnv };
  const res = await post(notePayload({ user: stranger, id: "other-q", type: "quote" }), env);
  assert.deepEqual(await res.json(), { ok: true, ignored: true, reason: "not-owner" });
  assert.equal(calls.filter((c) => c.url === env.GROKBOT_WEBHOOK_URL).length, 0);
});

test("other burst rate limit", async () => {
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response("ok", { status: 200 });
  };
  const env = { ...baseEnv, ...nonMutualOtherEnv };
  for (let i = 0; i < 5; i++) {
    const res = await post(notePayload({ user: stranger, id: `burst-${i}` }), env);
    assert.equal(res.status, 200);
  }
  const limited = await post(notePayload({ user: stranger, id: "burst-6" }), env);
  assert.deepEqual(await limited.json(), { ok: true, ignored: true, reason: "rate-limited" });
  assert.equal(calls.filter((c) => c.url === env.GROKBOT_WEBHOOK_URL).length, 5);
});

test("mutual takes precedence over other when both flags set", async () => {
  const env = {
    ...baseEnv,
    ALLOW_MUTUAL_FOLLOWS: "true",
    ALLOW_NON_MUTUAL_MENTIONS: "true",
    MISSKEY_TOKEN: "ms-token",
  };
  const res = await post(notePayload({ user: stranger, id: "both-1" }), env);
  assert.equal(res.status, 200);
  const body = JSON.parse(calls.at(-1).init.body);
  assert.equal(body.actorRelation, "mutual");
});

test("other: local user allowed when MISSKEY_HOST hostname is in ALLOWED_NON_MUTUAL_HOSTS", async () => {
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response("ok", { status: 200 });
  };
  const env = {
    ...baseEnv,
    ALLOW_NON_MUTUAL_MENTIONS: "true",
    ALLOWED_NON_MUTUAL_HOSTS: "  MISSKEY.EXAMPLE.com  ",
  };
  const localUser = { id: "local-1", username: "local", host: null, isBot: false };
  const res = await post(notePayload({ user: localUser, id: "host-local" }), env);
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(calls.at(-1).init.body).actorRelation, "other");
});

test("other: remote user on listed host is forwarded", async () => {
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response("ok", { status: 200 });
  };
  const env = { ...baseEnv, ...nonMutualOtherEnv };
  const remoteOk = {
    id: "remote-ok",
    username: "bob",
    host: "remote.example.net",
    isBot: false,
  };
  const res = await post(notePayload({ user: remoteOk, id: "host-remote-ok" }), env);
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(calls.at(-1).init.body).actorRelation, "other");
});

test("other: remote user on unlisted host is ignored", async () => {
  const env = { ...baseEnv, ...nonMutualOtherEnv };
  const remoteBad = {
    id: "remote-bad",
    username: "eve",
    host: "evil.example.com",
    isBot: false,
  };
  const res = await post(notePayload({ user: remoteBad, id: "host-remote-bad" }), env);
  assert.deepEqual(await res.json(), { ok: true, ignored: true, reason: "not-owner" });
  assert.equal(calls.filter((c) => c.url === env.GROKBOT_WEBHOOK_URL).length, 0);
});

test("other: empty ALLOWED_NON_MUTUAL_HOSTS never forwards", async () => {
  const env = { ...baseEnv, ALLOW_NON_MUTUAL_MENTIONS: "true" };
  const res = await post(notePayload({ user: stranger, id: "host-empty-list" }), env);
  assert.deepEqual(await res.json(), { ok: true, ignored: true, reason: "not-owner" });
  assert.equal(calls.filter((c) => c.url === env.GROKBOT_WEBHOOK_URL).length, 0);
});