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
const QUOTA_CHECKPOINT_PREFIX = "quota-ckpt:";
const QUOTA_CHECKPOINT_SIZE = 16;
const QUOTA_CHECKPOINT_BATCH = 8;
const QUOTA_SCAN_BATCH = 4;
const MAX_QUOTA_RESERVE_ATTEMPTS = 32;
const MAX_ISOLATE_LEDGERS_PER_KEY = 16;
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
const isolateQuotaLedgers = new Map();

function isRateLimitWriteError(err) {
  return err?.status === 429 || /429|too many|one write|1 write|rate/i.test(String(err));
}

function trackInFlightQuota(key, attemptId, seq, base, ledgerId) {
  let state = inFlightQuotaClaims.get(key);
  if (!state) {
    state = new Map();
    inFlightQuotaClaims.set(key, state);
  }
  state.set(attemptId, { seq, base, ledgerId });
}

function untrackInFlightQuota(key, attemptId) {
  const state = inFlightQuotaClaims.get(key);
  if (!state) return;
  state.delete(attemptId);
  if (state.size === 0) {
    inFlightQuotaClaims.delete(key);
  }
}

function pruneIsolateLedgers(now) {
  if (isolateQuotaLedgers.size === 0) return;
  const cutoff = `${RATE_PREFIX}${JST_DAY.format(now - 86_400_000)}:`;
  for (const k of isolateQuotaLedgers.keys()) {
    if (k < cutoff) isolateQuotaLedgers.delete(k);
  }
}

function createLedgerRecord(storage, base, ledgerId, initialized) {
  const storages = new WeakSet();
  storages.add(storage);
  const ledgerIds = new Set();
  if (ledgerId) ledgerIds.add(ledgerId);
  return {
    storages,
    ledgerIds,
    initialized,
    base,
    active: new Map(),
    committed: new Map(),
    cancelled: new Map(),
    maxSeq: 0,
  };
}

function registerLedgerRecord(key, record, now) {
  pruneIsolateLedgers(now);
  let records = isolateQuotaLedgers.get(key);
  if (!records) {
    records = [];
    isolateQuotaLedgers.set(key, records);
  }
  if (!records.includes(record)) {
    records.push(record);
    if (records.length > MAX_ISOLATE_LEDGERS_PER_KEY) {
      records.shift();
    }
  }
  return record;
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

function trimEnvValue(v) {
  if (typeof v !== "string" || v.trim() === "") return "";
  return v.replace(/^ +| +$/g, "");
}

function parseRawHttpUrl(raw) {
  if (typeof raw !== "string" || !raw) return null;
  if (/[\u0000-\u001f\u007f\s]/.test(raw) || raw.includes("\\")) return null;
  if (!/^https?:\/\//i.test(raw)) return null;
  const afterScheme = raw.slice(raw.indexOf("://") + 3);
  const restIdx = afterScheme.search(/[/?#]/);
  const authority = restIdx === -1 ? afterScheme : afterScheme.slice(0, restIdx);
  const rest = restIdx === -1 ? "" : afterScheme.slice(restIdx);
  if (!authority || authority.includes("@")) return null;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
    return null;
  }
  if (parsed.username || parsed.password) return null;
  return { parsed, rest };
}

function parseHttpOrigin(raw) {
  const result = parseRawHttpUrl(raw);
  if (!result) return null;
  if (result.rest !== "" && result.rest !== "/") return null;
  return result.parsed.origin;
}

function normalizeMisskeyOrigin(raw) {
  let candidate;
  if (/^https?:\/\//i.test(raw)) {
    candidate = raw;
  } else {
    const withoutTrailingSlash = raw.endsWith("/") ? raw.slice(0, -1) : raw;
    if (withoutTrailingSlash.includes("/")) throw new Error("invalid misskey host");
    if (/^[a-z][a-z0-9+.-]*:/i.test(withoutTrailingSlash) && !/^[^:]+:\d+$/.test(withoutTrailingSlash)) {
      throw new Error("invalid misskey host");
    }
    candidate = `https://${raw}`;
  }
  const origin = parseHttpOrigin(candidate);
  if (!origin) throw new Error("invalid misskey host");
  return origin;
}

function validateHttpUrl(raw, name) {
  const result = parseRawHttpUrl(raw);
  if (!result) throw new Error(`invalid ${name}`);
  const hashIdx = result.rest.indexOf("#");
  const beforeHash = hashIdx === -1 ? result.rest : result.rest.slice(0, hashIdx);
  const rawHash = hashIdx === -1 ? "" : result.rest.slice(hashIdx);
  const queryIdx = beforeHash.indexOf("?");
  const rawPath = queryIdx === -1 ? beforeHash : beforeHash.slice(0, queryIdx);
  const rawQuery = queryIdx === -1 ? "" : beforeHash.slice(queryIdx);
  if (rawQuery === "?" || rawHash === "#") throw new Error(`invalid ${name}`);
  if (rawPath.includes("//") || rawPath.split("/").some((seg) => /^(?:\.|%2e){1,2}$/i.test(seg))) {
    throw new Error(`invalid ${name}`);
  }
  return raw;
}

export function config(env) {
  const rawGrokbUrl = trimEnvValue(env.GROKBOT_WEBHOOK_URL);
  const rawMisskey = trimEnvValue(env.MISSKEY_HOST) || trimEnvValue(env.MISSKEY_ORIGIN);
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

function parseQuotaBase(raw) {
  if (raw == null) return null;
  const text = String(raw);
  const sep = text.indexOf(":");
  if (sep === -1) return { base: parseKvCount(text), ledgerId: null };
  return {
    base: parseKvCount(text.slice(0, sep)),
    ledgerId: text.slice(sep + 1) || null,
  };
}

function formatQuotaBase(base, ledgerId) {
  return `${base}:${ledgerId}`;
}

function parseQuotaClaim(raw) {
  if (raw == null) return null;
  const text = String(raw);
  if (!text) return null;
  const firstSep = text.indexOf(":");
  if (firstSep === -1) return { id: text, base: null, ledgerId: null };
  const secondSep = text.indexOf(":", firstSep + 1);
  if (secondSep === -1) {
    return {
      id: text.slice(0, firstSep),
      base: parseKvCount(text.slice(firstSep + 1)),
      ledgerId: null,
    };
  }
  return {
    id: text.slice(0, firstSep),
    base: parseKvCount(text.slice(firstSep + 1, secondSep)),
    ledgerId: text.slice(secondSep + 1) || null,
  };
}

function formatQuotaClaim(attemptId, base, ledgerId) {
  return `${attemptId}:${base}:${ledgerId}`;
}

function parseQuotaCheckpoint(raw) {
  if (raw == null) return null;
  const parts = String(raw).split(":");
  if (parts.length < 2) return null;
  const committed = parseInt(parts[0], 10);
  const base = parseInt(parts[1], 10);
  if (!Number.isFinite(committed) || !Number.isFinite(base)) return null;
  return { committed, base, ledgerId: parts[2] || null };
}

function formatQuotaCheckpoint(committed, base, ledgerId) {
  return `${committed}:${base}:${ledgerId ?? ""}`;
}

async function verifyRecordInStorage(storage, key, record) {
  const committedIds = [...record.committed.keys()];
  for (let i = committedIds.length - 1; i >= 0; i -= 1) {
    if (Boolean(await storage.get(`${QUOTA_DONE_PREFIX}${key}:${committedIds[i]}`))) {
      return true;
    }
  }
  const activeEntries = [...record.active.entries()];
  const probeActive =
    activeEntries.length <= 2 ? activeEntries : [activeEntries[0], activeEntries.at(-1)];
  for (const [id, seq] of probeActive) {
    const parsed = parseQuotaClaim(await storage.get(`${QUOTA_CLAIM_PREFIX}${key}:${seq}`));
    if (parsed?.id === id) return true;
  }
  const cancelledIds = [...record.cancelled.keys()];
  const probeCancelled =
    cancelledIds.length <= 2 ? cancelledIds : [cancelledIds[0], cancelledIds.at(-1)];
  for (const id of probeCancelled) {
    if (Boolean(await storage.get(`${QUOTA_CANCEL_PREFIX}${key}:${id}`))) {
      return true;
    }
  }
  return false;
}

async function resolveLedgerRecord(storage, key, observedLedgerIds, now) {
  pruneIsolateLedgers(now);
  const records = isolateQuotaLedgers.get(key);
  if (!records || records.length === 0) return null;

  for (let i = records.length - 1; i >= 0; i -= 1) {
    if (records[i].storages.has(storage)) {
      for (const id of observedLedgerIds) records[i].ledgerIds.add(id);
      return records[i];
    }
  }

  if (observedLedgerIds.size > 0) {
    for (let i = records.length - 1; i >= 0; i -= 1) {
      for (const id of observedLedgerIds) {
        if (records[i].ledgerIds.has(id)) {
          records[i].storages.add(storage);
          for (const oid of observedLedgerIds) records[i].ledgerIds.add(oid);
          return records[i];
        }
      }
    }
  }

  for (let i = records.length - 1; i >= 0; i -= 1) {
    if (await verifyRecordInStorage(storage, key, records[i])) {
      records[i].storages.add(storage);
      for (const id of observedLedgerIds) records[i].ledgerIds.add(id);
      return records[i];
    }
  }
  return null;
}

async function readQuotaCheckpoints(storage, key, rawCkpt0) {
  const first = parseQuotaCheckpoint(rawCkpt0);
  if (!first) {
    return { count: 0, committed: 0, base: null, ledgerIds: [] };
  }
  let count = 1;
  let committed = first.committed;
  const base = first.base;
  const ledgerIds = first.ledgerId ? [first.ledgerId] : [];
  let idx = 1;
  for (;;) {
    const batch = await Promise.all(
      Array.from({ length: QUOTA_CHECKPOINT_BATCH }, (_, i) =>
        storage.get(`${QUOTA_CHECKPOINT_PREFIX}${key}:${idx + i}`),
      ),
    );
    let stopped = false;
    for (const raw of batch) {
      const parsed = parseQuotaCheckpoint(raw);
      if (!parsed) {
        stopped = true;
        break;
      }
      count += 1;
      committed += parsed.committed;
      if (parsed.ledgerId) ledgerIds.push(parsed.ledgerId);
    }
    if (stopped) break;
    idx += QUOTA_CHECKPOINT_BATCH;
  }
  return { count, committed, base, ledgerIds };
}

async function inspectQuota(storage, key, now = Date.now(), { writeCheckpoints = false } = {}) {
  const [rawBase, rawMain, rawCkpt0] = await Promise.all([
    storage.get(`${QUOTA_BASE_PREFIX}${key}`),
    storage.get(key),
    storage.get(`${QUOTA_CHECKPOINT_PREFIX}${key}:0`),
  ]);
  const parsedBase = parseQuotaBase(rawBase);
  const main = parseKvCount(rawMain);
  const inFlight = inFlightQuotaClaims.get(key) ?? null;
  const ckpt = await readQuotaCheckpoints(storage, key, rawCkpt0);

  const observedLedgerIds = new Set(ckpt.ledgerIds);
  if (parsedBase?.ledgerId) observedLedgerIds.add(parsedBase.ledgerId);
  if (inFlight) {
    for (const info of inFlight.values()) {
      if (info.ledgerId) observedLedgerIds.add(info.ledgerId);
    }
  }

  const checkpointEndSeq = ckpt.count * QUOTA_CHECKPOINT_SIZE;
  const scannedClaims = [];
  const seenSeqs = new Set();
  let highestKvSeq = checkpointEndSeq;
  let claimBase = null;
  let seq = checkpointEndSeq + 1;

  for (;;) {
    const batch = await Promise.all(
      Array.from({ length: QUOTA_SCAN_BATCH }, (_, i) =>
        storage.get(`${QUOTA_CLAIM_PREFIX}${key}:${seq + i}`),
      ),
    );
    let anyFound = false;
    for (let i = 0; i < batch.length; i += 1) {
      const parsed = parseQuotaClaim(batch[i]);
      if (!parsed) continue;
      anyFound = true;
      const s = seq + i;
      seenSeqs.add(s);
      highestKvSeq = s;
      if (claimBase == null && parsed.base != null) claimBase = parsed.base;
      if (parsed.ledgerId) observedLedgerIds.add(parsed.ledgerId);
      scannedClaims.push({ seq: s, ...parsed });
    }
    if (!anyFound) break;
    seq += QUOTA_SCAN_BATCH;
  }

  const claimStatuses =
    scannedClaims.length > 0
      ? await Promise.all(
          scannedClaims.map(async (c) => {
            const [cancelled, done] = await Promise.all([
              storage.get(`${QUOTA_CANCEL_PREFIX}${key}:${c.id}`),
              storage.get(`${QUOTA_DONE_PREFIX}${key}:${c.id}`),
            ]);
            return { ...c, cancelled: Boolean(cancelled), done: Boolean(done) };
          }),
        )
      : [];

  const local = await resolveLedgerRecord(storage, key, observedLedgerIds, now);

  const activeIds = new Set();
  const committedIds = new Set();
  const cancelledIds = new Set(local ? local.cancelled.keys() : []);

  if (local) {
    for (const [id, s] of local.active) {
      if (s > checkpointEndSeq && !cancelledIds.has(id)) {
        activeIds.add(id);
        seenSeqs.add(s);
      }
    }
    for (const [id, s] of local.committed) {
      if (s > checkpointEndSeq && !cancelledIds.has(id)) {
        activeIds.add(id);
        committedIds.add(id);
        seenSeqs.add(s);
      }
    }
  }

  let inFlightBase = null;
  let inFlightMaxSeq = 0;
  if (inFlight) {
    for (const [id, info] of inFlight) {
      inFlightMaxSeq = Math.max(inFlightMaxSeq, info.seq);
      if (inFlightBase == null && info.base != null) inFlightBase = info.base;
      if (info.seq > checkpointEndSeq && !cancelledIds.has(id)) {
        activeIds.add(id);
        seenSeqs.add(info.seq);
      }
    }
  }

  const kvStatusBySeq = new Map();
  for (const c of claimStatuses) {
    kvStatusBySeq.set(c.seq, c);
    if (c.cancelled || cancelledIds.has(c.id)) {
      cancelledIds.add(c.id);
      activeIds.delete(c.id);
      committedIds.delete(c.id);
    } else {
      activeIds.add(c.id);
      if (c.done || local?.committed.has(c.id)) {
        committedIds.add(c.id);
      }
    }
  }

  let initialized = true;
  let base;
  if (parsedBase != null) {
    base = parsedBase.base;
  } else if (ckpt.base != null) {
    base = ckpt.base;
  } else if (claimBase != null) {
    base = claimBase;
  } else if (local != null) {
    initialized = local.initialized;
    base = local.base;
  } else if (inFlightBase != null) {
    base = inFlightBase;
  } else if (scannedClaims.length > 0) {
    base = Math.max(0, main - committedIds.size);
  } else {
    initialized = false;
    base = main;
  }

  const ledgerId =
    parsedBase?.ledgerId ??
    observedLedgerIds.values().next().value ??
    local?.ledgerIds.values().next().value ??
    null;

  if (local) {
    local.maxSeq = Math.max(local.maxSeq, highestKvSeq);
    if (initialized) {
      local.initialized = true;
      local.base = base;
    }
    if (ledgerId) local.ledgerIds.add(ledgerId);
  }

  if (writeCheckpoints && initialized && kvStatusBySeq.size >= QUOTA_CHECKPOINT_SIZE) {
    let nextChunk = ckpt.count;
    for (;;) {
      const start = nextChunk * QUOTA_CHECKPOINT_SIZE + 1;
      const end = start + QUOTA_CHECKPOINT_SIZE - 1;
      let chunkCommitted = 0;
      let complete = true;
      for (let s = start; s <= end; s += 1) {
        const st = kvStatusBySeq.get(s);
        if (!st || (!st.cancelled && !st.done)) {
          complete = false;
          break;
        }
        if (!st.cancelled && st.done) chunkCommitted += 1;
      }
      if (!complete) break;
      try {
        await storage.put(
          `${QUOTA_CHECKPOINT_PREFIX}${key}:${nextChunk}`,
          formatQuotaCheckpoint(chunkCommitted, base, ledgerId),
          { expirationTtl: 86_400 },
        );
      } catch {
        break;
      }
      nextChunk += 1;
    }
  }

  const ledgerCommitted = base + ckpt.committed + committedIds.size;
  const ledgerActive = base + ckpt.committed + activeIds.size;
  const inFlightCount = activeIds.size - committedIds.size;
  const committed = Math.max(ledgerCommitted, main);
  const active = Math.max(ledgerActive, main + inFlightCount);
  const localMaxSeq = Math.max(local ? local.maxSeq : 0, inFlightMaxSeq);

  return {
    initialized,
    base,
    ledgerId,
    main,
    ledgerActive,
    inFlightCount,
    active,
    committed,
    checkpointEndSeq,
    nextSeq: Math.max(highestKvSeq, localMaxSeq) + 1,
    seenSeqs,
    local,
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
  const reservation = await reserveDailySlot(storage, userId, now);
  if (!reservation) return false;
  return reservation.settle(true);
}

async function reserveDailySlot(storage, userId, now = Date.now()) {
  const key = dailyRateKey(userId, now);
  return withKeyLock(dailyRateLocks, key, async () => {
    try {
      const collidedSeqs = new Set();
      let minSeq = 1;
      let baseConfirmed = false;
      let lockedBase = null;
      let lockedLedgerId = null;

      for (let attempt = 0; attempt < MAX_QUOTA_RESERVE_ATTEMPTS; attempt += 1) {
        const state = await inspectQuota(storage, key, now, { writeCheckpoints: true });
        let unseenActive = 0;
        for (const s of collidedSeqs) {
          if (s > state.checkpointEndSeq && !state.seenSeqs.has(s)) {
            unseenActive += 1;
          }
        }
        const effectiveBase = state.initialized ? state.base : (lockedBase ?? state.base);
        const baseLedgerActive = state.initialized ? state.ledgerActive : effectiveBase;
        const effectiveActive = Math.max(
          baseLedgerActive + unseenActive,
          state.main + state.inFlightCount,
        );
        if (effectiveActive >= DAILY_LIMIT) return null;

        const ledgerId = state.ledgerId ?? lockedLedgerId ?? crypto.randomUUID();
        if (!state.initialized && !baseConfirmed) {
          const baseKey = `${QUOTA_BASE_PREFIX}${key}`;
          try {
            await storage.put(baseKey, formatQuotaBase(effectiveBase, ledgerId), {
              expirationTtl: 86_400,
            });
            baseConfirmed = true;
            lockedBase = effectiveBase;
            lockedLedgerId = ledgerId;
          } catch (e) {
            let existingBase = null;
            try {
              existingBase = parseQuotaBase(await storage.get(baseKey));
            } catch {
              existingBase = null;
            }
            if (existingBase != null) {
              baseConfirmed = true;
              lockedBase = existingBase.base;
              lockedLedgerId = existingBase.ledgerId ?? ledgerId;
            } else if (isRateLimitWriteError(e)) {
              baseConfirmed = true;
              lockedBase = effectiveBase;
              lockedLedgerId = ledgerId;
            } else {
              console.warn(JSON.stringify({ error: "rate-limit-storage", detail: String(e) }));
              return null;
            }
          }
        } else if (state.initialized) {
          baseConfirmed = true;
          lockedBase = state.base;
          lockedLedgerId = ledgerId;
        }

        const targetSeq = Math.max(state.nextSeq, minSeq);
        const attemptId = crypto.randomUUID();
        const claimKey = `${QUOTA_CLAIM_PREFIX}${key}:${targetSeq}`;
        const claimBase = lockedBase ?? effectiveBase;
        const claimLedgerId = lockedLedgerId ?? ledgerId;

        try {
          await storage.put(claimKey, formatQuotaClaim(attemptId, claimBase, claimLedgerId), {
            expirationTtl: 86_400,
          });
        } catch (e) {
          let existingClaim = null;
          try {
            existingClaim = await storage.get(claimKey);
          } catch {
            existingClaim = null;
          }
          if (existingClaim != null || isRateLimitWriteError(e)) {
            collidedSeqs.add(targetSeq);
            minSeq = targetSeq + 1;
            continue;
          }
          console.warn(JSON.stringify({ error: "rate-limit-storage", detail: String(e) }));
          return null;
        }

        const entry =
          state.local ??
          registerLedgerRecord(
            key,
            createLedgerRecord(storage, claimBase, claimLedgerId, true),
            now,
          );
        entry.initialized = true;
        entry.base = claimBase;
        entry.storages.add(storage);
        entry.ledgerIds.add(claimLedgerId);
        entry.active.set(attemptId, targetSeq);
        entry.maxSeq = Math.max(entry.maxSeq, targetSeq);
        trackInFlightQuota(key, attemptId, targetSeq, claimBase, claimLedgerId);

        let settled = false;
        return {
          key,
          async settle(commit) {
            if (settled) return false;
            settled = true;
            return withKeyLock(dailyRateLocks, key, async () => {
              try {
                if (commit === true) {
                  try {
                    await storage.put(`${QUOTA_DONE_PREFIX}${key}:${attemptId}`, "1", {
                      expirationTtl: 86_400,
                    });
                  } catch (e) {
                    console.warn(JSON.stringify({ error: "rate-limit-storage", detail: String(e) }));
                    return false;
                  }
                  entry.committed.set(attemptId, targetSeq);
                  try {
                    const after = await inspectQuota(storage, key, now);
                    await storage.put(key, String(after.committed), { expirationTtl: 86_400 });
                  } catch (e) {
                    console.warn(JSON.stringify({ error: "rate-limit-storage", detail: String(e) }));
                  }
                  return true;
                }
                entry.active.delete(attemptId);
                entry.committed.delete(attemptId);
                try {
                  await storage.put(`${QUOTA_CANCEL_PREFIX}${key}:${attemptId}`, "1", {
                    expirationTtl: 86_400,
                  });
                  entry.cancelled.set(attemptId, targetSeq);
                } catch (e) {
                  console.warn(JSON.stringify({ error: "rate-limit-storage", detail: String(e) }));
                }
                return false;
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
    let minFreeSeq = 0;
    for (let attempt = 0; attempt < MAX_NOTE_CLAIMS; attempt += 1) {
      if (Boolean(await storage.get(`${SEEN_NOTE_PREFIX}${noteId}`))) {
        return { ok: false };
      }
      const existingIds = await Promise.all(
        Array.from({ length: MAX_NOTE_CLAIMS }, (_, i) =>
          storage.get(`${NOTE_CLAIM_PREFIX}${noteId}:${i + 1}`),
        ),
      );
      const occupied = [];
      let freeSeq = null;
      for (let i = 0; i < MAX_NOTE_CLAIMS; i += 1) {
        if (existingIds[i]) {
          occupied.push({ seq: i + 1, id: existingIds[i] });
        } else if (freeSeq == null && i + 1 > minFreeSeq) {
          freeSeq = i + 1;
        }
      }
      if (occupied.length > 0) {
        const cancels = await Promise.all(
          occupied.map(({ id }) => storage.get(`${NOTE_CANCEL_PREFIX}${noteId}:${id}`)),
        );
        if (cancels.some((c) => !c)) {
          return { ok: false };
        }
      }
      if (freeSeq == null) {
        return { ok: false };
      }
      const claimKey = `${NOTE_CLAIM_PREFIX}${noteId}:${freeSeq}`;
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
          minFreeSeq = freeSeq;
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

async function checkActorPermission(user, cfg) {
  if (isOwner(user, cfg)) return { allowed: true, isOwner: true };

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

  return { allowed: true, isOwner: false };
}

export async function authorizeActor(user, cfg, now = Date.now()) {
  const perm = await checkActorPermission(user, cfg);
  if (!perm.allowed) return perm;

  if (perm.isOwner || !cfg.rateLimit) {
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
  let reservation = null;
  try {
    const perm = await checkActorPermission(user, cfg);
    if (!perm.allowed) {
      if (perm.status === 503) {
        return new Response("relation check unavailable", { status: 503 });
      }
      return ignored(perm.reason);
    }

    if (cfg.rateLimit) {
      noteClaim = await claimNote(cfg.rateLimit, note.id);
      if (!noteClaim.ok) {
        return ignored("duplicate-note");
      }
    }

    if (!perm.isOwner && cfg.rateLimit) {
      reservation = await reserveDailySlot(cfg.rateLimit, user.id);
      if (!reservation) {
        return ignored("rate-limited");
      }
    }

    const normalized = normalizeNoteEvent(payload, cfg.misskey, { isOwner: perm.isOwner });
    const res = await forwardToGrokBot(cfg, normalized);
    console.log(
      JSON.stringify({
        eventType: payload.type,
        noteId: note.id,
        userId: user.id,
        grokbStatus: res.status,
      }),
    );

    if (reservation) await reservation.settle(res.ok);

    if (res.ok) {
      if (noteClaim) await noteClaim.settle(true);
      await maybeAck(cfg, note.id, ctx);
    }
    return grokRelayResponse(res);
  } finally {
    if (reservation) await reservation.settle(false);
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