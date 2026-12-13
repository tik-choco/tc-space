# TC Space (tc-space)

[English](README.md) · [日本語](README.ja.md) · [简体中文](README.zh.md)

公開可能な素材で構成された P2P メタバースです。tc-vrsns の後継プロジェクトで、Preact、Vite、TypeScript を使用しています。

公開ページ: https://tik-choco.github.io/tc-space/

> このリポジトリの旧名は `tc-vrsns2` です。保存済みのデータや旧版の利用者との互換のため、保存キー、IndexedDB の名前、P2P のルーム名、共有バスの識別子には `tc-vrsns2` / `vrsns2` の接頭辞を残しています。

- mistlib（P2P/WASM）でプレイヤーの状態を同期し、テキストチャットと音声チャットを提供します。
- 歩行と走行にはプロジェクト独自のモーションを使用し、待機・ジャンプ・落下のアニメーションはコードで生成します。標準アバターは基本図形を組み合わせて作られています。
- tc-storage と互換性があり、スナップショットから参照先を読み取り、CID で VRM データを取得します。VRM、プロフィール、DID は共通のデータ契約に従います。
- 描画ループには `renderer.setAnimationLoop` を使用し、将来の WebXR 対応を見据えています。

## 役割

TC Space は、アバターで参加できる共有空間です。キャラクター情報の管理は tc-town が担います。TC Space は共有バスの `character-index` を読み取り専用で参照し、選んだキャラクターの VRM をアバターとして使用します。

## アーキテクチャ

| レイヤー | パス | 役割 |
|---|---|---|
| ワールド | `src/world/` | three.js と @pixiv/three-vrm によるシーン、キャラクター操作、アニメーション生成、他プレイヤーの動きの補間 |
| ネットワーク | `src/net/` | `RoomSession` による入室、状態同期（AOI／`updatePosition`）、テキスト・音声チャット、ピアからの入力の検証 |
| ストレージ／プロフィール | `src/storage/` `src/profile/` `src/interop/` | データ契約に従った共有コードの取り込みと調整 |
| UI | `src/ui/` `src/app.tsx` | Preact の UI。`useSession` が統合窓口 |
| 共通 | `src/shared/types.ts` `src/lib/mistNode.ts` | レイヤー間で共有する型と、ページごとに 1 つの MistNode インスタンス |

## ローカル開発

```sh
npm install
cp .env.example .env
npm run dev
```

`.env` の作成は任意です。エンジンをローカルで開発する場合は `MISTLIB_LOCAL` を設定します。エンジンと JavaScript ラッパーは npm の `@tik-choco/mistlib` と `@tik-choco/mistlib-web` から取得します。リリース用ブランチは `main`、開発用ブランチは `develop` です。

## リアル空間モード（机上AR）

印刷したマーカーか、画面でタップした場所を基準に、机の上に住人を一人表示します。参加フォームのボタンか `?mode=real-space` から開きます。

1. `npm ci && npm run build && npm run preview` を実行し、`http://localhost:4173/?mode=real-space` を開きます。
2. 開始画面からマーカーを開いて 100% の大きさで印刷し（黒い四角の幅は 80 mm）、矢印を手前に向けて机に平らに置きます。
3. 「カメラで始める」を押し、「いつもの席」「ランプのそば」へ移動させます。マーカーを隠すと表示が消え、もう一度映すと同じ場所に戻ります。
4. カメラを拒否するか「カメラを使わず3Dで見る」を選ぶと、同じ住人を 3D で表示します。

カメラは HTTPS か `localhost` でしか使えません。Android では、PC の `chrome://inspect` の Port forwarding で 4173 番を転送し、スマホで `localhost` の URL を開きます。iPhone では HTTPS の配信先が必要です。

このモードでは通常のルームやマイクは動作せず、映像も送信しません。閉じると撮影を終了します。`npm run test:e2e:realspace` は模擬カメラによる確認です。座標、画角の前提、外部との接続部は[英語版の説明](README.md#real-space-mode-tabletop-ar)を参照してください。

### マーカーを使わないAR（AndroidのChrome）

試験機能です。模擬端末でだけ確認しており、実機ではまだ確認していません。

使うには、次の条件がすべて必要です。

- [ARCore 対応](https://developers.google.com/ar/devices)の Android 端末
- WebXR の `immersive-ar` に加え、`hit-test`（机の検出）と `dom-overlay`（カメラ映像へのボタンの重ね表示）にも対応した Chrome
- HTTPS か `localhost` で開くこと（ポート転送は上と同じ）

`immersive-ar` に対応していれば、開始画面に「マーカーなしでARを始める（試験機能）」が出ます。`hit-test` か `dom-overlay` を使えない場合は、開始時に 3D 表示へ切り替わります。

1. スマホをゆっくり動かして机を映し、輪が出たら、住人を置きたい場所をタップします。部屋は手前を向き、大きさはマーカー使用時と同じです。
2. 「いつもの席」「ランプのそば」「預けもの」はこれまでどおり使えます。「置き直す」で場所を選び直せます。
3. 机の位置を見失っている間は住人を隠し、移動も止めます。戻るボタンなどで AR を終えると、同じ住人を 3D で表示します。

ページはカメラ画像も深度も要求しません。タップした場所はメモリーにだけ置き、AR を終えると消えます。保存も送信もせず、MISTL に送るのはこれまでどおり場所の名前だけです。端末どうしで物理的な位置は合わせません。iPhone ではマーカーを使ってください。`npm run test:e2e:webxr` は模擬の WebXR 端末と模擬の MISTL による確認で、実機での追跡は確かめられません。

### MISTL Companion との接続

リアル空間モードの「預けもの」から、[MISTL の Companion API](https://github.com/tik-choco/mistl/blob/develop/docs/companion.md) に接続できます。メモを預けて画面を閉じても、後で開けば封筒が届いています。ペアリングした別のブラウザーからも、同じ封筒が見えます。

1. MISTL 側で OpenClaw の VM と companion を用意し、ブラウザーごとに `mistl companion pair ID --device 名前` を実行します。
2. このページのオリジン（例: `http://localhost:4173`）を `companion.allowed_origins` に追加します。この設定がある版の MISTL（`develop` の [`131835f`](https://github.com/tik-choco/mistl/commit/131835f) 以降）を使ってください。v0.4.0-beta.1 までのリリースにはありません。
3. 「預けもの」を開き、アドレス（既定は `http://127.0.0.1:6478`）と端末トークンを入力します。

接続中は、住人の居場所（いつもの席・ランプのそば）をペアリングした端末で共有します。MISTL が保存するのは場所の名前だけで、VM や Board には渡しません。座標・見た目・カメラ・音声はブラウザーの外に送りません。未接続のときと、居場所の共有に対応していない MISTL では、これまでどおりブラウザーごとに保存します。MISTL に届かない間の移動もそのブラウザーだけのもので、つながり直すと MISTL の居場所に戻ります。詳細は[英語版の説明](README.md#mistl-companion)を参照してください。

詳細は英語版の[ネットワーク](README.md#networking)、[Web Storage のキー](README.md#web-storage-keys)、[ライセンス](README.md#license)を参照してください。
