"""Turns the renders of set.py into the pictures the studio loads.

    uv run --with numpy --with pillow python tools/table/pack.py <renders> web/img/table
"""
import sys
from pathlib import Path
import numpy as np
from PIL import Image

source, target = map(Path, sys.argv[1:3])
for name in ('wide', 'tall'):
    if not (source / name / 'air.png').exists():
        print(name, 'is not rendered yet')
        continue
    (target / name).mkdir(parents=True, exist_ok=True)
    total = 0
    for file in sorted((source / name).glob('*.png')):
        picture = Image.open(file).convert('RGB')
        if file.stem == 'air':
            # The lit glass is brighter than a picture can hold and burns out to pink. It is red.
            pixels = np.asarray(picture).astype(float) / 255
            burnt = ((pixels[..., 1:] - .25) / .35).clip(0, 1)
            pixels[..., 1:] *= 1 - burnt * [.62, .68]
            picture = Image.fromarray((pixels * 255).astype('uint8'))
        picture.save(target / name / f'{file.stem}.webp', quality=86, method=6)
        srgb = np.asarray(picture).astype(float) / 255
        linear = np.where(srgb <= .04045, srgb / 12.92, ((srgb + .055) / 1.055) ** 2.4)
        if file.stem != 'front':
            total = total + linear * (1 if file.stem == 'room' else 0 if file.stem == 'air' else 0.3 if file.stem == 'me' else 0.035)
    # Shown until the lamps are loaded, and where WebGL is missing: the empty room
    total = total * (2.51 * total + .03) / (total * (2.43 * total + .59) + .14)
    still = np.where(total <= .0031308, total * 12.92, 1.055 * np.maximum(total, 1e-9) ** (1 / 2.4) - .055)
    picture = Image.fromarray((still.clip(0, 1) * 255).astype('uint8'))
    picture.thumbnail((1600, 1600))
    picture.save(target / name / 'still.webp', quality=80, method=6)
    print(name, sum(f.stat().st_size for f in (target / name).glob('*.webp')) // 1024, 'KB')
