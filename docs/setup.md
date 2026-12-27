# セットアップ（komugi-misskey）

公開例ではすべてダミー値を使います。実運用のホスト名・ユーザー ID・トークンは **リポジトリにコミットしない** でください。

## 1. Misskey 側

1. ボット用アカウント `komugi` を作成（`isBot` をオン推奨）。
2. **設定 → API → アクセストークン** でトークンを発行します。通常運用に必要な最小権限は `read:account`、`read:notifications`、`write:notes`、`write:reactions` です。プロンプトインジェクション時の権限昇格を防ぐため、`write:following` やアカウント・ドライブ削除系の権限は付与しないでください。
3. **設定 → Webhook** で新規作成:
   - URL: 後述の Cloudflare Worker の URL（`https://….workers.dev/`）
   - シークレット: ランダムな文字列（`MISSKEY_HOOK_SECRET` として Worker に保存）
   - イベント: `mention`, `reply`, `renote`（引用付きリノート用）

オーナーアカウントのユーザー ID を控え、`MISSKEY_OWNER_USER_ID` に設定します。**ID を設定したら `MISSKEY_OWNER_USERNAME` は使われません**（`wrangler.toml.example` の USERNAME 行はコメントアウト推奨）。ID が難しい検証環境だけ `MISSKEY_OWNER_USERNAME`（ローカル `host == null` のみ）でも可。ダミーの `owner_user_id` のまま `wrangler deploy` を実行してもデプロイ自体は成功しますが、`config(env)` が `fetch` 内で評価されるため、実際のリクエスト受信時に Worker が HTTP 500 エラーを返します。また、二重メンション抑制と自己除外のため、`MISSKEY_BOT_USER_ID` にボットの実ユーザー ID を設定してください。`MISSKEY_BOT_USER_ID` に実 ID を設定した場合、`MISSKEY_BOT_USERNAME` は無視されます（`MISSKEY_OWNER_USER_ID` と同じ扱い）。`MISSKEY_BOT_USER_ID` をプレースホルダーの `bot_user_id` のままにする場合だけ、`MISSKEY_BOT_USERNAME` をボットの実ユーザー名に合わせて更新してください。

## 2. Cloudflare Worker（relay）

```bash
cd relay
cp wrangler.toml.example wrangler.toml
# wrangler.toml の [vars] を編集

npx wrangler secret put GROKBOT_WEBHOOK_SECRET
npx wrangler secret put MISSKEY_HOOK_SECRET
# ENABLE_ACK_REACTION=true や ALLOW_MUTUAL_FOLLOWS=true のとき
npx wrangler secret put MISSKEY_TOKEN

npx wrangler deploy
```

### 主な環境変数

| 名前 | 説明 |
|------|------|
| `GROKBOT_WEBHOOK_URL` | Grok Bot Webhook Routine の URL |
| `GROKBOT_WEBHOOK_SECRET` | Routine の Bearer シークレット |
| `MISSKEY_HOOK_SECRET` | Misskey Webhook シークレット |
| `MISSKEY_HOST` | `https://misskey.example.com`（オリジン形式に正規化されます） |
| `MISSKEY_OWNER_USER_ID` | オーナーのユーザー ID（デフォルトでこの人だけ起動） |
| `MISSKEY_OWNER_USERNAME` | （任意）ID 未設定時のみ、ローカルユーザー名でオーナー判定 |
| `MISSKEY_BOT_USER_ID` | ボットのユーザー ID（二重 Webhook 抑制・自己除外に推奨） |
| `MISSKEY_BOT_USERNAME` | ローカル `@komugi` 等（ID 未設定時のフォールバック） |
| `ALLOW_DM` | `"true"` でない限り `visibility: specified` の Webhook を無視 |
| `ALLOW_MUTUAL_FOLLOWS` | `"true"` で相互フォローのみ追加許可（オフ推奨） |
| `ENABLE_ACK_REACTION` | `"true"` で受信ノートに 👀（要 `MISSKEY_TOKEN`） |

`wrangler.toml` の KV バインディング `RATE_LIMIT` を有効化すると、相互フォローの日次上限（10件/ユーザー/JST日。転送前に KV で枠を確保し、転送先が失敗したときは返却）と、同一 `noteId` の 5 分間の重複配信抑制（同一 isolate 内の同時重複抑制と併用）が有効になります。いずれも単一の KV ビューや同一 isolate 内では厳密に調整されますが、離れたリージョン間では Cloudflare KV の結果整合性の範囲で動作します。

## 3. Grok Bot Webhook Routine

1. Grok Bot で **Routine → Webhook** を作成し、URL と Bearer トークンを発行。
2. `relay/wrangler.toml` の `GROKBOT_WEBHOOK_URL` に Routine URL を設定。
3. `routine/webhook-prompt.md` の本文を Routine プロンプトに貼り付け。
4. リポジトリをボットの作業環境にクローン（または依存パスを設定）。

既存の環境を更新する場合は、更新した Worker（`relay/`）と `cli/mk.py` を先にデプロイしてから、`routine/webhook-prompt.md` を `isOwner: true` 必須版へ切り替えてください。

## 4. Grok Bot Vault（Shell 用 CLI）

Grok Bot の環境シークレットに設定:

| 名前 | 例 |
|------|-----|
| `MISSKEY_HOST` | `https://misskey.example.com` |
| `MISSKEY_TOKEN` | （ボット API トークン） |

Relay が転送する Webhook ペイロードには `isOwner`（`true` / `false`）が含まれます。参照用に `MISSKEY_OWNER_USER_ID` を Vault へ残しても構いませんが、`cli/mk.py` が参照する環境変数は `MISSKEY_HOST`、`MISSKEY_TOKEN`、`ALLOW_DM`、`ALLOW_FOLLOW` のみです。

オプトインフラグ（いずれも既定では `cli/mk.py` が拒否します。通常は設定しません）:

- `ALLOW_DM=true`: `visibility: specified`（DM）への投稿・返信を許可
- `ALLOW_FOLLOW=true`: `follow` / `unfollow` コマンドの実行を許可

動作確認:

```bash
python3 cli/mk.py me
python3 cli/mk.py tl -n 5
```

## 5. 動作テスト

1. オーナーアカウントから `@komugi` にメンション。
2. Worker ログで Grok Bot への転送を確認。
3. Grok Bot が Routine で起動し、返信またはリアクションされることを確認。

相互フォロー以外のユーザーからのメンションは HTTP 200 `{ "ok": true, "ignored": true, "reason": "not-owner" }` となり、Misskey は再送しません。