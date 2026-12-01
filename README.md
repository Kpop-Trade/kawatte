# kawatte

Google ログインで使う、シフト共有・カレンダー・給与見込みアプリです。データは Firebase Firestore の `kawatte_` プレフィックス付きコレクションに保存します。

## 開発

```sh
npm install
npm run dev
```

```sh
npm run build
npm test
```

GitHub Pages は `main` への push 時に GitHub Actions から自動デプロイされます。Vite のビルド成果物は `dist/` に生成され、`https://kpop-trade.github.io/kawatte/` のパスに合わせたアセット URL で配信されます。リポジトリの **Settings → Pages → Build and deployment → Source** は **GitHub Actions** に設定してください。

Firebase 設定は `src/firebase.ts` にあります。Google ログインを有効にするには Firebase Console の Authentication で Google プロバイダを有効にし、アプリのホスト名を承認済みドメインに追加してください。

## 管理者画面とスタッフ画面

認証状態は Firebase Auth の `browserLocalPersistence` で保持され、再読み込み後も復元されます。復元が完了するまではログイン画面を表示しません。

スタッフ画面は自分のカレンダー・給与設定と募集への応募に限定しています。シフト表の解析・登録、不足枠の作成・終了、管理者指定、招待コードの管理は管理者画面に分離し、対象ルームの作成者 (`ownerUid`) または `adminUids` に登録されたメンバーだけに表示します。最初のルームを作成したユーザーは、そのルームの作成者として管理者画面を利用できます。

## Gemini によるシフト表解析

シフト表の画像/PDF解析には `asia-northeast1` の Firebase callable function と Gemini API を使います。Functions を利用する Firebase プロジェクトで請求先を有効にし、Gemini API キーを作成してから、次の手順でキーを Secret Manager に保存し、関数をデプロイしてください。

```sh
npx firebase-tools functions:secrets:set GEMINI_API_KEY --project illit-7ecd4
npx firebase-tools deploy --only functions --project illit-7ecd4
```

画像を選ぶと、全体画像（最大20枚/ページ）を Gemini API に送り、返されたシフトをプレビュー上で修正できます。API キーは Cloud Functions の Secret Manager にのみ置き、`VITE_` 環境変数やフロントエンドコードに含めないでください。Gemini API の利用料金・データ取扱いをご確認ください。画像そのものは保存せず、プレビュー確定後に抽出結果だけ Firestore へ登録します。関数が未設定・利用不可の場合は「ローカルOCRで解析」を使えます。

## Firestore の設定

デプロイ前に Firebase Console で Firestore データベースを作成し、このリポジトリの `firestore.rules` を反映してください。

```sh
npx firebase-tools deploy --only firestore:rules --project illit-7ecd4
```

不足枠募集の管理権限はルームごとに設定され、作成者が参加済みメンバーを管理者に指定できます。ユーザープロフィールの `adminMode` は権限判定に使用されません。ルール変更後は Pages のデプロイとは別に、上記コマンドで Firestore ルールを反映してください。

このアプリが使用するコレクションは `kawatte_users`、`kawatte_rooms`、`kawatte_requests`、`kawatte_shifts` です。Gemini解析ではPDFページをブラウザー内で画像化してからGemini APIへ送信します。ローカルOCRを選んだ場合はPDFの埋め込みテキストを先に読み取り、必要に応じてTesseract.jsでOCRします。

抽出結果は登録前にプレビューで修正できます。日付・スタッフ名・開始時刻・終了時刻を確認し、本人に一致する行だけ登録してください。
