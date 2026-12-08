# 定期実行を launchd で毎日動かす

- 日付：2026-11-06
- 状態：採用
- 経緯：#3・#14

`arefine run` は launchd から定期実行し、既定では 1 日 1 回動かす。plist は `arefine schedule` が書き出し、登録は利用者が `launchctl` で行う。
