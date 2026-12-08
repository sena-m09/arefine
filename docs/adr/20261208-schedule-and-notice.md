# 定期実行し、提案は作業を始めるときに知らせる

- 日付：2026-12-08
- 状態：採用
- 経緯：#3・#15・#20

`arefine run` は launchd から定期実行し、失敗したときだけ macOS の通知を出す。提案は Claude Code の SessionStart hook でそのリポジトリで作業を始めるときに知らせ、利用者が `arefine ack` を実行するまで知らせ続ける。
