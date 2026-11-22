#!/usr/bin/env python3
"""Generate wallet artwork from the supplied transparent symbol and lockup PNGs.

Run with Python 3 and Pillow. Pass the transparent symbol and optionally a lockup
to regenerate the splash and shared in-app mark.
"""

import argparse
import base64
from pathlib import Path

from PIL import Image, ImageDraw, ImageEnhance

ROOT = Path(__file__).resolve().parents[1]
PUBLIC = ROOT / 'public'
RES = ROOT / 'android/app/src/main/res'
BACKGROUND = '#080F1A'
DENSITIES = {'mdpi': 1, 'hdpi': 1.5, 'xhdpi': 2, 'xxhdpi': 3, 'xxxhdpi': 4}
SPLASH_SIZES = {'mdpi': (480, 320), 'hdpi': (800, 480), 'xhdpi': (1280, 720),
                'xxhdpi': (1600, 960), 'xxxhdpi': (1920, 1280)}


def load_artwork(path):
    with Image.open(path) as source:
        artwork = source.convert('RGBA')
    return artwork.crop(artwork.getchannel('A').getbbox())


def center(artwork, size, bounds, background=None):
    tile = Image.new('RGBA', size, background)
    resized = artwork.copy()
    resized.thumbnail(bounds, Image.Resampling.LANCZOS)
    tile.alpha_composite(resized, ((size[0] - resized.width) // 2, (size[1] - resized.height) // 2))
    return tile


def badge(artwork, size, shape, scale):
    edge = size * 4
    dimensions = (edge, edge)
    extent = round(edge * scale)
    image = center(artwork, dimensions, (extent, extent), BACKGROUND)
    if shape != 'square':
        mask = Image.new('L', dimensions)
        draw = ImageDraw.Draw(mask)
        if shape == 'round':
            draw.ellipse((0, 0, edge - 1, edge - 1), fill=255)
        else:
            draw.rounded_rectangle((0, 0, edge - 1, edge - 1), radius=round(edge * 0.21), fill=255)
        image.putalpha(mask)
    return image.resize((size, size), Image.Resampling.LANCZOS)


def save(image, path):
    path.parent.mkdir(parents=True, exist_ok=True)
    image.save(path, optimize=True)


def generate_icons(symbol):
    # Lift the blue ribbon on dark browser toolbars without changing the mark's silhouette.
    small_symbol = ImageEnhance.Color(symbol).enhance(0.87)
    small_symbol = ImageEnhance.Brightness(small_symbol).enhance(1.16)
    small_symbol.putalpha(symbol.getchannel('A'))
    for size in (16, 32, 48, 128, 192, 512):
        small = size <= 48
        save(badge(small_symbol if small else symbol, size, 'rounded', 0.89 if small else 0.82),
             PUBLIC / f'icons/pdao-{size}.png')
    save(badge(symbol, 180, 'square', 0.75), PUBLIC / 'icons/pdao-apple-180.png')
    save(badge(symbol, 512, 'square', 0.68), PUBLIC / 'icons/pdao-maskable-512.png')
    save(badge(symbol, 512, 'square', 0.75), ROOT / 'fastlane/metadata/android/en-US/images/icon.png')

    # Embed the raster source so favicon.svg renders as a standalone image.
    favicon = base64.b64encode((PUBLIC / 'icons/pdao-48.png').read_bytes()).decode('ascii')
    (PUBLIC / 'favicon.svg').write_text(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48">\n'
        f'  <image width="48" height="48" href="data:image/png;base64,{favicon}"/>\n'
        '</svg>\n', encoding='utf-8',
    )

    for density, multiplier in DENSITIES.items():
        launcher = RES / f'mipmap-{density}'
        size = round(48 * multiplier)
        save(badge(small_symbol, size, 'rounded', 0.84), launcher / 'ic_launcher.png')
        save(badge(small_symbol, size, 'round', 0.80), launcher / 'ic_launcher_round.png')
        canvas = round(108 * multiplier)
        extent = round(60 * multiplier)
        foreground = center(small_symbol, (canvas, canvas), (extent, extent))
        save(foreground, launcher / 'ic_launcher_foreground.png')
        monochrome = Image.new('RGBA', foreground.size, 'white')
        monochrome.putalpha(foreground.getchannel('A'))
        save(monochrome, launcher / 'ic_launcher_monochrome.png')


def generate_splashes(symbol, lockup):
    save(center(symbol, (256, 256), (240, 240)), PUBLIC / 'assets/private-dao-mark.png')
    for density, landscape in SPLASH_SIZES.items():
        for orientation, dimensions in (('land', landscape), ('port', landscape[::-1])):
            limit = round(min(dimensions) * 0.63)
            splash = center(lockup, dimensions, (limit, limit), BACKGROUND).convert('RGB')
            save(splash, RES / f'drawable-{orientation}-{density}/splash.png')
    fallback = center(lockup, (480, 320), (202, 202), BACKGROUND).convert('RGB')
    save(fallback, RES / 'drawable/splash.png')
    # A 288dp splash drawable is masked to the centered 192dp circle.
    save(center(symbol, (576, 576), (328, 328)), RES / 'drawable-nodpi/pdao_splash_icon.png')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('symbol', type=Path)
    parser.add_argument('lockup', type=Path, nargs='?',
                        help='Also refresh the in-app mark and splash art from a transparent lockup.')
    arguments = parser.parse_args()
    symbol = load_artwork(arguments.symbol)
    generate_icons(symbol)
    if arguments.lockup:
        generate_splashes(symbol, load_artwork(arguments.lockup))
