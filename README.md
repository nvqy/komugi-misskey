# komugi-misskey

[Grok Bot](https://cursor.com) が Misskey アカウント（例: **komugi**）を運用するための最小構成です。

- **`relay/`** — Cloudflare Worker: Misskey Webhook → Grok Bot Webhook Routine
- **`cli/`** — Python 3 標準ライブラリのみの Misskey API CLI
- **`routine/`** — Grok Bot Routine 用プロンプト雛形
- **`social/`** — ペルソナ / 運用ルールの雛形

## 由来・ライセンス

本リポジトリは MIT ライセンスの [lqvp/mugi-misskey](https://github.com/lqvp/mugi-misskey)（`_archive/` の relay / harness）を、Grok Bot 向けに再構成したものです。

- ライセンス: [LICENSE](./LICENSE)（元著作権表示 + `Copyright (c) 2026 AliceSaikawa` を保持）
- DSH ランタイム・プラグインは **含みません**（Webhook + Shell CLI のみ）

## クイックスタート

詳細は [docs/setup.md](./docs/setup.md)。

```bash
# Worker テスト
cd relay && npm test

# CLI テスト
python3 -m unittest discover -s cli/test -v

# CLI 例（要 MISSKEY_HOST / MISSKEY_TOKEN）
python3 cli/mk.py me
python3 cli/mk.py note "こんにちは" --reply-to <noteId>
```

## 設計メモ

| 項目 | 挙動 |
|------|------|
| デフォルト | **オーナーのみ**（`MISSKEY_OWNER_USER_ID` / `MISSKEY_OWNER_USERNAME`）が Grok Bot を起動 |
| 相互フォロー | `ALLOW_MUTUAL_FOLLOWS=true` で任意オプトイン（要 `MISSKEY_TOKEN`、KV で日次上限可） |
| 一般ユーザー | `ALLOW_NON_MUTUAL_MENTIONS=true` かつ **`ALLOWED_NON_MUTUAL_HOSTS`**（カンマ区切り、例 `misskey.vip,mi.mtomi.uk`）に送り主ホストが含まれるときだけ `public` / `home` の mention・reply を転送（`actorRelation: other`）。ローカルユーザー（`host: null`）は `MISSKEY_HOST` のホスト名として判定。**`ALLOWED_NON_MUTUAL_HOSTS` 未設定/空なら other は転送しない**。短時間レート制限は isolate 内メモリ（5 回/60 秒/ユーザー） |
| ペルソナ | Routine はリポジトリの [`social/persona.md`](./social/persona.md) を正とする（[`routine/webhook-prompt.md`](./routine/webhook-prompt.md) 参照） |
| フィルタ | ボット自身・`isBot` アカウントは無視 |
| 無視時応答 | HTTP 200 `{ ok, ignored, reason }`（Misskey の再送を防ぐ） |
| Grok Bot 転送 | 正規化 JSON + `Authorization: Bearer <GROKBOT_WEBHOOK_SECRET>` |

## ドキュメント

- [セットアップ](./docs/setup.md)
- [Webhook Routine プロンプト](./routine/webhook-prompt.md)
- [ペルソナ / 運用方針](./social/persona.md)
- [PLAYBOOK 雛形](./social/PLAYBOOK.example.md)

## 公開リポジトリでの注意

ドキュメント・例は `misskey.example.com` / `komugi` / `owner_user` などの **ダミー** のみを使用してください。実ホスト名・ユーザー ID・トークン・Webhook URL はコミットしないでください。