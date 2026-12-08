# 提案を SessionStart hook で知らせ、arefine ack で既読にする

- 日付：2026-11-09
- 状態：採用
- 経緯：#15・#17

まだ読んでいない提案は、Claude Code のプラグインの SessionStart hook が、そのリポジトリで作業を始めたときに知らせる。既読にするのは利用者が `arefine ack` を実行したときだけにする。
