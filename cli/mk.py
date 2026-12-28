#!/usr/bin/env python3
"""Misskey API CLI for Grok Bot Shell (stdlib only).

Reads MISSKEY_HOST, MISSKEY_TOKEN, ALLOW_DM, and ALLOW_FOLLOW from the environment only.
"""
import argparse
import http.client
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

UA = "komugi-misskey-cli/1.0"
VISIBILITY_LEVELS = ("public", "home", "followers", "specified")
LINE_BREAKS = ("\r", "\n", "\v", "\f", "\x1c", "\x1d", "\x1e", "\x85", "\u2028", "\u2029")


def host():
    raw = os.environ.get("MISSKEY_HOST", "").strip()
    if not raw:
        sys.exit("error: set MISSKEY_HOST (e.g. https://misskey.example.com)")
    if any(ch.isspace() or ord(ch) < 0x20 or 0x7f <= ord(ch) <= 0x9f or ch in "\\?#" for ch in raw):
        sys.exit(f"error: invalid MISSKEY_HOST: {raw!r}")
    h = raw
    low = h.lower()
    if not (low.startswith("http://") or low.startswith("https://")):
        if "://" in h:
            sys.exit(f"error: invalid MISSKEY_HOST: {raw!r}")
        if ":" in h and not h.startswith("["):
            _, _, rest = h.partition(":")
            port_part = rest[:-1] if rest.endswith("/") else rest
            if not port_part.isdigit():
                sys.exit(f"error: invalid MISSKEY_HOST: {raw!r}")
        h = "https://" + h
    try:
        parsed = urllib.parse.urlsplit(h)
        port = parsed.port
    except ValueError:
        sys.exit(f"error: invalid MISSKEY_HOST: {raw!r}")
    if (
        parsed.scheme.lower() not in ("http", "https")
        or not parsed.hostname
        or "@" in parsed.netloc
        or parsed.username is not None
        or parsed.password is not None
        or parsed.query
        or parsed.fragment
        or parsed.path not in ("", "/")
    ):
        sys.exit(f"error: invalid MISSKEY_HOST: {raw!r}")
    hostname = parsed.hostname.lower()
    host_part = f"[{hostname}]" if ":" in hostname else hostname
    netloc = f"{host_part}:{port}" if port is not None else host_part
    return f"{parsed.scheme.lower()}://{netloc}"


def token():
    t = os.environ.get("MISSKEY_TOKEN")
    if not t:
        sys.exit("error: set MISSKEY_TOKEN in Vault/env (never write tokens to files or logs)")
    return t


class ApiError(SystemExit):
    def __init__(self, message, status=None, error_code=None):
        super().__init__(message)
        self.status = status
        self.error_code = error_code


def _send(req, retries=3):
    for i in range(retries):
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                body = r.read()
                return json.loads(body) if body else None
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
            body = raw_body.decode("utf-8", "replace")
            err_code = None
            try:
                parsed = json.loads(body)
                err = parsed.get("error", body) if isinstance(parsed, dict) else body[:500]
                if isinstance(err, dict):
                    err_code = err.get("code")
            except ValueError:
                err = body[:500]
            raise ApiError(
                f"HTTP {e.code} {req.full_url}: {json.dumps(err, ensure_ascii=False)}",
                status=e.code,
                error_code=err_code,
            )
        except (urllib.error.URLError, http.client.HTTPException, TimeoutError, OSError) as e:
            if i < retries - 1:
                time.sleep(2 ** (i + 1))
                continue
            raise ApiError(f"network error {req.full_url}: {e}") from e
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


def api(endpoint, params=None, auth=True):
    endpoint = endpoint.lstrip("/").split("?", 1)[0].rstrip("/")
    if endpoint in {"notes/local-timeline", "notes/hybrid-timeline", "notes/global-timeline"}:
        sys.exit("refused: only the home timeline may be read")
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


def fmt_user_acct(user):
    if not user:
        return ""
    username = inline_text(user.get("username", "?"))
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
        tags.append(f"[{vis}]")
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
    acct = fmt_user_acct(n.get("user", {}))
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
    return f"{n['id']} {(n.get('createdAt') or '')[:19]} {acct}: {body}"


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
    ancestors = api("notes/conversation", {"noteId": note_id, "limit": 30})
    note = api("notes/show", {"noteId": note_id})
    replies = api("notes/children", {"noteId": note_id, "limit": 100})
    if raw:
        return {"conversation": ancestors, "note": note, "replies": replies}
    lines = []
    seen = set()
    for n in [*reversed(ancestors), note, *reversed(replies)]:
        if n["id"] not in seen:
            seen.add(n["id"])
            lines.append(fmt_note(n))
    return {"noteId": note_id, "lines": lines}


def specified_visible_users(parent):
    ids = list(parent.get("visibleUserIds") or [])
    author = parent.get("user") or {}
    aid = author.get("id")
    if aid and aid not in ids:
        ids.append(aid)
    return ids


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
    nt.add_argument("-n", type=int, default=20)

    tl = s.add_parser("tl", help="home timeline only")
    tl.add_argument("-n", type=int, default=20)

    us = s.add_parser("user", help="show user and recent notes")
    us.add_argument("acct")
    us.add_argument("-n", type=int, default=10)

    for c in ("follow", "unfollow"):
        s.add_parser(c).add_argument("acct")

    o = p.parse_args()

    if o.cmd == "me":
        res = api("i")
        if not o.raw:
            res = {k: res.get(k) for k in ("id", "username", "name", "description", "isBot", "notesCount")}
    elif o.cmd == "note":
        if o.visibility == "specified" and not dm_allowed():
            sys.exit("refused: visibility=specified (DM); set ALLOW_DM=true in Vault to allow")
        if o.text is None:
            sys.exit("error: note requires text")
        prm = {"visibility": o.visibility}
        prm["text"] = sys.stdin.read() if o.text == "-" else o.text
        if o.cw:
            prm["cw"] = o.cw
        if o.local_only:
            prm["localOnly"] = True
        if o.reply_to:
            parent = api("notes/show", {"noteId": o.reply_to})
            parent_vis = parent.get("visibility", "public")
            if parent_vis == "specified" and not dm_allowed():
                sys.exit("refused: parent note is a DM; set ALLOW_DM=true to reply")
            prm["replyId"] = o.reply_to
            prm["visibility"] = cap_visibility(o.visibility, parent_vis)
            if prm["visibility"] == "specified":
                prm["visibleUserIds"] = specified_visible_users(parent)
            if parent.get("localOnly") is True:
                prm["localOnly"] = True
            if o.cw is None and parent.get("cw"):
                prm["cw"] = parent["cw"]
        res = api("notes/create", prm)["createdNote"]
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
        res = api("i/notifications", {"limit": o.n})
        if not o.raw:
            for x in res:
                created = (x.get("createdAt") or "")[:19]
                ntype = inline_text(x.get("type") or "")
                who = fmt_user_acct(x.get("user"))
                txt = inline_text(((x.get("note") or {}).get("text") or "")[:80])
                print(f"{created} {ntype} {who} {txt}")
            return
    elif o.cmd == "tl":
        res = api("notes/timeline", {"limit": o.n})
    elif o.cmd == "user":
        u = resolve_user(o.acct)
        notes = api("users/notes", {"userId": u["id"], "limit": o.n})
        summary = {k: u.get(k) for k in ("id", "username", "host", "name", "followersCount", "notesCount")}
        if o.raw:
            res = {"user": summary, "notes": notes}
        else:
            out(summary, False)
            res = notes
    elif o.cmd == "follow":
        if not follow_allowed():
            sys.exit("refused: follow/unfollow disabled; set ALLOW_FOLLOW=true in Vault to allow")
        uid = resolve_user(o.acct)["id"]
        res = api("following/create", {"userId": uid}) or {"ok": True, "user": o.acct}
    elif o.cmd == "unfollow":
        if not follow_allowed():
            sys.exit("refused: follow/unfollow disabled; set ALLOW_FOLLOW=true in Vault to allow")
        uid = resolve_user(o.acct)["id"]
        res = api("following/delete", {"userId": uid}) or {"ok": True, "user": o.acct}
    else:
        p.error(f"unknown command {o.cmd}")

    out(res, o.raw)


if __name__ == "__main__":
    main()