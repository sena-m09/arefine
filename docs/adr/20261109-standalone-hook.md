# SessionStart hook はコアを読み込まずに単体で動かす

- 日付：2026-11-09
- 状態：採用
- 経緯：#15・#17

SessionStart hook は、依存のない単体の TypeScript で書き、`packages/core` を読み込まない。
