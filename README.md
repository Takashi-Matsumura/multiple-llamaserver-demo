# multiple-llamaserver-demo

ローカルで常駐させた 2 つの [llama-server](https://github.com/ggml-org/llama.cpp) を、**1 入力 / 2 出力** のチャット UI で並べて比較するためのデモアプリです。

`http://localhost:8080` と `http://localhost:8081` の OpenAI 互換 `/v1/chat/completions` に同じメッセージを並列に投げ、それぞれのストリーミング応答を左右の列に表示します。モデルや量子化、システムプロンプトを変えたときの挙動差をひと目で確認できます。

## 機能

- **1 入力 / 2 出力**: 1 回の送信で 8080 と 8081 の両方に並列にリクエスト。
- **ストリーミング**: トークン単位で逐次表示（中断ボタンで両方とも停止）。
- **独立した会話履歴**: 各サーバが自分の前回応答を文脈に持つので、マルチターン会話でも比較が成立します。
- **モデル名表示**: カラムヘッダーに各サーバの `/v1/models` から取得したモデル ID を表示。
- **Thinking 表示**: 応答に `<think>...</think>` が含まれる場合、または `delta.reasoning_content` が返る場合に、回答とは別に折りたたみ可能な思考ブロックとして表示。
- **マークダウン描画**: 回答本文は GFM（テーブル・コードブロック・タスクリスト等）込みでレンダリング。
- **設定 UI**: システムプロンプトと temperature を変更可能。
- **履歴クリア**: ヘッダーのボタンで両カラムの会話を初期状態に戻せる。
- **mactop 風リソース表示**: ヘッダー直下に PC 全体の CPU / Memory / GPU / Swap & Load を、各カラム上部にそのサーバプロセスの CPU% / RSS / GPU% を表示。1.5 秒間隔で更新。
- **トークン情報フッター**: 各カラム下に「推定コンテキスト使用量・生成速度 (t/s)・累計生成トークン」を表示。

## 技術スタック

- [Next.js 16](https://nextjs.org/) (App Router, Turbopack)
- React 19
- Tailwind CSS v4
- `react-markdown` + `remark-gfm`

## 前提

- Node.js 20+ / npm
- llama.cpp 同梱の `llama-server` がローカルで 2 つ動いていること（ポート `8080`, `8081`）

例（macOS, Homebrew の `llama.cpp`）:

```bash
# 1 つ目: 8080
llama-server -m /path/to/model-A.gguf --host 127.0.0.1 --port 8080 -ngl 999

# 2 つ目: 8081
llama-server -m /path/to/model-B.gguf --host 127.0.0.1 --port 8081 -ngl 999
```

`/v1/models` がそれぞれ 200 を返せば準備完了です。

```bash
curl -s http://localhost:8080/v1/models
curl -s http://localhost:8081/v1/models
```

## セットアップと起動

```bash
npm install
npm run dev
```

[http://localhost:3000](http://localhost:3000) を開きます。

## アーキテクチャ

```
ブラウザ ─┬─ POST /api/chat { target: "8080", messages, temperature }
          │     └─ proxy ─→ http://localhost:8080/v1/chat/completions (stream)
          └─ POST /api/chat { target: "8081", messages, temperature }
                └─ proxy ─→ http://localhost:8081/v1/chat/completions (stream)
```

- `app/api/chat/route.ts` — llama-server への SSE プロキシ。`target` をホワイトリスト（`8080` / `8081`）で検証し SSRF を防止。`delta.reasoning_content` は `<think>...</think>` でラップしてテキストストリームに統合します。
- `app/api/info/route.ts` — 両サーバの `/v1/models` を集約して返すエンドポイント。
- `app/api/metrics/route.ts` — システム情報（`top` / `vm_stat` / `ioreg` / `sysctl`）と各 llama-server プロセスの CPU 時間・RSS、`/metrics` (Prometheus) と `/slots` を 1 つの JSON にまとめて返す。
- `app/page.tsx` — チャット UI（1 入力 / 2 出力）+ リソースバー + 各カラムのフッター。

## ポート / モデルの変更

ポート番号（`8080`, `8081`）は現状ハードコードです。変更する場合は以下の 4 か所を揃えて編集してください:

- `app/api/chat/route.ts` の `ALLOWED_TARGETS`
- `app/api/info/route.ts` の `PORTS`
- `app/api/metrics/route.ts` の `PORTS`
- `app/page.tsx` の `PORTS` 定数

## リソース表示の読み方（実装で踏んだ落とし穴メモ）

[mactop](https://github.com/context-labs/mactop) を参考にしつつ、macOS で **sudo なし**で取れる範囲の指標だけを使っています。値の意味と既知の限界を残しておきます。

### 上段の System バー（PC 全体）

| 項目 | 出所 | 補足 |
|---|---|---|
| **CPU** user/sys/idle | `top -l 1 -n 0` | 全コア合算後の % |
| **Memory** wired / active / compressed / cached / free | `vm_stat` × `sysctl hw.pagesize` | `cached = inactive + speculative` |
| **GPU** Device / Tiler / Renderer Utilization, Unified Mem 占有 | `ioreg -c IOAccelerator` | sudo 不要で取れる希少な経路。**プロセス別の値ではない** |
| **Swap** total/used | `sysctl vm.swapusage` | 普段は 0、必要時のみ `off` 解除 |
| **Load avg** 1m / 5m / 15m | `os.loadavg()` | 参考値 |
| **コア数** P / E | `sysctl hw.perflevel{0,1}.physicalcpu` | 例: M4 で `4P + 6E` |

### 各カラムの CPU% は per-core 100% 基準

`top` / `ps` / Activity Monitor と同じ慣習で、**1 コア完全占有 = 100%**、N コア使い切ると `N × 100%`。`/ 1000%` の "1000" はこのマシン (10 コア) の理論上限です。Windows のタスクマネージャ流の「全体で 100%」表記とは違う流儀です。

- 実装: モジュール内の `Map` に PID ごとの累積 CPU 時間（`ps -o time=`）と取得時刻を保存し、polling 間（1.5s）の差分から瞬間値を計算しています。`ps -o pcpu` の累積平均では長時間アイドルだと 0% に張り付くため。

### llama.cpp の CPU 使用率がほぼ 0% に見える理由

このアプリの llama-server は `-ngl 999` で**全レイヤを Metal (GPU) にオフロード**しているため、推論本体は GPU 側で実行されます。CPU 側は tokenize / detokenize / I/O 程度しか担当しないので、生成中でも 2〜5% 程度しか動きません（代わりに GPU が 100% に張り付く）。

### RSS が「モデルファイルサイズ」と一致しない理由

llama.cpp は GGUF を `mmap` でロードします。RSS は **物理メモリに常駐しているページの合計**であって、ファイルサイズと直接対応しません:

- **モデル重み（mmap 部）**: 必要に応じて読み込まれる。Apple Silicon + Metal の場合、Metal の Unified Memory バッファに重みがコピーされた後、CPU 側の mmap ページは OS によってページアウトされ得る → **RSS から消える**。実体は `ioreg` の `In use system memory`（unified memory 占有量）に計上される。
- **KV キャッシュ**: 起動時に `-c <ctx>` × 並列スロット数 × レイヤごとの KV サイズで**事前確保**される。生成しても増減しない。モデルのアテンション構造（GQA / MQA / MatFormer など）で 1 トークンあたりの KV bytes が大きく変わるため、**ファイルが小さいモデルでも KV cache が大きくなる**ことがある。
- **その他**: ctx, scratch buffer, embeddings 等。

例として手元では:

| ポート | モデルファイルサイズ | 観測 RSS |
|---|---:|---:|
| 8080 (gemma-4-e4b-it Q4_K_M, MatFormer) | 5.0 GB | 〜3.7 GB |
| 8081 (gemma-3-4b-it q4_0, 標準 GQA) | 2.9 GB | 〜6.6 GB |

ファイルサイズと RSS が逆転しているのは上記の通り正常です。詳細を見たい場合は `vmmap <PID>` で領域別の常駐量が確認できます。

### per-process GPU 使用率は macOS では取れない

- macOS には `nvidia-smi --query-compute-apps` 相当の API が存在しません
- `ioreg` も `powermetrics` も **GPU 全体**の値しか返さない（後者はさらに sudo 必須）
- Xcode の Instruments (Metal System Trace) は per-process を出すが GUI 専用

このアプリでは妥協案として **生成速度比による按分近似**を採用しています:

- 片方だけ生成中 → そのカラムにシステム全体の GPU% をそのまま表示
- 両方同時生成中 → 直近の `predicted_tokens_seconds` の比で全体 GPU% を按分し、`~XX%` のように `~` 付きで表示
- 生成していないカラムは `—`

「按分」が正確な物理値である保証はありません（モデルごとに 1 トークンに必要な FLOPS が違うため）。あくまで「2 サーバが GPU を取り合っている時のシェア感」を見るためのメンタルモデルです。

### コンテキスト使用率は「クライアント側の文字数推定」

llama-server の `/metrics`（Prometheus）には `kv_cache_usage_ratio` / `kv_cache_tokens` が含まれず、`/slots` も `n_past`（現在 KV にいるトークン数）を出さないビルドがあります。そのため、各カラム下の「推定 ctx」は会話履歴の総文字数を `Math.ceil(chars / 2)` でトークン換算した**クライアント側の概算**です。最大値（`/slots[0].n_ctx`）に対する比率の目安として使ってください。

## ライセンス

[MIT](./LICENSE)
