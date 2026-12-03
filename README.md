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

## シフト表の読み取り

管理者が選んだ画像やPDFは、この端末の中だけで読み取ります。外部のAIには送信しません。PDFに文字データがある場合はそれを先に使い、ない場合は端末内の文字認識で読みます。

抽出結果は登録前にプレビューで修正できます。管理者はあらかじめスタッフIDと名前を登録します。読み取ったIDが登録IDと完全一致、または1文字違いなら、そのIDに紐づいた名前を表示します。読み取った名前と登録名が2文字以上そろっている行だけをOKにし、そのうち自分のスタッフIDの行を登録できます。

## Firestore の設定

デプロイ前に Firebase Console で Firestore データベースを作成し、このリポジトリの `firestore.rules` を反映してください。

```sh
npx firebase-tools deploy --only firestore:rules --project illit-7ecd4
```

不足枠募集の管理権限はルームごとに設定され、作成者が参加済みメンバーを管理者に指定できます。ユーザープロフィールの `adminMode` は権限判定に使用されません。ルール変更後は Pages のデプロイとは別に、上記コマンドで Firestore ルールを反映してください。

このアプリが使用するコレクションは `kawatte_users`、`kawatte_rooms`、`kawatte_members`、`kawatte_requests`、`kawatte_shifts` です。シフト表の読み取りはブラウザー内で完結し、PDFの埋め込みテキストを先に読み、必要なら文字認識を使います。
