#!/usr/bin/env python3
"""Zero-dependency repository linter (Python 3 stdlib only)."""
import ast
import pathlib
import re
import subprocess
import sys

FORBIDDEN_TRACKED_FILES = {
    ".env",
    ".dev.vars",
    "relay/wrangler.toml",
    "wrangler.toml",
    "social/PLAYBOOK.md",
}

FORBIDDEN_TRACKED_PREFIXES = (
    ".env.",
    ".dev.vars.",
)

SECRET_PATTERNS = (
    ("private key block", re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----")),
    ("GitHub token", re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b")),
    ("GitHub fine-grained PAT", re.compile(r"\bgithub_pat_[A-Za-z0-9_]{20,}\b")),
)

SKIP_WALK_DIRS = {".git", "node_modules", "__pycache__", ".wrangler", "dist", ".pytest_cache"}


def is_forbidden_config_path(rel_posix):
    name = pathlib.PurePosixPath(rel_posix).name
    return (
        rel_posix in FORBIDDEN_TRACKED_FILES
        or name in FORBIDDEN_TRACKED_FILES
        or name.startswith(FORBIDDEN_TRACKED_PREFIXES)
    )


def lint_encoding_and_eol(rel_posix, data):
    errors = []
    if data.startswith(b"\xef\xbb\xbf"):
        errors.append(f"{rel_posix}: UTF-8 BOM is not allowed")
    if b"\r" in data:
        errors.append(f"{rel_posix}: CR/CRLF line endings are not allowed (use LF)")
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError as exc:
        errors.append(f"{rel_posix}: invalid UTF-8 ({exc})")
        return errors, None
    return errors, text


def lint_secret_hygiene(rel_posix, text):
    errors = []
    for label, pattern in SECRET_PATTERNS:
        if pattern.search(text):
            errors.append(f"{rel_posix}: suspicious secret pattern detected ({label})")
    return errors


def lint_python_syntax(rel_posix, text):
    try:
        tree = ast.parse(text, filename=rel_posix)
    except SyntaxError as exc:
        return [f"{rel_posix}:{exc.lineno}: syntax error: {exc.msg}"], None
    return [], tree


def _attr_chain(node):
    parts = []
    cur = node
    while isinstance(cur, ast.Attribute):
        parts.append(cur.attr)
        cur = cur.value
    if isinstance(cur, ast.Name):
        parts.append(cur.id)
        return ".".join(reversed(parts))
    return ""


def lint_cli_source(source, rel_posix="cli/mk.py"):
    errors, tree = lint_python_syntax(rel_posix, source)
    if tree is None:
        return errors

    stdlib = sys.stdlib_module_names
    env_keys = set()

    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                top = alias.name.split(".", 1)[0]
                if top not in stdlib:
                    errors.append(
                        f"{rel_posix}:{node.lineno}: non-stdlib import '{alias.name}'"
                    )
                if top == "subprocess":
                    errors.append(
                        f"{rel_posix}:{node.lineno}: subprocess import is forbidden in CLI"
                    )
        elif isinstance(node, ast.ImportFrom):
            if node.level > 0 or not node.module:
                errors.append(f"{rel_posix}:{node.lineno}: relative import is forbidden in CLI")
                continue
            top = node.module.split(".", 1)[0]
            if top not in stdlib:
                errors.append(
                    f"{rel_posix}:{node.lineno}: non-stdlib import '{node.module}'"
                )
            if top == "subprocess":
                errors.append(
                    f"{rel_posix}:{node.lineno}: subprocess import is forbidden in CLI"
                )
        elif isinstance(node, ast.Call):
            target = _attr_chain(node.func)
            if target in {"eval", "exec", "os.system", "os.popen"}:
                errors.append(f"{rel_posix}:{node.lineno}: forbidden call '{target}()'")
            elif target in {"urllib.request.urlopen", "urlopen"}:
                errors.append(
                    f"{rel_posix}:{node.lineno}: use _NO_REDIRECT_OPENER.open() instead of urlopen()"
                )
            elif target == "os.environ.get" and node.args:
                arg0 = node.args[0]
                if isinstance(arg0, ast.Constant) and isinstance(arg0.value, str):
                    env_keys.add(arg0.value)
        elif isinstance(node, ast.Subscript):
            if _attr_chain(node.value) == "os.environ":
                sl = node.slice
                if isinstance(sl, ast.Constant) and isinstance(sl.value, str):
                    env_keys.add(sl.value)

    docstring = ast.get_docstring(tree) or ""
    for key in sorted(env_keys):
        if key not in docstring:
            errors.append(
                f"{rel_posix}: environment variable '{key}' is not documented in module docstring"
            )

    return errors


def _discover_repo_files(repo_root):
    try:
        tracked_proc = subprocess.run(
            ["git", "ls-files", "-z"],
            cwd=repo_root,
            capture_output=True,
            check=True,
        )
        untracked_proc = subprocess.run(
            ["git", "ls-files", "--others", "--exclude-standard", "-z"],
            cwd=repo_root,
            capture_output=True,
            check=True,
        )
        tracked = {
            item.decode("utf-8")
            for item in tracked_proc.stdout.split(b"\x00")
            if item
        }
        untracked = {
            item.decode("utf-8")
            for item in untracked_proc.stdout.split(b"\x00")
            if item
        }
        if tracked or untracked:
            return sorted(tracked | untracked), tracked
    except (OSError, subprocess.CalledProcessError):
        pass

    discovered = []
    for path in sorted(repo_root.rglob("*")):
        if not path.is_file():
            continue
        if any(part in SKIP_WALK_DIRS for part in path.parts):
            continue
        rel = path.relative_to(repo_root).as_posix()
        if is_forbidden_config_path(rel):
            continue
        discovered.append(rel)
    return discovered, set()


def lint_repo(repo_root):
    repo_root = pathlib.Path(repo_root)
    files, tracked = _discover_repo_files(repo_root)
    errors = []
    checked = 0

    for rel in sorted(files):
        if is_forbidden_config_path(rel):
            if rel in tracked:
                errors.append(f"{rel}: local secret/config file must not be tracked in git")
            continue
        full = repo_root / rel
        if not full.is_file():
            continue
        checked += 1
        data = full.read_bytes()
        enc_errors, text = lint_encoding_and_eol(rel, data)
        errors.extend(enc_errors)
        if text is None:
            continue
        errors.extend(lint_secret_hygiene(rel, text))
        if rel == "cli/mk.py":
            errors.extend(lint_cli_source(text, rel))
        elif rel.endswith(".py"):
            py_errors, _ = lint_python_syntax(rel, text)
            errors.extend(py_errors)

    return errors, checked


def main():
    repo_root = pathlib.Path(__file__).resolve().parent.parent
    errors, checked = lint_repo(repo_root)
    if errors:
        for err in errors:
            print(err, file=sys.stderr)
        return 1
    print(f"repo lint ok ({checked} files checked)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
