# PNG Squeeze

[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/JohnyKucel/w2-png-squeeze-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/JohnyKucel/w2-png-squeeze-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

Lossless PNG re-encoder for make.fun's [Squeeze screenshots into the smallest PNG, 27 November 2026](https://make.fun/bounty/png-squeeze-01-run-20261127) bounty ($100 in USDC). One program rewrites each 1280x720 RGBA screenshot as a PNG in as few bytes as possible, pixel-exact including fully transparent pixels.

## How it works

- Decodes the input PNG (bit depth 8, colour types 0/2/3/4/6) to RGBA and picks the smallest lossless colour form per image: palette (colour type 3, with tRNS when any alpha is below 255) when there are at most 256 unique colours, grey (type 0) or grey+alpha (type 4) when R=G=B everywhere, RGB (type 2) when opaque, RGBA (type 6) otherwise.
- Palette entries are ordered by a greedy nearest-neighbour walk in RGBA space starting from the most frequent colour, so neighbouring pixels get close indices and filters stay small.
- Per-row filter search: every row tries all five PNG filters, first by minimum sum of absolute residual, then re-picked twice by an entropy cost estimated from the byte frequencies of the filtered stream.
- Custom DEFLATE encoder written from scratch: lazy-matching LZ77 with hash chains, block splitting at 256 KiB with per-block dynamic, fixed or stored Huffman coding (length-limited Huffman with zlib-style overflow repair). The result is compared against Node zlib level 9 (default and filtered strategies) on the same filtered stream and the smallest wins.
- Output is a single-IDAT PNG with only IHDR, PLTE, tRNS, IDAT and IEND chunks, bit depth 8, non-interlaced. Deterministic: two runs on the same input produce identical bytes.

## Run

The grader runs `node /bot/main.ts` with `MAKEFUN_INPUT_DIR` and `MAKEFUN_OUTPUT_DIR` set. Locally:

```sh
node main.ts <input-dir> <output-dir>
```

Every `*.png` in the input directory is re-encoded to the output directory under the same name. Node 22+, no dependencies, nothing installed.

## Local benchmark

Eight generated 1280x720 test screenshots (two each of flat, rich colour, transparent background and grey themes), each input a 3,687,743-byte stored PNG:

| theme | input | output | vs Paeth + zlib-9 baseline |
| --- | --- | --- | --- |
| flat | 3,687,743 | 2,809 | 0.40x |
| rich colour | 3,687,743 | 685,341 | 0.86x |
| transparent | 3,687,743 | 2,341 | 0.36x |
| grey | 3,687,743 | 5,450 | 0.49x |
| flat | 3,687,743 | 2,844 | 0.41x |
| rich colour | 3,687,743 | 684,738 | 0.86x |
| transparent | 3,687,743 | 2,260 | 0.35x |
| grey | 3,687,743 | 5,591 | 0.50x |

Total: 29,501,944 bytes in, 1,391,374 out (0.047x of stored, 0.849x of the Paeth + zlib-9 baseline, 0.601x of Paeth + fixed Huffman). All eight outputs verified lossless by pixel-for-pixel decode comparison, and two runs produce byte-identical outputs. Full set runs in about 10 seconds on one CPU, inside the 60-second budget for eight instances.

## License

MIT. See [LICENSE](LICENSE).
