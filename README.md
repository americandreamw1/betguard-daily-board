# BetGuard daily research board

Public, no-auth JSON feed for the BetGuard desktop app’s **Research Board**.

- `boards/YYYY-MM-DD.json` — board for that Eastern Time slate date
- `boards/latest.json` — copy of the most recently published board
- `schema/research-board.v1.json` — JSON Schema (`schemaVersion: 1`)

Raw URLs (CORS-open):

- https://raw.githubusercontent.com/americandreamw1/betguard-daily-board/main/boards/latest.json
- https://raw.githubusercontent.com/americandreamw1/betguard-daily-board/main/boards/2026-12-01.json

Publish from the BetGuard repo with `node scripts/publish-daily-board.mjs path/to/board.json`. See [DAILY-BOARD-FEED.md](https://github.com/americandreamw1/BetGuard/blob/master/docs/DAILY-BOARD-FEED.md) for the schema and the 2 AM routine steps.

## Suggestion ledger

- `ledger/YYYY-MM-DD.json`, `ledger/ledger.json`, `ledger/summary.json`: every board suggestion logged and graded from ESPN final box scores, with P/L. See [ledger/README.md](ledger/README.md).
- Grade yesterday and print the results line: `node scripts/ledger.mjs grade yesterday`

Educational only. Not betting advice. BetGuard does not place bets.
