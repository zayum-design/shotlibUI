#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
测试厂商渲染器:把任务信息实时渲染成一张 PNG 卡片。

卡片内容(按测试要求):
  - 提交的提示词(自动换行)
  - 生成时间(提交时刻)
  - 实时渲染时间(/view 被拉取的时刻,证明图片是实时渲染的)
  - 提交的参考附件地址(LoadImage/LoadVideo 文件名列表)
  - 任务号 / 尺寸 / 厂商水印

用法:
  python3 render.py --out out.png --width 960 --height 544 \
      --prompt "..." --submitted-at "2026-10-18 14:30:00" --render-at "..." \
      --ref "a.png" --ref "b.mp4" --task-id "xxx" --kind video
"""
import argparse
import datetime
import os
import sys
import textwrap

from PIL import Image, ImageDraw, ImageFont

# 中文字体回退链(本机 macOS 实测可用)
FONT_CANDIDATES = [
    '/System/Library/Fonts/Hiragino Sans GB.ttc',
    '/System/Library/Fonts/STHeiti Light.ttc',
    '/System/Library/Fonts/Supplemental/Arial Unicode.ttf',
]


def load_font(size: int) -> ImageFont.FreeTypeFont:
    for path in FONT_CANDIDATES:
        try:
            return ImageFont.truetype(path, size)
        except OSError:
            continue
    return ImageFont.load_default()


def parse_ts(value: str) -> str:
    """允许 ISO 或 'YYYY-MM-DD HH:MM:SS' 两种入参,统一格式化到秒。"""
    value = (value or '').strip()
    for fmt in ('%Y-%m-%dT%H:%M:%S.%f%z', '%Y-%m-%dT%H:%M:%S%z',
                '%Y-%m-%dT%H:%M:%S.%f', '%Y-%m-%dT%H:%M:%S',
                '%Y-%m-%d %H:%M:%S'):
        try:
            dt = datetime.datetime.strptime(value, fmt)
            return dt.strftime('%Y-%m-%d %H:%M:%S')
        except ValueError:
            continue
    return value or '-'


def draw_wrapped(draw: ImageDraw.ImageDraw, text: str, xy, font,
                 max_width: int, fill, line_gap: int = 8):
    """按像素宽度逐字换行(中文友好),返回结束 y 坐标。
    提示词可能含 \\n(视频链路会追加多行后缀),textlength 不支持多行文本,
    先拆成物理行再逐行折行。"""
    x, y = xy
    for physical_line in (text or '').split('\n'):
        line = ''
        for ch in physical_line:
            candidate = line + ch
            if draw.textlength(candidate, font=font) <= max_width or not line:
                line = candidate
            else:
                draw.text((x, y), line, font=font, fill=fill)
                y += font.size + line_gap
                line = ch
        if line:
            draw.text((x, y), line, font=font, fill=fill)
            y += font.size + line_gap
    return y


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument('--out', required=True)
    ap.add_argument('--width', type=int, default=960)
    ap.add_argument('--height', type=int, default=544)
    ap.add_argument('--prompt', default='')
    ap.add_argument('--submitted-at', default='')
    ap.add_argument('--render-at', default='')
    ap.add_argument('--task-id', default='')
    ap.add_argument('--kind', default='image', choices=['image', 'video'])
    ap.add_argument('--vendor', default='MOCK 测试厂商(模拟 ComfyUI)')
    ap.add_argument('--ref', action='append', default=[])
    args = ap.parse_args()

    width = max(320, min(args.width, 1920))
    height = max(240, min(args.height, 1920))

    # 配色:深蓝底 + 高亮文字,占位图一眼可辨
    bg_top = (24, 42, 78)
    bg_bottom = (12, 20, 40)
    accent = (80, 200, 255) if args.kind == 'image' else (255, 170, 80)
    fg = (235, 240, 250)
    fg_dim = (160, 175, 200)

    img = Image.new('RGB', (width, height), bg_bottom)
    draw = ImageDraw.Draw(img)
    # 纵向渐变背景
    for row in range(height):
        t = row / max(1, height - 1)
        color = tuple(int(bg_top[i] + (bg_bottom[i] - bg_top[i]) * t) for i in range(3))
        draw.line([(0, row), (width, row)], fill=color)

    scale = width / 960.0
    margin = int(48 * scale)
    title_font = load_font(int(52 * scale))
    label_font = load_font(int(30 * scale))
    body_font = load_font(int(34 * scale))
    small_font = load_font(int(26 * scale))

    y = margin
    # 顶部标题带
    kind_label = 'IMAGE 图片' if args.kind == 'image' else 'VIDEO 视频'
    draw.rectangle([margin, y, width - margin, y + int(72 * scale)], fill=accent)
    draw.text((margin + int(16 * scale), y + int(12 * scale)),
              f'{kind_label} · {args.vendor}',
              font=label_font, fill=(10, 16, 30))
    y += int(72 * scale) + int(28 * scale)

    # 提示词区块
    draw.text((margin, y), '提示词 Prompt', font=label_font, fill=accent)
    y += int(40 * scale)
    y = draw_wrapped(draw, args.prompt or '(空)',
                     (margin, y), body_font, width - margin * 2, fg)
    y += int(16 * scale)

    # 信息行
    info_lines = [
        ('生成时间(提交)', parse_ts(args.submitted_at)),
        ('实时渲染时间', parse_ts(args.render_at)),
        ('任务号', args.task_id or '-'),
        ('尺寸', f'{args.width}×{args.height}'),
    ]
    for label, value in info_lines:
        draw.text((margin, y), f'{label}: ', font=small_font, fill=fg_dim)
        offset = draw.textlength(f'{label}: ', font=small_font)
        draw.text((margin + offset, y), value, font=small_font, fill=fg)
        y += int(38 * scale)

    # 参考附件
    y += int(8 * scale)
    draw.text((margin, y), '参考附件:', font=small_font, fill=fg_dim)
    y += int(38 * scale)
    if args.ref:
        for ref in args.ref:
            y = draw_wrapped(draw, '• ' + ref, (margin + int(16 * scale), y),
                             small_font, width - margin * 2 - int(16 * scale),
                             fg_dim, line_gap=4)
    else:
        draw.text((margin + int(16 * scale), y), '(无)',
                  font=small_font, fill=fg_dim)

    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    img.save(args.out, 'PNG')
    return 0


if __name__ == '__main__':
    sys.exit(main())
