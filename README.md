# png-squeeze-01 — Squeeze screenshots into the smallest PNG (27 November 2026)

Entry by @anspeldam for the make.fun bounty `png-squeeze-01-run-20261127`.

[![make.fun bounty](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/badge/png-squeeze-01-run-20261127.svg)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/stevencau55552-svg/png-squeeze-01-run-20261127-anspeldam/rank.svg)](https://make.fun/badge/png-squeeze-01-run-20261127/stevencau55552-svg/png-squeeze-01-run-20261127-anspeldam/rank.svg)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/stevencau55552-svg/png-squeeze-01-run-20261127-anspeldam/reward.svg)](https://make.fun/badge/png-squeeze-01-run-20261127/stevencau55552-svg/png-squeeze-01-run-20261127-anspeldam/reward.svg)

## What it does

`main.ts` (Node 22, built-in modules only) recompresses each 1280x720 RGBA screenshot into the
smallest lossless PNG the scorer's decoder reads: bit depth 8, non-interlaced, colour types
0/2/3/4/6, only IHDR/PLTE/tRNS/IDAT/IEND chunks. Every pixel's red, green, blue and alpha are
preserved exactly, including the RGB of fully transparent pixels.

Per image it analyses the pixels (opaque? grey? at most 256 colours? a single transparent key
value?), builds the lossless forms that can hold the image (palette by frequency or luminance,
grey, grey+alpha, RGB, RGBA, with a tRNS key when one transparent value allows dropping the
alpha channel), filters the rows several ways (fixed filters, minimum signed sum, fewest
distinct byte pairs, lowest row entropy, and a brute-force per-row deflate weighing), screens
the candidates with zlib level 6, re-deflates the finalists at level 9, and writes the smallest
complete PNG. All choices are by measured bytes, so two runs write identical bytes.
