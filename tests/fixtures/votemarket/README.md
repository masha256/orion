# Votemarket v2 claim fixtures (R7, RET-367)

Captured by the controller on 2026-12-24 (15:41-15:45Z) from Alchemy RPC (Arbitrum 42161, Base 8453, Ethereum 1) with a
throwaway probe (deleted). Read by the `chain.event_sum` tests (Task 4) with no network. USD in this file is **DEV-ONLY**
(coins.llama.fi `/prices/historical`, 12:00Z of each day); token amounts, blocks and state are on-chain reads.

## Format (one file per chain-day)

- `blocks`: `s` = first block with timestamp >= D 00:00Z, `e` = first block >= D+1 00:00Z (`s_ts`/`e_ts` their timestamps). The
  day is `[s, e)`; logs were read over `[s, e-1]` with one `eth_getLogs` (address = `contracts`, topic0 = Claim).
- `logs`: every `Claim` (topic0 `0x318e0a24...e986`) log, `blockNumber` decimal string, sorted by (block, logIndex). Every log has
  3 topics and 96 data bytes. `block_timestamps`: `eth_getBlockByNumber` of every claim block (equal to Alchemy's `blockTimestamp`).
- `campaigns` (`<contract>|<id>`), `native_tokens`, `periods` (`<contract>|<id>|<epoch>`): read at block `e-1` on the market chain.
  `getCampaign` returned 11 words for every campaign on both contracts; `getPeriodPerCampaign` 4 words.
- `eth_epoch_blocks`: first Ethereum block >= the epoch timestamp. `ve_balances` (`<account>|<epoch>`): veCRV `balanceOfAt(account,
  eth_epoch_block)`, read at the Ethereum head named in `_source`.
- `expected`: computed from the file alone. Token map = static map first (Arbitrum USDC, Arbitrum CRV, Base USDC, Base frxUSD), else
  `nativeTokens`. `by_eth_ref` = claims not by Convex `0x989aeb4d...ad80` and not by a zero-veCRV account; `excluded_convex` = Convex's
  claims (net only); `over_budget` = (contract, id, epoch) whose day gross (amount + fee) > 1.01 x `rewardPerPeriod`. All four days: no
  unmapped token, no zero-veCRV account, nothing over budget.
- `old-5e5c-sample.json` has an extra `aux` block that the adapter never reads: `getCampaign(95|96)` on `0x8c2c` at the same block
  (the 0x5e5c claims that day are campaigns 95 and 96; on 0x8c2c the same ids are other campaigns paying another token, chainId 146),
  for the Review Focus 3 test.

## Files

| file | chain | day | blocks [s, e) | state block | claims | contracts with claims | size | RPC calls |
|---|---|---|---|---|---|---|---|---|
| `arb-2026-12-17.json` | 42161 | 2026-12-17 | [533,991,688, 534,305,759) | 534,305,758 | 169 | 0x8c2c: 169 | 147 KB | 116 |
| `arb-2026-12-18.json` | 42161 | 2026-12-18 | [534,305,759, 534,615,589) | 534,615,588 | 7 | 0x8c2c: 7 | 9 KB | 145 |
| `base-2026-07-16.json` | 8453 | 2026-07-16 | [48,685,327, 48,728,527) | 48,728,526 | 6 | 0x8c2c: 6 | 7 KB | 38 |
| `old-5e5c-sample.json` | 42161 | 2026-07-16 | [484,276,814, 484,622,260) | 484,622,259 | 167 | 0x8c2c: 164, 0x5e5c: 3 | 146 KB | 177 |

`old-5e5c-sample.json` is the full 2026-07-16 Arbitrum day of both contracts (3 claims on `0x5e5c`: campaigns 95/96, reward pCJPY
`0x3d3f...0d60` -> CJPY; 164 on `0x8c2c`). 12-17 and 12-18 have no `0x5e5c` claim (its last event in the scoping window was block
507,481,018). `base-2026-07-16.json` and `old-5e5c-sample.json` are the same UTC day, for a two-chain day test.
The 12-18 call count includes ~100 wasted block-search calls (a wrong anchor timestamp, fixed before the other captures).
Task 1 in total (captures, Base span probe, token/pool verification, price-ref measurement): 2,071 RPC calls (Ethereum 1,856,
Arbitrum 184, Base 31), at <= 8 req/s.

## Base log_range

Measured 2026-12-24 on the Alchemy Base key, `eth_getLogs` address `0x8c2c...14d9`, topic0 Claim: a **1,000,000**-block span was
accepted both over blocks 47,728,528-48,728,527 (2026-06/07, 29 logs, 392 ms) and ending at the head (0 logs); 2,000,000 was
accepted too (80 logs). **Base `log_range: 1000000`.** (A full 2 s-era Base day is 43,200 blocks; one call per day either way.)

## Expected USD per day (DEV-ONLY prices, 12:00Z)

"Orion-priced" = the refs priced after R7: CRV, CVX, crvUSD plus the ten new refs (USDC, USDT, DOLA, WFRAX, YB, ALCX, USG, frxUSD,
SDT, OUSD). Other tokens (USD3, CJPY, FXN, evaUSDT, OETH, avUSD, SPELL) are skipped by the adapter and listed, never imputed.

| file | net USD (Orion-priced) | fee USD (Orion-priced) | Convex excluded USD (Orion-priced) | net USD unpriced tail | net USD all tokens | fee all | Convex all |
|---|---|---|---|---|---|---|---|
| `arb-2026-12-17.json` | 36,562.11 | 1,523.42 | 49,477.02 | 3,714.74 | 40,276.84 | 1,678.20 | 49,646.79 |
| `arb-2026-12-18.json` | 947.35 | 39.47 | 0.00 | 0.00 | 947.35 | 39.47 | 0.00 |
| `base-2026-07-16.json` | 2,087.62 | 86.98 | 3,968.28 | 0.00 | 2,087.62 | 86.98 | 3,968.28 |
| `old-5e5c-sample.json` | 63,741.32 | 2,655.89 | 46,007.36 | 1,628.71 | 65,370.02 | 2,723.75 | 46,194.23 |

Per ref (decimals read on Ethereum; price DEV-ONLY):

### `arb-2026-12-17.json` (price at 2026-12-17T12:00Z)

| symbol | Ethereum ref | decimals | DEV-ONLY USD | claims | net raw | net USD | fee raw | fee USD | Convex claims | Convex net raw | Convex USD | Orion-priced |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| USDC | `0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48` | 6 | 0.999562 | 47 | 19655543467 | 19,646.94 | 818980954 | 818.62 | 16 | 24903379250 | 24,892.48 | yes |
| WFRAX | `0x04acaf8d2865c0714f79da09645c13fd2888977f` | 18 | 0.354803 | 14 | 15585382174942532784051 | 5,529.74 | 649390923955938865996 | 230.41 | 13 | 36419298632951813386542 | 12,921.66 | yes |
| CRV | `0xd533a949740bb3306d119cc777fa900ba034cd52` | 18 | 0.129446 | 3 | 8613295113793570165831 | 1,114.95 | 358887296408065423575 | 46.46 | 4 | 45834101938905825240310 | 5,933.03 | yes |
| USG | `0xb1c2db5d6ca03fce73dbd304d320bf76c55ae1b1` | 18 | 0.9926 | 8 | 2380646769048469150800 | 2,363.03 | 99193615377019547947 | 98.46 | 3 | 2176158610828111830590 | 2,160.06 | yes |
| YB | `0x01791f726b4103694969820be083196cc7c045ff` | 18 | 0.0594796 | 13 | 74211420257806505900800 | 4,414.06 | 3092142510741937745861 | 183.92 | 0 | 0 | 0.00 | yes |
| DOLA | `0x865377367054516e17014ccded1e7d814edc9ce4` | 18 | 0.990916 | 9 | 938928919530256128418 | 930.40 | 39122038313760672013 | 38.77 | 3 | 2297526002238076127030 | 2,276.66 | yes |
| ALCX | `0xdbdb4d16eda451d0503b854cf79d55697f90c8df` | 18 | 1.40874 | 9 | 1390102439408105097076 | 1,958.30 | 57920934975337712374 | 81.60 | 2 | 327159937125232932132 | 460.88 | yes |
| USD3 | `0x056b269eb1f75477a8666ae8c7fe01b64dd55ecc` | 6 | 1.19627 | 1 | 2013190640 | 2,408.32 | 83882943 | 100.35 | 0 | 0 | 0.00 | no |
| SDT | `0x73968b9a57c6e53d41345fd57a6e6ae27d6cdb2f` | 18 | 0.0593276 | 3 | 4992533515968337494841 | 296.19 | 208022229832014062284 | 12.34 | 1 | 13392228870243548957435 | 794.53 | yes |
| FXN | `0x365accfca291e7d3914637abf1f7635db165bb09` | 18 | 10.797 | 1 | 40799999999999402551 | 440.52 | 1699999999999975106 | 18.35 | 0 | 0 | 0.00 | no |
| avUSD | `0xf4c13d631450de6b12a19829e37c8e2826891dc4` | 18 | 0.999262 | 4 | 339256970930063199956 | 339.01 | 14135707122085966663 | 14.13 | 0 | 0 | 0.00 | no |
| OETH | `0x856c4efb76c1d1ae02e20ceb03a2a6a08b0b8dc3` | 18 | 1432.05 | 1 | 123103662806785500 | 176.29 | 5129319283616062 | 7.35 | 1 | 104377368869709506 | 149.47 | no |
| CVX | `0x4e3fbd56cd56c3e72c1403e103b45db9da5b9d2b` | 18 | 0.862 | 5 | 357876362794826452264 | 308.49 | 14911515116451102175 | 12.85 | 0 | 0 | 0.00 | yes |
| evaUSDT | `0x501ebf66d76a96d4fb26ccead42957653e16b8b8` | 6 | 1.00128 | 2 | 211332516 | 211.60 | 8805520 | 8.82 | 2 | 20271338 | 20.30 | no |
| CJPY | `0x1cfa5641c01406ab8ac350ded7d735ec41298372` | 18 | 0.00522023 | 2 | 26626413920717676003552 | 139.00 | 1109433913363236500147 | 5.79 | 0 | 0 | 0.00 | no |
| OUSD | `0x2a8e1e676ec238d8a992307b495b45b3feaa5e86` | 18 | 0.999563 | 0 | 0 | 0.00 | 0 | 0.00 | 2 | 37732313051358543306 | 37.72 | yes |

### `arb-2026-12-18.json` (price at 2026-12-18T12:00Z)

| symbol | Ethereum ref | decimals | DEV-ONLY USD | claims | net raw | net USD | fee raw | fee USD | Convex claims | Convex net raw | Convex USD | Orion-priced |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| CRV | `0xd533a949740bb3306d119cc777fa900ba034cd52` | 18 | 0.12855 | 6 | 7284630091257946238412 | 936.44 | 303526253802414426598 | 39.02 | 0 | 0 | 0.00 | yes |
| USDC | `0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48` | 6 | 0.999522 | 1 | 10910934 | 10.91 | 454622 | 0.45 | 0 | 0 | 0.00 | yes |

### `base-2026-07-16.json` (price at 2026-07-16T12:00Z)

| symbol | Ethereum ref | decimals | DEV-ONLY USD | claims | net raw | net USD | fee raw | fee USD | Convex claims | Convex net raw | Convex USD | Orion-priced |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| USDC | `0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48` | 6 | 0.999901 | 1 | 1082733895 | 1,082.63 | 45113912 | 45.11 | 1 | 3628811896 | 3,628.45 | yes |
| frxUSD | `0xcacd6fd266af91b8aed52accc382b4e165586e29` | 18 | 0.999618 | 3 | 1005378587963136549239 | 1,004.99 | 41890774498464022884 | 41.87 | 1 | 339952241846160610718 | 339.82 | yes |

### `old-5e5c-sample.json` (price at 2026-07-16T12:00Z)

| symbol | Ethereum ref | decimals | DEV-ONLY USD | claims | net raw | net USD | fee raw | fee USD | Convex claims | Convex net raw | Convex USD | Orion-priced |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| USDC | `0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48` | 6 | 0.999901 | 52 | 31710036762 | 31,706.91 | 1321251508 | 1,321.12 | 14 | 30167057803 | 30,164.08 | yes |
| DOLA | `0x865377367054516e17014ccded1e7d814edc9ce4` | 18 | 0.99372 | 3 | 8358803350897335432698 | 8,306.31 | 348283472954055643028 | 346.10 | 1 | 8202034555242334037390 | 8,150.52 | yes |
| CRV | `0xd533a949740bb3306d119cc777fa900ba034cd52` | 18 | 0.213213 | 4 | 18975171514222521476858 | 4,045.75 | 790632146425938394867 | 168.57 | 2 | 25367213291445386449161 | 5,408.62 | yes |
| YB | `0x01791f726b4103694969820be083196cc7c045ff` | 18 | 0.0741041 | 15 | 107315354370418896309313 | 7,952.51 | 4471473098767454012881 | 331.35 | 0 | 0 | 0.00 | yes |
| frxUSD | `0xcacd6fd266af91b8aed52accc382b4e165586e29` | 18 | 0.999618 | 26 | 7689858331526624959063 | 7,686.92 | 320410763813609373281 | 320.29 | 0 | 0 | 0.00 | yes |
| WFRAX | `0x04acaf8d2865c0714f79da09645c13fd2888977f` | 18 | 0.261865 | 17 | 10445849283512855153688 | 2,735.40 | 435243720146368964729 | 113.98 | 4 | 4671776587317195016864 | 1,223.37 | yes |
| avUSD | `0xf4c13d631450de6b12a19829e37c8e2826891dc4` | 18 | 0.99982 | 3 | 1027502848195599389256 | 1,027.32 | 42812618674816641218 | 42.80 | 1 | 186900102630979137290 | 186.87 | no |
| SDT | `0x73968b9a57c6e53d41345fd57a6e6ae27d6cdb2f` | 18 | 0.092721 | 2 | 2326230385351029210385 | 215.69 | 96926266056292883765 | 8.99 | 1 | 9130188541117965537763 | 846.56 | yes |
| OUSD | `0x2a8e1e676ec238d8a992307b495b45b3feaa5e86` | 18 | 0.997838 | 10 | 512781057274612880881 | 511.67 | 21365877386442203365 | 21.32 | 1 | 214666976049934546836 | 214.20 | yes |
| CVX | `0x4e3fbd56cd56c3e72c1403e103b45db9da5b9d2b` | 18 | 1.25285 | 2 | 463069923146212563439 | 580.16 | 19294580131092190143 | 24.17 | 0 | 0 | 0.00 | yes |
| CJPY | `0x1cfa5641c01406ab8ac350ded7d735ec41298372` | 18 | 0.00465944 | 3 | 63283365325835123120099 | 294.87 | 2636806888576463463336 | 12.29 | 0 | 0 | 0.00 | no |
| OETH | `0x856c4efb76c1d1ae02e20ceb03a2a6a08b0b8dc3` | 18 | 1925.43 | 2 | 109304760659658768 | 210.46 | 4554365027485781 | 8.77 | 0 | 0 | 0.00 | no |
| SPELL | `0x090185f2135308bad17527004364ebcc2d37e5f6` | 18 | 8.68007e-05 | 4 | 1106715542467566018571546 | 96.06 | 46113147602815250773812 | 4.00 | 0 | 0 | 0.00 | no |

## Verifications made during capture

- Static map tokens (code + `symbol()` + `decimals()` at the head): Arbitrum `0xaf88...5831` USDC/6 (1,852 B), Arbitrum `0x11cd...4978`
  CRV/18 (760 B, `l1Address()` = `0xd533...cd52`), Base `0x8335...2913` USDC/6 (1,852 B), Base `0xe502...b0b6` frxUSD/18 (1,945 B).
  `nativeTokens()` answers zero for all four (so the static map is required). TokenFactory `0x9600...345e` has code (8,411 B) on both chains.
- Every Ethereum ref named in the fixtures was read on Ethereum (`symbol`/`decimals`): USDC 6, USDT 6, USD3 6, evaUSDT 6, all others 18.
- `0x5e5c` uses the same `Claim` ABI (3 topics, 96 data bytes, the fee ~4% of gross) and the same 11-word `getCampaign` layout
  (campaign 95: chainId 1, gauge `0xa5dc...d207`, manager `0x153d...bc01`, rewardToken pCJPY, 80 periods, hook 0x0).
- Campaign `chainId` is not always 1: on `0x8c2c`, ids 95/96 are chainId 146 campaigns (see `aux`).
