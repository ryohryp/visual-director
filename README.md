# Visual Director

Visual Director は、ゲームの Visual Canon と Approved Visual Anchor を読み取り、画像生成前に fail-closed な Generation Package を作るための Canon compiler / gatekeeper です。

通常の責務は「誰を、どの見た目で、何を変えてよく、何を変えてはいけないか」を Canon から機械的に解決し、勝手な再解釈や legacy / candidate asset への暗黙 fallback を防ぐことです。加えて現在の Core には、Generation Package の repository reference だけを使う隔離された画像生成ワークフローがあります。これは local / tunnel 経路で Candidate を作るための optional adapter であり、Hosted read-only MCP からは公開しません。

## 設計方針

今後の repository-owned Canon / request-scoped project resolution への移行方針と、現行実装との差分は [`docs/adr/0001-repository-owned-canon-and-request-scoped-resolution.md`](docs/adr/0001-repository-owned-canon-and-request-scoped-resolution.md) を参照してください。以下には移行前の互換経路も含まれます。

MCP は Visual Director 本体ではなく薄い adapter として扱います。

```text
Game Repository
  ├─ Visual Canon
  ├─ Character Canon
  ├─ Approved Visual Anchors
  └─ Global Visual Style
          |
          v
Visual Director Core
  ├─ repository resolution
  ├─ Canon validation
  ├─ subject / anchor resolution
  ├─ Generation Package builder
  └─ optional isolated generation workflow
          |
          +-------------------------+
          |                         |
          v                         v
      Unit Test / CLI          MCP Adapter
                                    |
                         +----------+----------+
                         |                     |
                         v                     v
                 prepare_generation     local generate_image
                                              |
                                              v
                                      Image Generator
                                              |
                                              v
                                           Candidate
```

Core は MCP transport や session に依存しません。MCP session が切れても、それは Canon validation failure ではなく接続層の障害です。

## 維持する fail-closed ルール

次の場合は Generation Package を返さず、明示的に失敗します。

- project が不明
- subject が不明
- 必須 Canon が不足
- Approved Visual Anchor が必要なのに未登録
- style lock / identity lock に必要な情報が不足
- Canon に記載された reference asset が存在しない
- legacy / candidate asset へ暗黙 fallback しないと成立しない

Plus-first の host-native image generation では、さらに conversation image context を生成親として暗黙利用しないことが必要です。今回の Generation Package 以外の会話画像が generation context に入る可能性があり、host が explicit reference whitelist / no-reference mode を保証できない場合は生成を fail-closed します。同じ誤参照が2回連続した場合は盲目的な再生成を停止します。詳細は [`docs/plus-first-image-generation.md`](docs/plus-first-image-generation.md) を参照してください。

一方、次は Canon failure ではありません。

- MCP session 切断
- ChatGPT の action refresh failure
- tunnel / transport failure
- stale session

これらは transport / adapter 層の障害として扱います。

## Visual Director Core

MCP 非依存の entry point は `src/core/visual-director.ts` にあります。

主要 API は次の通りです。

```ts
const core = createVisualDirectorCore(options);

await core.prepareGeneration(input);
await core.generateImage(input); // local / reviewed workflow only
await core.configureProject(projectId, repositoryPath); // backward compatibility
await core.adoptAnchor(input);
```

`prepareGeneration()` は、明示された `scene_context.repository_path` を request-scoped repository path として利用できます。この値は prompt へ混入させず、Generation Package 構築前に取り除かれます。

そのため、画像生成準備のために `visual.configure_project` を事前実行することは必須ではありません。

`generateImage()` は repository から fresh な Generation Package を構築し、その `reference_assets` だけを generator へ渡します。生成物は `.visual-director/candidates/` に Candidate として保存され、自動で Approved / Registered には昇格しません。Hosted read-only mode では Core 自体も `HOSTED_WRITE_DISABLED` で拒否します。

## Generation Package

`visual.prepare_generation` または Core の `prepareGeneration()` は、Canon 検証に成功した場合のみ Generation Package を返します。

主な内容は次の通りです。

- `prompt_package.style_lock`
- `prompt_package.subject_lock`
- `prompt_package.scene_requirements`
- `prompt_package.allowed_changes`
- `prompt_package.forbidden_changes`
- `prompt_package.avoid_block`
- `reference_assets`
- `policy`

Approved Anchor が存在する既存キャラクターでは、`reference_assets` に `subject_anchor` が入り、`policy.must_use_approved_anchor` は `true` になります。

例:

```json
{
  "reference_assets": [
    {
      "role": "global_reference",
      "path": "docs/visual/assets/global_visual_style_reference.webp"
    },
    {
      "role": "subject_anchor",
      "subject_id": "kamino_kyosuke",
      "path": "public/images/characters/kamino_kyosuke/v2/default.avif"
    }
  ],
  "policy": {
    "must_use_approved_anchor": true,
    "must_not_chain_from_candidate": true,
    "must_review_after_generation": true
  }
}
```

`must_not_chain_from_candidate=true` は Canon preparation だけでなく最終 generation boundary にも適用します。host-native generation で会話内 Candidate / rejected image / dashboard / report などを暗黙 parent にしてはいけません。

## 標準プロジェクト

既存の互換 Catalog には `bottom-of-thirst` が登録されていますが、人物設定・画風・Approved Anchor の正本はゲーム側リポジトリです。Visual Director は `.visual-director/manifest.json` とそこから参照されたファイルを検証します。旧画像世代への自動 fallback はありません。

Manifest の人物定義には次の2方式があります。

- 従来方式: `canon_heading` で人物別 Markdown 見出しを選び、`### Approved Visual Anchor` からパスを読む。
- 明示方式: `approved_anchor_path` にリポジトリ内の承認済み画像パスを指定し、`canon_facts_label` で Visual Canon の `- **ラベル**：不変条件` 行を特定する。両方がある場合、人物固有条件が欠損・重複していれば失敗し、従来見出しにも画像パスがある場合は不一致を拒否する。

どちらも Manifest はゲーム側が管理する参照索引です。画像本体・人物固有の不変条件を Visual Director 側へコピーしません。新規ゲームの登録手順と request-scoped 解決への移行は ADR-0001 を参照してください。

## repository path の解決

推奨順は次の通りです。

1. `scene_context.repository_path` を明示する request-scoped 解決
2. 起動時 `--repo-path`
3. `BOTTOM_OF_THIRST_REPO_PATH`
4. 後方互換の `visual.configure_project`

例:

```json
{
  "project_id": "bottom-of-thirst",
  "asset_type": "character_visual_anchor",
  "subject_ids": ["saya"],
  "request_text": "沙耶の現在の Approved Visual Anchor を使って Generation Package を作る",
  "scene_context": {
    "repository_path": "I:\\04_develop\\---The-Bottom-of-Thirst"
  }
}
```

`repository_path` は Generation Package の scene requirement には入りません。

## MCP Adapter

Hosted read-only MCP は次の3ツールを公開します。

### `visual.prepare_generation`

Visual Director Core を呼び、Generation Package を返します。画像生成は行いません。

### `visual.configure_project`

既存クライアント向けの後方互換機能です。実行中プロセス内に repository path を保持します。永続化せず、Core の必須前提でもありません。

### `visual.adopt_anchor`

ユーザーが明示承認した画像だけを Approved Visual Anchor として採用します。

- approval は明示的に `approve`
- unknown subject を拒否
- unsafe path を拒否
- 既存の別 Approved Anchor を勝手に上書きしない
- legacy asset を代替採用しない
- 画像と Canon 更新を rollback 可能な形で処理

ChatGPT からは OpenAI file reference を `candidate_file` として渡せます。既存 repository asset を採用する場合は後方互換の `candidate_path` を利用できます。

### `visual.generate_image` — local / tunnel only

Local / tunnel MCP では追加で `visual.generate_image` を公開します。

この tool は:

- 明示された repository から fresh な Generation Package を構築する
- Generation Package の repository `reference_assets` だけを generator へ送る
- ChatGPT 会話履歴の画像を入力にしない
- 生成結果を Candidate としてだけ保存する
- Hosted read-only MCP では公開しない

背景系 asset は landscape generator canvas を利用します。明示された `16:9` / landscape primary composition は `1536x1024`、`9:16` / portrait は `1024x1536`、`1:1` は `1024x1024` へ解決します。Production の正確な crop / composition contract は generation 後の review で確認します。

## Visual Asset Inventory

各 Project Repository は `.visual-director/asset-plan.json` で必要画像を宣言できます。Core はこの Required Asset Plan、既存 `.visual-director/asset-index.json`、Approved Anchors / Canon reference、実ファイルを突き合わせ、`MISSING / REVIEW_REQUIRED / READY / BROKEN / UNMANAGED / SUPERSEDED` を算出します。status は Plan へ保存しません。

Dashboard と canonical Assets 画面は同じ `ProjectVisualOverview.inventory` read model を表示します。Plan がない既存 Project は明示的に workflow-only 表示へ戻り、必要画像を推測しません。schema、workflow との関連付け、scan root / ignore rule は [`docs/visual-asset-inventory.md`](docs/visual-asset-inventory.md) と [`asset-plan.example.json`](asset-plan.example.json) を参照してください。Hosted は引き続き read-only です。

## セットアップ

Node.js 20 以降が必要です。

```powershell
npm.cmd install
```

ローカル HTTP server を起動する場合:

```powershell
$env:BOTTOM_OF_THIRST_REPO_PATH = 'I:\04_develop\---The-Bottom-of-Thirst'
npm.cmd run dev -- --http --host 127.0.0.1 --port 3000
```

または repository path を request ごとに渡す場合、環境変数なしでも起動できます。

```powershell
npm.cmd run dev -- --http --host 127.0.0.1 --port 3000
```

MCP endpoint:

```text
http://127.0.0.1:3000/mcp
```

stdio transport:

```powershell
npm.cmd run dev
```

隔離生成を使う場合は local runtime に `OPENAI_API_KEY` を設定します。秘密値は repository / Issue / log に保存しません。

## ChatGPT から使う

ローカル Visual Director を ChatGPT へ接続する場合は Secure MCP Tunnel を利用します。接続手順は `docs/chatgpt-connection.md` を参照してください。

例:

```text
@Visual Director
神野恭介の Approved Visual Anchor を正本として Generation Package を取得してください。
画像生成はまだ行わないでください。
```

接続が stale になった場合、Canon failure として扱わず MCP 接続を再初期化してください。

Plus-first native image generation を使う場合は [`docs/plus-first-image-generation.md`](docs/plus-first-image-generation.md) の context-isolation gate を先に適用してください。安全な reference binding を保証できない会話では native generation を実行しません。

## Approved Anchor 採用

ChatGPT file reference の例:

```json
{
  "project_id": "bottom-of-thirst",
  "subject_id": "kamino_kyosuke",
  "candidate_file": {
    "download_url": "https://files.example/...",
    "file_id": "file_...",
    "mime_type": "image/png",
    "file_name": "kyosuke.png"
  },
  "approval": "approve"
}
```

保存先は Canon の subject ID から決定され、呼び出し元が任意の絶対パスへ書き込ませることはできません。

## 複数ゲーム

`projects.example.json` を参考にローカル設定を作成します。

```powershell
$env:VISUAL_DIRECTOR_PROJECTS_CONFIG = 'C:\path\to\projects.json'
npm.cmd run dev -- --http --host 127.0.0.1 --port 3000
```

マシン固有の repository path や認証情報を Git へコミットしないでください。

## 検証

```powershell
npm.cmd run lint
npm.cmd run typecheck
npm.cmd test
npm.cmd run build
```

テスト対象には次を含みます。

- MCP 非依存 Core の直接実行
- request-scoped repository path
- repository path が prompt へ混入しないこと
- Approved Anchor 解決
- Anchor 不在時の fail-closed
- legacy / candidate fallback 禁止
- Plus-first conversation image context の fail-closed
- 2回連続 reference mismatch の停止条件
- background / aspect-ratio に応じた generator canvas 解決
- isolated generation が Generation Package の reference assets だけを generator へ渡すこと
- Hosted read-only generation 拒否
- runtime binding の後方互換
- MCP Streamable HTTP transport
- stale session と Canon error の区別
- Anchor 採用時の画像検証と rollback
- Required Asset Plan の strict validation と repository path safety
- Required / workflow / actual file reconciliation と derived state
- explicit scan root 内の unmanaged image 検出と multi-project isolation

## トラブルシューティング

| 状況 | 意味 / 対応 |
|---|---|
| `PROJECT_CONFIG_MISSING` | repository path を request、起動設定、または互換 `configure_project` で明示する |
| `PROJECT_REPOSITORY_INVALID` | repository path が存在し、読み取り可能な directory か確認する |
| `PROJECT_NOT_FOUND` | `project_id` を確認する |
| `SUBJECT_NOT_FOUND` | Canon / project definition に存在する subject ID を使う |
| `REFERENCE_NOT_FOUND` | Canon に記載された Approved Anchor / reference asset の実ファイルを確認する |
| `ASSET_PLAN_INVALID` | `.visual-director/asset-plan.json` のversion、strict schema、重複ID、production path、scan scopeを確認する |
| `ASSET_INVENTORY_CONFLICT` | workflow の `required_asset_id` / `asset_id` / `registered_path` が同じ Required Asset を指すよう修正する |
| `ASSET_SCAN_FAILED` / `ASSET_SCAN_INCOMPLETE` | 明示したscan root、symlink/submodule、GitHub directory sizeを確認する。結果を推測しない |
| `HOSTED_WRITE_DISABLED` | Hosted read-only では generation / workflow mutation を行わない。reviewed local path を使う |
| unsafe conversation image context | host が current Generation Package の reference だけを機械的に bind できないため native generation を停止。clean context または local isolated generation を使う |
| `Session terminated` | Canon error ではない。MCP / tunnel / ChatGPT 接続層を再初期化する |
| action refresh failure | MCP tool metadata の更新失敗。server 再起動後に ChatGPT 側で Refresh / reconnect する |

## 非目標

Visual Director には次を持たせません。

- Hosted read-only service からの画像生成や repository mutation
- 会話履歴画像への暗黙依存
- Web UI 自身による自由な画像生成
- 永続 DB
- ベクトル検索
- LoRA / ControlNet
- AI による自由な人物像の再解釈
- candidate / legacy asset への自動 fallback

Visual Director 自身は画像生成モデルではありません。**確定済み Visual Canon を画像生成へ安全に適用する Canon compiler / gatekeeper** が中心責務であり、local isolated generator はその制約を最終生成境界まで維持するための optional adapter です。

## 実リポジトリ確認

`bottom-of-thirst` の正本側では、神野恭介の Approved Visual Anchor として `public/images/characters/kamino_kyosuke/v2/default.avif` が Canon に登録され、同じ `v2` ディレクトリに実ファイルが存在することを確認している。ローカル MCP 更新後は、この実データを使って `reference_assets` の `subject_anchor` と `policy.must_use_approved_anchor = true` を最終 E2E 確認する。

Vercel Hosted deployment の secret 設定と本番 MCP E2E は [`docs/hosted-deployment.md`](docs/hosted-deployment.md) にまとめています。設定後は `npm.cmd run verify:hosted -- https://visual-director-beta.vercel.app/mcp` を実行してください。

### Explicit GitHub preparation target

Both preparation tools accept optional `repository_target: { owner, name, ref }`. This is independent of the discovery catalog. Operators must explicitly authorize the exact tuple in the server environment, for example:

```json
[{"project_id":"example","owner":"example-org","name":"example-game","ref":"main"}]
```

Set this JSON as `VISUAL_DIRECTOR_REPOSITORY_ALLOWLIST`. Unlisted targets are denied before GitHub requests; the existing GitHub token must also have repository read access. The project manifest must match the requested project ID. Explicit targets cannot be combined with local repository paths and do not authorize writes. Existing catalog-based requests remain compatible.
