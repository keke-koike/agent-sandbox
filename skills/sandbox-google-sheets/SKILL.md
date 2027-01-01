---
name: sandbox-google-sheets
description: 共通 VM から Google スプレッドシートを MCP で読み書きするときに使う。初回の OAuth 認証も案内する。
---

# Google Sheets MCP

ゲートウェイの Google Sheets ツールで依頼された操作を行う。Sheets ツールが OAuth を求めるか、`google_sheets_sign_in` だけが利用可能な場合は、ユーザーに Mac のブラウザで Google の同意画面を承認するよう伝え、`google_sheets_sign_in` を呼ぶ。認証が完了したら依頼された操作を再試行する。

同意待ちなら、同じ認証を待つためにツールをもう一度呼ぶ。まだ同意待ちなら、ユーザーがブラウザで承認したと伝えてから続ける。
