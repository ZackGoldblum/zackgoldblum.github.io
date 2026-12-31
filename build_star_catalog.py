"""
Pack the naked-eye sky into src/assets/bright-stars.bin for the starfield.

Source: Yale Bright Star Catalogue, 5th ed. (Hoffleit & Warren 1991)
    http://tdc-www.harvard.edu/catalogs/bsc5.dat.gz

6 bytes per star, little-endian, brightest first:
    uint16  galactic longitude   0..65535 -> 0..360 deg
    int16   galactic latitude   +-32767   -> +-90 deg
    uint8   V magnitude          (V + 2) * 25
    int8    B-V colour index     (B-V) * 50

    python3 build_star_catalog.py path/to/bsc5.dat
"""

import struct
import sys

OUT = "src/assets/bright-stars.bin"

stars = []
for line in open(sys.argv[1], encoding="latin-1"):
    lon, lat, mag = line[90:96].strip(), line[96:102].strip(), line[102:107].strip()
    if not (lon and lat and mag):
        continue  # a few entries are novae or clusters with no position
    stars.append((float(mag), float(lon), float(lat), float(line[109:114].strip() or 0.4)))
stars.sort()

with open(OUT, "wb") as f:
    for mag, lon, lat, bv in stars:
        f.write(
            struct.pack(
                "<HhBb",
                round(lon / 360 * 65535),
                round(lat / 90 * 32767),
                min(255, round((mag + 2) * 25)),
                max(-128, min(127, round(bv * 50))),
            )
        )
print(f"{len(stars)} stars -> {OUT}; brightest {stars[0]}")
