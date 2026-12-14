# Suggestion ledger

Every suggestion the daily NBA research board makes is logged here and graded from ESPN's public final box scores. Real data only: no sample or demo entries ever go in this folder.

| File | What it holds |
| --- | --- |
| `ledger/YYYY-MM-DD.json` | One slate: every ranked prop as a **pick**, every suggested slip as a **parlay** (with legs), grades, actual stats, P/L |
| `ledger/ledger.json` | All days in one file (what the BetGuard app reads) |
| `ledger/summary.json` | Daily totals, running totals, all-time win rate / ROI, picks and parlays separate, plus `latestResultsLine` |
| `ledger/config.json` | Default stakes and assumed odds (`pickStake`, `parlayStake`, `defaultPickOdds`, `defaultParlayLegOdds`) |

Raw URLs (CORS-open): `https://raw.githubusercontent.com/americandreamw1/betguard-daily-board/main/ledger/summary.json` and `.../ledger/ledger.json`.

## Commands (from this repo, or set BOARD_REPO_DIR)

```bash
node scripts/ledger.mjs log boards/2026-12-15.json          # log a board (idempotent; never overwrites graded entries without --force)
node scripts/ledger.mjs grade yesterday                     # grade yesterday's ET slate, rebuild totals, commit + push, print results line
node scripts/ledger.mjs grade pending                       # grade every day not fully graded yet
node scripts/ledger.mjs grade 2026-12-13 --no-push          # one date, commit locally only (--no-commit to skip git)
node scripts/ledger.mjs grade pending --pick-stake 25 --parlay-stake 5   # stakes for this run (else config.json, else $10/$10)
node scripts/ledger.mjs line 2026-12-13                     # print that day's results line
node --test scripts/ledger.test.mjs                         # unit tests for grading + P/L math
```

## Rules implemented

**Picks.** Result from the player's final box-score stat vs the line: over the line wins a More, under wins a Less, exactly on the line is a **push**. **Void** = the player did not play (DNP, or not on the box score / inactive), the game was postponed / canceled / suspended, the stat cannot be mapped, or the player's team had no game that date. Games not final stay **pending** and are re-graded on the next run.

Stats: PTS, REB, AST, PRA, PR (P+R), PA (P+A), RA (R+A), 3PM, STL, BLK, BS (Blks+Stls), TO, FS (PrizePicks fantasy: PTS + 1.2 REB + 1.5 AST + 3 BLK + 3 STL − TO). Common aliases (`P+R+A`, `3PT`, `Blks+Stls`…) are normalized; anything else is void with a reason. Player names are matched accent-, punctuation- and suffix-insensitively (Jr., III…), then by team + last name + first initial.

**Odds.** If the board's reasons state a price for the picked side (e.g. `under -133`, `Over -140 / Under +107`, `-110/-120` read as over/under, `at -177`), that price is used and `oddsAssumed: false` with the quoted text in `oddsNote`. Otherwise **-119** (PrizePicks-style single pick) and `oddsAssumed: true`. A pick win pays stake × (decimal − 1); a loss is −stake; push/void 0.

**Parlays (slips).** Payouts are assumed (`oddsAssumed: true`) from PrizePicks standard tables (return including stake):

| Slip | Payout |
| --- | --- |
| Power 2 / 3 | 3x / 5x (all must hit) |
| Flex 3 | 3/3 2.25x, 2/3 1.25x |
| Flex 5 | 5/5 10x, 4/5 2x, 3/5 0.4x |
| Flex 6 | 6/6 25x, 5/6 2x, 4/6 0.4x |

Any other original type/size is graded as a standard parlay of −110 legs (all remaining legs must hit).

Pushed or void legs are **dropped** and the slip is graded on the next-lower table of the same type. Lower tables used only for those reductions (assumed): Power 4 10x, Power 5 20x, Power 6 37.5x; Flex 4 4/4 5x, 3/4 1.5x. A Flex reduced to 2 legs pays as a 2-pick Power (3x); a slip reduced to 1 leg is refunded (push); all legs dropped = void (refund). Standard parlays just drop the leg.

Parlay results: **win** = every remaining leg hit; **partial** = a Flex that missed a leg but still paid (e.g. 4/5 at 2x, or 3/5 at 0.4x); **loss** = paid nothing.

**Totals.** Per day and all-time, picks and parlays separately: W-L-P, voids, partials, pending, staked, P/L, win rate = wins / (wins + losses + partials), ROI = P/L / staked. Void entries are not counted as staked (refunded); pushes are staked with 0 P/L. Every entry stores `unitProfit` (P/L per $1), so the app recomputes any stake exactly.

**Backfill.** The Nov 30, 2026 chat board and the feed boards from Dec 1–13, 2026 were logged and graded after the fact on Dec 14, 2026 and carry `backfilled: true`. From Dec 14, 2026 on, boards are logged when published (before tip-off).

## Rules versions, tracks and stated payouts (added Dec 14, 2026)

- **rulesVersion** is on every day file and every entry. Everything logged so far, including the Dec 14 pending board, is `v1`. A board can set top-level `"rulesVersion": "v2-2026-12-14"`, or pass `--rules=<id>` to `ledger.mjs log` (the flag wins; else the board value; else an earlier log of that date; else `v1`). `summary.json` has `byRulesVersion` (picks and parlays separate) and `byOrigin` (`backfilled` vs `live`, main track).
- **track** is on every entry: `main` (default, all existing entries) or `hr80`, the **80% Board**: 2–4 high-probability picks a night on easy lines (Goblins / alts) at lower payouts. Boards carry it in an optional `hr80` section (`ranked` and `slips` in the same shape, plus `rulesVersion`, default `hr80-2026-12-14`). Its entries get ids `DATE-hNN` / `DATE-hsN`. `summary.json` → `byTrack.main` and `byTrack.hr80`: hit rate, P/L, ROI and `breakEven`. `allTime`, `days[].picks/parlays` and `runningProfit` stay main-track; `days[].byTrack` has each track per day.
- **Per-entry prices.** A pick can state `odds` (American) or `payout` (decimal multiplier incl. stake); those are used as stated (`oddsAssumed: false`). A slip can state `payout`: a number = all-or-nothing multiplier (e.g. `6`), or an object of hits → multiplier (e.g. `{"3": 2.25, "2": 1.25}`). If a stated-payout slip loses a leg to a push/void, it falls back to the PrizePicks standard table at the lower count (assumed). A Goblin pick with no stated price is assumed at **-250** (`config.json` → `defaultGoblinPickOdds`). A Goblin/Demon slip with no stated payout is graded on the standard table and flagged in its description, because the real payout is lower. The publisher requires a stated `payout` on every `hr80` slip.
- **Break-even.** Picks: 1 / decimal odds, averaged over the track. Slips: the per-leg hit rate at which the payout table breaks even (independent legs), averaged. Compare it with `winRate` (picks) and `legHitRate` (slips).
- **Chat-sourced boards.** `node scripts/ledger.mjs log ledger/chat-boards/DATE.json --source=chat` logs a board that was delivered in chat but never published, exactly as written (`source: "chat"`, always `backfilled: true`). Nov 30, 2026 is one: its slips state 6x (3-pick Power) and 20x (5-pick Power) and are graded at those payouts.
- Only real logged suggestions go in `ledger/`. Simulated backtests never do.
