# normalize はルールで絞ってから LLM に渡す

- 日付：2026-11-06
- 状態：採用
- 経緯：#2・#1

normalize の 1 段目はルールで、人間が打った発話と AskUserQuestion への回答を候補として取り出す。2 段目で LLM が候補から修正指示を選び、observation にする。
