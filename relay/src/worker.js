// Cloudflare Worker: Misskey webhook -> Grok Bot routine trigger.
// POST / : verify X-Misskey-Hook-Secret, filter, normalize, forward to GROKBOT_WEBHOOK_URL.

const HOOK_TYPES = new Set(["mention", "reply", "renote", "quote"]);
const NOTE_HOOK_TYPES = new Set(["mention", "reply", "quote"]);
const MAX_HOOK_BODY_BYTES = 64 * 1024;
const DAILY_LIMIT = 10;
/** 相互フォロー以外（actorRelation=other）の短時間レート制限（isolate 内メモリのみ；KV は使わない） */
const OTHER_BURST_WINDOW_MS = 60_000;
const OTHER_BURST_MAX = 5;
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
const MAX_NOTE_CLAIMS = 32;
const ORPHAN_CLAIM_GRACE_MS = 5_000;
const MAX_KV_BULK_GET = 100;
const SEEN_NOTE_TTL_SECONDS = 300;
const RELATION_TIMEOUT_MS = 1_500;
const WEBHOOK_DEADLINE_MS = 4_500;
const RESPONSE_DEADLINE_MS = 4_800;
const FORWARD_TIMEOUT_MAX_MS = 4_000;
const VISIBLE_ASCII_SECRET_RE = /^[\x21-\x7e]+$/;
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
const abandonedNoteClaims = new Map();
const inFlightQuotaClaims = new Map();
const isolateQuotaLedgers = new Map();
const otherBurstWindows = new Map();

function safeDecodeUriComponent(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function normalizeUrlPath(pathname) {
  return pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
}

function sanitizeErrorDetail(err, secrets = []) {
  let text = String(err);
  const tokens = new Set();
  const secretUrls = [];
  for (const s of secrets) {
    if (typeof s !== "string") continue;
    const trimmed = s.trim();
    if (!trimmed) continue;
    tokens.add(s);
    tokens.add(trimmed);
    const escaped = JSON.stringify(s).slice(1, -1);
    if (escaped) tokens.add(escaped);
    const trimmedEscaped = JSON.stringify(trimmed).slice(1, -1);
    if (trimmedEscaped) tokens.add(trimmedEscaped);
    try {
      const encoded = encodeURIComponent(trimmed);
      if (encoded) tokens.add(encoded);
    } catch {}
    try {
      const uriEncoded = encodeURI(trimmed);
      if (uriEncoded) tokens.add(uriEncoded);
    } catch {}
    if (/^https?:\/\//i.test(trimmed)) {
      tokens.add(trimmed.replaceAll("/", "\\/"));
      try {
        const parsed = new URL(trimmed);
        secretUrls.push({
          origin: parsed.origin,
          normPath: normalizeUrlPath(parsed.pathname),
          normDecodedPath: normalizeUrlPath(safeDecodeUriComponent(parsed.pathname)),
        });
        tokens.add(parsed.href);
        tokens.add(JSON.stringify(parsed.href).slice(1, -1));
        tokens.add(parsed.href.replaceAll("/", "\\/"));
        tokens.add(encodeURIComponent(parsed.href));
      } catch {}
    }
  }
  if (secretUrls.length > 0) {
    text = text.replace(/https?:\/\/[^\s"']+/gi, (match) => {
      const [, candidate, trailing] = match.match(/^(.*?)([),.;:\]}>`]*)$/);
      const candidates = candidate !== match ? [candidate, match] : [match];
      for (const raw of candidates) {
        try {
          const parsed = new URL(raw);
          const normPath = normalizeUrlPath(parsed.pathname);
          const normDecodedPath = normalizeUrlPath(safeDecodeUriComponent(parsed.pathname));
          const matched = secretUrls.some(
            (su) =>
              parsed.origin === su.origin &&
              (normPath === su.normPath ||
                normDecodedPath === su.normDecodedPath ||
                (su.normPath !== "/" &&
                  (normPath.startsWith(`${su.normPath}/`) ||
                    normDecodedPath.startsWith(`${su.normDecodedPath}/`)))),
          );
          if (matched) {
            return raw === match ? "[REDACTED]" : `[REDACTED]${trailing}`;
          }
        } catch {}
      }
      return match;
    });
  }
  text = text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s"'?#]+@/gi, "$1[REDACTED]@");
  for (const token of [...tokens].sort((a, b) => b.length - a.length)) {
    text = text.replaceAll(token, "[REDACTED]");
  }
  return text.replace(/Bearer\s+[^\s"']+/gi, "Bearer [REDACTED]");
}

function cfgSecrets(cfg) {
  return [cfg?.grokbSecret, cfg?.misskeyToken, cfg?.hookSecret, cfg?.grokbUrl];
}

function isRateLimitWriteError(err) {
  const msg = String(err);
  if (
    /too many (?:api requests|subrequests)|\b(?:daily|per\s+day|day\s+limit|account|plan|free\s+tier|monthly|quota)\b/i.test(
      msg,
    )
  ) {
    return false;
  }
  return /\b(?:1|one)\s+write\b|per\s+second|same\s+key/i.test(msg);
}

async function kvGetMany(storage, keys) {
  if (keys.length === 0) return new Map();
  if (keys.length === 1) {
    return new Map([[keys[0], await storage.get(keys[0])]]);
  }
  if (keys.length > MAX_KV_BULK_GET) {
    const merged = new Map();
    for (let i = 0; i < keys.length; i += MAX_KV_BULK_GET) {
      const part = await kvGetMany(storage, keys.slice(i, i + MAX_KV_BULK_GET));
      for (const [k, v] of part) merged.set(k, v);
    }
    return merged;
  }
  try {
    const bulk = await storage.get(keys);
    if (bulk instanceof Map) return bulk;
  } catch (e) {
    if (!(e instanceof TypeError)) throw e;
  }
  return new Map(await Promise.all(keys.map(async (k) => [k, await storage.get(k)])));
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

function isLoopbackHost(hostname) {
  const host = hostname.toLowerCase();
  return (
    host === "localhost" ||
    host === "[::1]" ||
    host === "::1" ||
    /^127\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/.test(
      host,
    )
  );
}

function parseRawHttpUrl(raw) {
  if (typeof raw !== "string" || !raw) return null;
  if (/[\u0000-\u001f\u007f-\u009f\s]/.test(raw) || raw.includes("\\")) return null;
  if (!/^https?:\/\//i.test(raw)) return null;
  const afterScheme = raw.slice(raw.indexOf("://") + 3);
  const restIdx = afterScheme.search(/[/?#]/);
  const authority = restIdx === -1 ? afterScheme : afterScheme.slice(0, restIdx);
  const rest = restIdx === -1 ? "" : afterScheme.slice(restIdx);
  if (!authority || authority.includes("@")) return null;
  if (authority.startsWith("[")) {
    const closeIdx = authority.indexOf("]");
    if (closeIdx === -1) return null;
    const afterBracket = authority.slice(closeIdx + 1);
    if (afterBracket && !/^:\d+$/.test(afterBracket)) return null;
  } else {
    const colonIdx = authority.indexOf(":");
    if (colonIdx !== -1 && !/^\d+$/.test(authority.slice(colonIdx + 1))) return null;
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
    return null;
  }
  if (parsed.port === "0") return null;
  if (parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname)) {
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

function validateRequiredSecret(v, name) {
  if (typeof v !== "string" || v.trim() === "") {
    throw new Error(`missing ${name}`);
  }
  if (!VISIBLE_ASCII_SECRET_RE.test(v)) {
    throw new Error(`invalid ${name}`);
  }
  return v;
}

function validateOptionalSecret(v, name) {
  if (v == null || v === "") return "";
  if (typeof v !== "string" || !VISIBLE_ASCII_SECRET_RE.test(v)) {
    throw new Error(`invalid ${name}`);
  }
  return v;
}

function normalizeUsername(v) {
  return typeof v === "string" ? v.trim().replace(/^@/, "").toLowerCase() : "";
}

export function config(env) {
  const rawGrokbUrl = trimEnvValue(env.GROKBOT_WEBHOOK_URL);
  const rawMisskey = trimEnvValue(env.MISSKEY_HOST) || trimEnvValue(env.MISSKEY_ORIGIN);
  if (!rawGrokbUrl) throw new Error("missing GROKBOT_WEBHOOK_URL");
  const grokbSecret = validateRequiredSecret(env.GROKBOT_WEBHOOK_SECRET, "GROKBOT_WEBHOOK_SECRET");
  const hookSecret = validateRequiredSecret(env.MISSKEY_HOOK_SECRET, "MISSKEY_HOOK_SECRET");
  if (!rawMisskey) throw new Error("missing misskey host");

  const grokbUrl = validateHttpUrl(rawGrokbUrl, "GROKBOT_WEBHOOK_URL");
  if (/\/YOUR_ROUTINE_ID(?:\/|$)/.test(new URL(grokbUrl).pathname)) {
    throw new Error("invalid GROKBOT_WEBHOOK_URL");
  }
  const misskey = normalizeMisskeyOrigin(rawMisskey);
  const misskeyToken = validateOptionalSecret(env.MISSKEY_TOKEN, "MISSKEY_TOKEN");

  const ownerUserId =
    typeof env.MISSKEY_OWNER_USER_ID === "string" ? env.MISSKEY_OWNER_USER_ID.trim() : "";
  const ownerUsername = normalizeUsername(env.MISSKEY_OWNER_USERNAME);
  const hasOwnerId = !PLACEHOLDER_OWNER_IDS.has(ownerUserId);
  const hasOwnerName = !PLACEHOLDER_OWNER_NAMES.has(ownerUsername);
  if (!hasOwnerId && !hasOwnerName) {
    throw new Error("missing owner: set MISSKEY_OWNER_USER_ID or MISSKEY_OWNER_USERNAME");
  }
  const botUserId =
    typeof env.MISSKEY_BOT_USER_ID === "string" ? env.MISSKEY_BOT_USER_ID.trim() : "";
  const hasBotId = !PLACEHOLDER_BOT_IDS.has(botUserId);
  const botUsername = normalizeUsername(env.MISSKEY_BOT_USERNAME);

  return {
    grokbUrl,
    grokbSecret,
    hookSecret,
    misskey,
    botUserId: hasBotId ? botUserId : "",
    botUsername: hasBotId ? "" : botUsername,
    ownerUserId: hasOwnerId ? ownerUserId : "",
    ownerUsername: hasOwnerId ? "" : ownerUsername,
    allowMutual: env.ALLOW_MUTUAL_FOLLOWS === "true",
    allowNonMutualMentions: env.ALLOW_NON_MUTUAL_MENTIONS === "true",
    allowDm: env.ALLOW_DM === "true",
    misskeyToken,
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
  if (typeof provided !== "string" || typeof expected !== "string" || !provided || !expected) {
    return false;
  }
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

function hasNotePoll(note) {
  return Boolean(note?.poll && typeof note.poll === "object" && !Array.isArray(note.poll));
}

function hasNonEmptyString(v) {
  return typeof v === "string" && v.length > 0;
}

function summarizePoll(note) {
  if (!hasNotePoll(note) || !Array.isArray(note.poll.choices)) {
    return null;
  }
  return {
    multiple: note.poll.multiple === true,
    choices: note.poll.choices.map((c) => ({
      text: c?.text ?? "",
      votes: Number.isFinite(c?.votes) ? c.votes : 0,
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
    hasPoll: hasNotePoll(renote),
    poll: summarizePoll(renote),
  };
}

export function isNoteHook(payload) {
  if (!payload || typeof payload !== "object") return false;
  if (NOTE_HOOK_TYPES.has(payload.type)) return true;
  const note = payload.body?.note;
  return (
    payload.type === "renote" &&
    hasNonEmptyString(note?.renoteId) &&
    (hasNonEmptyString(note.text) ||
      hasNonEmptyString(note.cw) ||
      hasNonEmptyString(note.replyId) ||
      hasNotePoll(note) ||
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
    actorRelation: options.actorRelation ?? (options.isOwner === true ? "owner" : "mutual"),
    visibility: note.visibility ?? null,
    localOnly: note.localOnly === true,
    text: note.text ?? null,
    cw: note.cw ?? null,
    fileCount: noteFileCount(note),
    files: summarizeFiles(note),
    hasPoll: hasNotePoll(note),
    poll: summarizePoll(note),
    renote: normalizeRenote(note.renote),
    url: note.id ? `${base}/notes/${note.id}` : null,
    createdAt: note.createdAt ?? null,
  };
}

export function isOwner(user, cfg) {
  if (!user?.id) return false;
  if (cfg.ownerUserId) return user.id === cfg.ownerUserId;
  if (cfg.ownerUsername) {
    return (
      user.host === null &&
      typeof user.username === "string" &&
      user.username.toLowerCase() === cfg.ownerUsername
    );
  }
  return false;
}

export function isBotOrSelf(user, cfg) {
  if (!user) return true;
  if (user.isBot === true) return true;
  return isBotAccount(user, cfg);
}

export function isBotAccount(user, cfg) {
  if (!user) return false;
  if (cfg.botUserId && user.id === cfg.botUserId) return true;
  if (
    cfg.botUsername &&
    user.host === null &&
    typeof user.username === "string" &&
    user.username.toLowerCase() === cfg.botUsername
  ) {
    return true;
  }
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
    const batchKeys = Array.from(
      { length: QUOTA_CHECKPOINT_BATCH },
      (_, i) => `${QUOTA_CHECKPOINT_PREFIX}${key}:${idx + i}`,
    );
    const batchMap = await kvGetMany(storage, batchKeys);
    let stopped = false;
    for (const k of batchKeys) {
      const parsed = parseQuotaCheckpoint(batchMap.get(k));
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
  const baseKey = `${QUOTA_BASE_PREFIX}${key}`;
  const ckpt0Key = `${QUOTA_CHECKPOINT_PREFIX}${key}:0`;
  const initialMap = await kvGetMany(storage, [baseKey, key, ckpt0Key]);
  const rawBase = initialMap.get(baseKey);
  const rawMain = initialMap.get(key);
  const rawCkpt0 = initialMap.get(ckpt0Key);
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
    const batchKeys = Array.from(
      { length: QUOTA_SCAN_BATCH },
      (_, i) => `${QUOTA_CLAIM_PREFIX}${key}:${seq + i}`,
    );
    const batchMap = await kvGetMany(storage, batchKeys);
    let anyFound = false;
    for (let i = 0; i < batchKeys.length; i += 1) {
      const parsed = parseQuotaClaim(batchMap.get(batchKeys[i]));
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

  let claimStatuses = [];
  if (scannedClaims.length > 0) {
    const statusKeys = [];
    for (const c of scannedClaims) {
      statusKeys.push(`${QUOTA_CANCEL_PREFIX}${key}:${c.id}`, `${QUOTA_DONE_PREFIX}${key}:${c.id}`);
    }
    const statusMap = await kvGetMany(storage, statusKeys);
    claimStatuses = scannedClaims.map((c) => ({
      ...c,
      cancelled: Boolean(statusMap.get(`${QUOTA_CANCEL_PREFIX}${key}:${c.id}`)),
      done: Boolean(statusMap.get(`${QUOTA_DONE_PREFIX}${key}:${c.id}`)),
    }));
  }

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
    activeIds,
    committedIds,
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
    console.warn(JSON.stringify({ error: "rate-limit-storage", detail: sanitizeErrorDetail(e) }));
    return false;
  }
}

export async function takeDailySlot(storage, userId, now = Date.now()) {
  const slot = await reserveDailySlot(storage, userId, now);
  if (!slot.ok) return false;
  return slot.reservation.settle(true);
}

async function reserveDailySlot(
  storage,
  userId,
  now = Date.now(),
  secrets = [],
  preferredAttemptId = null,
  deadlineAt = null,
) {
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
        if (deadlineAt != null && Date.now() >= deadlineAt) {
          return { ok: false, reason: "deadline-exceeded" };
        }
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
        if (effectiveActive >= DAILY_LIMIT) return { ok: false, reason: "rate-limited" };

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
              console.warn(
                JSON.stringify({
                  error: "rate-limit-storage",
                  detail: sanitizeErrorDetail(e, secrets),
                }),
              );
              return { ok: false, reason: "rate-limit-unavailable" };
            }
          }
        } else if (state.initialized) {
          baseConfirmed = true;
          lockedBase = state.base;
          lockedLedgerId = ledgerId;
        }

        const targetSeq = Math.max(state.nextSeq, minSeq);
        const attemptId = preferredAttemptId || crypto.randomUUID();
        const claimKey = `${QUOTA_CLAIM_PREFIX}${key}:${targetSeq}`;
        const claimBase = lockedBase ?? effectiveBase;
        const claimLedgerId = lockedLedgerId ?? ledgerId;

        if (deadlineAt != null && Date.now() >= deadlineAt) {
          return { ok: false, reason: "deadline-exceeded" };
        }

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
          console.warn(
            JSON.stringify({
              error: "rate-limit-storage",
              detail: sanitizeErrorDetail(e, secrets),
            }),
          );
          return { ok: false, reason: "rate-limit-unavailable" };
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
        let cancelledLocally = false;
        function markCancelled() {
          if (cancelledLocally) return;
          cancelledLocally = true;
          entry.active.delete(attemptId);
          entry.committed.delete(attemptId);
          entry.cancelled.set(attemptId, targetSeq);
          untrackInFlightQuota(key, attemptId);
        }
        return {
          ok: true,
          reservation: {
            key,
            markCancelled,
            async settle(commit) {
              if (settled) return false;
              settled = true;
              if (commit !== true) {
                markCancelled();
                try {
                  await storage.put(`${QUOTA_CANCEL_PREFIX}${key}:${attemptId}`, "1", {
                    expirationTtl: 86_400,
                  });
                } catch (e) {
                  console.warn(
                    JSON.stringify({
                      error: "rate-limit-storage",
                      detail: sanitizeErrorDetail(e, secrets),
                    }),
                  );
                }
                return false;
              }
              return withKeyLock(dailyRateLocks, key, async () => {
                try {
                  try {
                    await storage.put(`${QUOTA_DONE_PREFIX}${key}:${attemptId}`, "1", {
                      expirationTtl: 86_400,
                    });
                  } catch (e) {
                    console.warn(
                      JSON.stringify({
                        error: "rate-limit-storage",
                        detail: sanitizeErrorDetail(e, secrets),
                      }),
                    );
                    return false;
                  }
                  entry.committed.set(attemptId, targetSeq);
                  try {
                    const after = await inspectQuota(storage, key, now);
                    await storage.put(key, String(after.committed), { expirationTtl: 86_400 });
                  } catch (e) {
                    console.warn(
                      JSON.stringify({
                        error: "rate-limit-storage",
                        detail: sanitizeErrorDetail(e, secrets),
                      }),
                    );
                  }
                  return true;
                } finally {
                  untrackInFlightQuota(key, attemptId);
                }
              });
            },
          },
        };
      }
      return { ok: false, reason: "rate-limit-unavailable" };
    } catch (e) {
      console.warn(
        JSON.stringify({ error: "rate-limit-storage", detail: sanitizeErrorDetail(e, secrets) }),
      );
      return { ok: false, reason: "rate-limit-unavailable" };
    }
  });
}

async function markSeenNote(storage, noteId, secrets = []) {
  try {
    await storage.put(`${SEEN_NOTE_PREFIX}${noteId}`, "1", { expirationTtl: SEEN_NOTE_TTL_SECONDS });
  } catch (e) {
    console.warn(
      JSON.stringify({ error: "dedup-storage-write", detail: sanitizeErrorDetail(e, secrets) }),
    );
  }
}

function pruneAbandonedNoteClaims(now = Date.now()) {
  for (const [id, expiresAt] of abandonedNoteClaims) {
    if (expiresAt <= now) abandonedNoteClaims.delete(id);
  }
}

function markAbandonedNoteClaim(attemptId, now = Date.now()) {
  pruneAbandonedNoteClaims(now);
  abandonedNoteClaims.set(attemptId, now + SEEN_NOTE_TTL_SECONDS * 1000);
}

function isAbandonedNoteClaim(attemptId, now = Date.now()) {
  pruneAbandonedNoteClaims(now);
  return abandonedNoteClaims.has(attemptId);
}

function parseNoteClaimValue(raw) {
  if (raw == null) return null;
  const text = String(raw);
  if (!text) return null;
  const firstSep = text.indexOf("|");
  if (firstSep === -1) return { id: text, createdAt: null, quotaKey: null };
  const secondSep = text.indexOf("|", firstSep + 1);
  if (secondSep === -1) return { id: text, createdAt: null, quotaKey: null };
  const id = text.slice(0, firstSep);
  const createdAt = parseInt(text.slice(firstSep + 1, secondSep), 10);
  const quotaKey = text.slice(secondSep + 1) || null;
  if (!id || !Number.isFinite(createdAt) || !quotaKey) {
    return { id: text, createdAt: null, quotaKey: null };
  }
  return { id, createdAt, quotaKey };
}

async function isOrphanedQuotaNoteClaim(storage, entry, now, quotaCache) {
  if (
    !entry?.quotaKey ||
    entry.createdAt == null ||
    now - entry.createdAt < ORPHAN_CLAIM_GRACE_MS
  ) {
    return false;
  }
  try {
    let state = quotaCache.get(entry.quotaKey);
    if (!state) {
      state = await inspectQuota(storage, entry.quotaKey, now);
      quotaCache.set(entry.quotaKey, state);
    }
    if (state.activeIds.has(entry.id) || state.committedIds.has(entry.id)) {
      return false;
    }
    if (
      state.checkpointEndSeq > 0 &&
      Boolean(await storage.get(`${QUOTA_DONE_PREFIX}${entry.quotaKey}:${entry.id}`))
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

const NOOP_NOTE_CLAIM = {
  ok: true,
  createdAt: null,
  markAbandoned() {},
  async settle() {},
};

async function claimNote(storage, noteId, secrets = [], quotaKey = null) {
  if (!storage) {
    return NOOP_NOTE_CLAIM;
  }
  const seenKey = `${SEEN_NOTE_PREFIX}${noteId}`;
  const claimKeys = Array.from(
    { length: MAX_NOTE_CLAIMS },
    (_, i) => `${NOTE_CLAIM_PREFIX}${noteId}:${i + 1}`,
  );
  const snapshotKeys = [seenKey, ...claimKeys];
  try {
    let minFreeSeq = 0;
    for (let attempt = 0; attempt < MAX_NOTE_CLAIMS; attempt += 1) {
      const quotaCache = new Map();
      const snapshot = await kvGetMany(storage, snapshotKeys);
      if (Boolean(snapshot.get(seenKey))) {
        return { ok: false };
      }
      const now = Date.now();
      const occupied = [];
      let maxOccupiedSeq = 0;
      for (let i = 0; i < MAX_NOTE_CLAIMS; i += 1) {
        const parsed = parseNoteClaimValue(snapshot.get(claimKeys[i]));
        if (parsed) {
          const seq = i + 1;
          occupied.push({ seq, ...parsed });
          maxOccupiedSeq = seq;
        }
      }
      if (occupied.length > 0) {
        const toCheck = occupied.filter((entry) => !isAbandonedNoteClaim(entry.id, now));
        if (toCheck.length > 0) {
          const cancelKeys = toCheck.map(({ id }) => `${NOTE_CANCEL_PREFIX}${noteId}:${id}`);
          const cancels = await kvGetMany(storage, cancelKeys);
          for (let i = 0; i < toCheck.length; i += 1) {
            if (cancels.get(cancelKeys[i])) continue;
            if (!(await isOrphanedQuotaNoteClaim(storage, toCheck[i], now, quotaCache))) {
              return { ok: false };
            }
          }
        }
      }

      const candidateSeq = Math.max(minFreeSeq, maxOccupiedSeq) + 1;
      if (candidateSeq > MAX_NOTE_CLAIMS) {
        return { ok: false };
      }

      const claimKey = claimKeys[candidateSeq - 1];
      const attemptId = crypto.randomUUID();
      const claimCreatedAt = Date.now();
      const claimValue = quotaKey ? `${attemptId}|${claimCreatedAt}|${quotaKey}` : attemptId;
      try {
        await storage.put(claimKey, claimValue, { expirationTtl: SEEN_NOTE_TTL_SECONDS });
      } catch (e) {
        let winner = null;
        try {
          winner = await storage.get(claimKey);
        } catch (readErr) {
          if (isRateLimitWriteError(e)) {
            console.warn(JSON.stringify({ error: "dedup-write-throttled", noteId }));
            return { ok: false };
          }
          console.warn(
            JSON.stringify({
              error: "dedup-storage-write",
              detail: sanitizeErrorDetail(readErr, secrets),
            }),
          );
          return NOOP_NOTE_CLAIM;
        }
        const parsedWinner = parseNoteClaimValue(winner);
        if (parsedWinner) {
          const winnerNow = Date.now();
          let winnerCancelled = isAbandonedNoteClaim(parsedWinner.id, winnerNow);
          if (!winnerCancelled) {
            let cancelled = null;
            try {
              cancelled = await storage.get(`${NOTE_CANCEL_PREFIX}${noteId}:${parsedWinner.id}`);
            } catch {
              return { ok: false };
            }
            winnerCancelled =
              Boolean(cancelled) ||
              (await isOrphanedQuotaNoteClaim(storage, parsedWinner, winnerNow, quotaCache));
          }
          if (!winnerCancelled) {
            return { ok: false };
          }
          minFreeSeq = candidateSeq;
          continue;
        }
        if (isRateLimitWriteError(e)) {
          console.warn(JSON.stringify({ error: "dedup-write-throttled", noteId }));
          return { ok: false };
        }
        console.warn(
          JSON.stringify({ error: "dedup-storage-write", detail: sanitizeErrorDetail(e, secrets) }),
        );
        return NOOP_NOTE_CLAIM;
      }
      let settled = false;
      return {
        ok: true,
        attemptId,
        createdAt: claimCreatedAt,
        markAbandoned() {
          markAbandonedNoteClaim(attemptId);
        },
        async settle(commit) {
          if (settled) return;
          settled = true;
          if (commit) {
            await markSeenNote(storage, noteId, secrets);
          } else {
            try {
              await storage.put(`${NOTE_CANCEL_PREFIX}${noteId}:${attemptId}`, "1", {
                expirationTtl: SEEN_NOTE_TTL_SECONDS,
              });
            } catch (e) {
              markAbandonedNoteClaim(attemptId);
              console.warn(
                JSON.stringify({
                  error: "dedup-storage-write",
                  detail: sanitizeErrorDetail(e, secrets),
                }),
              );
            }
          }
        },
      };
    }
    return { ok: false };
  } catch (e) {
    console.warn(
      JSON.stringify({ error: "dedup-storage-read", detail: sanitizeErrorDetail(e, secrets) }),
    );
    return NOOP_NOTE_CLAIM;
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
    redirect: "manual",
    signal,
  });
  if (!res.ok) {
    try {
      await res.body?.cancel();
    } catch {}
    throw new Error(`misskey ${endpoint} ${res.status}`);
  }
  if (res.status === 204 || res.status === 205) {
    try {
      await res.body?.cancel();
    } catch {}
    return null;
  }
  const text = await res.text();
  if (!text.trim()) return null;
  return JSON.parse(text);
}

async function forwardToGrokBot(cfg, body, timeoutMs = FORWARD_TIMEOUT_MAX_MS) {
  try {
    const res = await fetch(cfg.grokbUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": UA,
        Authorization: `Bearer ${cfg.grokbSecret}`,
      },
      body: JSON.stringify(body),
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    try {
      await res.body?.cancel();
    } catch {}
    return res;
  } catch (e) {
    console.warn(
      JSON.stringify({
        error: "grokb-forward-failed",
        detail: sanitizeErrorDetail(e, cfgSecrets(cfg)),
      }),
    );
    const status = e?.name === "TimeoutError" || e?.name === "AbortError" ? 504 : 502;
    return new Response(null, { status });
  }
}

function grokRelayResponse(res) {
  const status =
    res.status === 204 || res.status === 205
      ? 200
      : (res.status >= 300 && res.status < 400) || res.status < 200 || res.status > 599
        ? 502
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
    console.warn(
      JSON.stringify({ error: "ack-failed", detail: sanitizeErrorDetail(e, cfgSecrets(cfg)) }),
    );
  });
  ctx?.waitUntil?.(work);
}

export function isPublicOrHomeVisibility(note) {
  const v = note?.visibility;
  return v === "public" || v === "home";
}

export function isNonMutualMentionEligible(payload, note) {
  if (payload?.type !== "mention" && payload?.type !== "reply") return false;
  return isPublicOrHomeVisibility(note);
}

function pruneOtherBurstWindows(now) {
  for (const [uid, entry] of otherBurstWindows) {
    if (now - entry.start >= OTHER_BURST_WINDOW_MS) {
      otherBurstWindows.delete(uid);
    }
  }
}

function hasOtherBurstSlot(userId, now = Date.now()) {
  if (typeof userId !== "string" || !userId) return false;
  pruneOtherBurstWindows(now);
  const entry = otherBurstWindows.get(userId);
  return !entry || entry.count < OTHER_BURST_MAX;
}

function reserveOtherBurstSlot(userId, now = Date.now()) {
  if (typeof userId !== "string" || !userId) {
    return { ok: false, reason: "rate-limited" };
  }
  pruneOtherBurstWindows(now);
  let entry = otherBurstWindows.get(userId);
  if (!entry) {
    entry = { start: now, count: 0 };
    otherBurstWindows.set(userId, entry);
  }
  if (entry.count >= OTHER_BURST_MAX) {
    return { ok: false, reason: "rate-limited" };
  }
  entry.count += 1;
  let settled = false;
  let committed = false;
  let cancelled = false;
  function markCancelled() {
    if (cancelled || committed) return;
    cancelled = true;
    if (otherBurstWindows.get(userId) === entry && entry.count > 0) {
      entry.count -= 1;
      if (entry.count === 0) {
        otherBurstWindows.delete(userId);
      }
    }
  }
  return {
    ok: true,
    reservation: {
      markCancelled,
      async settle(commit) {
        if (settled) return false;
        settled = true;
        if (commit !== true) {
          markCancelled();
          return false;
        }
        committed = true;
        return true;
      },
    },
  };
}

export function consumeOtherBurstSlot(userId, now = Date.now()) {
  const slot = reserveOtherBurstSlot(userId, now);
  return slot.ok ? { ok: true } : slot;
}

export function resetOtherBurstWindowsForTests() {
  otherBurstWindows.clear();
}

async function fetchMutualRelation(user, cfg) {
  if (!cfg.misskeyToken) {
    console.warn(JSON.stringify({ error: "mutual-mode-missing-token" }));
    return { ok: false, reason: "mutual-mode-missing-token" };
  }
  let relation;
  try {
    relation = await misskeyApi(
      cfg,
      "users/relation",
      cfg.misskeyToken,
      { userId: user.id },
      AbortSignal.timeout(RELATION_TIMEOUT_MS),
    );
    if (Array.isArray(relation)) [relation] = relation;
  } catch (e) {
    console.warn(
      JSON.stringify({
        error: "relation-check-failed",
        detail: sanitizeErrorDetail(e, cfgSecrets(cfg)),
      }),
    );
    return { ok: false, reason: "relation-unavailable", status: 503 };
  }
  if (
    !relation ||
    typeof relation !== "object" ||
    typeof relation.isFollowing !== "boolean" ||
    typeof relation.isFollowed !== "boolean"
  ) {
    console.warn(
      JSON.stringify({
        error: "relation-check-failed",
        detail: "invalid users/relation response",
      }),
    );
    return { ok: false, reason: "relation-unavailable", status: 503 };
  }
  if (relation.isFollowing === true && relation.isFollowed === true) {
    return { ok: true, mutual: true };
  }
  return { ok: true, mutual: false };
}

export async function checkActorPermission(user, cfg, context = {}) {
  const { payload, note } = context;
  if (isOwner(user, cfg)) {
    return { allowed: true, isOwner: true, actorRelation: "owner" };
  }

  if (cfg.allowMutual) {
    const relation = await fetchMutualRelation(user, cfg);
    if (!relation.ok) {
      return {
        allowed: false,
        reason: relation.reason,
        ...(relation.status ? { status: relation.status } : {}),
      };
    }
    if (relation.mutual) {
      return { allowed: true, isOwner: false, actorRelation: "mutual" };
    }
  }

  if (
    cfg.allowNonMutualMentions &&
    payload &&
    note &&
    isNonMutualMentionEligible(payload, note)
  ) {
    return { allowed: true, isOwner: false, actorRelation: "other" };
  }

  if (cfg.allowMutual) {
    return { allowed: false, reason: "not-mutual" };
  }
  return { allowed: false, reason: "not-owner" };
}

export async function authorizeActor(user, cfg, now = Date.now(), context = {}) {
  const perm = await checkActorPermission(user, cfg, context);
  if (!perm.allowed) return perm;

  if (perm.actorRelation === "owner") {
    return { allowed: true, reservation: null };
  }
  if (perm.actorRelation === "other") {
    const burst = reserveOtherBurstSlot(user.id, now);
    if (!burst.ok) return { allowed: false, reason: "rate-limited" };
    return { allowed: true, reservation: burst.reservation };
  }

  if (!cfg.rateLimit) {
    return { allowed: true, reservation: null };
  }

  const slot = await reserveDailySlot(cfg.rateLimit, user.id, now, cfgSecrets(cfg));
  if (!slot.ok) {
    return slot.reason === "rate-limit-unavailable"
      ? { allowed: false, reason: "rate-limit-unavailable", status: 503 }
      : { allowed: false, reason: "rate-limited" };
  }
  return { allowed: true, reservation: slot.reservation };
}

async function awaitWithinDeadline(work, budgetMs, ctx) {
  if (budgetMs <= 0) {
    ctx?.waitUntil?.(work);
    return;
  }
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(true), budgetMs);
  });
  let timedOut = false;
  try {
    timedOut = await Promise.race([work.then(() => false), timeout]);
  } finally {
    clearTimeout(timer);
  }
  if (timedOut) {
    ctx?.waitUntil?.(work);
  }
}

export async function processNoteEvent(cfg, payload, ctx, startedAt = Date.now()) {
  if (isDuplicateNoteEvent(payload, cfg)) {
    return ignored("duplicate-mention");
  }

  const note = payload.body?.note;
  const user = note?.user;
  if (
    typeof user?.id !== "string" ||
    !user.id.trim() ||
    typeof note.id !== "string" ||
    !note.id.trim()
  ) {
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

  const secrets = cfgSecrets(cfg);
  let noteClaim = null;
  let reservation = null;
  let commit = false;
  try {
    const perm = await checkActorPermission(user, cfg, { payload, note });
    if (!perm.allowed) {
      if (perm.status === 503) {
        return new Response("relation check unavailable", { status: 503 });
      }
      return ignored(perm.reason);
    }

    if (perm.actorRelation === "other" && !hasOtherBurstSlot(user.id, Date.now())) {
      return ignored("rate-limited");
    }

    const quotaNow = perm.actorRelation === "mutual" && cfg.rateLimit ? Date.now() : 0;
    const quotaKey = perm.actorRelation === "mutual" && cfg.rateLimit ? dailyRateKey(user.id, quotaNow) : null;

    if (quotaKey) {
      let quotaState;
      try {
        quotaState = await inspectQuota(cfg.rateLimit, quotaKey, quotaNow);
      } catch (e) {
        console.warn(
          JSON.stringify({
            error: "rate-limit-storage",
            detail: sanitizeErrorDetail(e, secrets),
          }),
        );
        return new Response("rate limit check unavailable", { status: 503 });
      }
      if (quotaState.active >= DAILY_LIMIT) {
        return ignored("rate-limited");
      }
    }

    if (cfg.rateLimit) {
      noteClaim = await claimNote(cfg.rateLimit, note.id, secrets, quotaKey);
      if (!noteClaim.ok) {
        return ignored("duplicate-note");
      }
    }

    let res = null;
    if (perm.actorRelation === "other") {
      const burst = reserveOtherBurstSlot(user.id, Date.now());
      if (!burst.ok) {
        return ignored("rate-limited");
      }
      reservation = burst.reservation;
    } else if (quotaKey) {
      const forwardDeadlineAt =
        Math.min(startedAt, noteClaim?.createdAt ?? startedAt) + WEBHOOK_DEADLINE_MS;
      const slot = await reserveDailySlot(
        cfg.rateLimit,
        user.id,
        quotaNow,
        secrets,
        noteClaim?.attemptId,
        forwardDeadlineAt,
      );
      if (!slot.ok) {
        if (slot.reason === "deadline-exceeded") {
          console.warn(
            JSON.stringify({
              error: "grokb-forward-failed",
              detail: "webhook deadline exceeded before forward",
            }),
          );
          res = new Response(null, { status: 504 });
        } else if (slot.reason === "rate-limit-unavailable") {
          return new Response("rate limit check unavailable", { status: 503 });
        } else {
          return ignored("rate-limited");
        }
      } else {
        reservation = slot.reservation;
      }
    }

    if (!res) {
      const normalized = normalizeNoteEvent(payload, cfg.misskey, {
        isOwner: perm.isOwner,
        actorRelation: perm.actorRelation,
      });
      const nowBeforeForward = Date.now();
      const remainingMs = Math.min(
        WEBHOOK_DEADLINE_MS - Math.max(0, nowBeforeForward - startedAt),
        noteClaim?.createdAt != null
          ? WEBHOOK_DEADLINE_MS - Math.max(0, nowBeforeForward - noteClaim.createdAt)
          : WEBHOOK_DEADLINE_MS,
      );
      if (remainingMs <= 0) {
        console.warn(
          JSON.stringify({
            error: "grokb-forward-failed",
            detail: "webhook deadline exceeded before forward",
          }),
        );
        res = new Response(null, { status: 504 });
      } else {
        res = await forwardToGrokBot(cfg, normalized, Math.min(FORWARD_TIMEOUT_MAX_MS, remainingMs));
      }
    }
    console.log(
      JSON.stringify({
        eventType: payload.type,
        noteId: note.id,
        userId: user.id,
        grokbStatus: res.status,
      }),
    );

    commit = res.ok;
    if (res.ok) {
      await maybeAck(cfg, note.id, ctx);
    }
    return grokRelayResponse(res);
  } finally {
    if (!reservation && !noteClaim?.ok) {
      inFlightNotes.delete(note.id);
    } else {
      if (!commit) {
        reservation?.markCancelled?.();
        noteClaim?.markAbandoned?.();
        inFlightNotes.delete(note.id);
      }
      const settleWork = (async () => {
        try {
          if (reservation) await reservation.settle(commit);
        } catch (e) {
          console.warn(
            JSON.stringify({
              error: "rate-limit-storage",
              detail: sanitizeErrorDetail(e, secrets),
            }),
          );
        } finally {
          try {
            if (noteClaim?.ok) await noteClaim.settle(commit);
          } catch (e) {
            console.warn(
              JSON.stringify({
                error: "dedup-storage-write",
                detail: sanitizeErrorDetail(e, secrets),
              }),
            );
          } finally {
            if (commit) {
              inFlightNotes.delete(note.id);
            }
          }
        }
      })();
      const settleBudgetMs = RESPONSE_DEADLINE_MS - Math.max(0, Date.now() - startedAt);
      await awaitWithinDeadline(settleWork, settleBudgetMs, ctx);
    }
  }
}

export default {
  async fetch(request, env, ctx) {
    const startedAt = Date.now();
    let cfg;
    try {
      cfg = config(env);
    } catch (e) {
      console.error(
        JSON.stringify({
          error: "invalid-config",
          detail: sanitizeErrorDetail(e instanceof Error ? e.message : e, [
            env?.GROKBOT_WEBHOOK_SECRET,
            env?.MISSKEY_HOOK_SECRET,
            env?.MISSKEY_TOKEN,
            env?.GROKBOT_WEBHOOK_URL,
          ]),
        }),
      );
      return new Response("server misconfigured", { status: 500 });
    }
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
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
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

    return processNoteEvent(cfg, payload, ctx, startedAt);
  },
};