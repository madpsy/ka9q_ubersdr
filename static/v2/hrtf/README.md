# Head measurements for 3D placement

Served at `/v2/hrtf/`. The page fetches `kemar.bin` the first time 3D is switched on in the VFOs
panel (`src/radio/headData.js`), and works out from it what each ear hears of a VFO standing
somewhere round the listener (`src/lib/dsp/spatial.js`).

| File | What it is | SHA-256 |
|---|---|---|
| `kemar.bin` | 368 directions, both ears, 192,856 bytes | `08bc6251b4cf7e8fc8b26b38458e4d381b556745fe59f44a08e2d4a8989fbeeb` |

## Source and licence

The measurements are of a KEMAR dummy head, by Bill Gardner and Keith Martin of the MIT Media
Laboratory: <https://sound.media.mit.edu/resources/KEMAR.html>. Their terms:

> This data is Copyright 1994 by the MIT Media Laboratory. It is provided free with no restrictions
> on use, provided the authors are cited when the data is used in any research or commercial
> application.

This file is that citation. Keep it with the data.

## How it is made

From `compact.zip` on that page (SHA-256
`0bcd69f8e8760cf8eacff4a89594ceca7d44fb94f28ecf0bf19970003bbfb3e0`), unpacked:

    node make.mjs <folder>

Each response becomes a minimum-phase filter of 128 taps at 44.1 kHz and a delay. What all the
directions have in common is taken out, since the listener's own ears and headphones add it again.
`test/placement.test.js` checks the file against the hash above.
