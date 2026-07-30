#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
生成 HDR 教程配图（纯 PIL，无 numpy/matplotlib 依赖）：
  1. cie1931_horseshoe.png —— 经典 CIE 1931 xy 色度马蹄图，
     内部按 sRGB 填色，叠加 Rec.709 / DCI-P3 / Rec.2020 三个色域三角形与 D65 白点。
  2. hdr_luminance_range.png —— SDR vs HDR 亮度(nits)范围对比示意。
  3. tonemap_curves.png —— Clamp / Reinhard / ACES / Uncharted2 色调映射曲线对比。

用法：
    python3 tools/gen_gamut_horseshoe.py
输出到 blog/pics/ 。
"""

import os
import math
from PIL import Image, ImageDraw, ImageFont

OUT_DIR = os.path.join(os.path.dirname(__file__), "..", "blog", "pics")
OUT_DIR = os.path.abspath(OUT_DIR)


def _font(size):
    """尽量找一个可用字体，失败则用 PIL 默认位图字体。"""
    candidates = [
        "/System/Library/Fonts/Supplemental/Arial.ttf",
        "/System/Library/Fonts/Helvetica.ttc",
        "/Library/Fonts/Arial.ttf",
    ]
    for p in candidates:
        if os.path.exists(p):
            try:
                return ImageFont.truetype(p, size)
            except Exception:
                pass
    return ImageFont.load_default()


# CIE 1931 光谱轨迹 (spectral locus) 的 xy 色度坐标，波长 380~700nm。
# 这是马蹄形（舌形）的外边界。数据来源：CIE 1931 2° 标准观察者。
SPECTRAL_LOCUS = [
    (380, 0.1741, 0.0050), (385, 0.1740, 0.0050), (390, 0.1738, 0.0049),
    (395, 0.1736, 0.0049), (400, 0.1733, 0.0048), (405, 0.1730, 0.0048),
    (410, 0.1726, 0.0048), (415, 0.1721, 0.0048), (420, 0.1714, 0.0051),
    (425, 0.1703, 0.0058), (430, 0.1689, 0.0069), (435, 0.1669, 0.0086),
    (440, 0.1644, 0.0109), (445, 0.1611, 0.0138), (450, 0.1566, 0.0177),
    (455, 0.1510, 0.0227), (460, 0.1440, 0.0297), (465, 0.1355, 0.0399),
    (470, 0.1241, 0.0578), (475, 0.1096, 0.0868), (480, 0.0913, 0.1327),
    (485, 0.0687, 0.2007), (490, 0.0454, 0.2950), (495, 0.0235, 0.4127),
    (500, 0.0082, 0.5384), (505, 0.0039, 0.6548), (510, 0.0139, 0.7502),
    (515, 0.0389, 0.8120), (520, 0.0743, 0.8338), (525, 0.1142, 0.8262),
    (530, 0.1547, 0.8059), (535, 0.1929, 0.7816), (540, 0.2296, 0.7543),
    (545, 0.2658, 0.7243), (550, 0.3016, 0.6923), (555, 0.3373, 0.6589),
    (560, 0.3731, 0.6245), (565, 0.4087, 0.5896), (570, 0.4441, 0.5547),
    (575, 0.4788, 0.5202), (580, 0.5125, 0.4866), (585, 0.5448, 0.4544),
    (590, 0.5752, 0.4242), (595, 0.6029, 0.3965), (600, 0.6270, 0.3725),
    (605, 0.6482, 0.3514), (610, 0.6658, 0.3340), (615, 0.6801, 0.3197),
    (620, 0.6915, 0.3083), (625, 0.7006, 0.2993), (630, 0.7079, 0.2920),
    (635, 0.7140, 0.2859), (640, 0.7190, 0.2809), (645, 0.7230, 0.2770),
    (650, 0.7260, 0.2740), (655, 0.7283, 0.2717), (660, 0.7300, 0.2700),
    (665, 0.7311, 0.2689), (670, 0.7320, 0.2680), (675, 0.7327, 0.2673),
    (680, 0.7334, 0.2666), (685, 0.7340, 0.2660), (690, 0.7344, 0.2656),
    (695, 0.7346, 0.2654), (700, 0.7347, 0.2653),
]

# 各色域三原色与白点 (CIE xy)
GAMUTS = {
    "Rec.709 / sRGB": {
        "R": (0.640, 0.330), "G": (0.300, 0.600), "B": (0.150, 0.060),
        "color": (255, 255, 255),
    },
    "DCI-P3": {
        "R": (0.680, 0.320), "G": (0.265, 0.690), "B": (0.150, 0.060),
        "color": (255, 220, 60),
    },
    "Rec.2020": {
        "R": (0.708, 0.292), "G": (0.170, 0.797), "B": (0.131, 0.046),
        "color": (60, 230, 230),
    },
}
D65 = (0.3127, 0.3290)


def xy_to_srgb(x, y):
    """CIE xy 色度坐标 -> sRGB (0~255)。Y 归一为 1，做 gamut 映射 + gamma 编码。"""
    if y <= 0.0:
        return None
    Y = 1.0
    X = (x / y) * Y
    Z = ((1.0 - x - y) / y) * Y
    # XYZ (D65) -> linear sRGB
    r = 3.2406 * X - 1.5372 * Y - 0.4986 * Z
    g = -0.9689 * X + 1.8758 * Y + 0.0415 * Z
    b = 0.0557 * X - 0.2040 * Y + 1.0570 * Z
    # 归一到最亮分量，保持色相（否则大部分会溢出）
    mx = max(r, g, b)
    if mx > 0:
        r, g, b = r / mx, g / mx, b / mx
    # gamut 外（存在负分量）标记为 None，交由调用方灰显
    outside = (r < 0) or (g < 0) or (b < 0)
    r = max(0.0, min(1.0, r))
    g = max(0.0, min(1.0, g))
    b = max(0.0, min(1.0, b))

    def enc(c):
        c = 1.055 * (c ** (1 / 2.4)) - 0.055 if c > 0.0031308 else 12.92 * c
        return int(max(0.0, min(1.0, c)) * 255 + 0.5)

    return (enc(r), enc(g), enc(b), outside)


def _point_in_poly(px, py, poly):
    """射线法判断点是否在多边形内。"""
    inside = False
    n = len(poly)
    j = n - 1
    for i in range(n):
        xi, yi = poly[i]
        xj, yj = poly[j]
        if ((yi > py) != (yj > py)) and \
                (px < (xj - xi) * (py - yi) / (yj - yi + 1e-12) + xi):
            inside = not inside
        j = i
    return inside


def gen_horseshoe():
    W, H = 900, 900
    MARGIN = 90
    plot = W - 2 * MARGIN            # 绘图区边长
    # xy 坐标范围 [0, 0.8] 映射到像素
    XMAX, YMAX = 0.8, 0.9

    def to_px(x, y):
        px = MARGIN + x / XMAX * plot
        py = (H - MARGIN) - y / YMAX * plot
        return (px, py)

    img = Image.new("RGB", (W, H), (255, 255, 255))
    px = img.load()

    # 马蹄多边形（含紫线：末端连回起点）
    locus_xy = [(p[1], p[2]) for p in SPECTRAL_LOCUS]
    poly_screen = [to_px(x, y) for (x, y) in locus_xy]

    # 逐像素填充马蹄内部
    x0, y0 = MARGIN, MARGIN
    for iy in range(MARGIN, H - MARGIN):
        for ix in range(MARGIN, W - MARGIN):
            # 像素 -> xy
            cx = (ix - MARGIN) / plot * XMAX
            cy = (H - MARGIN - iy) / plot * YMAX
            if not _point_in_poly(cx, cy, locus_xy):
                continue
            col = xy_to_srgb(cx, cy)
            if col is None:
                continue
            r, g, b, outside = col
            if outside:
                # 落在马蹄内但 sRGB 无法表达 -> 柔和灰显，保留形状
                gray = int(0.3 * r + 0.59 * g + 0.11 * b)
                gray = int(160 + gray * 0.3)
                px[ix, iy] = (gray, gray, gray)
            else:
                px[ix, iy] = (r, g, b)

    draw = ImageDraw.Draw(img)
    f_small = _font(18)
    f_mid = _font(22)
    f_big = _font(30)

    # 坐标轴
    draw.line([to_px(0, 0), to_px(XMAX, 0)], fill=(0, 0, 0), width=2)
    draw.line([to_px(0, 0), to_px(0, YMAX)], fill=(0, 0, 0), width=2)
    for t in range(0, 9):
        gx = t * 0.1
        draw.line([to_px(gx, 0), (to_px(gx, 0)[0], to_px(gx, 0)[1] + 6)],
                  fill=(0, 0, 0), width=2)
        draw.text((to_px(gx, 0)[0] - 10, to_px(gx, 0)[1] + 10),
                  "%.1f" % gx, fill=(0, 0, 0), font=f_small)
    for t in range(0, 10):
        gy = t * 0.1
        if gy > YMAX:
            break
        draw.line([to_px(0, gy), (to_px(0, gy)[0] - 6, to_px(0, gy)[1])],
                  fill=(0, 0, 0), width=2)
        draw.text((to_px(0, gy)[0] - 40, to_px(0, gy)[1] - 10),
                  "%.1f" % gy, fill=(0, 0, 0), font=f_small)
    draw.text((W - MARGIN - 10, H - MARGIN + 34), "x", fill=(0, 0, 0), font=f_mid)
    draw.text((MARGIN - 44, MARGIN - 34), "y", fill=(0, 0, 0), font=f_mid)

    # 马蹄边界（光谱轨迹） + 紫线
    draw.line(poly_screen + [poly_screen[0]], fill=(40, 40, 40), width=2)

    # 标注若干波长刻度
    for wl, x, y in SPECTRAL_LOCUS:
        if wl % 20 == 0 and 460 <= wl <= 620:
            p = to_px(x, y)
            draw.ellipse([p[0] - 3, p[1] - 3, p[0] + 3, p[1] + 3], fill=(0, 0, 0))
            draw.text((p[0] + 5, p[1] - 8), "%dnm" % wl, fill=(30, 30, 30), font=f_small)

    # 三个色域三角形
    for name, g in GAMUTS.items():
        tri = [to_px(*g["R"]), to_px(*g["G"]), to_px(*g["B"])]
        draw.line(tri + [tri[0]], fill=g["color"], width=3)
        for k in ("R", "G", "B"):
            p = to_px(*g[k])
            draw.ellipse([p[0] - 4, p[1] - 4, p[0] + 4, p[1] + 4],
                         fill=g["color"], outline=(0, 0, 0))

    # D65 白点
    p = to_px(*D65)
    draw.ellipse([p[0] - 5, p[1] - 5, p[0] + 5, p[1] + 5],
                 fill=(255, 255, 255), outline=(0, 0, 0), width=2)
    draw.text((p[0] + 8, p[1] - 4), "D65", fill=(0, 0, 0), font=f_small)

    # 标题 + 图例
    draw.text((MARGIN, 24), "CIE 1931 Chromaticity Diagram", fill=(0, 0, 0), font=f_big)
    ly = 70
    for name, g in GAMUTS.items():
        draw.line([(W - 260, ly + 10), (W - 220, ly + 10)], fill=g["color"], width=4)
        draw.text((W - 210, ly), name, fill=(0, 0, 0), font=f_small)
        ly += 30

    path = os.path.join(OUT_DIR, "cie1931_horseshoe.png")
    img.save(path)
    print("saved", path)


def gen_luminance_range():
    """SDR vs HDR 亮度(nits)范围对比示意（对数刻度条）。"""
    W, H = 900, 340
    img = Image.new("RGB", (W, H), (255, 255, 255))
    draw = ImageDraw.Draw(img)
    f_small = _font(18)
    f_mid = _font(22)
    f_big = _font(28)

    draw.text((40, 20), "SDR vs HDR Luminance Range (nits, log scale)",
              fill=(0, 0, 0), font=f_big)

    x0, x1 = 90, W - 60
    span = x1 - x0
    lo, hi = 0.001, 10000.0   # 0.001 ~ 10000 nits

    def to_x(nits):
        t = (math.log10(nits) - math.log10(lo)) / (math.log10(hi) - math.log10(lo))
        return x0 + t * span

    # 刻度
    axis_y = H - 70
    draw.line([(x0, axis_y), (x1, axis_y)], fill=(0, 0, 0), width=2)
    for e in range(-3, 5):
        nits = 10.0 ** e
        xx = to_x(nits)
        draw.line([(xx, axis_y), (xx, axis_y + 6)], fill=(0, 0, 0), width=2)
        label = ("%g" % nits) if nits >= 1 else ("%g" % nits)
        draw.text((xx - 14, axis_y + 10), label, fill=(0, 0, 0), font=f_small)

    # SDR 条 0.1 ~ 100
    sdr_y = 90
    draw.rectangle([to_x(0.1), sdr_y, to_x(100), sdr_y + 40],
                   fill=(120, 160, 220), outline=(0, 0, 0))
    draw.text((to_x(0.1), sdr_y - 26), "SDR  (~0.1 - 100 nits)", fill=(0, 0, 0), font=f_mid)

    # HDR 条 0.005 ~ 4000（典型 HDR 显示）
    hdr_y = 160
    draw.rectangle([to_x(0.005), hdr_y, to_x(4000), hdr_y + 40],
                   fill=(230, 170, 90), outline=(0, 0, 0))
    draw.text((to_x(0.005), hdr_y - 26), "HDR  (~0.005 - 1000+ nits)",
              fill=(0, 0, 0), font=f_mid)

    path = os.path.join(OUT_DIR, "hdr_luminance_range.png")
    img.save(path)
    print("saved", path)


def _tonemap(op, c):
    if op == "clamp":
        return max(0.0, min(1.0, c))
    if op == "reinhard":
        return c / (1.0 + c)
    if op == "aces":
        a, b, cc, d, e = 2.51, 0.03, 2.43, 0.59, 0.14
        return max(0.0, min(1.0, (c * (a * c + b)) / (c * (cc * c + d) + e)))
    if op == "uncharted2":
        def hb(x):
            A, B, C, D, E, F = 0.15, 0.50, 0.10, 0.20, 0.02, 0.30
            return ((x * (A * x + C * B) + D * E) / (x * (A * x + B) + D * F)) - E / F
        w = 11.2
        return hb(c) / hb(w)
    return c


def gen_tonemap_curves():
    W, H = 760, 620
    img = Image.new("RGB", (W, H), (255, 255, 255))
    draw = ImageDraw.Draw(img)
    f_small = _font(18)
    f_big = _font(28)

    draw.text((40, 20), "Tone Mapping Operators", fill=(0, 0, 0), font=f_big)

    m = 80
    x0, y0 = m, H - m
    x1, y1 = W - m, 70
    pw, ph = x1 - x0, y0 - y1
    IN_MAX = 8.0   # 输入 HDR 强度上限

    # 网格 + 轴
    draw.line([(x0, y0), (x1, y0)], fill=(0, 0, 0), width=2)
    draw.line([(x0, y0), (x0, y1)], fill=(0, 0, 0), width=2)
    draw.text((x1 - 120, y0 + 30), "input (HDR)", fill=(0, 0, 0), font=f_small)
    draw.text((x0 - 60, y1 - 6), "output", fill=(0, 0, 0), font=f_small)
    for t in range(0, 5):
        gx = x0 + t / 4.0 * pw
        draw.line([(gx, y0), (gx, y1)], fill=(230, 230, 230), width=1)
        draw.text((gx - 6, y0 + 8), "%.0f" % (t / 4.0 * IN_MAX), fill=(0, 0, 0), font=f_small)
    for t in range(0, 6):
        gy = y0 - t / 5.0 * ph
        draw.line([(x0, gy), (x1, gy)], fill=(230, 230, 230), width=1)
        draw.text((x0 - 42, gy - 8), "%.1f" % (t / 5.0), fill=(0, 0, 0), font=f_small)

    ops = [
        ("clamp", (200, 60, 60), "Clamp"),
        ("reinhard", (60, 130, 220), "Reinhard"),
        ("aces", (40, 170, 90), "ACES Filmic"),
        ("uncharted2", (170, 90, 200), "Uncharted2"),
    ]
    for op, color, label in ops:
        pts = []
        N = 240
        for i in range(N + 1):
            cin = i / N * IN_MAX
            cout = _tonemap(op, cin)
            gx = x0 + cin / IN_MAX * pw
            gy = y0 - max(0.0, min(1.0, cout)) * ph
            pts.append((gx, gy))
        draw.line(pts, fill=color, width=3)

    ly = 90
    for op, color, label in ops:
        draw.line([(x1 - 170, ly + 8), (x1 - 130, ly + 8)], fill=color, width=4)
        draw.text((x1 - 120, ly), label, fill=(0, 0, 0), font=f_small)
        ly += 28

    path = os.path.join(OUT_DIR, "tonemap_curves.png")
    img.save(path)
    print("saved", path)


if __name__ == "__main__":
    os.makedirs(OUT_DIR, exist_ok=True)
    gen_horseshoe()
    gen_luminance_range()
    gen_tonemap_curves()
    print("done ->", OUT_DIR)
