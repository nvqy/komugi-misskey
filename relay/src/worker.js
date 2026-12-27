// Cloudflare Worker: Misskey webhook -> Grok Bot routine trigger.
// POST / : verify X-Misskey-Hook-Secret, filter, normalize, forward to GROKBOT_WEBHOOK_URL.

const HOOK_TYPES = new Set(["mention", "reply", "renote", "quote"]);
const NOTE_HOOK_TYPES = new Set(["mention", "reply", "quote"]);
const MAX_HOOK_BODY_BYTES = 64 * 1024;
const DAILY_LIMIT = 10;
const RATE_PREFIX = "daily-rate:";
const QUOTA_BASE_PREFIX = "quota-base:";
const QUOTA_CLAIM_PREFIX = "quota-claim:";
const QUOTA_DONE_PREFIX = "quota-done:";
const QUOTA_CANCEL_PREFIX = "quota-cancel:";
const MAX_QUOTA_CLAIMS = 64;
const SEEN_NOTE_PREFIX = "seen-note:";
const NOTE_CLAIM_PREFIX = "note-claim:";
const NOTE_CANCEL_PREFIX = "note-cancel:";
const MAX_NOTE_CLAIMS = 16;
const SEEN_NOTE_TTL_SECONDS = 300;
const UA = "komugi-misskey-relay/1.0";
const PLACEHOLDER_OWNER_IDS = new Set(["", "owner_user_id"]);
const PLACEHOLDER_OWNER_NAMES = new Set(["", "owner_user"]);
const PLACEHOLDER_BOT_IDS = new Set(["", "bot_user_id"]);
const JST_DAY = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Tokyo",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
const dailyRateLocks = new Map();
const inFlightNotes = new Set();
const inFlightQuotaClaims = new Map();
const localQuotaLedgers = new WeakMap();

function isRateLimitWriteError(err) {
  return err?.status === 429 || /429|too many|one write|1 write|rate/i.test(String(err));
}

function trackInFlightQuota(key, attemptId, seq) {
  let state = inFlightQuotaClaims.get(key);
  if (!state) {
    state = { active: new Set(), maxSeq: 0 };
    inFlightQuotaClaims.set(key, state);
  }
  state.active.add(attemptId);
  state.maxSeq = Math.max(state.maxSeq, seq);
}

function untrackInFlightQuota(key, attemptId) {
  const state = inFlightQuotaClaims.get(key);
  if (!state) return;
  state.active.delete(attemptId);
  if (state.active.size === 0) {
    inFlightQuotaClaims.delete(key);
  }
}

function getLocalLedger(storage, now = Date.now()) {
  let map = localQuotaLedgers.get(storage);
  if (!map) {
    map = new Map();
    localQuotaLedgers.set(storage, map);
  }
  if (map.size > 0) {
    const cutoff = `${RATE_PREFIX}${JST_DAY.format(now - 86_400_000)}:`;
    for (const k of map.keys()) {
      if (k < cutoff) map.delete(k);
    }
  }
  return map;
}

function ensureLocalEntry(ledger, key, base) {
  let entry = ledger.get(key);
  if (!entry) {
    entry = { base, active: new Set(), committed: new Set(), maxSeq: 0 };
    ledger.set(key, entry);
  } else if (entry.base == null && base != null) {
    entry.base = base;
  }
  return entry;
}

async function withKeyLock(map, key, fn) {
  const previous = map.get(key) ?? Promise.resolve();
  let release;
  const current = new Promise((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => current);
  map.set(key, chained);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (map.get(key) === chained) {
      map.delete(key);
    }
  }
}

function parseHttpOrigin(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) return null;
    if (parsed.username || parsed.password) return null;
    if (parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function normalizeMisskeyOrigin(raw) {
  const trimmed = raw.trim();
  let candidate;
  if (/^https?:\/\//i.test(trimmed)) {
    candidate = trimmed;
  } else {
    const withoutTrailingSlash = trimmed.endsWith("/") ? trimmed.slice(0, -1) : trimmed;
    if (withoutTrailingSlash.includes("/")) throw new Error("invalid misskey host");
    if (/^[a-z][a-z0-9+.-]*:/i.test(withoutTrailingSlash) && !/^[^:]+:\d+$/.test(withoutTrailingSlash)) {
      throw new Error("invalid misskey host");
    }
    candidate = `https://${trimmed}`;
  }
  const origin = parseHttpOrigin(candidate);
  if (!origin) throw new Error("invalid misskey host");
  return origin;
}

function validateHttpUrl(raw, name) {
  const trimmed = raw.trim();
  if (!/^https?:\/\//i.test(trimmed)) throw new Error(`invalid ${name}`);
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`invalid ${name}`);
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
    throw new Error(`invalid ${name}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`invalid ${name}`);
  }
  return trimmed;
}

export function config(env) {
  const rawGrokbUrl = (env.GROKBOT_WEBHOOK_URL || "").trim();
  const rawMisskey = (env.MISSKEY_HOST || env.MISSKEY_ORIGIN || "").trim();
  for (const [k, v] of [
    ["GROKBOT_WEBHOOK_URL", rawGrokbUrl],
    ["GROKBOT_WEBHOOK_SECRET", env.GROKBOT_WEBHOOK_SECRET],
    ["MISSKEY_HOOK_SECRET", env.MISSKEY_HOOK_SECRET],
    ["misskey host", rawMisskey],
  ]) {
    if (!v) throw new Error(`missing ${k}`);
  }

  const grokbUrl = validateHttpUrl(rawGrokbUrl, "GROKBOT_WEBHOOK_URL");
  const misskey = normalizeMisskeyOrigin(rawMisskey);

  const ownerUserId = env.MISSKEY_OWNER_USER_ID || "";
  const ownerUsername = env.MISSKEY_OWNER_USERNAME || "";
  const hasOwnerId = !PLACEHOLDER_OWNER_IDS.has(ownerUserId);
  const hasOwnerName = !PLACEHOLDER_OWNER_NAMES.has(ownerUsername);
  if (!hasOwnerId && !hasOwnerName) {
    throw new Error("missing owner: set MISSKEY_OWNER_USER_ID or MISSKEY_OWNER_USERNAME");
  }
  const hasBotId = !PLACEHOLDER_BOT_IDS.has(env.MISSKEY_BOT_USER_ID || "");

  return {
    grokbUrl,
    grokbSecret: env.GROKBOT_WEBHOOK_SECRET,
    hookSecret: env.MISSKEY_HOOK_SECRET,
    misskey,
    botUserId: hasBotId ? env.MISSKEY_BOT_USER_ID : "",
    botUsername: hasBotId ? "" : (env.MISSKEY_BOT_USERNAME || ""),
    ownerUserId: hasOwnerId ? ownerUserId : "",
    ownerUsername: hasOwnerId ? "" : ownerUsername,
    allowMutual: env.ALLOW_MUTUAL_FOLLOWS === "true",
    allowDm: env.ALLOW_DM === "true",
    misskeyToken: env.MISSKEY_TOKEN || "",
    enableAck: env.ENABLE_ACK_REACTION === "true",
    rateLimit: env.RATE_LIMIT ?? null,
  };
}

function bytesEqual(a, b) {
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

export async function secretMatches(provided, expected) {
  if (!provided || !expected) return false;
  const encoder = new TextEncoder();
  const providedHash = await crypto.subtle.digest("SHA-256", encoder.encode(provided));
  const expectedHash = await crypto.subtle.digest("SHA-256", encoder.encode(expected));
  if (crypto.subtle.timingSafeEqual) {
    return crypto.subtle.timingSafeEqual(providedHash, expectedHash);
  }
  return bytesEqual(providedHash, expectedHash);
}

function noteFileCount(note) {
  return Array.isArray(note?.files)
    ? note.files.length
    : Array.isArray(note?.fileIds)
      ? note.fileIds.length
      : 0;
}

function summarizeFiles(note) {
  if (!Array.isArray(note?.files)) return [];
  return note.files
    .filter((f) => f && typeof f === "object" && !Array.isArray(f))
    .map((f) => ({
      name: f.name ?? null,
      type: f.type ?? null,
      comment: f.comment ?? null,
      isSensitive: f.isSensitive === true,
    }));
}

function summarizePoll(note) {
  if (!note?.poll || typeof note.poll !== "object" || !Array.isArray(note.poll.choices)) {
    return null;
  }
  return {
    multiple: note.poll.multiple === true,
    choices: note.poll.choices.map((c) => ({
      text: c?.text ?? "",
      votes: typeof c?.votes === "number" ? c.votes : 0,
    })),
  };
}

function normalizeRenote(renote) {
  if (!renote || typeof renote !== "object" || Array.isArray(renote)) return null;
  const user = renote.user ?? {};
  return {
    noteId: renote.id ?? null,
    userId: user.id ?? null,
    username: user.username ?? null,
    host: user.host ?? null,
    visibility: renote.visibility ?? null,
    localOnly: renote.localOnly === true,
    cw: renote.cw ?? null,
    text: renote.text ?? null,
    fileCount: noteFileCount(renote),
    files: summarizeFiles(renote),
    hasPoll: renote.poll != null,
    poll: summarizePoll(renote),
  };
}

export function isNoteHook(payload) {
  if (NOTE_HOOK_TYPES.has(payload.type)) return true;
  const note = payload.body?.note;
  return (
    payload.type === "renote" &&
    note?.renoteId != null &&
    (note.text != null ||
      note.cw != null ||
      note.replyId != null ||
      note.poll != null ||
      noteFileCount(note) > 0)
  );
}

export function normalizeNoteEvent(payload, misskeyOrigin, options = {}) {
  const note = payload.body?.note ?? {};
  const user = note.user ?? {};
  const base = misskeyOrigin.replace(/\/$/, "");
  return {
    eventType: payload.type,
    noteId: note.id ?? null,
    replyId: note.replyId ?? null,
    renoteId: note.renoteId ?? null,
    userId: user.id ?? null,
    username: user.username ?? null,
    host: user.host ?? null,
    isOwner: options.isOwner === true,
    visibility: note.visibility ?? null,
    localOnly: note.localOnly === true,
    text: note.text ?? null,
    cw: note.cw ?? null,
    fileCount: noteFileCount(note),
    files: summarizeFiles(note),
    hasPoll: note.poll != null,
    poll: summarizePoll(note),
    renote: normalizeRenote(note.renote),
    url: note.id ? `${base}/notes/${note.id}` : null,
    createdAt: note.createdAt ?? null,
  };
}

export function isOwner(user, cfg) {
  if (!user?.id) return false;
  if (cfg.ownerUserId) return user.id === cfg.ownerUserId;
  if (cfg.ownerUsername) return user.username === cfg.ownerUsername && user.host == null;
  return false;
}

export function isBotOrSelf(user, cfg) {
  if (!user) return true;
  if (user.isBot === true) return true;
  if (cfg.botUserId && user.id === cfg.botUserId) return true;
  if (cfg.botUsername && user.host == null && user.username === cfg.botUsername) return true;
  return false;
}

export function isBotAccount(user, cfg) {
  if (!user) return false;
  if (cfg.botUserId && user.id === cfg.botUserId) return true;
  if (cfg.botUsername && user.host == null && user.username === cfg.botUsername) return true;
  return false;
}

export function isDuplicateMentionEvent(payload, cfg) {
  if (payload.type !== "mention" || (!cfg.botUserId && !cfg.botUsername)) return false;
  const note = payload.body?.note;
  if (!note) return false;
  const replyUser = note.reply?.user ?? null;
  const renoteUser = note.renote?.user ?? null;
  return isBotAccount(replyUser, cfg) || isBotAccount(renoteUser, cfg);
}

function isDuplicateNoteEvent(payload, cfg) {
  if (isDuplicateMentionEvent(payload, cfg)) return true;
  if ((payload.type !== "renote" && payload.type !== "quote") || (!cfg.botUserId && !cfg.botUsername)) {
    return false;
  }
  return isBotAccount(payload.body?.note?.reply?.user ?? null, cfg);
}

function ignored(reason) {
  return Response.json({ ok: true, ignored: true, reason });
}

export function dailyRateKey(userId, now = Date.now()) {
  return `${RATE_PREFIX}${JST_DAY.format(now)}:${userId}`;
}

function parseKvCount(raw) {
  if (raw == null) return 0;
  const n = typeof raw === "number" ? raw : parseInt(String(raw), 10);
  return Number.isFinite(n) ? n : 0;
}

async function inspectQuota(storage, key, now = Date.now()) {
  const local = getLocalLedger(storage, now).get(key) ?? null;
  const inFlight = inFlightQuotaClaims.get(key) ?? null;
  const rawBase = await storage.get(`${QUOTA_BASE_PREFIX}${key}`);
  if (rawBase == null && !local && !inFlight) {
    const main = parseKvCount(await storage.get(key));
    return { initialized: false, base: main, active: main, committed: main, nextSeq: 1 };
  }
  const base =
    rawBase != null
      ? parseKvCount(rawBase)
      : local?.base != null
        ? local.base
        : parseKvCount(await storage.get(key));
  const activeIds = new Set(local ? local.active : []);
  if (inFlight) {
    for (const id of inFlight.active) activeIds.add(id);
  }
  const committedIds = new Set(local ? local.committed : []);
  let seq = 1;
  if (rawBase != null) {
    while (seq <= MAX_QUOTA_CLAIMS) {
      const attemptId = await storage.get(`${QUOTA_CLAIM_PREFIX}${key}:${seq}`);
      if (!attemptId) break;
      const cancelled = Boolean(await storage.get(`${QUOTA_CANCEL_PREFIX}${key}:${attemptId}`));
      if (!cancelled) {
        activeIds.add(attemptId);
        if (Boolean(await storage.get(`${QUOTA_DONE_PREFIX}${key}:${attemptId}`))) {
          committedIds.add(attemptId);
        }
      } else {
        activeIds.delete(attemptId);
        committedIds.delete(attemptId);
      }
      seq += 1;
    }
  }
  const localMaxSeq = Math.max(local ? local.maxSeq : 0, inFlight ? inFlight.maxSeq : 0);
  return {
    initialized: rawBase != null,
    base,
    active: base + activeIds.size,
    committed: base + committedIds.size,
    nextSeq: Math.max(seq, localMaxSeq + 1),
  };
}

export async function hasDailySlot(storage, userId, now = Date.now()) {
  const key = dailyRateKey(userId, now);
  try {
    const state = await inspectQuota(storage, key, now);
    return state.active < DAILY_LIMIT;
  } catch (e) {
    console.warn(JSON.stringify({ error: "rate-limit-storage", detail: String(e) }));
    return false;
  }
}

export async function takeDailySlot(storage, userId, now = Date.now()) {
  const key = dailyRateKey(userId, now);
  return withKeyLock(dailyRateLocks, key, async () => {
    try {
      const state = await inspectQuota(storage, key, now);
      if (state.active >= DAILY_LIMIT || (state.initialized && state.nextSeq > MAX_QUOTA_CLAIMS)) {
        return false;
      }
      await storage.put(key, String(state.committed + 1), { expirationTtl: 86_400 });
      const attemptId = crypto.randomUUID();
      if (state.initialized) {
        await storage.put(`${QUOTA_CLAIM_PREFIX}${key}:${state.nextSeq}`, attemptId, {
          expirationTtl: 86_400,
        });
        await storage.put(`${QUOTA_DONE_PREFIX}${key}:${attemptId}`, "1", {
          expirationTtl: 86_400,
        });
      }
      const entry = ensureLocalEntry(getLocalLedger(storage, now), key, state.base);
      entry.active.add(attemptId);
      entry.committed.add(attemptId);
      if (state.initialized) {
        entry.maxSeq = Math.max(entry.maxSeq, state.nextSeq);
      }
      return true;
    } catch (e) {
      console.warn(JSON.stringify({ error: "rate-limit-storage", detail: String(e) }));
      return false;
    }
  });
}

async function reserveDailySlot(storage, userId, now = Date.now()) {
  const key = dailyRateKey(userId, now);
  return withKeyLock(dailyRateLocks, key, async () => {
    try {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const state = await inspectQuota(storage, key, now);
        if (state.active >= DAILY_LIMIT || state.nextSeq > MAX_QUOTA_CLAIMS) return null;
        if (!state.initialized) {
          const baseKey = `${QUOTA_BASE_PREFIX}${key}`;
          try {
            await storage.put(baseKey, String(state.base), { expirationTtl: 86_400 });
          } catch (e) {
            if ((await storage.get(baseKey)) == null) {
              console.warn(JSON.stringify({ error: "rate-limit-storage", detail: String(e) }));
              return null;
            }
          }
        }
        const attemptId = crypto.randomUUID();
        const claimKey = `${QUOTA_CLAIM_PREFIX}${key}:${state.nextSeq}`;
        try {
          await storage.put(claimKey, attemptId, { expirationTtl: 86_400 });
        } catch (e) {
          if ((await storage.get(claimKey)) != null) {
            continue;
          }
          console.warn(JSON.stringify({ error: "rate-limit-storage", detail: String(e) }));
          return null;
        }
        const entry = ensureLocalEntry(getLocalLedger(storage, now), key, state.base);
        entry.active.add(attemptId);
        entry.maxSeq = Math.max(entry.maxSeq, state.nextSeq);
        trackInFlightQuota(key, attemptId, state.nextSeq);
        let settled = false;
        return {
          key,
          async settle(commit) {
            if (settled) return;
            settled = true;
            await withKeyLock(dailyRateLocks, key, async () => {
              try {
                if (commit === true) {
                  entry.committed.add(attemptId);
                  try {
                    await storage.put(`${QUOTA_DONE_PREFIX}${key}:${attemptId}`, "1", {
                      expirationTtl: 86_400,
                    });
                  } catch (e) {
                    console.warn(JSON.stringify({ error: "rate-limit-storage", detail: String(e) }));
                    return;
                  }
                  try {
                    const after = await inspectQuota(storage, key, now);
                    await storage.put(key, String(after.committed), { expirationTtl: 86_400 });
                  } catch (e) {
                    console.warn(JSON.stringify({ error: "rate-limit-storage", detail: String(e) }));
                  }
                  return;
                }
                entry.active.delete(attemptId);
                entry.committed.delete(attemptId);
                try {
                  await storage.put(`${QUOTA_CANCEL_PREFIX}${key}:${attemptId}`, "1", {
                    expirationTtl: 86_400,
                  });
                } catch (e) {
                  console.warn(JSON.stringify({ error: "rate-limit-storage", detail: String(e) }));
                }
              } finally {
                untrackInFlightQuota(key, attemptId);
              }
            });
          },
        };
      }
      return null;
    } catch (e) {
      console.warn(JSON.stringify({ error: "rate-limit-storage", detail: String(e) }));
      return null;
    }
  });
}

async function markSeenNote(storage, noteId) {
  try {
    await storage.put(`${SEEN_NOTE_PREFIX}${noteId}`, "1", { expirationTtl: SEEN_NOTE_TTL_SECONDS });
  } catch (e) {
    console.warn(JSON.stringify({ error: "dedup-storage-write", detail: String(e) }));
  }
}

async function claimNote(storage, noteId) {
  if (!storage) {
    return { ok: true, async settle() {} };
  }
  try {
    if (Boolean(await storage.get(`${SEEN_NOTE_PREFIX}${noteId}`))) {
      return { ok: false };
    }
    for (let seq = 1; seq <= MAX_NOTE_CLAIMS; seq += 1) {
      const claimKey = `${NOTE_CLAIM_PREFIX}${noteId}:${seq}`;
      const existingId = await storage.get(claimKey);
      if (!existingId) {
        const attemptId = crypto.randomUUID();
        try {
          await storage.put(claimKey, attemptId, { expirationTtl: SEEN_NOTE_TTL_SECONDS });
        } catch (e) {
          let winner = null;
          try {
            winner = await storage.get(claimKey);
          } catch (readErr) {
            if (isRateLimitWriteError(e)) {
              return { ok: false };
            }
            console.warn(JSON.stringify({ error: "dedup-storage-write", detail: String(readErr) }));
            return { ok: true, async settle() {} };
          }
          if (winner) {
            let cancelled = null;
            try {
              cancelled = await storage.get(`${NOTE_CANCEL_PREFIX}${noteId}:${winner}`);
            } catch {
              return { ok: false };
            }
            if (!cancelled) {
              return { ok: false };
            }
            continue;
          }
          if (isRateLimitWriteError(e)) {
            return { ok: false };
          }
          console.warn(JSON.stringify({ error: "dedup-storage-write", detail: String(e) }));
          return { ok: true, async settle() {} };
        }
        let settled = false;
        return {
          ok: true,
          async settle(commit) {
            if (settled) return;
            settled = true;
            if (commit) {
              await markSeenNote(storage, noteId);
            } else {
              try {
                await storage.put(`${NOTE_CANCEL_PREFIX}${noteId}:${attemptId}`, "1", {
                  expirationTtl: SEEN_NOTE_TTL_SECONDS,
                });
              } catch (e) {
                console.warn(JSON.stringify({ error: "dedup-storage-write", detail: String(e) }));
              }
            }
          },
        };
      }
      const cancelled = await storage.get(`${NOTE_CANCEL_PREFIX}${noteId}:${existingId}`);
      if (!cancelled) {
        return { ok: false };
      }
    }
    return { ok: false };
  } catch (e) {
    console.warn(JSON.stringify({ error: "dedup-storage-read", detail: String(e) }));
    return { ok: true, async settle() {} };
  }
}

export async function readTextWithLimit(request, maxBytes) {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      try {
        await reader.cancel("body too large");
      } catch {
        /* ignore */
      }
      return null;
    }
    chunks.push(value);
  }
  if (total === 0) return "";
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

async function misskeyApi(cfg, endpoint, token, params = {}, signal) {
  const res = await fetch(`${cfg.misskey}/api/${endpoint}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": UA,
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(params),
    signal,
  });
  if (!res.ok) throw new Error(`misskey ${endpoint} ${res.status}`);
  return res.status === 204 ? null : res.json();
}

async function forwardToGrokBot(cfg, body) {
  try {
    const res = await fetch(cfg.grokbUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": UA,
        Authorization: `Bearer ${cfg.grokbSecret}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    return res;
  } catch (e) {
    console.warn(JSON.stringify({ error: "grokb-forward-failed", detail: String(e) }));
    return new Response(null, { status: 502 });
  }
}

function grokRelayResponse(res) {
  const status =
    res.status === 204 || res.status === 205 || res.status === 304
      ? res.ok
        ? 200
        : 502
      : res.status;
  return Response.json({ ok: res.ok, forwarded: res.ok, upstreamStatus: res.status }, { status });
}

async function maybeAck(cfg, noteId, ctx) {
  if (!cfg.enableAck || !cfg.misskeyToken || !noteId) return;
  const work = misskeyApi(
    cfg,
    "notes/reactions/create",
    cfg.misskeyToken,
    { noteId, reaction: "👀" },
    AbortSignal.timeout(5_000),
  ).catch((e) => {
    console.warn(JSON.stringify({ error: "ack-failed", detail: String(e) }));
  });
  ctx.waitUntil(work);
}

export async function authorizeActor(user, cfg, now = Date.now()) {
  if (isOwner(user, cfg)) return { allowed: true, reservation: null };

  if (!cfg.allowMutual) {
    return { allowed: false, reason: "not-owner" };
  }

  if (!cfg.misskeyToken) {
    return { allowed: false, reason: "mutual-mode-missing-token" };
  }

  let relation;
  try {
    relation = await misskeyApi(
      cfg,
      "users/relation",
      cfg.misskeyToken,
      { userId: user.id },
      AbortSignal.timeout(5_000),
    );
    if (Array.isArray(relation)) [relation] = relation;
  } catch {
    return { allowed: false, reason: "relation-unavailable", status: 503 };
  }

  if (relation?.isFollowing !== true || relation?.isFollowed !== true) {
    return { allowed: false, reason: "not-mutual" };
  }

  if (!cfg.rateLimit) {
    return { allowed: true, reservation: null };
  }

  const reservation = await reserveDailySlot(cfg.rateLimit, user.id, now);
  if (!reservation) return { allowed: false, reason: "rate-limited" };
  return { allowed: true, reservation };
}

export async function processNoteEvent(cfg, payload, ctx) {
  if (isDuplicateNoteEvent(payload, cfg)) {
    return ignored("duplicate-mention");
  }

  const note = payload.body?.note;
  const user = note?.user;
  if (typeof user?.id !== "string" || !user.id || typeof note.id !== "string" || !note.id) {
    return ignored("invalid-note");
  }

  if (note.visibility === "specified" && !cfg.allowDm) {
    return ignored("dm-not-allowed");
  }

  if (isBotOrSelf(user, cfg)) return ignored("bot-or-self");

  if (inFlightNotes.has(note.id)) {
    return ignored("duplicate-note");
  }
  inFlightNotes.add(note.id);

  let noteClaim = null;
  try {
    if (cfg.rateLimit) {
      noteClaim = await claimNote(cfg.rateLimit, note.id);
      if (!noteClaim.ok) {
        return ignored("duplicate-note");
      }
    }

    const auth = await authorizeActor(user, cfg);
    if (!auth.allowed) {
      if (auth.status === 503) {
        return new Response("relation check unavailable", { status: 503 });
      }
      return ignored(auth.reason);
    }

    try {
      const normalized = normalizeNoteEvent(payload, cfg.misskey, { isOwner: isOwner(user, cfg) });
      const res = await forwardToGrokBot(cfg, normalized);
      console.log(
        JSON.stringify({
          eventType: payload.type,
          noteId: note.id,
          userId: user.id,
          grokbStatus: res.status,
        }),
      );

      if (auth.reservation) await auth.reservation.settle(res.ok);

      if (res.ok) {
        if (noteClaim) await noteClaim.settle(true);
        await maybeAck(cfg, note.id, ctx);
      }
      return grokRelayResponse(res);
    } finally {
      if (auth.reservation) await auth.reservation.settle(false);
    }
  } finally {
    if (noteClaim?.ok) await noteClaim.settle(false);
    inFlightNotes.delete(note.id);
  }
}

export default {
  async fetch(request, env, ctx) {
    const cfg = config(env);
    const url = new URL(request.url);

    if (request.method !== "POST" || (url.pathname !== "/" && url.pathname !== "/webhook")) {
      return new Response("method not allowed", { status: 405 });
    }

    const secret = request.headers.get("X-Misskey-Hook-Secret");
    if (!secret) return new Response("missing secret", { status: 401 });
    if (!(await secretMatches(secret, cfg.hookSecret))) {
      return new Response("unauthorized", { status: 401 });
    }

    const contentLength = Number(request.headers.get("Content-Length") ?? 0);
    if (contentLength > MAX_HOOK_BODY_BYTES) {
      return new Response("body too large", { status: 413 });
    }

    const bodyText = await readTextWithLimit(request, MAX_HOOK_BODY_BYTES);
    if (bodyText == null) return new Response("body too large", { status: 413 });

    let payload;
    try {
      payload = JSON.parse(bodyText);
    } catch {
      return new Response("invalid json", { status: 400 });
    }

    if (parseHttpOrigin(payload?.server) !== cfg.misskey) {
      return new Response("unknown server", { status: 403 });
    }

    if (!HOOK_TYPES.has(payload.type)) {
      return new Response("unsupported type", { status: 400 });
    }

    if (!isNoteHook(payload)) {
      return ignored("not-actionable-renote");
    }

    return processNoteEvent(cfg, payload, ctx);
  },
};