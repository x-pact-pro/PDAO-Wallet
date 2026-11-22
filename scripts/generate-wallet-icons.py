#!/usr/bin/env python3
"""Build wallet artwork from the approved P. Run with Python 3 and Pillow."""

import argparse
import base64
from pathlib import Path

from PIL import Image, ImageDraw, ImageOps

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
    scale = min(bounds[0] / artwork.width, bounds[1] / artwork.height)
    resized = artwork.resize((round(scale * artwork.width), round(scale * artwork.height)), Image.Resampling.LANCZOS)
    tile.alpha_composite(resized, ((size[0] - resized.width) // 2, (size[1] - resized.height) // 2))
    return tile


def diagonal_light(size):
    ramp = Image.linear_gradient('L')
    horizontal = ramp.transpose(Image.Transpose.ROTATE_90).resize(size)
    return Image.blend(horizontal, ramp.resize(size), 0.57)


def finish_symbol(source, small=False):
    # The supplied blue and silver faces define the folds. Retain the original
    # outer edge and open counter, including every antialiased alpha sample.
    face = source.getchannel('R').point(lambda v: max(0, min(255, (v - 35) * 2)))
    light = diagonal_light(source.size)
    silver = ImageOps.colorize(light, '#fff9e9', '#a9c6e7', '#ecf2fa')
    depth = Image.blend(source.getchannel('G'), ImageOps.invert(light), 0.36)
    blue = ImageOps.colorize(depth, '#454dc4', '#91ecff', '#4c9fea')
    if small:
        # Two broad contrasting faces keep the counter clear at 16 CSS pixels.
        silver = Image.new('RGB', source.size, '#f4f5ee')
        blue = ImageOps.colorize(depth, '#4973da', '#91e5fa')
    result = Image.composite(silver, blue, face).convert('RGBA')
    result.putalpha(source.getchannel('A'))
    return result


def badge(artwork, size, shape, scale):
    edge = size * 4
    dimensions = (edge, edge)
    extent = round(edge * scale)
    field = ImageOps.colorize(diagonal_light(dimensions), '#31495f', BACKGROUND, '#182b43')
    image = field.convert('RGBA')
    image.alpha_composite(center(artwork, dimensions, (extent, extent)))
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
    small_symbol = finish_symbol(symbol, small=True)
    symbol = finish_symbol(symbol)
    for size in (16, 32, 48, 128, 192, 512):
        small = size <= 48
        save(badge(small_symbol if small else symbol, size, 'rounded', 0.92 if small else 0.81),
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
    save(center(symbol, (640, 640), (600, 600)), PUBLIC / 'assets/private-dao-emblem.png')
    artwork = lockup if lockup is not None else symbol
    fraction = 0.63 if lockup is not None else 0.30
    for density, landscape in SPLASH_SIZES.items():
        for orientation, dimensions in (('land', landscape), ('port', landscape[::-1])):
            limit = round(min(dimensions) * fraction)
            splash = center(artwork, dimensions, (limit, limit), BACKGROUND).convert('RGB')
            save(splash, RES / f'drawable-{orientation}-{density}/splash.png')
    extent = 202 if lockup is not None else 96
    fallback = center(artwork, (480, 320), (extent, extent), BACKGROUND).convert('RGB')
    save(fallback, RES / 'drawable/splash.png')
    # A 288dp splash drawable is masked to the centered 192dp circle.
    save(center(symbol, (576, 576), (328, 328)), RES / 'drawable-nodpi/pdao_splash_icon.png')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('symbol', type=Path, nargs='?', help='Override the approved symbol for icon generation.')
    parser.add_argument('lockup', type=Path, nargs='?',
                        help='Also refresh the in-app mark and splash art from a transparent lockup.')
    arguments = parser.parse_args()
    symbol = load_artwork(arguments.symbol or ROOT / 'scripts/artwork/private-dao-symbol.png')
    generate_icons(symbol)
    if not arguments.symbol or arguments.lockup:
        generate_splashes(finish_symbol(symbol), load_artwork(arguments.lockup) if arguments.lockup else None)
