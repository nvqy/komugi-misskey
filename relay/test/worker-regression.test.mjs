import { test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import worker, {
  secretMatches,
  normalizeNoteEvent,
  authorizeActor,
  checkActorPermission,
  isNoteHook,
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

const owner = { id: "owner-id", username: "owner_user", host: null, isBot: false };
const stranger = { id: "alice", username: "alice", host: null, isBot: false };

let calls;
const realFetch = globalThis.fetch;

function fakeKv() {
  const data = new Map();
  return {
    async get(key, type) {
      if (Array.isArray(key)) {
        const out = new Map();
        for (const k of key) {
          const v = data.get(k);
          out.set(k, v == null ? null : type === "json" ? v : String(v));
        }
        return out;
      }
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

function notePayload({ type = "mention", user = owner, id = "n1", server = misskey, ...note } = {}) {
  return JSON.stringify({
    server,
    type,
    body: {
      note: {
        id,
        user,
        visibility: "public",
        text: "hello",
        createdAt: "2026-01-01T00:00:00.000Z",
        ...note,
      },
    },
  });
}

async function post(body, env = baseEnv, secret = "hook-secret", ctx = { waitUntil() {} }) {
  return worker.fetch(
    new Request("https://relay.example.com/", {
      method: "POST",
      headers: { "X-Misskey-Hook-Secret": secret, "Content-Type": "application/json" },
      body,
    }),
    env,
    ctx,
  );
}

beforeEach(() => {
  resetOtherBurstWindowsForTests();
  calls = [];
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
    return new Response("ok", { status: 200 });
  };
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

test("other burst slot is refunded on upstream 502 and 504 timeout so retries recover", async () => {
  let upstreamMode = "502";
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (upstreamMode === "502") return new Response("bad gateway", { status: 502 });
    if (upstreamMode === "timeout") throw new DOMException("timed out", "TimeoutError");
    return new Response("ok", { status: 200 });
  };
  const env = { ...baseEnv, ALLOW_NON_MUTUAL_MENTIONS: "true" };

  for (let i = 0; i < 5; i += 1) {
    const res = await post(notePayload({ user: stranger, id: "retry-other-502" }), env);
    assert.equal(res.status, 502);
  }
  upstreamMode = "timeout";
  const timeoutRes = await post(notePayload({ user: stranger, id: "retry-other-504" }), env);
  assert.equal(timeoutRes.status, 504);

  upstreamMode = "200";
  for (let i = 0; i < 5; i += 1) {
    const okRes = await post(notePayload({ user: stranger, id: `recovered-${i}` }), env);
    assert.equal(okRes.status, 200);
    assert.deepEqual(await okRes.json(), { ok: true, forwarded: true, upstreamStatus: 200 });
  }
  const sixth = await post(notePayload({ user: stranger, id: "recovered-6" }), env);
  assert.deepEqual(await sixth.json(), { ok: true, ignored: true, reason: "rate-limited" });
});

test("other KV-deduplicated retries do not consume burst slots and rate-limited other skips KV claim", async () => {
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
  const env = { ...baseEnv, ALLOW_NON_MUTUAL_MENTIONS: "true", RATE_LIMIT: spyKv };

  const first = await post(notePayload({ user: stranger, id: "dup-other-1" }), env);
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { ok: true, forwarded: true, upstreamStatus: 200 });

  for (let i = 0; i < 5; i += 1) {
    const dup = await post(notePayload({ user: stranger, id: "dup-other-1" }), env);
    assert.deepEqual(await dup.json(), { ok: true, ignored: true, reason: "duplicate-note" });
  }

  for (let i = 2; i <= 5; i += 1) {
    const res = await post(notePayload({ user: stranger, id: `dup-other-${i}` }), env);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, forwarded: true, upstreamStatus: 200 });
  }

  const putsBeforeLimit = puts.length;
  const limited = await post(notePayload({ user: stranger, id: "dup-other-6" }), env);
  assert.deepEqual(await limited.json(), { ok: true, ignored: true, reason: "rate-limited" });
  assert.equal(puts.length, putsBeforeLimit);
});

test("authorizeActor for other returns rollback-capable reservation and expires after 60s", async () => {
  const cfg = config({ ...baseEnv, ALLOW_NON_MUTUAL_MENTIONS: "true" });
  const ctx = { payload: { type: "mention" }, note: { visibility: "public" } };
  const baseNow = Date.parse("2026-12-31T00:00:00.000Z");

  const reservations = [];
  for (let i = 0; i < 5; i += 1) {
    const auth = await authorizeActor(stranger, cfg, baseNow, ctx);
    assert.equal(auth.allowed, true);
    assert.ok(auth.reservation, "other authorization must provide a rollback reservation");
    reservations.push(auth.reservation);
  }
  assert.deepEqual(await authorizeActor(stranger, cfg, baseNow, ctx), {
    allowed: false,
    reason: "rate-limited",
  });

  await reservations[4].settle(false);
  await reservations[4].settle(false);
  const replacement = await authorizeActor(stranger, cfg, baseNow, ctx);
  assert.equal(replacement.allowed, true);
  assert.deepEqual(await authorizeActor(stranger, cfg, baseNow, ctx), {
    allowed: false,
    reason: "rate-limited",
  });

  const nextWindow = await authorizeActor(stranger, cfg, baseNow + 60_000, ctx);
  assert.equal(nextWindow.allowed, true);
});

test("checkActorPermission and authorizeActor return allowed: false on mutual relation error or missing token", async () => {
  const missingTokenCfg = config({ ...baseEnv, ALLOW_MUTUAL_FOLLOWS: "true" });
  const warnMock = mock.method(console, "warn", () => {});
  try {
    const permMissing = await checkActorPermission(stranger, missingTokenCfg);
    assert.deepEqual(permMissing, {
      allowed: false,
      reason: "mutual-mode-missing-token",
    });
    const authMissing = await authorizeActor(stranger, missingTokenCfg);
    assert.deepEqual(authMissing, {
      allowed: false,
      reason: "mutual-mode-missing-token",
    });

    globalThis.fetch = async () => new Response("unavailable", { status: 503 });
    const mutualCfg = config({
      ...baseEnv,
      ALLOW_MUTUAL_FOLLOWS: "true",
      MISSKEY_TOKEN: "ms-token",
    });
    const perm503 = await checkActorPermission(stranger, mutualCfg);
    assert.deepEqual(perm503, {
      allowed: false,
      reason: "relation-unavailable",
      status: 503,
    });
    const auth503 = await authorizeActor(stranger, mutualCfg);
    assert.deepEqual(auth503, {
      allowed: false,
      reason: "relation-unavailable",
      status: 503,
    });
  } finally {
    warnMock.mock.restore();
  }
});

test("misskeyApi accepts empty 200 and 205 ack responses without warning and maybeAck tolerates missing ctx", async () => {
  for (const ackStatus of [200, 205]) {
    const pending = [];
    const warns = [];
    const warnMock = mock.method(console, "warn", (msg) => warns.push(String(msg)));
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), init });
      if (String(url).endsWith("/notes/reactions/create")) {
        return new Response(ackStatus === 205 ? null : "", { status: ackStatus });
      }
      return new Response("ok", { status: 200 });
    };
    const env = {
      ...baseEnv,
      ENABLE_ACK_REACTION: "true",
      MISSKEY_TOKEN: "ms-token",
    };
    try {
      const res = await post(
        notePayload({ id: `ack-empty-${ackStatus}` }),
        env,
        "hook-secret",
        { waitUntil(p) { pending.push(p); } },
      );
      assert.equal(res.status, 200);
      await Promise.all(pending);
      assert.deepEqual(warns, []);
    } finally {
      warnMock.mock.restore();
    }
  }

  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/notes/reactions/create")) {
      return new Response(null, { status: 204 });
    }
    return new Response("ok", { status: 200 });
  };
  const noCtxRes = await post(
    notePayload({ id: "ack-no-ctx" }),
    { ...baseEnv, ENABLE_ACK_REACTION: "true", MISSKEY_TOKEN: "ms-token" },
    "hook-secret",
    undefined,
  );
  assert.equal(noCtxRes.status, 200);
  assert.deepEqual(await noCtxRes.json(), { ok: true, forwarded: true, upstreamStatus: 200 });
});

test("users/relation malformed 200 responses fail safe with HTTP 503", async () => {
  const warnMock = mock.method(console, "warn", () => {});
  const env = {
    ...baseEnv,
    ALLOW_MUTUAL_FOLLOWS: "true",
    MISSKEY_TOKEN: "ms-token",
  };
  try {
    for (const [label, body] of [
      ["empty", ""],
      ["null", "null"],
      ["empty-array", "[]"],
      ["empty-object", "{}"],
      ["non-bool-flags", JSON.stringify([{ isFollowing: "true", isFollowed: true }])],
    ]) {
      globalThis.fetch = async (url) => {
        if (String(url).endsWith("/users/relation")) {
          return new Response(body, {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("ok", { status: 200 });
      };
      const res = await post(notePayload({ user: stranger, id: `malformed-rel-${label}` }), env);
      assert.equal(res.status, 503, `expected 503 for malformed users/relation (${label})`);
    }
  } finally {
    warnMock.mock.restore();
  }
});

test("fetch rejects non-object JSON payloads with HTTP 400 invalid json", async () => {
  for (const body of ["null", "[]", "123", '"hello"', "true"]) {
    const res = await post(body);
    assert.equal(res.status, 400, `expected 400 for body=${body}`);
    assert.equal(await res.text(), "invalid json");
  }
  assert.equal(calls.length, 0);
});

test("config and payload.server reject empty ports, port 0, and C1 control characters", async () => {
  const badMisskeyHosts = [
    "https://misskey.example.com:0",
    "https://misskey.example.com:",
    "https://misskey.example.com:/",
    "http://127.0.0.1:0",
    "http://[::1]:",
    "http://[::1]:0",
  ];
  for (const bad of badMisskeyHosts) {
    assert.throws(() => config({ ...baseEnv, MISSKEY_HOST: bad }), /invalid misskey host/, bad);
    const res = await post(notePayload({ server: bad }));
    assert.equal(res.status, 403, `expected 403 for server=${bad}`);
  }

  const badWebhookUrls = [
    "https://grokbot.example.com:0/webhook",
    "https://grokbot.example.com:/webhook",
    "http://127.0.0.1:0/webhook",
    "http://[::1]:/webhook",
    "https://grokbot.example.com/webhook\u0085",
    "https://grokbot.example.com/webhook\u009b",
  ];
  for (const bad of badWebhookUrls) {
    assert.throws(
      () => config({ ...baseEnv, GROKBOT_WEBHOOK_URL: bad }),
      /invalid GROKBOT_WEBHOOK_URL/,
      bad,
    );
  }
});

test("secretMatches rejects non-string inputs", async () => {
  assert.equal(await secretMatches(123, "123"), false);
  assert.equal(await secretMatches("123", 123), false);
  assert.equal(await secretMatches({ toString: () => "abc" }, "abc"), false);
});

test("isNoteHook, normalizeNoteEvent, and processNoteEvent handle empty pure renotes, malformed polls, and whitespace IDs", async () => {
  assert.equal(isNoteHook(null), false);
  assert.equal(isNoteHook(undefined), false);
  assert.equal(
    isNoteHook({
      type: "renote",
      body: { note: { renoteId: "orig", text: "", cw: "", replyId: "", poll: false } },
    }),
    false,
  );

  const emptyRenoteRes = await post(
    notePayload({
      type: "renote",
      id: "pure-rn-empty-str",
      renoteId: "orig",
      text: "",
      cw: "",
      poll: false,
    }),
  );
  assert.deepEqual(await emptyRenoteRes.json(), {
    ok: true,
    ignored: true,
    reason: "not-actionable-renote",
  });

  const normalized = normalizeNoteEvent(
    {
      type: "mention",
      body: {
        note: {
          id: "n-poll",
          user: owner,
          poll: false,
          renote: {
            id: "r-poll",
            user: stranger,
            poll: { choices: [{ text: "A", votes: Number.NaN }] },
          },
        },
      },
    },
    misskey,
  );
  assert.equal(normalized.hasPoll, false);
  assert.equal(normalized.poll, null);
  assert.equal(normalized.renote.hasPoll, true);
  assert.equal(normalized.renote.poll.choices[0].votes, 0);

  for (const [noteId, userId] of [
    ["   ", owner.id],
    ["valid-note", "   "],
  ]) {
    const res = await post(
      notePayload({ id: noteId, user: { ...owner, id: userId } }),
    );
    assert.deepEqual(await res.json(), { ok: true, ignored: true, reason: "invalid-note" });
  }
  assert.equal(calls.length, 0);
});
