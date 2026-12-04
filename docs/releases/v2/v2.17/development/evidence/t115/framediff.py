"""Changed-pixel count between two captures, overall and in the logo region.

Usage: python framediff.py <a.png> <b.png>
The logo region is the top-left brand block of the installer sidebar (the
floating logo), as a fraction of the capture so it holds at any size.
"""

from __future__ import annotations

import json
import sys

from PIL import Image, ImageChops


def changed(a: Image.Image, b: Image.Image) -> int:
    diff = ImageChops.difference(a, b).convert("L").point(lambda v: 255 if v > 8 else 0)
    return sum(1 for v in diff.getdata() if v)


def main() -> int:
    a = Image.open(sys.argv[1]).convert("RGB")
    b = Image.open(sys.argv[2]).convert("RGB")
    w, h = a.size
    logo = (int(w * 0.02), int(h * 0.05), int(w * 0.11), int(h * 0.16))
    print(
        json.dumps(
            {
                "size": [w, h],
                "changedPixels": changed(a, b),
                "logoChangedPixels": changed(a.crop(logo), b.crop(logo)),
                "logoBox": logo,
            }
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
