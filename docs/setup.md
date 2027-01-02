# セットアップ（komugi-misskey）

公開例ではすべてダミー値を使います。実運用のホスト名・ユーザー ID・トークンは **リポジトリにコミットしない** でください。

## 1. Misskey 側

1. ボット用アカウント `komugi` を作成（`isBot` をオン推奨）。
2. **設定 → API → アクセストークン** でトークンを発行します。通常運用に必要な最小権限は `read:account`、`read:notifications`、`write:notes`、`write:reactions` です。プロンプトインジェクション時の権限昇格を防ぐため、`write:following` やアカウント・ドライブ削除系の権限は付与しないでください。
3. **設定 → Webhook** で新規作成:
   - URL: 後述の Cloudflare Worker の URL（`https://….workers.dev/`）
   - シークレット: ランダムな文字列（`MISSKEY_HOOK_SECRET` として Worker に保存）
   - イベント: `mention`, `reply`, `renote`（引用付きリノート用）

オーナーアカウントのユーザー ID を控え、`MISSKEY_OWNER_USER_ID` に設定します。**ID を設定したら `MISSKEY_OWNER_USERNAME` は使われません**（`wrangler.toml.example` の USERNAME 行はコメントアウト推奨）。ID が難しい検証環境だけ `MISSKEY_OWNER_USERNAME`（ローカル `host == null` のみ）でも可。ダミーの `owner_user_id` のまま `wrangler deploy` を実行してもデプロイ自体は成功します。ただし、`MISSKEY_OWNER_USERNAME` も未設定またはプレースホルダーの `owner_user` のままの場合、`config(env)` が `fetch` 内で評価されて実際のリクエスト受信時に Worker が HTTP 500 エラーを返します（有効なローカルユーザー名を `MISSKEY_OWNER_USERNAME` に設定している場合はユーザー名フォールバックが適用されます）。また、二重メンション抑制と自己除外のため、`MISSKEY_BOT_USER_ID` にボットの実ユーザー ID を設定してください。`MISSKEY_BOT_USER_ID` に実 ID を設定した場合、`MISSKEY_BOT_USERNAME` は無視されます（`MISSKEY_OWNER_USER_ID` と同じ扱い）。`MISSKEY_BOT_USER_ID` をプレースホルダーの `bot_user_id` のままにする場合だけ、`MISSKEY_BOT_USERNAME` をボットの実ユーザー名に合わせて更新してください。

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
| `GROKBOT_WEBHOOK_URL` | Grok Bot Webhook Routine の URL（本番は `https://` 必須、ループバックのみ `http://` 可） |
| `GROKBOT_WEBHOOK_SECRET` | Routine の Bearer シークレット |
| `MISSKEY_HOOK_SECRET` | Misskey Webhook シークレット |
| `MISSKEY_HOST` | `https://misskey.example.com`。本番は `https://` 必須（ループバックのみ `http://` 可）。スキーム省略時の `https://` 補完・大小文字・デフォルトポート省略・末尾の `/` 1つだけをオリジン形式（スキーム + ホスト [+ ポート]）に正規化し、パス・クエリ・フラグメント・認証情報を含む値はエラー（Worker は未設定時に `MISSKEY_ORIGIN` へフォールバック） |
| `MISSKEY_OWNER_USER_ID` | オーナーのユーザー ID（デフォルトでこの人だけ起動） |
| `MISSKEY_OWNER_USERNAME` | （任意）ID 未設定時のみ、ローカルユーザー名でオーナー判定 |
| `MISSKEY_BOT_USER_ID` | ボットのユーザー ID（二重 Webhook 抑制・自己除外に推奨） |
| `MISSKEY_BOT_USERNAME` | ローカル `komugi` 等（`@` なし、ID 未設定時のフォールバック） |
| `ALLOW_DM` | `"true"` でない限り `visibility: specified` の Webhook を無視 |
| `ALLOW_MUTUAL_FOLLOWS` | `"true"` で相互フォローのみ追加許可（オフ推奨） |
| `ALLOW_NON_MUTUAL_MENTIONS` | `"true"` のとき、相互フォロー以外でも `public` / `home` の mention・reply を転送候補にする（ペイロード `actorRelation: other`）。**変数が無いときは false** |
| `ALLOWED_NON_MUTUAL_HOSTS` | `other` 転送を許可する送り主のホスト（カンマ区切り、前後空白は無視・**大文字小文字は区別しない**）。ローカルユーザーは `MISSKEY_HOST` のホスト名として扱う。**未設定または空なら `other` は一切転送しない**（例: `misskey.vip,mi.mtomi.uk`） |
| `ENABLE_ACK_REACTION` | `"true"` で受信ノートに 👀（要 `MISSKEY_TOKEN`） |

`wrangler.toml` の KV バインディング `RATE_LIMIT` を有効化すると、相互フォローの日次上限（10件/ユーザー/JST日）と、同一 `noteId` の 5 分間の重複配信抑制が有効になります。同一 Worker isolate 内で同じ `noteId` が同時に届いた場合は、メモリ上の `inFlightNotes` で重複配信を除外します。複数配信をまたぐ重複配信抑制は、送信者認可の後に `RATE_LIMIT` KV で転送前に `claimNote` のロックを確保し、転送成功後に 5 分間の `seen-note` を記録して適用します。相互フォローの日次上限は転送前に `RATE_LIMIT` KV で枠を確保し、転送先が失敗したときに返却します。転送前の日次枠確保でストレージ障害が起きた場合は HTTP 503 を返し、Misskey の再送を生かします（転送成功後の確定書き込み失敗時は二重投稿を防ぐため成功応答を維持します）。異常終了で返却されなかった枠や重複配信抑制の記録は TTL（日次上限は 24 時間、重複配信抑制は 5 分）で失効します。Cloudflare KV にはアトミックな Compare-And-Swap がなく結果整合性で動作するため、KV ベースの日次上限と 5 分間の重複配信抑制はベストエフォートになります。相互フォローの日次上限では、この KV 制御に加えて Worker isolate メモリ上の `attemptId` 追跡も併用します。Relay から Grok Bot への上流転送タイムアウトは Misskey の 5 秒 Webhook 期限内に収めています。

## 3. Grok Bot Webhook Routine

1. Grok Bot で **Routine → Webhook** を作成し、URL と Bearer トークンを発行。
2. `relay/wrangler.toml` の `GROKBOT_WEBHOOK_URL` に Routine URL を設定。
3. `routine/webhook-prompt.md` の本文を Routine プロンプトに貼り付け（Routine 起動時に `social/persona.md` を読むようプロンプトに含まれています）。
4. リポジトリをボットの作業環境にクローン（または依存パスを設定）。

既存の環境を更新する場合は、更新した Worker（`relay/`）と `cli/mk.py` を先にデプロイしてから、`routine/webhook-prompt.md` を `isOwner: true` 必須版へ切り替えてください。

## 4. Grok Bot Vault（Shell 用 CLI）

Grok Bot の環境シークレットに設定:

| 名前 | 例 |
|------|-----|
| `MISSKEY_HOST` | `https://misskey.example.com` |
| `MISSKEY_TOKEN` | （ボット API トークン） |

Relay が転送する Webhook ペイロードには `isOwner`（後方互換）と **`actorRelation`**（`owner` / `mutual` / `other`）が含まれます。参照用に `MISSKEY_OWNER_USER_ID` を Vault へ残しても構いませんが、`cli/mk.py` が参照する環境変数は `MISSKEY_HOST`、`MISSKEY_TOKEN`、`ALLOW_DM`、`ALLOW_FOLLOW` のみです。

`ALLOW_NON_MUTUAL_MENTIONS=true` のとき、一般ユーザー向け転送は isolate 内メモリで **60 秒あたり 5 回/ユーザー** に制限されます（KV バインド不要。複数 Worker isolate 間では共有されずベストエフォートです）。

オプトインフラグ（いずれも既定では `cli/mk.py` が拒否します。通常は設定しません）:

- `ALLOW_DM=true`: `visibility: specified`（DM）への返信を許可（CLI に単独 DM の宛先指定オプションはありません）
- `ALLOW_FOLLOW=true`: `follow` / `unfollow` コマンドの実行を許可（実行には Misskey アクセストークン側の `write:following` 権限も別途必要です）

動作確認:

```bash
python3 cli/mk.py me
python3 cli/mk.py tl -n 5
```

## 5. 動作テスト

1. オーナーアカウントから `@komugi` にメンション。
2. Worker ログで Grok Bot への転送を確認。
3. Grok Bot が Routine で起動し、返信またはリアクションされることを確認。

`ALLOW_MUTUAL_FOLLOWS=false` かつ `ALLOW_NON_MUTUAL_MENTIONS` 未設定/false（既定）ではオーナー以外からのメンションが HTTP 200 `{ "ok": true, "ignored": true, "reason": "not-owner" }`。`ALLOW_MUTUAL_FOLLOWS=true` かつ相互でない場合は `{ "reason": "not-mutual" }`（`ALLOW_NON_MUTUAL_MENTIONS=true` かつ `ALLOWED_NON_MUTUAL_HOSTS` にホストが載っていて `public`/`home` の mention/reply なら転送）。短時間制限超過時は `{ "reason": "rate-limited" }`。いずれも Misskey は再送しません。