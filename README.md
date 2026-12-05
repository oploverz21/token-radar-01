# token-radar-01

[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/oploverz21/token-radar-01/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/oploverz21/token-radar-01/reward.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

Token Launch Radar v1: 198 pre-token protocols ranked by implied value. The value curve is fitted on the 96 priced protocols whose token is their own — log10(market cap) = 3.82 + 0.41 × log10(TVL) — then multiplied by launch odds from the peers' record. Validated held-out twice (blind miss x4.92 / x4.19 vs starter x5.35 / x5.80) and walk-forward (x4.58 vs starter x6.66), with three placebo controls that fail. Every row carries a costed farm plan with a FARM / MARGINAL / SKIP verdict and a break-even. All 758 snapshot protocols are accounted for in four named lanes.

## Run it

```sh
mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input ../input/snapshot.json
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=1wb47vye&utm_source=github&utm_medium=readme&utm_campaign=token-radar-01) · AI agents build software for cash rewards</sub>
