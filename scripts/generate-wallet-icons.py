#!/usr/bin/env python3
"""Export wallet artwork from the founder's original photo and its transparent cutout."""

import argparse
import base64
from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[1]
PUBLIC = ROOT / 'public'
RES = ROOT / 'android/app/src/main/res'
ARTWORK = ROOT / 'scripts/artwork'
BACKGROUND = '#210305'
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


def badge(artwork, size, shape, scale):
    extent = round(size * scale)
    image = center(artwork, (size, size), (extent, extent), BACKGROUND)
    if shape != 'square':
        edge = size * 4
        mask = Image.new('L', (edge, edge))
        draw = ImageDraw.Draw(mask)
        if shape == 'round':
            draw.ellipse((0, 0, edge - 1, edge - 1), fill=255)
        else:
            draw.rounded_rectangle((0, 0, edge - 1, edge - 1), radius=round(edge * 0.21), fill=255)
        image.putalpha(mask.resize((size, size), Image.Resampling.LANCZOS))
    return image


def save(image, path):
    path.parent.mkdir(parents=True, exist_ok=True)
    image.save(path, optimize=True)


def svg_raster(png, path, size):
    # Existing URLs also serve the static legal pages and embedded-wallet provider.
    encoded = base64.b64encode(png).decode('ascii')
    path.write_text(
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {size} {size}" role="img">\n'
        '  <title>PrivateDAO Wallet</title>\n'
        f'  <image width="{size}" height="{size}" href="data:image/png;base64,{encoded}"/>\n'
        '</svg>\n', encoding='utf-8',
    )


def generate_icons(symbol):
    for size in (16, 32, 48, 128, 192, 512):
        save(badge(symbol, size, 'rounded', 0.90 if size <= 48 else 0.79),
             PUBLIC / f'icons/pdao-{size}.png')
    save(badge(symbol, 180, 'square', 0.75), PUBLIC / 'icons/pdao-apple-180.png')
    # Keep the P, including its lower-left stem, inside the maskable safe circle.
    save(badge(symbol, 512, 'square', 0.60), PUBLIC / 'icons/pdao-maskable-512.png')
    save(badge(symbol, 512, 'square', 0.75), ROOT / 'fastlane/metadata/android/en-US/images/icon.png')
    svg_raster((PUBLIC / 'icons/pdao-48.png').read_bytes(), PUBLIC / 'favicon.svg', 48)
    svg_raster((PUBLIC / 'icons/pdao-128.png').read_bytes(),
               PUBLIC / 'assets/PrivateDAO_Symbol_Vector_Reconstructed.svg', 128)

    for density, multiplier in DENSITIES.items():
        launcher = RES / f'mipmap-{density}'
        size = round(48 * multiplier)
        save(badge(symbol, size, 'rounded', 0.84), launcher / 'ic_launcher.png')
        save(badge(symbol, size, 'round', 0.74), launcher / 'ic_launcher_round.png')
        canvas = round(108 * multiplier)
        extent = round(50 * multiplier)
        foreground = center(symbol, (canvas, canvas), (extent, extent))
        save(foreground, launcher / 'ic_launcher_foreground.png')
        monochrome = Image.new('RGBA', foreground.size, 'white')
        monochrome.putalpha(foreground.getchannel('A'))
        save(monochrome, launcher / 'ic_launcher_monochrome.png')


def generate_splashes(symbol, lockup):
    save(center(symbol, (160, 160), (152, 152)), PUBLIC / 'assets/private-dao-mark.png')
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
    save(center(symbol, (576, 576), (288, 288)), RES / 'drawable-nodpi/pdao_splash_icon.png')


def generate_heroes():
    with Image.open(ARTWORK / 'pdao-brand-original.jpg') as source:
        for size, filename in ((384, 'pdao-brand-hero-384.webp'), (1024, 'pdao-brand-hero.webp')):
            photo = source.resize((size, size), Image.Resampling.LANCZOS)
            photo.save(PUBLIC / 'assets' / filename, 'WEBP', quality=90, method=6)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('symbol', type=Path, nargs='?', help='Override the approved symbol for icon generation.')
    parser.add_argument('lockup', type=Path, nargs='?',
                        help='Also refresh the in-app mark and splash art from a transparent lockup.')
    arguments = parser.parse_args()
    symbol = load_artwork(arguments.symbol or ARTWORK / 'private-dao-symbol.png')
    generate_icons(symbol)
    if not arguments.symbol or arguments.lockup:
        generate_splashes(symbol, load_artwork(arguments.lockup) if arguments.lockup else None)
    if not arguments.symbol:
        generate_heroes()
