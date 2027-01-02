#!/usr/bin/env python3
"""Misskey API CLI for Grok Bot Shell (stdlib only).

Reads MISSKEY_HOST, MISSKEY_TOKEN, ALLOW_DM, and ALLOW_FOLLOW from the environment only.
"""
import argparse
import http.client
import ipaddress
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

UA = "komugi-misskey-cli/1.0"
VISIBILITY_LEVELS = ("public", "home", "followers", "specified")
LINE_BREAKS = ("\r", "\n", "\v", "\f", "\x1c", "\x1d", "\x1e", "\x85", "\u2028", "\u2029")


def _is_loopback_host(hostname):
    if hostname == "localhost":
        return True
    try:
        return ipaddress.ip_address(hostname).is_loopback
    except ValueError:
        return False


def host():
    raw = os.environ.get("MISSKEY_HOST", "").strip()
    if not raw:
        sys.exit("error: set MISSKEY_HOST (e.g. https://misskey.example.com)")
    if any(ch.isspace() or ord(ch) < 0x20 or 0x7f <= ord(ch) <= 0x9f or ch in "\\?#" for ch in raw):
        sys.exit("error: invalid MISSKEY_HOST")
    h = raw
    low = h.lower()
    if not (low.startswith("http://") or low.startswith("https://")):
        if "://" in h:
            sys.exit("error: invalid MISSKEY_HOST")
        if ":" in h and not h.startswith("["):
            _, _, rest = h.partition(":")
            port_part = rest[:-1] if rest.endswith("/") else rest
            if not port_part.isascii() or not port_part.isdigit():
                sys.exit("error: invalid MISSKEY_HOST")
        h = "https://" + h
    try:
        parsed = urllib.parse.urlsplit(h)
        port = parsed.port
    except ValueError:
        sys.exit("error: invalid MISSKEY_HOST")
    scheme = parsed.scheme.lower()
    if (
        scheme not in ("http", "https")
        or not parsed.hostname
        or "@" in parsed.netloc
        or parsed.username is not None
        or parsed.password is not None
        or parsed.query
        or parsed.fragment
        or parsed.path not in ("", "/")
    ):
        sys.exit("error: invalid MISSKEY_HOST")
    netloc_raw = parsed.netloc
    if netloc_raw.startswith("["):
        if "]" not in netloc_raw:
            sys.exit("error: invalid MISSKEY_HOST")
        _, _, after_bracket = netloc_raw.partition("]")
        if after_bracket:
            if not after_bracket.startswith(":") or not after_bracket[1:].isascii() or not after_bracket[1:].isdigit():
                sys.exit("error: invalid MISSKEY_HOST")
    elif ":" in netloc_raw:
        _, _, port_raw = netloc_raw.partition(":")
        if not port_raw or not port_raw.isascii() or not port_raw.isdigit():
            sys.exit("error: invalid MISSKEY_HOST")
    if port is not None and port == 0:
        sys.exit("error: invalid MISSKEY_HOST")
    hostname = parsed.hostname.lower()
    if any(ch in "%/<>[]^|`\"',;" for ch in hostname):
        sys.exit("error: invalid MISSKEY_HOST")
    if netloc_raw.startswith("["):
        try:
            if ipaddress.ip_address(hostname).version != 6:
                sys.exit("error: invalid MISSKEY_HOST")
        except ValueError:
            sys.exit("error: invalid MISSKEY_HOST")
    elif ":" in hostname:
        sys.exit("error: invalid MISSKEY_HOST")
    if scheme == "http" and not _is_loopback_host(hostname):
        sys.exit("error: invalid MISSKEY_HOST")
    if (scheme == "https" and port == 443) or (scheme == "http" and port == 80):
        port = None
    host_part = f"[{hostname}]" if ":" in hostname else hostname
    netloc = f"{host_part}:{port}" if port is not None else host_part
    return f"{scheme}://{netloc}"


def token():
    raw = os.environ.get("MISSKEY_TOKEN")
    if not raw or not raw.strip(" \t\r\n"):
        sys.exit("error: set MISSKEY_TOKEN in Vault/env (never write tokens to files or logs)")
    t = raw.strip(" \t\r\n")
    if not all(0x21 <= ord(ch) <= 0x7e for ch in t):
        sys.exit("error: invalid MISSKEY_TOKEN")
    return t


def _redact_secrets(text):
    tok = (os.environ.get("MISSKEY_TOKEN") or "").strip(" \t\r\n")
    if not tok:
        return text
    escaped = json.dumps(tok)[1:-1]
    encoded = urllib.parse.quote(tok, safe="")
    bearer_candidates = tuple(dict.fromkeys((escaped, tok)))
    if len(tok) >= 3:
        for candidate in sorted({tok, escaped, encoded}, key=len, reverse=True):
            text = text.replace(candidate, "[REDACTED]")
    for candidate in bearer_candidates:
        text = re.sub(
            r"(?i)(Bearer\s+)" + re.escape(candidate) + r"(?=$|[^A-Za-z0-9_-])",
            r"\1[REDACTED]",
            text,
        )
    return text


class ApiError(SystemExit):
    def __init__(self, message, status=None, error_code=None):
        super().__init__(_redact_secrets(str(message)))
        self.status = status
        self.error_code = error_code


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


_NO_REDIRECT_OPENER = urllib.request.build_opener(_NoRedirectHandler())


def _send(req, retries=3):
    for i in range(retries):
        try:
            with _NO_REDIRECT_OPENER.open(req, timeout=60) as r:
                body = r.read()
        except urllib.error.HTTPError as e:
            retry = e.code in {429, 502, 503, 504} and i < retries - 1
            raw_body = b""
            try:
                if not retry:
                    try:
                        raw_body = e.read()
                    except http.client.IncompleteRead as inc:
                        raw_body = inc.partial or b""
                    except (OSError, http.client.HTTPException):
                        raw_body = b""
            finally:
                e.close()
            if retry:
                time.sleep(2 ** (i + 1))
                continue
            body = raw_body.decode("utf-8-sig", "replace")
            redacted_body = _redact_secrets(body)
            err_code = None
            try:
                parsed = json.loads(body)
                if isinstance(parsed, dict) and "error" in parsed:
                    err = parsed["error"]
                    if isinstance(err, dict):
                        err_code = err.get("code")
                    detail = _redact_secrets(json.dumps(err, ensure_ascii=False))[:500]
                else:
                    detail = json.dumps(redacted_body[:500], ensure_ascii=False)
            except ValueError:
                detail = json.dumps(redacted_body[:500], ensure_ascii=False)
            raise ApiError(
                f"HTTP {e.code} {req.full_url}: {detail}",
                status=e.code,
                error_code=err_code,
            )
        except (urllib.error.URLError, http.client.HTTPException, TimeoutError, OSError) as e:
            if i < retries - 1:
                time.sleep(2 ** (i + 1))
                continue
            raise ApiError(f"network error {req.full_url}: {e}") from e
        if not body or not body.strip():
            return None
        try:
            return json.loads(body)
        except (UnicodeDecodeError, ValueError) as e:
            raise ApiError(f"invalid JSON response from {req.full_url}") from e
    raise ApiError("unreachable")


READ_ENDPOINTS = {
    "emojis",
    "i",
    "i/notifications",
    "notes/show",
    "notes/children",
    "notes/conversation",
    "notes/timeline",
    "users/show",
    "users/notes",
}


REFUSED_TIMELINE_ENDPOINTS = {
    "notes/local-timeline",
    "notes/hybrid-timeline",
    "notes/global-timeline",
}


def _normalize_endpoint(endpoint):
    if not isinstance(endpoint, str):
        sys.exit("error: invalid API endpoint")
    if any(ch.isspace() or ord(ch) < 0x20 or 0x7f <= ord(ch) <= 0x9f or ch in "#\\" for ch in endpoint):
        sys.exit("error: invalid API endpoint")
    path = endpoint.split("?", 1)[0].lstrip("/").rstrip("/")
    if not path:
        sys.exit("error: invalid API endpoint")
    segments = path.split("/")
    if any(seg in ("", ".", "..") for seg in segments):
        sys.exit("error: invalid API endpoint")
    if path.lower() in REFUSED_TIMELINE_ENDPOINTS:
        sys.exit("refused: only the home timeline may be read")
    return path


def api(endpoint, params=None, auth=True):
    endpoint = _normalize_endpoint(endpoint)
    data = dict(params or {})
    headers = {"Content-Type": "application/json", "User-Agent": UA}
    if auth:
        headers["Authorization"] = "Bearer " + token()
    req = urllib.request.Request(
        f"{host()}/api/{endpoint}",
        data=json.dumps(data).encode(),
        headers=headers,
        method="POST",
    )
    return _send(req, retries=3 if endpoint in READ_ENDPOINTS else 1)


def resolve_user(acct):
    s = (acct or "").strip()
    if s.startswith("@"):
        s = s[1:]
    u, sep, h = s.partition("@")
    u = u.strip()
    h = h.strip()
    if not u or (sep and (not h or "@" in h)):
        sys.exit(f"error: invalid user acct: {acct!r}")
    p = {"username": u}
    if h:
        parsed = urllib.parse.urlsplit(host())
        local_hosts = {x.lower() for x in (parsed.hostname, parsed.netloc) if x}
        if parsed.hostname:
            host_part = f"[{parsed.hostname}]" if ":" in parsed.hostname else parsed.hostname
            local_hosts.add(host_part.lower())
            if parsed.port is None:
                default_port = 443 if parsed.scheme == "https" else 80
                local_hosts.add(f"{host_part.lower()}:{default_port}")
        if h.lower() not in local_hosts:
            p["host"] = h
    return api("users/show", p)


def inline_text(s):
    if not s:
        return ""
    text = str(s).replace("\r\n", "\n")
    for ch in LINE_BREAKS:
        text = text.replace(ch, "\\n")
    return text


def _fmt_timestamp(value):
    return inline_text(value[:19]) if isinstance(value, str) else ""


def _expect_dict(val, label):
    if not isinstance(val, dict):
        raise ApiError(f"invalid response from {label}")
    return val


def _expect_list(val, label):
    if not isinstance(val, list):
        raise ApiError(f"invalid response from {label}")
    return val


def _expect_note_list(val, label):
    items = _expect_list(val, label)
    if not all(isinstance(n, dict) and isinstance(n.get("id"), str) and n["id"] for n in items):
        raise ApiError(f"invalid response from {label}")
    return items


def _expect_user_id(user, label="users/show"):
    user_obj = _expect_dict(user, label)
    uid = user_obj.get("id")
    if not isinstance(uid, str) or not uid:
        raise ApiError(f"invalid response from {label}: missing id")
    return user_obj, uid


def fmt_user_acct(user):
    if not isinstance(user, dict) or not user:
        return ""
    username = inline_text(user.get("username") or "?")
    host_val = inline_text(user["host"]) if user.get("host") else ""
    return "@" + username + ("@" + host_val if host_val else "")


def note_file_count(n):
    files = n.get("files")
    if isinstance(files, list) and files:
        return len(files)
    file_ids = n.get("fileIds")
    if isinstance(file_ids, list) and file_ids:
        return len(file_ids)
    fc = n.get("fileCount")
    if isinstance(fc, int) and not isinstance(fc, bool):
        return fc
    return 0


def note_has_poll(n):
    poll = n.get("poll")
    if poll is not None and poll is not False:
        return True
    return n.get("hasPoll") is True


def fmt_note_scope(n):
    tags = []
    vis = n.get("visibility")
    if vis and vis != "public":
        tags.append(f"[{inline_text(vis)}]")
    if n.get("localOnly") is True:
        tags.append("[local]")
    return " ".join(tags)


def fmt_file_details(n):
    files = n.get("files")
    if not isinstance(files, list) or not files:
        return ""
    details = []
    for f in files:
        if not isinstance(f, dict):
            continue
        ftype = inline_text(f.get("type") or "")
        comment = inline_text(f.get("comment") or "")
        name = inline_text(f.get("name") or "")
        parts = []
        if ftype:
            parts.append(ftype)
        if comment:
            parts.append(f'"{comment}"')
        if not parts and name:
            parts.append(name)
        if parts:
            details.append(" ".join(parts))
    return f"[file-details: {', '.join(details)}]" if details else ""


def fmt_poll_choices(n):
    poll = n.get("poll")
    if not isinstance(poll, dict):
        return ""
    choices = poll.get("choices")
    if not isinstance(choices, list) or not choices:
        return ""
    texts = [
        inline_text(c.get("text"))
        for c in choices
        if isinstance(c, dict) and c.get("text")
    ]
    return f"[choices: {' / '.join(texts)}]" if texts else ""


def fmt_note_content(n, include_scope=True):
    parts = []
    if include_scope:
        scope = fmt_note_scope(n)
        if scope:
            parts.append(scope)
    cw = n.get("cw")
    if cw:
        parts.append(f"[CW: {inline_text(cw)}]")
    text = n.get("text") or ""
    if text:
        parts.append(inline_text(text))
    fcount = note_file_count(n)
    if fcount > 0:
        parts.append(f"[files: {fcount}]")
        file_details = fmt_file_details(n)
        if file_details:
            parts.append(file_details)
    if note_has_poll(n):
        parts.append("[poll]")
        poll_choices = fmt_poll_choices(n)
        if poll_choices:
            parts.append(poll_choices)
    return " ".join(parts)


def fmt_embedded_note(rn, prefix):
    rn_user = rn.get("user")
    if not rn_user and rn.get("username"):
        rn_user = {"username": rn.get("username"), "host": rn.get("host")}
    rn_acct = fmt_user_acct(rn_user)
    rn_body = fmt_note_content(rn)
    head = f"{prefix} {rn_acct}:" if rn_acct else f"{prefix}:"
    return f"{head} {rn_body}" if rn_body else head


def fmt_note(n):
    acct = fmt_user_acct(n.get("user"))
    rn = n.get("renote")
    has_rn = isinstance(rn, dict)
    has_own = bool((n.get("text") or "") or n.get("cw") or note_file_count(n) > 0 or note_has_poll(n))
    if has_rn and not has_own:
        scope = fmt_note_scope(n)
        rn_str = fmt_embedded_note(rn, "RN")
        body = f"{scope} {rn_str}" if scope else rn_str
    else:
        body = fmt_note_content(n)
        if has_rn:
            qt_str = fmt_embedded_note(rn, "QT")
            body = f"{body} | {qt_str}" if body else qt_str
    nid = inline_text(n["id"])
    created = _fmt_timestamp(n.get("createdAt"))
    return f"{nid} {created} {acct}: {body}"


def cap_visibility(requested, parent_visibility):
    if parent_visibility not in VISIBILITY_LEVELS:
        parent_visibility = "home"
    if requested not in VISIBILITY_LEVELS:
        requested = "public"
    return VISIBILITY_LEVELS[max(VISIBILITY_LEVELS.index(requested), VISIBILITY_LEVELS.index(parent_visibility))]


def dump_json(obj, escape_line_seps=False):
    s = json.dumps(obj, ensure_ascii=False, indent=2)
    if escape_line_seps:
        s = (
            s.replace("\u2028", "\\u2028")
            .replace("\u2029", "\\u2029")
            .replace("\x85", "\\u0085")
        )
    return s


def out(obj, raw):
    if raw:
        print(dump_json(obj))
        return
    if not isinstance(obj, list):
        print(dump_json(obj, escape_line_seps=True))
        return
    for n in obj:
        print(fmt_note(n))


def dm_allowed():
    return os.environ.get("ALLOW_DM") == "true"


def follow_allowed():
    return os.environ.get("ALLOW_FOLLOW") == "true"


def cmd_react(note_id, reaction):
    nid = (note_id or "").strip()
    rx = (reaction or "").strip()
    if not nid or not rx:
        sys.exit("error: react requires note_id and reaction")
    try:
        return api("notes/reactions/create", {"noteId": nid, "reaction": rx}) or {"ok": True}
    except ApiError as err:
        if err.error_code == "ALREADY_REACTED":
            return {"ok": True}
        raise


def cmd_unreact(note_id):
    nid = (note_id or "").strip()
    if not nid:
        sys.exit("error: unreact requires note_id")
    try:
        return api("notes/reactions/delete", {"noteId": nid}) or {"ok": True, "noteId": nid}
    except ApiError as err:
        if err.error_code == "NOT_REACTED":
            return {"ok": True, "noteId": nid}
        raise


def cmd_thread(note_id, raw):
    nid = (note_id or "").strip()
    if not nid:
        sys.exit("error: thread requires note_id")
    ancestors = api("notes/conversation", {"noteId": nid, "limit": 30})
    note = api("notes/show", {"noteId": nid})
    replies = api("notes/children", {"noteId": nid, "limit": 100})
    if raw:
        return {"conversation": ancestors, "note": note, "replies": replies}
    if (
        not isinstance(ancestors, list)
        or not isinstance(replies, list)
        or not isinstance(note, dict)
        or not isinstance(note.get("id"), str)
        or not note["id"]
    ):
        raise ApiError("invalid thread response")
    items = [*reversed(ancestors), note, *reversed(replies)]
    if not all(isinstance(n, dict) and isinstance(n.get("id"), str) and n["id"] for n in items):
        raise ApiError("invalid thread response")
    lines = []
    seen = set()
    for n in items:
        if n["id"] not in seen:
            seen.add(n["id"])
            lines.append(fmt_note(n))
    return {"noteId": nid, "lines": lines}


def specified_visible_users(parent):
    raw_list = parent.get("visibleUserIds")
    raw_ids = [uid for uid in raw_list if isinstance(uid, str) and uid] if isinstance(raw_list, list) else []
    author = parent.get("user") if isinstance(parent.get("user"), dict) else {}
    aid = author.get("id") or parent.get("userId")
    if isinstance(aid, str) and aid:
        raw_ids.append(aid)
    return list(dict.fromkeys(raw_ids))


def positive_limit(value):
    try:
        n = int(value)
    except ValueError as e:
        raise argparse.ArgumentTypeError(f"invalid int value: {value!r}") from e
    if not 1 <= n <= 100:
        raise argparse.ArgumentTypeError("limit must be between 1 and 100")
    return n


def main():
    p = argparse.ArgumentParser(description="Misskey CLI (Grok Bot)")
    p.add_argument("--raw", action="store_true", help="print raw JSON")
    s = p.add_subparsers(dest="cmd", required=True)

    s.add_parser("me")

    n = s.add_parser("note", help="create a note or reply")
    n.add_argument("text", nargs="?")
    n.add_argument("--reply-to", dest="reply_to")
    n.add_argument("--visibility", default="public", choices=list(VISIBILITY_LEVELS))
    n.add_argument("--cw")
    n.add_argument("--local-only", dest="local_only", action="store_true", help="do not federate")

    r = s.add_parser("react", help="add a reaction to a note")
    r.add_argument("note_id")
    r.add_argument("reaction")

    ur = s.add_parser("unreact", help="remove reaction from a note")
    ur.add_argument("note_id")

    th = s.add_parser("thread", help="show conversation context and replies")
    th.add_argument("note_id")

    nt = s.add_parser("notifs")
    nt.add_argument("-n", type=positive_limit, default=20)

    tl = s.add_parser("tl", help="home timeline only")
    tl.add_argument("-n", type=positive_limit, default=20)

    us = s.add_parser("user", help="show user and recent notes")
    us.add_argument("acct")
    us.add_argument("-n", type=positive_limit, default=10)

    for c in ("follow", "unfollow"):
        s.add_parser(c).add_argument("acct")

    o = p.parse_args()

    if o.cmd == "me":
        res = api("i")
        if not o.raw:
            res = _expect_dict(res, "i")
            res = {k: res.get(k) for k in ("id", "username", "name", "description", "isBot", "notesCount")}
    elif o.cmd == "note":
        if o.visibility == "specified" and not dm_allowed():
            sys.exit("refused: visibility=specified (DM); set ALLOW_DM=true in Vault to allow")
        reply_to = None
        if o.reply_to is not None:
            reply_to = o.reply_to.strip()
            if not reply_to:
                sys.exit("error: --reply-to requires a non-empty note id")
        if o.text is None:
            sys.exit("error: note requires non-empty text")
        text = sys.stdin.read() if o.text == "-" else o.text
        if not text.strip():
            sys.exit("error: note requires non-empty text")
        prm = {"visibility": o.visibility, "text": text}
        if o.cw is not None:
            cw_val = o.cw.strip()
            if not cw_val:
                sys.exit("error: --cw requires non-empty text")
            prm["cw"] = cw_val
        if o.local_only:
            prm["localOnly"] = True
        if reply_to is not None:
            parent = api("notes/show", {"noteId": reply_to})
            parent_vis = parent.get("visibility") if isinstance(parent, dict) else None
            if parent_vis not in VISIBILITY_LEVELS:
                sys.exit("error: parent note has unknown or missing visibility")
            if parent_vis == "specified" and not dm_allowed():
                sys.exit("refused: parent note is a DM; set ALLOW_DM=true to reply")
            prm["replyId"] = reply_to
            prm["visibility"] = cap_visibility(o.visibility, parent_vis)
            if parent.get("channelId") and prm["visibility"] != "public":
                sys.exit("refused: channel replies become public on Misskey")
            if prm["visibility"] == "specified":
                prm["visibleUserIds"] = specified_visible_users(parent)
            if parent.get("localOnly") is True:
                prm["localOnly"] = True
            if o.cw is None and isinstance(parent.get("cw"), str) and parent["cw"].strip():
                prm["cw"] = parent["cw"]
        tok = token()
        if tok in prm["text"] or (isinstance(prm.get("cw"), str) and tok in prm["cw"]):
            sys.exit("refused: note contains MISSKEY_TOKEN")
        created = api("notes/create", prm)
        note_obj = created.get("createdNote") if isinstance(created, dict) else None
        if not isinstance(note_obj, dict) or not isinstance(note_obj.get("id"), str) or not note_obj["id"]:
            raise ApiError("invalid response from notes/create: missing createdNote.id")
        res = note_obj
        if not o.raw:
            res = {"id": res["id"], "url": f"{host()}/notes/{res['id']}", "visibility": res.get("visibility")}
    elif o.cmd == "react":
        res = cmd_react(o.note_id, o.reaction)
    elif o.cmd == "unreact":
        res = cmd_unreact(o.note_id)
    elif o.cmd == "thread":
        res = cmd_thread(o.note_id, o.raw)
        if not o.raw:
            for line in res["lines"]:
                print(line)
            return
    elif o.cmd == "notifs":
        res = api("i/notifications", {"limit": o.n, "markAsRead": False})
        if not o.raw:
            for x in _expect_list(res, "i/notifications"):
                x = _expect_dict(x, "i/notifications")
                created = _fmt_timestamp(x.get("createdAt"))
                ntype = inline_text(x.get("type") or "")
                reaction = inline_text(x.get("reaction") or "")
                if reaction:
                    ntype = f"{ntype}({reaction})" if ntype else reaction
                note = x.get("note")
                note_dict = note if isinstance(note, dict) else None
                nid = inline_text((note_dict.get("id") if note_dict else None) or x.get("noteId") or "")
                who = fmt_user_acct(x.get("user"))
                txt = fmt_note_content(note_dict)[:120] if note_dict else ""
                parts = [part for part in (created, ntype, nid, who, txt) if part]
                print(" ".join(parts))
            return
    elif o.cmd == "tl":
        res = api("notes/timeline", {"limit": o.n})
        if not o.raw:
            res = _expect_note_list(res, "notes/timeline")
    elif o.cmd == "user":
        u, uid = _expect_user_id(resolve_user(o.acct))
        notes = api("users/notes", {"userId": uid, "limit": o.n})
        summary = {k: u.get(k) for k in ("id", "username", "host", "name", "followersCount", "notesCount")}
        if o.raw:
            res = {"user": summary, "notes": notes}
        else:
            notes = _expect_note_list(notes, "users/notes")
            out(summary, False)
            res = notes
    elif o.cmd in ("follow", "unfollow"):
        if not follow_allowed():
            sys.exit("refused: follow/unfollow disabled; set ALLOW_FOLLOW=true in Vault to allow")
        _, uid = _expect_user_id(resolve_user(o.acct))
        endpoint = "following/create" if o.cmd == "follow" else "following/delete"
        res = api(endpoint, {"userId": uid}) or {"ok": True, "user": o.acct}
    else:
        p.error(f"unknown command {o.cmd}")

    out(res, o.raw)


if __name__ == "__main__":
    main()