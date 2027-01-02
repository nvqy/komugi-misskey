import importlib.util
import pathlib
import unittest

REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent.parent
spec = importlib.util.spec_from_file_location("repo_lint", REPO_ROOT / "scripts" / "lint.py")
repo_lint = importlib.util.module_from_spec(spec)
spec.loader.exec_module(repo_lint)


class RepoLintTests(unittest.TestCase):
    def test_lint_repo_passes_on_current_repository(self):
        errors, checked = repo_lint.lint_repo(REPO_ROOT)
        self.assertEqual(errors, [])
        self.assertGreaterEqual(checked, 10)

    def test_lint_cli_source_enforces_stdlib_and_safety_invariants(self):
        bad_import = '"""doc."""\nimport requests\n'
        errs = repo_lint.lint_cli_source(bad_import, "cli/mk.py")
        self.assertTrue(any("non-stdlib import" in e for e in errs))

        bad_urlopen = '"""doc."""\nimport urllib.request\nurllib.request.urlopen("https://misskey.example.com")\n'
        errs = repo_lint.lint_cli_source(bad_urlopen, "cli/mk.py")
        self.assertTrue(any("urlopen" in e for e in errs))

        bad_subprocess = '"""doc."""\nimport subprocess\n'
        errs = repo_lint.lint_cli_source(bad_subprocess, "cli/mk.py")
        self.assertTrue(any("subprocess" in e for e in errs))

        undoc_env = '"""Reads MISSKEY_HOST."""\nimport os\nos.environ.get("UNDOCUMENTED_FLAG")\n'
        errs = repo_lint.lint_cli_source(undoc_env, "cli/mk.py")
        self.assertTrue(any("UNDOCUMENTED_FLAG" in e for e in errs))

        clean = '"""Reads MISSKEY_HOST."""\nimport os\nos.environ.get("MISSKEY_HOST")\n'
        self.assertEqual(repo_lint.lint_cli_source(clean, "cli/mk.py"), [])

    def test_lint_encoding_and_secret_hygiene(self):
        bom_errs, _ = repo_lint.lint_encoding_and_eol("x.py", b"\xef\xbb\xbfprint(1)\n")
        self.assertTrue(any("BOM" in e for e in bom_errs))

        crlf_errs, _ = repo_lint.lint_encoding_and_eol("x.py", b"a\r\nb\r\n")
        self.assertTrue(any("CRLF" in e for e in crlf_errs))

        key_header = "-----BEGIN " + "RSA PRIVATE KEY-----"
        sec_errs = repo_lint.lint_secret_hygiene("leak.txt", key_header)
        self.assertTrue(any("private key" in e for e in sec_errs))

        self.assertTrue(repo_lint.is_forbidden_config_path("relay/wrangler.toml"))
        self.assertTrue(repo_lint.is_forbidden_config_path(".env.local"))
        self.assertFalse(repo_lint.is_forbidden_config_path("relay/wrangler.toml.example"))


if __name__ == "__main__":
    unittest.main()
