# png-squeeze — squeeze screenshots into the smallest PNG

One program, `main.ts`, answers a whole set of 8 screenshots in one run:
it reads each `/input/<id>/image.png` (1280×720 RGBA, stored PNG) and writes
a lossless re-encoding to `/output/<id>/image.png`, as small as it can.

## How it works

1. **Decode** the stored input PNG to RGBA (own decoder: chunk parsing,
   zlib inflate, all five PNG un-filters, palette/tRNS expansion).
2. **Analyse** the image: opaque? grey? how many distinct colours (≤ 256)?
   a single fully-transparent key colour?
3. **Build every lossless form** that can hold it:
   - palette (colour type 3) when ≤ 256 colours, in count order and in
     luminance order, transparent entries first so tRNS stays short;
   - grey / grey+alpha / RGB / RGBA (types 0/4/2/6), with a tRNS key
     instead of an alpha channel when the image allows it.
4. **Filter, once per form:** one pass computes all five PNG filters per
   row and, fused into the same loops, each row's minimum-sum cost and
   distinct-adjacent-pair count. That yields the four fixed filterings
   (0, 1, 2, 4) plus a minimum-sum-adaptive and a pairs-adaptive filtering.
5. **Screen** the candidates (filter 0, the fixed filter with the lowest
   total minimum-sum, minimum-sum-adaptive, pairs-adaptive) with zlib
   level 6 and keep the smallest including PLTE/tRNS chunk overhead.
6. **Brute force, grey only:** when the winning form is grey (colour
   type 0), each row is also tried under all five filters and kept under
   the one whose row compresses smallest at zlib level 4 after the
   32 KiB written before it as a dictionary. Adopted only when its
   level-6 size beats the screen's winner.
7. **Final:** the winner is re-compressed at zlib level 9 (memory level 8)
   under the default and the filtered strategies; the smallest stream
   wins. The PNG holds only IHDR, PLTE, tRNS, one IDAT, IEND.

## Determinism and budget

- No clock, no environment value, no randomness is read as a source of
  variation: the same input always produces the same output bytes
  (verified: two runs over the practice set are byte-identical).
- Fixed work per image, no time-based cut-offs: about 7 s of CPU for a
  set of 8 on this machine, inside the 60 s wall budget.
- Node 22, built-in modules only (`node:fs`, `node:path`, `node:zlib`),
  no network, nothing installed.

## Run

```sh
node main.ts
# or, with explicit directories (as the local grader does):
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

## Local results (practice set, kit scorer)

| instance | theme | bytes | points (of 1000) |
|----------|-------|-------|------------------|
| i001 | flat  | 12,496  | 718.370 |
| i002 | rich  | 51,852  | 705.539 |
| i003 | alpha | 106,527 | 675.101 |
| i004 | grey  | 105,605 | 696.318 |
| i005 | flat  | 16,552  | 742.251 |
| i006 | rich  | 178,629 | 690.649 |
| i007 | alpha | 60,935  | 701.404 |
| i008 | grey  | 24,897  | 714.158 |
| **total score** | | | **705,474** |

House baseline (fixed-paeth 1.0.0) on the same set: **420,399**.
All 8 instances answered exactly (`passed: 1, answered: 8`).

## Licence

MIT — see `LICENSE`.
