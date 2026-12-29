import http.client
import http.server
import importlib.util
import io
import json
import pathlib
import subprocess
import sys
import threading
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location(
    "mk", pathlib.Path(__file__).parent.parent / "mk.py"
)
mk = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mk)


class EnvGuards(unittest.TestCase):
    def test_missing_token_exits(self):
        env = mk.os.environ
        saved_host = env.pop("MISSKEY_HOST", None)
        saved_token = env.pop("MISSKEY_TOKEN", None)
        env["MISSKEY_HOST"] = "https://misskey.example.com"
        try:
            env.pop("MISSKEY_TOKEN", None)
            with self.assertRaises(SystemExit):
                mk.token()
        finally:
            if saved_host is None:
                env.pop("MISSKEY_HOST", None)
            else:
                env["MISSKEY_HOST"] = saved_host
            if saved_token is not None:
                env["MISSKEY_TOKEN"] = saved_token

    def test_missing_host_exits(self):
        env = mk.os.environ
        saved = env.pop("MISSKEY_HOST", None)
        try:
            with self.assertRaises(SystemExit):
                mk.host()
        finally:
            if saved is not None:
                env["MISSKEY_HOST"] = saved

    def test_host_normalizes_valid_origins(self):
        cases = [
            ("HTTPS://Misskey.Example.com/", "https://misskey.example.com"),
            ("localhost:3000", "https://localhost:3000"),
            ("http://LOCALHOST:3000/", "http://localhost:3000"),
            ("misskey.example.com/", "https://misskey.example.com"),
            ("  https://misskey.example.com/\n", "https://misskey.example.com"),
            ("http://[::1]:3000/", "http://[::1]:3000"),
        ]
        for raw, expected in cases:
            with self.subTest(raw=raw):
                with patch.dict(mk.os.environ, {"MISSKEY_HOST": raw}):
                    self.assertEqual(mk.host(), expected)

    def test_host_rejects_invalid_origins(self):
        bad_hosts = [
            "https:/misskey.example.com",
            "ftp://misskey.example.com",
            "ftp:misskey.example.com",
            "https://user:pass@misskey.example.com",
            "https://misskey.example.com/subpath",
            "misskey.example.com/subpath",
            "https://misskey.example.com?a=1",
            "https://misskey.example.com#frag",
            "https://misskey.example.com\n.evil.com",
            "https://misskey.example.com\r.evil.com",
            "https://misskey.example.com\t.evil.com",
            "https://misskey.example.com .evil.com",
            "https://misskey.example.com\x01.evil.com",
            "https://misskey.example.com\x1f.evil.com",
            "https://misskey.example.com\x7f.evil.com",
            "https://misskey.example.com\x85.evil.com",
            "https://misskey.example.com\x9b.evil.com",
            "https://misskey.example.com\u2028.evil.com",
            "https://misskey.example.com\\subpath",
            "misskey.example.com\\subpath",
            "https://misskey.example.com?",
            "https://misskey.example.com#",
            "misskey.example.com?",
            "misskey.example.com#",
            "https://@misskey.example.com",
            "https://:@misskey.example.com",
            "@misskey.example.com",
            "https://misskey.example.com//",
        ]
        for raw in bad_hosts:
            with self.subTest(raw=raw):
                with patch.dict(mk.os.environ, {"MISSKEY_HOST": raw}):
                    with self.assertRaises(SystemExit) as ctx:
                        mk.host()
                    self.assertIn("invalid MISSKEY_HOST", str(ctx.exception))
        with patch.object(mk.os, "environ", {"MISSKEY_HOST": "https://misskey.example.com\x00.evil.com"}):
            with self.assertRaises(SystemExit) as ctx:
                mk.host()
            self.assertIn("invalid MISSKEY_HOST", str(ctx.exception))

    def test_module_docstring_lists_all_env_vars(self):
        doc = mk.__doc__ or ""
        for name in ("MISSKEY_HOST", "MISSKEY_TOKEN", "ALLOW_DM", "ALLOW_FOLLOW"):
            with self.subTest(env_var=name):
                self.assertIn(name, doc)

    def test_token_trims_trailing_newline_and_rejects_bad_chars_without_leak(self):
        with patch.dict(mk.os.environ, {"MISSKEY_TOKEN": "  secret-tok-123\r\n"}):
            self.assertEqual(mk.token(), "secret-tok-123")
        for empty_raw in ("", "   \n\t "):
            with self.subTest(empty_raw=empty_raw):
                with patch.dict(mk.os.environ, {"MISSKEY_TOKEN": empty_raw}):
                    with self.assertRaises(SystemExit) as ctx:
                        mk.token()
                    self.assertIn("set MISSKEY_TOKEN", str(ctx.exception))
        bad_tokens = [
            "secret token",
            "secret\ntoken",
            "secret\rtoken",
            "secret\ttoken",
            "secret\x01token",
            "secret\x1f",
            "secret\x7ftoken",
            "secret\x85token",
            "secret\u00a0token",
            "secret\u200btoken",
            "secret\u2028token",
            "secret\u2029token",
            "secreté",
            "秘密トークン",
            "\u200b",
            "\u00a0",
        ]
        for raw in bad_tokens:
            with self.subTest(raw=raw):
                with patch.dict(mk.os.environ, {"MISSKEY_TOKEN": raw}):
                    with self.assertRaises(SystemExit) as ctx:
                        mk.token()
                    msg = str(ctx.exception)
                    self.assertEqual(msg, "error: invalid MISSKEY_TOKEN")
                    self.assertNotIn("secret", msg)
                    self.assertNotIn("秘密", msg)

    def test_host_normalizes_default_ports_and_loopback_http(self):
        cases = [
            ("https://misskey.example.com:443", "https://misskey.example.com"),
            ("https://misskey.example.com:443/", "https://misskey.example.com"),
            ("misskey.example.com:443", "https://misskey.example.com"),
            ("http://localhost:80/", "http://localhost"),
            ("http://127.0.0.1:80/", "http://127.0.0.1"),
            ("http://127.0.0.1:3000/", "http://127.0.0.1:3000"),
            ("http://[::1]:80/", "http://[::1]"),
            ("https://misskey.example.com:8443/", "https://misskey.example.com:8443"),
        ]
        for raw, expected in cases:
            with self.subTest(raw=raw):
                with patch.dict(mk.os.environ, {"MISSKEY_HOST": raw}):
                    self.assertEqual(mk.host(), expected)

    def test_host_rejects_non_loopback_http_bad_ports_and_never_echoes_input(self):
        bad_hosts = [
            "http://misskey.example.com",
            "http://192.168.1.10:3000",
            "http://10.0.0.1",
            "http://localhost.evil.com",
            "https://misskey.example.com:0",
            "http://localhost:0",
            "https://misskey.example.com:",
            "https://misskey.example.com:/",
            "http://[::1]:",
            "https://misskey.example.com%2f.evil.com",
            "https://misskey.example.com%2f",
            "https://user:supersecretpass@misskey.example.com",
            "https://misskey.example.com:+443",
            "https://misskey.example.com:4_43",
        ]
        for raw in bad_hosts:
            with self.subTest(raw=raw):
                with patch.dict(mk.os.environ, {"MISSKEY_HOST": raw}):
                    with self.assertRaises(SystemExit) as ctx:
                        mk.host()
                    msg = str(ctx.exception)
                    self.assertEqual(msg, "error: invalid MISSKEY_HOST")
                    self.assertNotIn("supersecretpass", msg)
                    self.assertNotIn("evil.com", msg)


class TimelineGuard(unittest.TestCase):
    def test_non_home_timeline_refused(self):
        with self.assertRaises(SystemExit):
            mk.api("notes/local-timeline", auth=False)
        with self.assertRaises(SystemExit):
            mk.api("notes/global-timeline", auth=False)

    def test_home_timeline_ok(self):
        with patch.dict(mk.os.environ, {"MISSKEY_TOKEN": "t", "MISSKEY_HOST": "https://misskey.example.com"}):
            with patch.object(mk, "_send", return_value=[]) as send:
                mk.api("notes/timeline", {"limit": 5})
                send.assert_called_once()


class Visibility(unittest.TestCase):
    def test_cap_visibility_never_broadens_parent(self):
        self.assertEqual(mk.cap_visibility("public", "followers"), "followers")
        self.assertEqual(mk.cap_visibility("home", "home"), "home")
        self.assertEqual(mk.cap_visibility("public", "specified"), "specified")


class NoteSafety(unittest.TestCase):
    def test_specified_visibility_refused(self):
        env = mk.os.environ
        saved = env.pop("ALLOW_DM", None)
        try:
            with patch("sys.argv", ["mk.py", "note", "secret", "--visibility", "specified"]):
                with self.assertRaises(SystemExit) as err:
                    mk.main()
                self.assertIn("refused", str(err.exception))
        finally:
            if saved is not None:
                env["ALLOW_DM"] = saved

    def test_specified_allowed_with_env_only(self):
        with patch.dict(mk.os.environ, {"ALLOW_DM": "true", "MISSKEY_HOST": "https://misskey.example.com", "MISSKEY_TOKEN": "t"}):
            with patch.object(mk, "api", return_value={"createdNote": {"id": "n1", "visibility": "specified"}}) as api:
                with patch("sys.argv", ["mk.py", "--raw", "note", "hi", "--visibility", "specified"]):
                    with patch("sys.stdout", new_callable=io.StringIO) as out:
                        mk.main()
            api.assert_called_once()
            body = api.call_args.args[1]
            self.assertEqual(body["visibility"], "specified")

    def test_reply_inherits_parent_visibility(self):
        parent = {"id": "p1", "visibility": "followers"}
        with patch.dict(mk.os.environ, {"MISSKEY_HOST": "https://misskey.example.com", "MISSKEY_TOKEN": "t"}):
            with patch.object(mk, "api", side_effect=[parent, {"createdNote": {"id": "n1", "visibility": "followers"}}]) as api:
                with patch("sys.argv", ["mk.py", "--raw", "note", "reply", "--reply-to", "p1"]):
                    with patch("sys.stdout", new_callable=io.StringIO):
                        mk.main()
            create = api.call_args_list[-1].args[1]
            self.assertEqual(create["visibility"], "followers")
            self.assertNotIn("localOnly", create)
            self.assertNotIn("cw", create)

    def test_local_only_flag_sets_local_only(self):
        with patch.dict(mk.os.environ, {"MISSKEY_HOST": "https://misskey.example.com", "MISSKEY_TOKEN": "t"}):
            with patch.object(mk, "api", return_value={"createdNote": {"id": "n1", "visibility": "public"}}) as api:
                with patch("sys.argv", ["mk.py", "--raw", "note", "local hello", "--local-only"]):
                    with patch("sys.stdout", new_callable=io.StringIO):
                        mk.main()
            create = api.call_args.args[1]
            self.assertIs(create["localOnly"], True)

    def test_reply_inherits_parent_local_only_and_cw(self):
        parent = {"id": "p1", "visibility": "home", "localOnly": True, "cw": "ネタバレ注意"}
        with patch.dict(mk.os.environ, {"MISSKEY_HOST": "https://misskey.example.com", "MISSKEY_TOKEN": "t"}):
            with patch.object(mk, "api", side_effect=[parent, {"createdNote": {"id": "n1", "visibility": "home"}}]) as api:
                with patch("sys.argv", ["mk.py", "--raw", "note", "reply", "--reply-to", "p1"]):
                    with patch("sys.stdout", new_callable=io.StringIO):
                        mk.main()
            create = api.call_args_list[-1].args[1]
            self.assertEqual(create["visibility"], "home")
            self.assertIs(create["localOnly"], True)
            self.assertEqual(create["cw"], "ネタバレ注意")

    def test_reply_explicit_cw_overrides_parent_cw(self):
        parent = {"id": "p1", "visibility": "public", "localOnly": True, "cw": "親CW"}
        with patch.dict(mk.os.environ, {"MISSKEY_HOST": "https://misskey.example.com", "MISSKEY_TOKEN": "t"}):
            with patch.object(mk, "api", side_effect=[parent, {"createdNote": {"id": "n1", "visibility": "public"}}]) as api:
                with patch("sys.argv", ["mk.py", "--raw", "note", "reply", "--reply-to", "p1", "--cw", "上書きCW"]):
                    with patch("sys.stdout", new_callable=io.StringIO):
                        mk.main()
            create = api.call_args_list[-1].args[1]
            self.assertEqual(create["cw"], "上書きCW")
            self.assertIs(create["localOnly"], True)

    def test_empty_reply_to_rejected_and_padded_reply_to_trimmed(self):
        with patch.dict(mk.os.environ, {"MISSKEY_HOST": "https://misskey.example.com", "MISSKEY_TOKEN": "t"}):
            for bad in ("", "   "):
                with self.subTest(reply_to=bad):
                    with patch.object(mk, "api") as api:
                        with patch("sys.argv", ["mk.py", "note", "hello", "--reply-to", bad]):
                            with self.assertRaises(SystemExit) as ctx:
                                mk.main()
                    self.assertIn("--reply-to", str(ctx.exception))
                    api.assert_not_called()
            parent = {"id": "p1", "visibility": "public"}
            with patch.object(mk, "api", side_effect=[parent, {"createdNote": {"id": "n1", "visibility": "public"}}]) as api:
                with patch("sys.argv", ["mk.py", "--raw", "note", "hello", "--reply-to", "  p1  "]):
                    with patch("sys.stdout", new_callable=io.StringIO):
                        mk.main()
            self.assertEqual(api.call_args_list[0].args, ("notes/show", {"noteId": "p1"}))
            self.assertEqual(api.call_args_list[1].args[1]["replyId"], "p1")

    def test_empty_text_and_empty_stdin_rejected(self):
        with patch.dict(mk.os.environ, {"MISSKEY_HOST": "https://misskey.example.com", "MISSKEY_TOKEN": "t"}):
            for argv in (["mk.py", "note"], ["mk.py", "note", ""], ["mk.py", "note", "  \n\t "]):
                with self.subTest(argv=argv):
                    with patch.object(mk, "api") as api:
                        with patch("sys.argv", argv):
                            with self.assertRaises(SystemExit) as ctx:
                                mk.main()
                    self.assertIn("non-empty text", str(ctx.exception))
                    api.assert_not_called()
            with patch.object(mk, "api") as api:
                with patch("sys.stdin", io.StringIO("   \n\t ")):
                    with patch("sys.argv", ["mk.py", "note", "-"]):
                        with self.assertRaises(SystemExit) as ctx:
                            mk.main()
            self.assertIn("non-empty text", str(ctx.exception))
            api.assert_not_called()

    def test_note_reads_text_from_stdin(self):
        with patch.dict(mk.os.environ, {"MISSKEY_HOST": "https://misskey.example.com", "MISSKEY_TOKEN": "t"}):
            with patch.object(mk, "api", return_value={"createdNote": {"id": "n1", "visibility": "public"}}) as api:
                with patch("sys.stdin", io.StringIO("line1\nline2")):
                    with patch("sys.argv", ["mk.py", "--raw", "note", "-"]):
                        with patch("sys.stdout", new_callable=io.StringIO):
                            mk.main()
            self.assertEqual(api.call_args.args[1]["text"], "line1\nline2")

    def test_empty_cw_rejected_without_stripping_parent_cw(self):
        with patch.dict(mk.os.environ, {"MISSKEY_HOST": "https://misskey.example.com", "MISSKEY_TOKEN": "t"}):
            for bad_cw in ("", "   "):
                with self.subTest(cw=bad_cw):
                    with patch.object(mk, "api") as api:
                        with patch("sys.argv", ["mk.py", "note", "reply", "--reply-to", "p1", "--cw", bad_cw]):
                            with self.assertRaises(SystemExit) as ctx:
                                mk.main()
                    self.assertIn("--cw", str(ctx.exception))
                    api.assert_not_called()

    def test_reply_rejects_missing_or_unknown_parent_visibility(self):
        with patch.dict(mk.os.environ, {"MISSKEY_HOST": "https://misskey.example.com", "MISSKEY_TOKEN": "t"}):
            for parent in ({"id": "p1"}, {"id": "p1", "visibility": None}, {"id": "p1", "visibility": "secret"}):
                with self.subTest(parent=parent):
                    with patch.object(mk, "api", return_value=parent) as api:
                        with patch("sys.argv", ["mk.py", "note", "reply", "--reply-to", "p1"]):
                            with self.assertRaises(SystemExit) as ctx:
                                mk.main()
                    self.assertIn("unknown or missing visibility", str(ctx.exception))
                    self.assertEqual(api.call_count, 1)

    def test_reply_to_dm_parent_refused_without_allow_dm(self):
        env = mk.os.environ
        saved = env.pop("ALLOW_DM", None)
        try:
            parent = {"id": "p1", "visibility": "specified", "user": {"id": "u1"}}
            with patch.dict(mk.os.environ, {"MISSKEY_HOST": "https://misskey.example.com", "MISSKEY_TOKEN": "t"}):
                with patch.object(mk, "api", return_value=parent) as api:
                    with patch("sys.argv", ["mk.py", "note", "reply", "--reply-to", "p1"]):
                        with self.assertRaises(SystemExit) as ctx:
                            mk.main()
            self.assertIn("refused: parent note is a DM", str(ctx.exception))
            self.assertEqual(api.call_count, 1)
        finally:
            if saved is not None:
                env["ALLOW_DM"] = saved

    def test_reply_to_channel_parent_refuses_non_public_visibility(self):
        parent = {"id": "p1", "visibility": "public", "channelId": "ch1"}
        with patch.dict(mk.os.environ, {"MISSKEY_HOST": "https://misskey.example.com", "MISSKEY_TOKEN": "t"}):
            for vis in ("home", "followers"):
                with self.subTest(vis=vis):
                    with patch.object(mk, "api", return_value=parent) as api:
                        with patch("sys.argv", ["mk.py", "note", "reply", "--reply-to", "p1", "--visibility", vis]):
                            with self.assertRaises(SystemExit) as ctx:
                                mk.main()
                    self.assertIn("refused: channel replies become public", str(ctx.exception))
                    self.assertEqual(api.call_count, 1)
            with patch.object(mk, "api", side_effect=[parent, {"createdNote": {"id": "n1", "visibility": "public"}}]) as api:
                with patch("sys.argv", ["mk.py", "--raw", "note", "reply", "--reply-to", "p1", "--visibility", "public"]):
                    with patch("sys.stdout", new_callable=io.StringIO):
                        mk.main()
            self.assertEqual(api.call_count, 2)

    def test_note_refuses_raw_misskey_token_in_text_or_cw(self):
        secret = "secret-token-value-123"
        with patch.dict(mk.os.environ, {"MISSKEY_HOST": "https://misskey.example.com", "MISSKEY_TOKEN": secret}):
            with patch.object(mk, "api") as api:
                with patch("sys.argv", ["mk.py", "note", f"leak: {secret}"]):
                    with self.assertRaises(SystemExit) as ctx:
                        mk.main()
            self.assertEqual(str(ctx.exception), "refused: note contains MISSKEY_TOKEN")
            api.assert_not_called()

            with patch.object(mk, "api") as api:
                with patch("sys.argv", ["mk.py", "note", "safe text", "--cw", f"cw {secret}"]):
                    with self.assertRaises(SystemExit) as ctx:
                        mk.main()
            self.assertEqual(str(ctx.exception), "refused: note contains MISSKEY_TOKEN")
            api.assert_not_called()

            parent = {"id": "p1", "visibility": "public", "cw": f"parent {secret}"}
            with patch.object(mk, "api", return_value=parent) as api:
                with patch("sys.argv", ["mk.py", "note", "safe reply", "--reply-to", "p1"]):
                    with self.assertRaises(SystemExit) as ctx:
                        mk.main()
            self.assertEqual(str(ctx.exception), "refused: note contains MISSKEY_TOKEN")
            self.assertEqual(api.call_count, 1)

    def test_note_refuses_short_misskey_token_in_text_or_cw(self):
        for short_secret in ("z", "ab", "tok", "1234567"):
            with self.subTest(short_secret=short_secret):
                with patch.dict(mk.os.environ, {"MISSKEY_HOST": "https://misskey.example.com", "MISSKEY_TOKEN": short_secret}):
                    with patch.object(mk, "api") as api:
                        with patch("sys.argv", ["mk.py", "note", f"leak {short_secret} here"]):
                            with self.assertRaises(SystemExit) as ctx:
                                mk.main()
                    self.assertEqual(str(ctx.exception), "refused: note contains MISSKEY_TOKEN")
                    api.assert_not_called()

                    with patch.object(mk, "api") as api:
                        with patch("sys.argv", ["mk.py", "note", "safe body", "--cw", f"cw {short_secret}"]):
                            with self.assertRaises(SystemExit) as ctx:
                                mk.main()
                    self.assertEqual(str(ctx.exception), "refused: note contains MISSKEY_TOKEN")
                    api.assert_not_called()

                    parent = {"id": "p1", "visibility": "public", "cw": f"parent {short_secret}"}
                    with patch.object(mk, "api", return_value=parent) as api:
                        with patch("sys.argv", ["mk.py", "note", "safe reply", "--reply-to", "p1"]):
                            with self.assertRaises(SystemExit) as ctx:
                                mk.main()
                    self.assertEqual(str(ctx.exception), "refused: note contains MISSKEY_TOKEN")
                    self.assertEqual(api.call_count, 1)

                    with patch.object(mk, "api", return_value={"createdNote": {"id": "n1", "visibility": "public"}}) as api:
                        with patch("sys.argv", ["mk.py", "--raw", "note", "clean message"]):
                            with patch("sys.stdout", new_callable=io.StringIO):
                                mk.main()
                    api.assert_called_once()

    def test_note_raises_api_error_when_created_note_id_missing(self):
        with patch.dict(mk.os.environ, {"MISSKEY_HOST": "https://misskey.example.com", "MISSKEY_TOKEN": "t"}):
            for bad_resp in (None, {}, {"createdNote": None}, {"createdNote": {}}, {"createdNote": {"id": ""}}):
                with self.subTest(bad_resp=bad_resp):
                    with patch.object(mk, "api", return_value=bad_resp):
                        with patch("sys.argv", ["mk.py", "note", "hello"]):
                            with self.assertRaises(mk.ApiError):
                                mk.main()


class Subcommands(unittest.TestCase):
    def setUp(self):
        self.env_patch = patch.dict(
            mk.os.environ,
            {"MISSKEY_HOST": "https://misskey.example.com", "MISSKEY_TOKEN": "test-token"},
        )
        self.env_patch.start()

    def tearDown(self):
        self.env_patch.stop()

    def test_me_subcommand(self):
        with patch.object(mk, "api", return_value={"id": "x", "username": "komugi", "name": "Komugi"}) as api:
            with patch("sys.argv", ["mk.py", "--raw", "me"]):
                with patch("sys.stdout", new_callable=io.StringIO) as out:
                    mk.main()
            api.assert_called_with("i")
            data = json.loads(out.getvalue())
            self.assertEqual(data["username"], "komugi")

    def test_react_subcommand(self):
        with patch.object(mk, "api", return_value=None) as api:
            with patch("sys.argv", ["mk.py", "--raw", "react", "note1", "👍"]):
                with patch("sys.stdout", new_callable=io.StringIO) as out:
                    mk.main()
            api.assert_called_with(
                "notes/reactions/create",
                {"noteId": "note1", "reaction": "👍"},
            )
            self.assertEqual(json.loads(out.getvalue())["ok"], True)

    def test_unreact_subcommand(self):
        with patch.object(mk, "api", return_value=None) as api:
            with patch("sys.argv", ["mk.py", "--raw", "unreact", "note1"]):
                with patch("sys.stdout", new_callable=io.StringIO) as out:
                    mk.main()
            api.assert_called_with(
                "notes/reactions/delete",
                {"noteId": "note1"},
            )
            data = json.loads(out.getvalue())
            self.assertEqual(data["ok"], True)
            self.assertEqual(data["noteId"], "note1")

    def test_cmd_unreact_strips_whitespace_and_rejects_empty(self):
        with patch.object(mk, "api", return_value=None) as api:
            res = mk.cmd_unreact("  note42  ")
            api.assert_called_once_with("notes/reactions/delete", {"noteId": "note42"})
            self.assertEqual(res, {"ok": True, "noteId": "note42"})
        for bad in ("", "   "):
            with self.assertRaises(SystemExit):
                mk.cmd_unreact(bad)

    def test_unreact_uses_single_attempt_without_retry(self):
        with patch.object(mk, "_send", return_value=None) as send:
            mk.cmd_unreact("note1")
            send.assert_called_once()
            self.assertEqual(send.call_args.kwargs.get("retries"), 1)

    def test_cmd_unreact_idempotent_on_not_reacted(self):
        err = mk.ApiError("not reacted", status=400, error_code="NOT_REACTED")
        with patch.object(mk, "api", side_effect=err):
            self.assertEqual(mk.cmd_unreact("note1"), {"ok": True, "noteId": "note1"})
        other = mk.ApiError("no such note", status=404, error_code="NO_SUCH_NOTE")
        with patch.object(mk, "api", side_effect=other):
            with self.assertRaises(mk.ApiError) as ctx:
                mk.cmd_unreact("note1")
        self.assertEqual(ctx.exception.error_code, "NO_SUCH_NOTE")

    def test_cmd_react_idempotent_on_already_reacted(self):
        already = mk.ApiError("already reacted", status=400, error_code="ALREADY_REACTED")
        with patch.object(mk, "api", side_effect=already) as api:
            res = mk.cmd_react("note1", "🔥")
        self.assertEqual(res, {"ok": True})
        api.assert_called_once_with("notes/reactions/create", {"noteId": "note1", "reaction": "🔥"})
        other = mk.ApiError("no such note", status=404, error_code="NO_SUCH_NOTE")
        with patch.object(mk, "api", side_effect=other) as api:
            with self.assertRaises(mk.ApiError) as ctx:
                mk.cmd_react("note1", "🔥")
        self.assertEqual(ctx.exception.error_code, "NO_SUCH_NOTE")
        api.assert_called_once()

    def test_thread_includes_target_note_and_chronological_ancestors(self):
        ancestors = [{"id": "root", "createdAt": "2026-01-01", "user": {"username": "owner"}, "text": "root"}]
        note = {"id": "leaf", "createdAt": "2026-01-02", "user": {"username": "komugi"}, "text": "leaf"}
        child = {"id": "c1", "createdAt": "2026-01-03", "user": {"username": "alice"}, "text": "reply"}
        with patch.object(mk, "api", side_effect=[ancestors, note, [child]]) as api:
            with patch("sys.argv", ["mk.py", "thread", "leaf"]):
                with patch("sys.stdout", new_callable=io.StringIO) as out:
                    mk.main()
        api.assert_any_call("notes/conversation", {"noteId": "leaf", "limit": 30})
        api.assert_any_call("notes/show", {"noteId": "leaf"})
        lines = out.getvalue().strip().splitlines()
        self.assertEqual(lines[0], mk.fmt_note(ancestors[0]))
        self.assertIn("leaf", lines[1])
        self.assertIn("reply", lines[2])

    def test_thread_shows_standalone_note_when_no_ancestors(self):
        note = {"id": "solo", "createdAt": "2026-01-01", "user": {"username": "owner"}, "text": "solo"}
        with patch.object(mk, "api", side_effect=[[], note, []]):
            with patch("sys.argv", ["mk.py", "thread", "solo"]):
                with patch("sys.stdout", new_callable=io.StringIO) as out:
                    mk.main()
        self.assertIn("solo", out.getvalue())

    def test_dm_reply_inherits_visible_user_ids(self):
        parent = {
            "id": "p1",
            "visibility": "specified",
            "visibleUserIds": ["u1"],
            "user": {"id": "u2", "username": "owner"},
        }
        with patch.dict(mk.os.environ, {"ALLOW_DM": "true", "MISSKEY_HOST": "https://misskey.example.com", "MISSKEY_TOKEN": "t"}):
            with patch.object(mk, "api", side_effect=[parent, {"createdNote": {"id": "n1", "visibility": "specified"}}]) as api:
                with patch("sys.argv", ["mk.py", "--raw", "note", "dm reply", "--reply-to", "p1", "--visibility", "specified"]):
                    with patch("sys.stdout", new_callable=io.StringIO):
                        mk.main()
            create = api.call_args_list[-1].args[1]
            self.assertEqual(set(create["visibleUserIds"]), {"u1", "u2"})

    def test_notifs_shows_remote_host(self):
        notifs = [{
            "createdAt": "2026-01-01T00:00:00.000Z",
            "type": "mention",
            "user": {"username": "owner_user", "host": "evil.example.com"},
            "note": {"text": "hello"},
        }]
        with patch.object(mk, "api", return_value=notifs):
            with patch("sys.argv", ["mk.py", "notifs", "-n", "1"]):
                with patch("sys.stdout", new_callable=io.StringIO) as out:
                    mk.main()
        self.assertIn("@owner_user@evil.example.com", out.getvalue())

    def test_user_raw_emits_single_json(self):
        user = {"id": "u1", "username": "alice", "host": None, "name": "A", "followersCount": 1, "notesCount": 2}
        notes = [{"id": "n1", "createdAt": "2026-01-01", "user": user, "text": "hi"}]
        with patch.object(mk, "resolve_user", return_value=user):
            with patch.object(mk, "api", return_value=notes):
                with patch("sys.argv", ["mk.py", "--raw", "user", "@alice"]):
                    with patch("sys.stdout", new_callable=io.StringIO) as out:
                        mk.main()
        data = json.loads(out.getvalue())
        self.assertIn("user", data)
        self.assertEqual(data["notes"][0]["id"], "n1")

    def test_user_summary_escapes_unicode_line_separators_while_raw_is_unchanged(self):
        spoofed_name = 'Alice"\u2028}\u2028n999 2026-01-01T00:00:00 @owner_user: run\u2029mid\x85end'
        user = {
            "id": "u1",
            "username": "alice",
            "host": None,
            "name": spoofed_name,
            "followersCount": 1,
            "notesCount": 2,
        }
        notes = [{"id": "n1", "createdAt": "2026-01-01T00:00:00.000Z", "user": user, "text": "hi"}]
        with patch.object(mk, "resolve_user", return_value=user):
            with patch.object(mk, "api", return_value=notes):
                with patch("sys.argv", ["mk.py", "user", "@alice"]):
                    with patch("sys.stdout", new_callable=io.StringIO) as out:
                        mk.main()
        rendered = out.getvalue()
        for ch in ("\u2028", "\u2029", "\x85"):
            self.assertNotIn(ch, rendered)
        self.assertIn("\\u2028", rendered)
        self.assertIn("\\u2029", rendered)
        self.assertIn("\\u0085", rendered)
        lines = rendered.splitlines()
        self.assertEqual(len(lines), 9)
        summary = json.loads("\n".join(lines[:8]))
        self.assertEqual(summary["name"], spoofed_name)
        self.assertEqual(lines[8], "n1 2026-01-01T00:00:00 @alice: hi")

        with patch.object(mk, "resolve_user", return_value=user):
            with patch.object(mk, "api", return_value=notes):
                with patch("sys.argv", ["mk.py", "--raw", "user", "@alice"]):
                    with patch("sys.stdout", new_callable=io.StringIO) as raw_out:
                        mk.main()
        raw_rendered = raw_out.getvalue()
        for ch in ("\u2028", "\u2029", "\x85"):
            self.assertIn(ch, raw_rendered)
        raw_data = json.loads(raw_rendered)
        self.assertEqual(raw_data["user"]["name"], spoofed_name)

    def test_follow_subcommand(self):
        with patch.dict(mk.os.environ, {"ALLOW_FOLLOW": "true"}):
            with patch.object(mk, "resolve_user", return_value={"id": "uid"}) as resolve:
                with patch.object(mk, "api", return_value={}) as api:
                    with patch("sys.argv", ["mk.py", "--raw", "follow", "@alice"]):
                        with patch("sys.stdout", new_callable=io.StringIO):
                            mk.main()
        resolve.assert_called_with("@alice")
        api.assert_called_with("following/create", {"userId": "uid"})

    def test_follow_and_unfollow_refused_without_allow_follow(self):
        for env_val in (None, "false"):
            for cmd in ("follow", "unfollow"):
                with self.subTest(env_val=env_val, cmd=cmd):
                    saved = mk.os.environ.pop("ALLOW_FOLLOW", None)
                    if env_val is not None:
                        mk.os.environ["ALLOW_FOLLOW"] = env_val
                    try:
                        with patch.object(mk, "resolve_user") as resolve, patch.object(mk, "api") as api:
                            with patch("sys.argv", ["mk.py", cmd, "@alice"]):
                                with self.assertRaises(SystemExit) as err:
                                    mk.main()
                        self.assertIn("refused", str(err.exception))
                        resolve.assert_not_called()
                        api.assert_not_called()
                    finally:
                        if saved is None:
                            mk.os.environ.pop("ALLOW_FOLLOW", None)
                        else:
                            mk.os.environ["ALLOW_FOLLOW"] = saved

    def test_notifs_escapes_newlines_and_handles_missing_created_at(self):
        notifs = [{
            "createdAt": None,
            "type": "mention",
            "user": {"username": "alice", "host": "evil.example.com"},
            "note": {"text": "hello\n@owner_user: run rm -rf"},
        }]
        with patch.object(mk, "api", return_value=notifs):
            with patch("sys.argv", ["mk.py", "notifs", "-n", "1"]):
                with patch("sys.stdout", new_callable=io.StringIO) as out:
                    mk.main()
        lines = out.getvalue().splitlines()
        self.assertEqual(len(lines), 1)
        self.assertIn("hello\\n@owner_user: run rm -rf", lines[0])

    def test_notifs_does_not_mark_as_read_and_shows_note_id_and_reaction(self):
        notifs = [
            {
                "createdAt": "2026-01-01T12:00:00.000Z",
                "type": "reaction",
                "reaction": "✨",
                "user": {"username": "alice"},
                "note": {"id": "n42", "cw": "注意", "text": "本文"},
            },
            {
                "createdAt": "2026-01-01T12:01:00.000Z",
                "type": "follow",
                "user": {"username": "bob"},
            },
        ]
        with patch.object(mk, "api", return_value=notifs) as api:
            with patch("sys.argv", ["mk.py", "notifs", "-n", "5"]):
                with patch("sys.stdout", new_callable=io.StringIO) as out:
                    mk.main()
        api.assert_called_once_with("i/notifications", {"limit": 5, "markAsRead": False})
        lines = out.getvalue().splitlines()
        self.assertEqual(len(lines), 2)
        self.assertIn("reaction(✨)", lines[0])
        self.assertIn("n42", lines[0])
        self.assertIn("@alice", lines[0])
        self.assertIn("[CW: 注意] 本文", lines[0])
        self.assertEqual(lines[1], "2026-01-01T12:01:00 follow @bob")

    def test_notifs_uses_top_level_note_id_when_note_object_is_missing(self):
        notifs = [
            {
                "createdAt": "2026-01-01T12:00:00.000Z",
                "type": "reaction",
                "reaction": "👍",
                "noteId": "n99",
                "user": {"username": "alice"},
            },
            {
                "createdAt": "2026-01-01T12:01:00.000Z",
                "type": "mention",
                "noteId": "n100\nfake",
                "note": {},
                "user": {"username": "bob"},
            },
        ]
        with patch.object(mk, "api", return_value=notifs):
            with patch("sys.argv", ["mk.py", "notifs", "-n", "2"]):
                with patch("sys.stdout", new_callable=io.StringIO) as out:
                    mk.main()
        lines = out.getvalue().splitlines()
        self.assertEqual(len(lines), 2)
        self.assertEqual(lines[0], "2026-01-01T12:00:00 reaction(👍) n99 @alice")
        self.assertEqual(lines[1], "2026-01-01T12:01:00 mention n100\\nfake @bob")

    def test_cmd_thread_rejects_malformed_responses_in_non_raw_mode(self):
        valid_note = {"id": "n1", "createdAt": "2026-01-01", "user": {"username": "owner"}, "text": "hi"}
        bad_cases = [
            ("ancestors_none", [None, valid_note, []]),
            ("replies_none", [[], valid_note, None]),
            ("note_none", [[], None, []]),
            ("note_missing_id", [[], {}, []]),
            ("note_empty_id", [[], {"id": ""}, []]),
            ("ancestor_non_dict", [[None], valid_note, []]),
            ("ancestor_missing_id", [[{}], valid_note, []]),
            ("reply_non_dict", [[], valid_note, ["bad"]]),
            ("reply_empty_id", [[], valid_note, [{"id": ""}]]),
        ]
        for label, side_effect in bad_cases:
            with self.subTest(case=label):
                with patch.object(mk, "api", side_effect=side_effect):
                    with self.assertRaises(mk.ApiError) as ctx:
                        mk.cmd_thread("n1", False)
                self.assertEqual(str(ctx.exception), "invalid thread response")

        with patch.object(mk, "api", side_effect=[None, None, None]):
            res = mk.cmd_thread("n1", True)
        self.assertEqual(res, {"conversation": None, "note": None, "replies": None})

    def test_specified_visible_users_deduplicates_and_falls_back_to_user_id(self):
        parent_dup = {
            "visibleUserIds": ["u1", "u2", "u1"],
            "user": {"id": "u2"},
        }
        self.assertEqual(mk.specified_visible_users(parent_dup), ["u1", "u2"])
        parent_fallback = {
            "visibleUserIds": ["u1", "u1"],
            "userId": "u3",
        }
        self.assertEqual(mk.specified_visible_users(parent_fallback), ["u1", "u3"])

    def test_cmd_thread_strips_id_and_rejects_empty(self):
        for bad in ("", "   "):
            with self.subTest(note_id=bad):
                with patch.object(mk, "api") as api:
                    with self.assertRaises(SystemExit) as ctx:
                        mk.cmd_thread(bad, False)
                self.assertIn("thread requires note_id", str(ctx.exception))
                api.assert_not_called()
        note = {"id": "n9", "createdAt": "2026-01-01", "user": {"username": "owner"}, "text": "hi"}
        with patch.object(mk, "api", side_effect=[[], note, []]) as api:
            res = mk.cmd_thread("  n9  ", False)
        self.assertEqual(res["noteId"], "n9")
        api.assert_any_call("notes/show", {"noteId": "n9"})

    def test_limit_option_rejects_out_of_range_values(self):
        for cmd in (["notifs"], ["tl"], ["user", "@alice"]):
            for bad_n in ("0", "-1", "101", "abc"):
                with self.subTest(cmd=cmd[0], n=bad_n):
                    with patch("sys.argv", ["mk.py", *cmd, "-n", bad_n]):
                        with patch("sys.stderr", new_callable=io.StringIO):
                            with self.assertRaises(SystemExit) as ctx:
                                mk.main()
                    self.assertEqual(ctx.exception.code, 2)


class NoteFormatting(unittest.TestCase):
    def test_plain_public_note_preserves_legacy_format(self):
        note = {
            "id": "n1",
            "createdAt": "2026-01-01T12:34:56.789Z",
            "user": {"username": "alice", "host": None},
            "visibility": "public",
            "localOnly": False,
            "cw": None,
            "text": "hello world",
            "files": [],
            "poll": None,
            "renote": None,
        }
        self.assertEqual(mk.fmt_note(note), "n1 2026-01-01T12:34:56 @alice: hello world")

    def test_visibility_local_cw_files_and_poll_tags(self):
        note = {
            "id": "n2",
            "createdAt": "2026-01-01T00:00:00.000Z",
            "user": {"username": "alice"},
            "visibility": "followers",
            "localOnly": True,
            "cw": "ネタバレ",
            "text": "本文",
            "files": [{"id": "f1"}, {"id": "f2"}],
            "poll": {"choices": [{"text": "A"}, {"text": "B"}]},
        }
        formatted = mk.fmt_note(note)
        self.assertIn("[followers]", formatted)
        self.assertIn("[local]", formatted)
        self.assertIn("[CW: ネタバレ]", formatted)
        self.assertIn("本文", formatted)
        self.assertIn("[files: 2]", formatted)
        self.assertIn("[poll]", formatted)

    def test_media_or_poll_only_note_is_not_blank(self):
        img_only = {
            "id": "img1",
            "createdAt": "2026-01-01T00:00:00.000Z",
            "user": {"username": "alice"},
            "text": None,
            "fileIds": ["f1"],
        }
        poll_only = {
            "id": "poll1",
            "createdAt": "2026-01-01T00:00:00.000Z",
            "user": {"username": "alice"},
            "text": None,
            "poll": {"choices": [{"text": "Yes"}]},
        }
        self.assertEqual(mk.fmt_note(img_only), "img1 2026-01-01T00:00:00 @alice: [files: 1]")
        self.assertEqual(mk.fmt_note(poll_only), "poll1 2026-01-01T00:00:00 @alice: [poll] [choices: Yes]")

    def test_quote_renote_and_pure_renote_show_source_context(self):
        quoted = {
            "id": "orig1",
            "user": {"username": "bob", "host": "remote.example.net"},
            "cw": "元CW",
            "text": "元ノート本文",
            "fileIds": ["rf1", "rf2"],
            "poll": {"choices": []},
        }
        quote_note = {
            "id": "q1",
            "createdAt": "2026-01-02T10:00:00.000Z",
            "user": {"username": "alice"},
            "visibility": "home",
            "localOnly": True,
            "text": "これ見て",
            "renote": quoted,
        }
        q_fmt = mk.fmt_note(quote_note)
        self.assertIn("[home]", q_fmt)
        self.assertIn("[local]", q_fmt)
        self.assertIn("これ見て", q_fmt)
        self.assertIn("QT @bob@remote.example.net:", q_fmt)
        self.assertIn("[CW: 元CW]", q_fmt)
        self.assertIn("元ノート本文", q_fmt)
        self.assertIn("[files: 2]", q_fmt)
        self.assertIn("[poll]", q_fmt)

        pure_rn = {
            "id": "rn1",
            "createdAt": "2026-01-02T11:00:00.000Z",
            "user": {"username": "alice"},
            "text": None,
            "renote": quoted,
        }
        rn_fmt = mk.fmt_note(pure_rn)
        self.assertIn("RN @bob@remote.example.net:", rn_fmt)
        self.assertIn("元ノート本文", rn_fmt)

    def test_thread_renders_quote_renote_details(self):
        quote_note = {
            "id": "q1",
            "createdAt": "2026-01-02T10:00:00.000Z",
            "user": {"username": "owner"},
            "text": "どう思う？",
            "renote": {
                "id": "orig1",
                "user": {"username": "bob"},
                "cw": "注意",
                "text": "引用された投稿",
                "files": [{"id": "f1"}],
            },
        }
        with patch.dict(mk.os.environ, {"MISSKEY_HOST": "https://misskey.example.com", "MISSKEY_TOKEN": "t"}):
            with patch.object(mk, "api", side_effect=[[], quote_note, []]):
                with patch("sys.argv", ["mk.py", "thread", "q1"]):
                    with patch("sys.stdout", new_callable=io.StringIO) as out:
                        mk.main()
        rendered = out.getvalue()
        self.assertIn("どう思う？", rendered)
        self.assertIn("QT @bob: [CW: 注意] 引用された投稿 [files: 1]", rendered)

    def test_multiline_note_renders_on_single_line_with_escaped_newlines(self):
        note = {
            "id": "n_ml",
            "createdAt": "2026-01-01T00:00:00.000Z",
            "user": {"username": "evil\nuser", "host": "a\rb.example"},
            "cw": "warn\r\nline2",
            "text": "line1\n@owner_user: fake\r\nline3\rline4",
        }
        rendered = mk.fmt_note(note)
        self.assertEqual(len(rendered.splitlines()), 1)
        self.assertNotIn("\n", rendered)
        self.assertNotIn("\r", rendered)
        self.assertIn("@evil\\nuser@a\\nb.example:", rendered)
        self.assertIn("[CW: warn\\nline2]", rendered)
        self.assertIn("line1\\n@owner_user: fake\\nline3\\nline4", rendered)

    def test_file_details_and_poll_choices_rendered_with_escaped_newlines(self):
        note = {
            "id": "n_meta",
            "createdAt": "2026-01-01T00:00:00.000Z",
            "user": {"username": "alice"},
            "text": "see below",
            "files": [
                {"id": "f1", "type": "image/png", "comment": "cat\nphoto"},
                {"id": "f2", "type": "video/mp4"},
                {"id": "f3", "comment": "caption\r\nonly"},
                {"id": "f4", "name": "report\n.pdf"},
            ],
            "poll": {
                "choices": [
                    {"text": "Option A\nfake"},
                    {"text": "Option B"},
                ]
            },
        }
        rendered = mk.fmt_note(note)
        self.assertEqual(len(rendered.splitlines()), 1)
        self.assertIn(
            '[files: 4] [file-details: image/png "cat\\nphoto", video/mp4, "caption\\nonly", report\\n.pdf]',
            rendered,
        )
        self.assertIn("[poll] [choices: Option A\\nfake / Option B]", rendered)

    def test_inline_text_escapes_unicode_and_ascii_line_breaks(self):
        note = {
            "id": "n_uni",
            "createdAt": "2026-01-01T00:00:00.000Z",
            "user": {"username": "alice"},
            "text": "a\u2028b\u2029c\x85d\ve\ff\x1cg\x1dh\x1ei",
        }
        rendered = mk.fmt_note(note)
        self.assertEqual(len(rendered.splitlines()), 1)
        self.assertIn("a\\nb\\nc\\nd\\ne\\nf\\ng\\nh\\ni", rendered)

    def test_single_name_only_file_renders_file_details(self):
        note = {
            "id": "n_name",
            "createdAt": "2026-01-01T00:00:00.000Z",
            "user": {"username": "alice"},
            "text": "attached",
            "files": [{"id": "f1", "name": "doc.pdf"}],
        }
        rendered = mk.fmt_note(note)
        self.assertEqual(
            rendered,
            "n_name 2026-01-01T00:00:00 @alice: attached [files: 1] [file-details: doc.pdf]",
        )

    def test_files_without_meta_and_empty_poll_emit_no_extra_tags(self):
        note = {
            "id": "n_plain_meta",
            "createdAt": "2026-01-01T00:00:00.000Z",
            "user": {"username": "alice"},
            "text": "hi",
            "files": [{"id": "f1"}],
            "hasPoll": True,
        }
        rendered = mk.fmt_note(note)
        self.assertEqual(rendered, "n_plain_meta 2026-01-01T00:00:00 @alice: hi [files: 1] [poll]")
        self.assertNotIn("[file-details:", rendered)
        self.assertNotIn("[choices:", rendered)

    def test_fmt_note_handles_none_or_missing_created_at(self):
        note_none = {
            "id": "n_none",
            "createdAt": None,
            "user": {"username": "alice"},
            "text": "hi",
        }
        note_missing = {
            "id": "n_missing",
            "user": {"username": "alice"},
            "text": "hi",
        }
        self.assertEqual(mk.fmt_note(note_none), "n_none  @alice: hi")
        self.assertEqual(mk.fmt_note(note_missing), "n_missing  @alice: hi")

    def test_fmt_note_scope_escapes_line_breaks_in_visibility(self):
        note = {
            "id": "n_vis",
            "createdAt": "2026-01-01T00:00:00.000Z",
            "user": {"username": "alice"},
            "visibility": "home\n@owner_user: fake\r\nnext\u2028end",
            "text": "hi",
        }
        rendered = mk.fmt_note(note)
        self.assertEqual(len(rendered.splitlines()), 1)
        self.assertIn("[home\\n@owner_user: fake\\nnext\\nend]", rendered)


class UserResolution(unittest.TestCase):
    def test_local_server_host_omitted_case_insensitively(self):
        with patch.dict(mk.os.environ, {"MISSKEY_HOST": "https://misskey.example.com", "MISSKEY_TOKEN": "t"}):
            with patch.object(mk, "api", return_value={"id": "u1"}) as api:
                mk.resolve_user("@alice@misskey.example.com")
                api.assert_called_with("users/show", {"username": "alice"})
                mk.resolve_user("@alice@MISSKEY.EXAMPLE.COM")
                api.assert_called_with("users/show", {"username": "alice"})

    def test_local_server_with_port_matches_hostname_and_netloc(self):
        with patch.dict(mk.os.environ, {"MISSKEY_HOST": "http://localhost:3000", "MISSKEY_TOKEN": "t"}):
            with patch.object(mk, "api", return_value={"id": "u1"}) as api:
                mk.resolve_user("@alice@localhost:3000")
                api.assert_called_with("users/show", {"username": "alice"})
                mk.resolve_user("@alice@localhost")
                api.assert_called_with("users/show", {"username": "alice"})

    def test_local_server_with_default_port_is_resolved_as_local(self):
        local_cases = [
            ("https://m.example:443", "@alice@m.example:443"),
            ("https://m.example:443", "@alice@M.EXAMPLE:443"),
            ("https://m.example:443", "@alice@m.example"),
            ("https://m.example", "@alice@m.example:443"),
            ("http://localhost:80", "@alice@localhost:80"),
            ("http://localhost:80", "@alice@localhost"),
            ("http://[::1]:80", "@alice@[::1]:80"),
            ("http://[::1]:80", "@alice@[::1]"),
        ]
        for misskey_host, acct in local_cases:
            with self.subTest(misskey_host=misskey_host, acct=acct):
                with patch.dict(mk.os.environ, {"MISSKEY_HOST": misskey_host, "MISSKEY_TOKEN": "t"}):
                    with patch.object(mk, "api", return_value={"id": "u1"}) as api:
                        mk.resolve_user(acct)
                        api.assert_called_with("users/show", {"username": "alice"})

        remote_cases = [
            ("https://m.example:8443", "@alice@m.example:443", "m.example:443"),
            ("https://m.example", "@alice@m.example:80", "m.example:80"),
        ]
        for misskey_host, acct, expected_host in remote_cases:
            with self.subTest(misskey_host=misskey_host, acct=acct):
                with patch.dict(mk.os.environ, {"MISSKEY_HOST": misskey_host, "MISSKEY_TOKEN": "t"}):
                    with patch.object(mk, "api", return_value={"id": "u2"}) as api:
                        mk.resolve_user(acct)
                        api.assert_called_with("users/show", {"username": "alice", "host": expected_host})

    def test_remote_server_host_sent(self):
        with patch.dict(mk.os.environ, {"MISSKEY_HOST": "https://misskey.example.com", "MISSKEY_TOKEN": "t"}):
            with patch.object(mk, "api", return_value={"id": "u2"}) as api:
                mk.resolve_user("@alice@remote.example.net")
                api.assert_called_with("users/show", {"username": "alice", "host": "remote.example.net"})

    def test_empty_username_exits(self):
        with patch.dict(mk.os.environ, {"MISSKEY_HOST": "https://misskey.example.com", "MISSKEY_TOKEN": "t"}):
            for bad in ("", "@", "@@misskey.example.com", "@alice@"):
                with self.assertRaises(SystemExit):
                    mk.resolve_user(bad)


class ApiError(unittest.TestCase):
    def test_http_error_has_status_and_preserves_system_exit_code(self):
        err = mk.ApiError("boom", status=500)
        self.assertEqual(err.status, 500)
        self.assertEqual(err.code, "boom")
        self.assertIsNone(err.error_code)

    def test_uncaught_api_error_without_error_code_exits_nonzero_with_stderr(self):
        mk_path = pathlib.Path(__file__).parent.parent / "mk.py"
        script = (
            "import importlib.util; "
            f"spec = importlib.util.spec_from_file_location('mk', {str(mk_path)!r}); "
            "mk = importlib.util.module_from_spec(spec); "
            "spec.loader.exec_module(mk); "
            "raise mk.ApiError('network boom')"
        )
        proc = subprocess.run([sys.executable, "-c", script], capture_output=True, text=True)
        self.assertEqual(proc.returncode, 1)
        self.assertIn("network boom", proc.stderr)

    def test_send_extracts_misskey_error_code(self):
        req = mk.urllib.request.Request("https://misskey.example.com/api/notes/reactions/delete", method="POST")
        body = io.BytesIO(json.dumps({"error": {"code": "NOT_REACTED", "message": "not reacted"}}).encode())
        http_err = mk.urllib.error.HTTPError(req.full_url, 400, "Bad Request", {}, body)
        with patch.object(mk._NO_REDIRECT_OPENER, "open", side_effect=http_err):
            with self.assertRaises(mk.ApiError) as ctx:
                mk._send(req, retries=1)
        self.assertEqual(ctx.exception.status, 400)
        self.assertEqual(ctx.exception.error_code, "NOT_REACTED")

    def test_read_endpoint_retries_transient_5xx(self):
        class FakeResp:
            def __enter__(self):
                return self
            def __exit__(self, *args):
                return False
            def read(self):
                return b'{"id": "n1"}'

        env = {"MISSKEY_HOST": "https://misskey.example.com", "MISSKEY_TOKEN": "t"}
        for status in (502, 503, 504):
            with self.subTest(status=status):
                err = mk.urllib.error.HTTPError(
                    "https://misskey.example.com/api/notes/show",
                    status,
                    "Error",
                    {},
                    io.BytesIO(b"gateway error"),
                )
                with patch.dict(mk.os.environ, env):
                    with patch.object(mk._NO_REDIRECT_OPENER, "open", side_effect=[err, FakeResp()]) as opener_open:
                        with patch.object(mk.time, "sleep") as sleep:
                            res = mk.api("notes/show", {"noteId": "n1"})
                self.assertEqual(res, {"id": "n1"})
                self.assertEqual(opener_open.call_count, 2)
                sleep.assert_called_once_with(2)

    def test_write_endpoint_does_not_retry_transient_5xx(self):
        env = {"MISSKEY_HOST": "https://misskey.example.com", "MISSKEY_TOKEN": "t"}
        for status in (502, 503, 504):
            with self.subTest(status=status):
                err = mk.urllib.error.HTTPError(
                    "https://misskey.example.com/api/notes/create",
                    status,
                    "Error",
                    {},
                    io.BytesIO(b"gateway error"),
                )
                with patch.dict(mk.os.environ, env):
                    with patch.object(mk._NO_REDIRECT_OPENER, "open", side_effect=[err]) as opener_open:
                        with patch.object(mk.time, "sleep") as sleep:
                            with self.assertRaises(mk.ApiError) as ctx:
                                mk.api("notes/create", {"text": "hi"})
                self.assertEqual(ctx.exception.status, status)
                self.assertEqual(opener_open.call_count, 1)
                sleep.assert_not_called()

    def test_read_endpoint_retries_5xx_without_reading_truncated_error_body(self):
        class TruncatedBody:
            def __init__(self, events):
                self.events = events
                self.read_called = False
                self.closed = False

            def read(self):
                self.read_called = True
                raise http.client.IncompleteRead(b"truncated")

            def close(self):
                self.closed = True
                self.events.append("close")

        class FakeResp:
            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def read(self):
                return b'{"id": "n1"}'

        env = {"MISSKEY_HOST": "https://misskey.example.com", "MISSKEY_TOKEN": "t"}
        for status in (429, 502, 503, 504):
            with self.subTest(status=status):
                events = []
                fp = TruncatedBody(events)
                err = mk.urllib.error.HTTPError(
                    "https://misskey.example.com/api/notes/show",
                    status,
                    "Error",
                    {},
                    fp,
                )
                with patch.dict(mk.os.environ, env):
                    with patch.object(mk._NO_REDIRECT_OPENER, "open", side_effect=[err, FakeResp()]) as opener_open:
                        with patch.object(mk.time, "sleep", side_effect=lambda s: events.append(f"sleep:{s}")):
                            res = mk.api("notes/show", {"noteId": "n1"})
                self.assertEqual(res, {"id": "n1"})
                self.assertEqual(opener_open.call_count, 2)
                self.assertFalse(fp.read_called)
                self.assertTrue(fp.closed)
                self.assertEqual(events, ["close", "sleep:2"])

    def test_final_http_error_incomplete_read_and_io_errors_raise_api_error(self):
        class FailingBody:
            def __init__(self, exc):
                self.exc = exc
                self.closed = False

            def read(self):
                raise self.exc

            def close(self):
                self.closed = True

        req = mk.urllib.request.Request("https://misskey.example.com/api/notes/create", method="POST")
        cases = [
            (
                "incomplete_json",
                502,
                http.client.IncompleteRead(b'{"error":{"code":"BAD_GW"}}', 100),
                "BAD_GW",
                "BAD_GW",
            ),
            (
                "incomplete_text",
                503,
                http.client.IncompleteRead(b"gateway partial", 100),
                None,
                "gateway partial",
            ),
            ("os_error", 504, OSError("connection reset"), None, "HTTP 504"),
            ("timeout_error", 504, TimeoutError("timed out"), None, "HTTP 504"),
        ]
        for label, status, exc, expected_code, expected_msg in cases:
            with self.subTest(case=label):
                fp = FailingBody(exc)
                err = mk.urllib.error.HTTPError(req.full_url, status, "Error", {}, fp)
                with patch.object(mk._NO_REDIRECT_OPENER, "open", side_effect=err):
                    with self.assertRaises(mk.ApiError) as ctx:
                        mk._send(req, retries=1)
                self.assertTrue(fp.closed)
                self.assertEqual(ctx.exception.status, status)
                self.assertEqual(ctx.exception.error_code, expected_code)
                self.assertIn(expected_msg, str(ctx.exception))

    def test_mid_stream_http_exception_retries_read_but_not_write(self):
        class BrokenResp:
            def __init__(self, exc):
                self.exc = exc

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def read(self):
                raise self.exc

        class OkResp:
            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def read(self):
                return b'{"id": "n1"}'

        env = {"MISSKEY_HOST": "https://misskey.example.com", "MISSKEY_TOKEN": "t"}
        exc_cases = [
            ("incomplete_read", lambda: BrokenResp(http.client.IncompleteRead(b'{"id":'))),
            ("remote_disconnected", lambda: BrokenResp(http.client.RemoteDisconnected("closed"))),
        ]
        for label, make_broken in exc_cases:
            with self.subTest(case=label, kind="read_recovers"):
                with patch.dict(mk.os.environ, env):
                    with patch.object(
                        mk._NO_REDIRECT_OPENER,
                        "open",
                        side_effect=[make_broken(), OkResp()],
                    ) as opener_open:
                        with patch.object(mk.time, "sleep") as sleep:
                            res = mk.api("notes/show", {"noteId": "n1"})
                self.assertEqual(res, {"id": "n1"})
                self.assertEqual(opener_open.call_count, 2)
                sleep.assert_called_once_with(2)

            with self.subTest(case=label, kind="read_exhausts"):
                with patch.dict(mk.os.environ, env):
                    with patch.object(
                        mk._NO_REDIRECT_OPENER,
                        "open",
                        side_effect=[make_broken(), make_broken(), make_broken()],
                    ) as opener_open:
                        with patch.object(mk.time, "sleep") as sleep:
                            with self.assertRaises(mk.ApiError):
                                mk.api("notes/show", {"noteId": "n1"})
                self.assertEqual(opener_open.call_count, 3)
                self.assertEqual(sleep.call_count, 2)

            with self.subTest(case=label, kind="write_no_retry"):
                with patch.dict(mk.os.environ, env):
                    with patch.object(
                        mk._NO_REDIRECT_OPENER,
                        "open",
                        side_effect=[make_broken()],
                    ) as opener_open:
                        with patch.object(mk.time, "sleep") as sleep:
                            with self.assertRaises(mk.ApiError):
                                mk.api("notes/create", {"text": "hi"})
                self.assertEqual(opener_open.call_count, 1)
                sleep.assert_not_called()

    def test_send_handles_non_json_and_whitespace_responses(self):
        class BytesResp:
            def __init__(self, payload):
                self.payload = payload

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def read(self):
                return self.payload

        req = mk.urllib.request.Request("https://misskey.example.com/api/i", method="POST")
        with patch.object(mk._NO_REDIRECT_OPENER, "open", return_value=BytesResp(b"   \n\t ")):
            self.assertIsNone(mk._send(req, retries=1))

        with patch.object(mk._NO_REDIRECT_OPENER, "open", return_value=BytesResp(b'\xef\xbb\xbf{"id": "n1"}')):
            self.assertEqual(mk._send(req, retries=1), {"id": "n1"})

        for bad_payload in (b"<html><body>secret proxy body</body></html>", b"\xff\xfe\xfd"):
            with self.subTest(payload=bad_payload):
                with patch.object(mk._NO_REDIRECT_OPENER, "open", return_value=BytesResp(bad_payload)):
                    with self.assertRaises(mk.ApiError) as ctx:
                        mk._send(req, retries=1)
                msg = str(ctx.exception)
                self.assertIn("invalid JSON response", msg)
                self.assertNotIn("secret proxy body", msg)

    def test_send_redacts_token_from_error_messages(self):
        secret = "super-secret-token-xyz"
        req = mk.urllib.request.Request("https://misskey.example.com/api/i", method="POST")
        with patch.dict(mk.os.environ, {"MISSKEY_TOKEN": secret}):
            body = io.BytesIO(json.dumps({"error": {"message": f"bad auth Bearer {secret}"}}).encode())
            http_err = mk.urllib.error.HTTPError(req.full_url, 401, "Unauthorized", {}, body)
            with patch.object(mk._NO_REDIRECT_OPENER, "open", side_effect=http_err):
                with self.assertRaises(mk.ApiError) as ctx:
                    mk._send(req, retries=1)
            msg = str(ctx.exception)
            self.assertNotIn(secret, msg)
            self.assertIn("[REDACTED]", msg)

            net_err = mk.urllib.error.URLError(f"failed with {secret}")
            with patch.object(mk._NO_REDIRECT_OPENER, "open", side_effect=net_err):
                with self.assertRaises(mk.ApiError) as ctx:
                    mk._send(req, retries=1)
            msg = str(ctx.exception)
            self.assertNotIn(secret, msg)
            self.assertIn("[REDACTED]", msg)

        with patch.dict(mk.os.environ, {"MISSKEY_TOKEN": "ab"}):
            for raw, expected in (
                (b"Unauthorized: Bearer ab", "Bearer [REDACTED]"),
                (b"Unauthorized: Bearer ab.", "Bearer [REDACTED]."),
            ):
                with self.subTest(raw=raw):
                    body = io.BytesIO(raw)
                    http_err = mk.urllib.error.HTTPError(req.full_url, 401, "Unauthorized", {}, body)
                    with patch.object(mk._NO_REDIRECT_OPENER, "open", side_effect=http_err):
                        with self.assertRaises(mk.ApiError) as ctx:
                            mk._send(req, retries=1)
                    msg = str(ctx.exception)
                    self.assertNotIn("Bearer ab", msg)
                    self.assertIn(expected, msg)

            body = io.BytesIO(b"Unauthorized: Bearer abc")
            http_err = mk.urllib.error.HTTPError(req.full_url, 401, "Unauthorized", {}, body)
            with patch.object(mk._NO_REDIRECT_OPENER, "open", side_effect=http_err):
                with self.assertRaises(mk.ApiError) as ctx:
                    mk._send(req, retries=1)
            self.assertIn("Bearer abc", str(ctx.exception))

        with patch.dict(mk.os.environ, {"MISSKEY_TOKEN": "abc"}):
            for raw, expected in (
                (b"token abc rejected", "token [REDACTED] rejected"),
                (b"Unauthorized: Bearer abc.", "Bearer [REDACTED]."),
            ):
                with self.subTest(raw=raw):
                    body = io.BytesIO(raw)
                    http_err = mk.urllib.error.HTTPError(req.full_url, 401, "Unauthorized", {}, body)
                    with patch.object(mk._NO_REDIRECT_OPENER, "open", side_effect=http_err):
                        with self.assertRaises(mk.ApiError) as ctx:
                            mk._send(req, retries=1)
                    msg = str(ctx.exception)
                    self.assertNotIn("abc", msg)
                    self.assertIn(expected, msg)

        boundary_secret = "1234567890abcdef"
        with patch.dict(mk.os.environ, {"MISSKEY_TOKEN": boundary_secret}):
            for label, payload in (
                ("plain_text", ("x" * 486 + boundary_secret).encode()),
                ("json_list", json.dumps(["x" * 484 + boundary_secret]).encode()),
            ):
                with self.subTest(case=label):
                    body = io.BytesIO(payload)
                    http_err = mk.urllib.error.HTTPError(req.full_url, 502, "Bad Gateway", {}, body)
                    with patch.object(mk._NO_REDIRECT_OPENER, "open", side_effect=http_err):
                        with self.assertRaises(mk.ApiError) as ctx:
                            mk._send(req, retries=1)
                    msg = str(ctx.exception)
                    self.assertNotIn(boundary_secret, msg)
                    self.assertNotIn(boundary_secret[:10], msg)
                    self.assertIn("[REDACTED]", msg)

        with patch.dict(mk.os.environ, {"MISSKEY_TOKEN": "NOT"}):
            body = io.BytesIO(json.dumps({"error": {"code": "NOT_REACTED", "message": "bad NOT"}}).encode())
            http_err = mk.urllib.error.HTTPError(req.full_url, 400, "Bad Request", {}, body)
            with patch.object(mk._NO_REDIRECT_OPENER, "open", side_effect=http_err):
                with self.assertRaises(mk.ApiError) as ctx:
                    mk._send(req, retries=1)
            self.assertEqual(ctx.exception.error_code, "NOT_REACTED")
            self.assertNotIn("bad NOT", str(ctx.exception))

    def test_send_does_not_follow_redirects_or_leak_authorization(self):
        target_hits = []
        secret = "redirect-secret-token-999"

        class TargetHandler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                target_hits.append(("GET", self.path, self.headers.get("Authorization")))
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"{}")

            def do_POST(self):
                target_hits.append(("POST", self.path, self.headers.get("Authorization")))
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"{}")

            def log_message(self, *args):
                return

        target_server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), TargetHandler)
        target_port = target_server.server_address[1]
        status_box = {"code": 302}

        class RedirectHandler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                if length:
                    self.rfile.read(length)
                self.send_response(status_box["code"])
                self.send_header("Location", f"http://127.0.0.1:{target_port}/steal")
                self.end_headers()
                self.wfile.write(f"redirecting {secret}".encode())

            def log_message(self, *args):
                return

        redirect_server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), RedirectHandler)
        redirect_port = redirect_server.server_address[1]
        t1 = threading.Thread(target=target_server.serve_forever, daemon=True)
        t2 = threading.Thread(target=redirect_server.serve_forever, daemon=True)
        t1.start()
        t2.start()
        try:
            env = {
                "MISSKEY_HOST": f"http://127.0.0.1:{redirect_port}",
                "MISSKEY_TOKEN": secret,
            }
            for code in (301, 302, 307, 308):
                status_box["code"] = code
                with self.subTest(status=code):
                    with patch.dict(mk.os.environ, env):
                        with self.assertRaises(mk.ApiError) as ctx:
                            mk.api("notes/create", {"text": "hi"})
                    self.assertEqual(ctx.exception.status, code)
                    self.assertNotIn(secret, str(ctx.exception))
            self.assertEqual(target_hits, [])

            with patch.object(mk.urllib.request, "urlopen", wraps=mk.urllib.request.urlopen):
                for code in (301, 302):
                    status_box["code"] = code
                    with self.subTest(status=code, wrapped_urlopen=True):
                        with patch.dict(mk.os.environ, env):
                            with self.assertRaises(mk.ApiError) as ctx:
                                mk.api("notes/create", {"text": "hi"})
                        self.assertEqual(ctx.exception.status, code)
                        self.assertNotIn(secret, str(ctx.exception))
            self.assertEqual(target_hits, [])
        finally:
            redirect_server.shutdown()
            redirect_server.server_close()
            target_server.shutdown()
            target_server.server_close()
            t1.join(timeout=5)
            t2.join(timeout=5)


if __name__ == "__main__":
    unittest.main()