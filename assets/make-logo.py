#!/usr/bin/env python3
"""Generates the FruitFLOP logo (pixel apple sliced in two) as SVG + PNGs.
Run: python3 assets/make-logo.py   (needs Pillow for the PNGs)"""
import os
HERE = os.path.dirname(os.path.abspath(__file__))
PAL = {'K':'#04140a','R':'#ff4757','r':'#c2283b','H':'#ffb3ba','S':'#ffb020','L':'#3dff73','l':'#c6ff4d','g':'#18c94e'}
def build_apple():
    """16x16 symmetric pixel apple: two lobes, a top notch, stem and leaf."""
    g = [['.']*16 for _ in range(16)]
    body = set()
    for y in range(4, 16):
        for x in range(16):
            dx1, dx2 = x-5.5, x-9.5          # centres of the two lobes
            dy = y-9.2
            if min(dx1*dx1 + dy*dy*1.05, dx2*dx2 + dy*dy*1.05) <= 29 and (y > 4 or x not in (7,8)):
                body.add((x,y))
    for y in range(3, 16):
        for x in range(16):
            if (x,y) in body and y == 4 and x in (7,8): body.discard((x,y))
    for (x,y) in body: g[y][x] = 'R'
    # right/bottom shade, upper-left highlight
    for (x,y) in body:
        if (x+1,y) not in body or ((x,y+1) not in body and x > 7): g[y][x] = 'r'
    for (x,y) in [(3,7),(3,8),(4,6),(4,7),(5,6)]:
        if (x,y) in body: g[y][x] = 'H'
    g[3][8]='S'; g[2][8]='S'; g[1][8]='S'
    for x,y,c in [(9,1,'L'),(10,1,'L'),(9,2,'l'),(10,2,'L'),(11,2,'g')]:
        g[y][x]=c
    return [''.join(r) for r in g]
APPLE = build_apple()
W = H = 16
# slice: cut along the anti-diagonal x+y == CUT, halves pushed apart by 1px each way
CUT = 17
pix = {}
for y,row in enumerate(APPLE):
    for x,c in enumerate(row):
        if c == '.': continue
        d = 0
        if x + y < CUT: d = -1
        elif x + y > CUT: d = 1
        else: continue            # the cut line itself is empty
        pix[(x+d, y+d)] = c
# grid is 16 wide but shifts can reach 17/-1: use a 18x18 canvas, apple offset by 1
N = 18
cells = {(x+1, y+1): c for (x,y),c in pix.items()}
# juice flash along the cut
for i in range(4, 15):
    xy = (i+1, CUT - i + 1)
    if xy not in cells and 0 <= xy[0] < N and 0 <= xy[1] < N:
        cells[xy] = 'l'
def svg(bg=True, size=None):
    s = f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {N} {N}" shape-rendering="crispEdges"'
    if size: s += f' width="{size}" height="{size}"'
    s += ' role="img" aria-label="FruitFLOP logo">'
    if bg:
        s += '<rect width="18" height="18" rx="3" fill="#061009"/><rect x=".5" y=".5" width="17" height="17" rx="2.6" fill="none" stroke="#3dff73" stroke-width="1"/>'
    for (x,y),c in sorted(cells.items(), key=lambda t:(t[0][1],t[0][0])):
        s += f'<rect x="{x}" y="{y}" width="1" height="1" fill="{PAL[c]}"/>'
    return s + '</svg>\n'
open(os.path.join(HERE,'logo.svg'),'w').write(svg())
try:
    from PIL import Image, ImageDraw
except ImportError:
    raise SystemExit('Pillow missing: SVG written, PNGs skipped')
def png(size, name, pad_cells=0, rounded=True):
    # nearest-neighbour: draw at integer scale on a (N+2*pad) grid
    G = N + 2*pad_cells
    sc = max(1, size // G)
    px = sc * G
    im = Image.new('RGBA', (px, px), (6,16,9,255))
    d = ImageDraw.Draw(im)
    for (x,y),c in cells.items():
        x0=(x+pad_cells)*sc; y0=(y+pad_cells)*sc
        d.rectangle([x0,y0,x0+sc-1,y0+sc-1], fill=PAL[c])
    if px != size:
        out = Image.new('RGBA',(size,size),(6,16,9,255)); out.paste(im,((size-px)//2,(size-px)//2)); im = out
    im.convert('RGB').save(os.path.join(HERE,name))
# favicon/app icons: no border (platforms mask corners); bg is the page dark green
png(180,'apple-touch-icon.png', pad_cells=1)
png(192,'icon-192.png', pad_cells=1)
png(512,'icon-512.png', pad_cells=1)
# 32px favicon: draw the 18-cell grid 1px per cell, then scale (nearest) to 32
_im = Image.new('RGB',(N,N),(6,16,9))
for (x,y),c in cells.items():
    _im.putpixel((x,y), tuple(int(PAL[c][i:i+2],16) for i in (1,3,5)))
_im.resize((32,32), Image.NEAREST).save(os.path.join(HERE,'favicon-32.png'))
png(1024,'logo-preview.png', pad_cells=1)
