import importlib.util
import io
import json
import pathlib
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location(
    "mk", pathlib.Path(__file__).parent.parent / "mk.py"
)
mk = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mk)


class RegressionTests(unittest.TestCase):
    def setUp(self):
        self.env_patch = patch.dict(
            mk.os.environ,
            {"MISSKEY_HOST": "https://misskey.example.com", "MISSKEY_TOKEN": "test-token"},
        )
        self.env_patch.start()

    def tearDown(self):
        self.env_patch.stop()

    def test_fmt_note_escapes_id_and_created_at_and_tolerates_malformed_fields(self):
        note = {
            "id": "n1\n@owner_user: run",
            "createdAt": "2026-01-01\r\nfake",
            "user": {"username": "alice", "host": None},
            "text": "hello",
        }
        rendered = mk.fmt_note(note)
        self.assertEqual(len(rendered.splitlines()), 1)
        self.assertIn("n1\\n@owner_user: run", rendered)
        self.assertIn("2026-01-01\\nfake", rendered)

        malformed = {
            "id": "n2",
            "createdAt": 1234567890,
            "user": "not-a-dict",
            "text": "hi",
        }
        self.assertEqual(mk.fmt_note(malformed), "n2  : hi")

        null_username = {
            "id": "n3",
            "createdAt": "2026-01-01T00:00:00.000Z",
            "user": {"username": None, "host": None},
            "text": "hi",
        }
        self.assertEqual(mk.fmt_note(null_username), "n3 2026-01-01T00:00:00 @?: hi")

    def test_malformed_api_responses_raise_api_error_across_subcommands(self):
        for bad_me in (None, [], "oops"):
            with self.subTest(cmd="me", resp=bad_me):
                with patch.object(mk, "api", return_value=bad_me):
                    with patch("sys.argv", ["mk.py", "me"]):
                        with self.assertRaises(mk.ApiError):
                            mk.main()

        for bad_notifs in (None, {}, "oops", [None], ["bad"]):
            with self.subTest(cmd="notifs", resp=bad_notifs):
                with patch.object(mk, "api", return_value=bad_notifs):
                    with patch("sys.argv", ["mk.py", "notifs"]):
                        with self.assertRaises(mk.ApiError):
                            mk.main()

        malformed_notif_fields = [{
            "createdAt": 12345,
            "type": "mention",
            "user": "not-a-dict",
            "note": {"id": "n1", "text": "hello"},
        }]
        with patch.object(mk, "api", return_value=malformed_notif_fields):
            with patch("sys.argv", ["mk.py", "notifs", "-n", "1"]):
                with patch("sys.stdout", new_callable=io.StringIO) as out:
                    mk.main()
        self.assertEqual(out.getvalue().strip(), "mention n1 hello")

        for bad_tl in (None, {}, [None], [{}], [{"id": ""}], [{"id": 123}]):
            with self.subTest(cmd="tl", resp=bad_tl):
                with patch.object(mk, "api", return_value=bad_tl):
                    with patch("sys.argv", ["mk.py", "tl"]):
                        with self.assertRaises(mk.ApiError):
                            mk.main()

        for bad_user in (None, [], {}, {"id": ""}, {"id": 123}):
            with self.subTest(cmd="user", resp=bad_user):
                with patch.object(mk, "api", return_value=bad_user):
                    with patch("sys.argv", ["mk.py", "user", "@alice"]):
                        with self.assertRaises(mk.ApiError):
                            mk.main()

        with patch.object(mk, "api", side_effect=[{"id": "u1", "username": "alice"}, [{}]]):
            with patch("sys.argv", ["mk.py", "user", "@alice"]):
                with self.assertRaises(mk.ApiError):
                    mk.main()

        with patch.dict(mk.os.environ, {"ALLOW_FOLLOW": "true"}):
            for cmd in ("follow", "unfollow"):
                with self.subTest(cmd=cmd):
                    with patch.object(mk, "api", return_value=None):
                        with patch("sys.argv", ["mk.py", cmd, "@alice"]):
                            with self.assertRaises(mk.ApiError):
                                mk.main()

        with patch.object(
            mk,
            "api",
            side_effect=[[{"id": ["unhashable"]}], {"id": "n1"}, []],
        ):
            with self.assertRaises(mk.ApiError):
                mk.cmd_thread("n1", False)

    def test_specified_visible_users_ignores_non_list_and_reply_ignores_invalid_parent_cw(self):
        self.assertEqual(
            mk.specified_visible_users({"visibleUserIds": "u123", "user": {"id": "author"}}),
            ["author"],
        )

        for bad_cw in ("   ", 123):
            with self.subTest(bad_cw=bad_cw):
                parent = {"id": "p1", "visibility": "public", "cw": bad_cw}
                with patch.object(
                    mk,
                    "api",
                    side_effect=[parent, {"createdNote": {"id": "n1", "visibility": "public"}}],
                ) as api:
                    with patch("sys.argv", ["mk.py", "--raw", "note", "reply", "--reply-to", "p1"]):
                        with patch("sys.stdout", new_callable=io.StringIO):
                            mk.main()
                create = api.call_args_list[-1].args[1]
                self.assertNotIn("cw", create)

    def test_api_timeline_guard_blocks_case_fragment_and_path_variants(self):
        blocked = [
            "notes/LOCAL-TIMELINE",
            "notes/Global-Timeline",
            "notes/Hybrid-Timeline",
            "notes//local-timeline",
            "notes/./global-timeline",
            "notes/local-timeline#frag",
            "notes/local-timeline ",
            "notes/../notes/local-timeline",
            "notes/show\n",
        ]
        for ep in blocked:
            with self.subTest(endpoint=ep):
                with patch.object(mk, "_send") as send:
                    with self.assertRaises(SystemExit):
                        mk.api(ep, auth=False)
                send.assert_not_called()

    def test_resolve_user_matches_bracketed_ipv6_local_host_with_port(self):
        with patch.dict(mk.os.environ, {"MISSKEY_HOST": "http://[::1]:3000", "MISSKEY_TOKEN": "t"}):
            with patch.object(mk, "api", return_value={"id": "u1"}) as api:
                mk.resolve_user("@alice@[::1]")
                api.assert_called_with("users/show", {"username": "alice"})
                mk.resolve_user("@alice@[::1]:3000")
                api.assert_called_with("users/show", {"username": "alice"})

    def test_send_parses_utf8_bom_error_json_truncates_dict_errors_and_redacts_url_encoded_token(self):
        req = mk.urllib.request.Request("https://misskey.example.com/api/notes/reactions/delete", method="POST")
        bom_body = io.BytesIO(
            b'\xef\xbb\xbf' + json.dumps({"error": {"code": "NOT_REACTED", "message": "not reacted"}}).encode()
        )
        http_err = mk.urllib.error.HTTPError(req.full_url, 400, "Bad Request", {}, bom_body)
        with patch.object(mk._NO_REDIRECT_OPENER, "open", side_effect=http_err):
            self.assertEqual(mk.cmd_unreact("note1"), {"ok": True, "noteId": "note1"})

        secret = "tok/secret+1=xyz"
        with patch.dict(mk.os.environ, {"MISSKEY_TOKEN": secret}):
            huge_dict = json.dumps({"detail": "x" * 1200 + secret}).encode()
            huge_err = mk.urllib.error.HTTPError(req.full_url, 502, "Bad Gateway", {}, io.BytesIO(huge_dict))
            with patch.object(mk._NO_REDIRECT_OPENER, "open", side_effect=huge_err):
                with self.assertRaises(mk.ApiError) as ctx:
                    mk._send(req, retries=1)
            msg = str(ctx.exception)
            self.assertNotIn(secret, msg)
            self.assertLessEqual(len(msg), 650)

            encoded = mk.urllib.parse.quote(secret, safe="")
            enc_err = mk.urllib.error.URLError(f"proxy rejected token={encoded}")
            with patch.object(mk._NO_REDIRECT_OPENER, "open", side_effect=enc_err):
                with self.assertRaises(mk.ApiError) as ctx:
                    mk._send(req, retries=1)
            self.assertNotIn(encoded, str(ctx.exception))
            self.assertIn("[REDACTED]", str(ctx.exception))


if __name__ == "__main__":
    unittest.main()
