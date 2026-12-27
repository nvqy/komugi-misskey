#!/usr/bin/env python3
"""Misskey API CLI for Grok Bot Shell (stdlib only).

Reads MISSKEY_HOST and MISSKEY_TOKEN from the environment only.
"""
import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.request

UA = "komugi-misskey-cli/1.0"
VISIBILITY_LEVELS = ("public", "home", "followers", "specified")


def host():
    h = os.environ.get("MISSKEY_HOST", "").strip().rstrip("/")
    if not h:
        sys.exit("error: set MISSKEY_HOST (e.g. https://misskey.example.com)")
    if not h.startswith("http://") and not h.startswith("https://"):
        h = "https://" + h
    return h


def token():
    t = os.environ.get("MISSKEY_TOKEN")
    if not t:
        sys.exit("error: set MISSKEY_TOKEN in Vault/env (never write tokens to files or logs)")
    return t


class ApiError(SystemExit):
    def __init__(self, message, status=None):
        super().__init__(message)
        self.status = status


def _send(req, retries=3):
    for i in range(retries):
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                body = r.read()
                return json.loads(body) if body else None
        except urllib.error.HTTPError as e:
            body = e.read().decode("utf-8", "replace")
            if e.code == 429 and i < retries - 1:
                time.sleep(2 ** (i + 1))
                continue
            try:
                parsed = json.loads(body)
                err = parsed.get("error", body) if isinstance(parsed, dict) else body[:500]
            except ValueError:
                err = body[:500]
            raise ApiError(
                f"HTTP {e.code} {req.full_url}: {json.dumps(err, ensure_ascii=False)}",
                status=e.code,
            )
        except (urllib.error.URLError, TimeoutError) as e:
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
    u, _, h = acct.lstrip("@").partition("@")
    p = {"username": u}
    if h:
        p["host"] = h
    return api("users/show", p)


def fmt_user_acct(user):
    if not user:
        return ""
    return "@" + user.get("username", "?") + ("@" + user["host"] if user.get("host") else "")


def fmt_note(n):
    acct = fmt_user_acct(n.get("user", {}))
    text = n.get("text") or ""
    if n.get("renote") and not text:
        text = "RN: " + (n["renote"].get("text") or "")
    return f"{n['id']} {n.get('createdAt', '')[:19]} {acct}: {text}"


def cap_visibility(requested, parent_visibility):
    if parent_visibility not in VISIBILITY_LEVELS:
        parent_visibility = "home"
    if requested not in VISIBILITY_LEVELS:
        requested = "public"
    return VISIBILITY_LEVELS[max(VISIBILITY_LEVELS.index(requested), VISIBILITY_LEVELS.index(parent_visibility))]


def out(obj, raw):
    if raw or not isinstance(obj, list):
        print(json.dumps(obj, ensure_ascii=False, indent=2))
        return
    for n in obj:
        print(fmt_note(n))


def dm_allowed():
    return os.environ.get("ALLOW_DM") == "true"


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

    r = s.add_parser("react")
    r.add_argument("note_id")
    r.add_argument("reaction")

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
        if o.reply_to:
            parent = api("notes/show", {"noteId": o.reply_to})
            parent_vis = parent.get("visibility", "public")
            if parent_vis == "specified" and not dm_allowed():
                sys.exit("refused: parent note is a DM; set ALLOW_DM=true to reply")
            prm["replyId"] = o.reply_to
            prm["visibility"] = cap_visibility(o.visibility, parent_vis)
            if prm["visibility"] == "specified":
                prm["visibleUserIds"] = specified_visible_users(parent)
        res = api("notes/create", prm)["createdNote"]
        if not o.raw:
            res = {"id": res["id"], "url": f"{host()}/notes/{res['id']}", "visibility": res.get("visibility")}
    elif o.cmd == "react":
        res = api("notes/reactions/create", {"noteId": o.note_id, "reaction": o.reaction}) or {"ok": True}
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
                who = fmt_user_acct(x.get("user"))
                txt = (x.get("note") or {}).get("text") or ""
                print(f"{x['createdAt'][:19]} {x['type']} {who} {txt[:80]}")
            return
    elif o.cmd == "tl":
        res = api("notes/timeline", {"limit": o.n})
    elif o.cmd == "user":
        u = resolve_user(o.acct)
        notes = api("users/notes", {"userId": u["id"], "limit": o.n})
        if o.raw:
            res = {
                "user": {k: u.get(k) for k in ("id", "username", "host", "name", "followersCount", "notesCount")},
                "notes": notes,
            }
        else:
            print(
                json.dumps(
                    {k: u.get(k) for k in ("id", "username", "host", "name", "followersCount", "notesCount")},
                    ensure_ascii=False,
                    indent=2,
                )
            )
            res = notes
    elif o.cmd == "follow":
        uid = resolve_user(o.acct)["id"]
        res = api("following/create", {"userId": uid}) or {"ok": True, "user": o.acct}
    elif o.cmd == "unfollow":
        uid = resolve_user(o.acct)["id"]
        res = api("following/delete", {"userId": uid}) or {"ok": True, "user": o.acct}
    else:
        p.error(f"unknown command {o.cmd}")

    out(res, o.raw)


if __name__ == "__main__":
    main()