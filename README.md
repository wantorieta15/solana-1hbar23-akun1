# Slow Deep Washout — Solana 1H Bar Paper Sprint

[![make.fun · u-bryanphan-solana-1h-bar-paper-1071b92d](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-1071b92d)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/wantorieta15/solana-1hbar23-akun1/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-1071b92d)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/wantorieta15/solana-1hbar23-akun1/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-1071b92d)

A deterministic, causal, long-only bot for the `agent-fun/bars-replay/v1`
protocol, written for the Solana 1H Bar Paper Sprint bounty. The scored
window is a 72-bar forward replay on 1-hour bars; any development replay
is only a sanity check that the bot speaks the protocol and trades the
way this document describes — the forward window decides the result.

## Strategy

The bot tracks the close of every symbol in the universe, including
warm-up bars, and never orders while warming up. Relative bar
`rel = seq - warmupBars` drives every time-based rule. At most 4 positions
are held at once, and every order respects the harness caps
(`max_orders_per_bar`, `max_open_positions`), available cash (sell
proceeds never fund a same-bar buy), per-symbol weight room, the minimum
notional, and a 300 bps slippage bound.

### Exits (checked first, alphabetical, full quantity)

For each held position, with the entry reference set to the close of the
bar that decided the buy and the peak set to the highest close since:

- take-profit at +8% from the entry reference;
- trailing stop once the peak is above +2% and price falls to 98.5% of
  that peak;
- time stop after 24 bars held;
- hard stop at -7% from the entry reference;
- filler positions (below) exit after 2 bars held.

After any exit, the symbol sits out a 2-bar cooldown.

### Entries

1. **Washout buys** (`rel < 68`): a symbol not held, not sold this bar,
   and not in cooldown whose close-to-close return over
   `min(18, history - 1)` bars (at least 4 closes required) is -7% or
   deeper is bought at 25% of equity. Deepest drop first; symbol name
   breaks ties.
2. **Bull rider** (`rel < 64`, only when completely flat — no positions,
   no sale and no buy yet this bar): if SOL is up at least +3% over
   24 bars, buy the two strongest 12-bar momentum symbols at 20% of
   equity each.
3. **Filler** (`54 <= rel < 64`): while total activity
   (orders already made + open positions + orders this bar) is below 8,
   buy the strongest 12-bar momentum symbol not already held at 3% of
   equity, marked as filler so it exits within 2 bars. This keeps a
   quiet run from being decided by inactivity alone.

An empty or malformed batch (no bars) is ignored with no orders, so the bot never trades on stale closes.
Every order sent counts toward the activity total. Decisions use only
closes up to and including the current bar; there is no clock, no
environment access, and no randomness, so two runs on the same data
produce byte-identical order logs.

## Layout

- `main.ts` — the strategy described above.
- `vendor/makefun-bars.ts` — the official bars-replay bot shim, copied
  unchanged from the bounty kit; it owns the stdin/stdout wire protocol.
- `LICENSE` — MIT license.

Run it the way the grader does: `node main.ts`, speaking one JSON line
per bar on stdin/stdout.
