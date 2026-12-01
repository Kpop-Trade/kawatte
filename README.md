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

## Firestore の設定

デプロイ前に Firebase Console で Firestore データベースを作成し、このリポジトリの `firestore.rules` を反映してください。

```sh
npx firebase-tools deploy --only firestore:rules --project illit-7ecd4
```

不足枠募集の管理権限はルームごとに設定され、作成者が参加済みメンバーを管理者に指定できます。ユーザープロフィールの `adminMode` は権限判定に使用されません。ルール変更後は Pages のデプロイとは別に、上記コマンドで Firestore ルールを反映してください。

このアプリが使用するコレクションは `kawatte_users`、`kawatte_rooms`、`kawatte_requests`、`kawatte_shifts` です。シフト表の解析はブラウザー内で行い、ファイル自体はアップロードしません。PDF は埋め込みテキストを先に読み取り、文字がない場合はページ画像を OCR します。

シフト表は「日付・スタッフ名・開始時刻・終了時刻」を同じ行に含む形式を想定します。読み込み後に抽出結果を確認してから登録してください。
