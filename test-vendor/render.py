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


def wrap_lines(draw: ImageDraw.ImageDraw, text: str, font,
               max_width: int) -> list:
    """按像素宽度逐字折行(中文友好),返回物理行列表(不绘制)。
    提示词可能含 \\n(视频链路会追加多行后缀),textlength 不支持多行文本,
    先拆成物理行再逐行折行。"""
    lines = []
    for physical_line in (text or '').split('\n'):
        line = ''
        for ch in physical_line:
            candidate = line + ch
            if draw.textlength(candidate, font=font) <= max_width or not line:
                line = candidate
            else:
                lines.append(line)
                line = ch
        if line:
            lines.append(line)
    return lines or ['']


def draw_wrapped(draw: ImageDraw.ImageDraw, text: str, xy, font,
                 max_width: int, fill, line_gap: int = 8):
    """逐行绘制折行文本,返回结束 y 坐标。基于 wrap_lines 的纯绘制封装。"""
    x, y = xy
    for line in wrap_lines(draw, text, font, max_width):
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
    small_font = load_font(int(26 * scale))

    y = margin
    # 顶部标题带(压低高度,把空间让给提示词)
    kind_label = 'IMAGE 图片' if args.kind == 'image' else 'VIDEO 视频'
    draw.rectangle([margin, y, width - margin, y + int(56 * scale)], fill=accent)
    draw.text((margin + int(16 * scale), y + int(13 * scale)),
              f'{kind_label} · {args.vendor}',
              font=label_font, fill=(10, 16, 30))
    y += int(56 * scale) + int(16 * scale)

    # ---- 先测量底部区块(信息行 + 参考附件)的精确高度,给提示词腾出空间 ----
    # 信息压缩成两行 + 附件内联:480p 小画布也能给提示词留出足够高度
    info_lines = [
        (f'提交 {parse_ts(args.submitted_at)} · '
         f'渲染 {parse_ts(args.render_at)}'),
        (f'任务 {args.task_id or "-"} · '
         f'尺寸 {args.width}×{args.height}'),
    ]
    ref_text = ('参考附件:' + '、'.join(args.ref)) if args.ref else '参考附件: (无)'
    row_h = small_font.size + int(8 * scale)
    ref_lines = wrap_lines(draw, ref_text, small_font, width - margin * 2)
    bottom_h = len(info_lines) * row_h + int(8 * scale) \
        + len(ref_lines) * (small_font.size + 4)

    # 提示词区块:标签行 + 可用高度(画布底留 margin,与底部区块再留 16px 间距)
    draw.text((margin, y), '提示词 Prompt', font=label_font, fill=accent)
    y += int(32 * scale)
    available = height - margin - bottom_h - y - int(16 * scale)

    # 自适应字号:视频提示词很长(角色前缀 + 分镜时间线,常 500+ 字),
    # 从小号候选里选「能完整放下」的最大字号;图片提示词短,从大号开始
    size_candidates = [26, 24, 22, 20, 18, 16, 14] if args.kind == 'video' \
        else [34, 30, 28, 26, 24, 22, 20, 18]
    line_gap = 4
    prompt_text = args.prompt or '(空)'
    prompt_font = None
    prompt_lines = None
    for size in size_candidates:
        font = load_font(max(10, int(size * scale)))
        lines = wrap_lines(draw, prompt_text, font, width - margin * 2)
        if len(lines) * (font.size + line_gap) <= available:
            prompt_font = font
            prompt_lines = lines
            break
    truncated = prompt_font is None
    if truncated:
        # 最小字号也放不下:截断到可用行数(末行留给截断标记),保证不压底部信息
        prompt_font = load_font(max(10, int(size_candidates[-1] * scale)))
        max_lines = max(1, int(available // (prompt_font.size + line_gap)) - 1)
        prompt_lines = wrap_lines(draw, prompt_text, prompt_font,
                                  width - margin * 2)[:max_lines]

    for line in prompt_lines:
        draw.text((margin, y), line, font=prompt_font, fill=fg)
        y += prompt_font.size + line_gap
    if truncated:
        draw.text((margin, y), '⋯(提示词过长,已截断)', font=prompt_font, fill=fg_dim)
        y += prompt_font.size + line_gap
    y += int(16 * scale)

    # 信息行(时间/任务号已合并为两行,详细字段不丢)
    for line in info_lines:
        draw.text((margin, y), line, font=small_font, fill=fg)
        y += row_h

    # 参考附件(内联一行起,过长自动折行)
    y += int(8 * scale)
    y = draw_wrapped(draw, ref_text, (margin, y), small_font,
                     width - margin * 2, fg_dim, line_gap=4)

    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    img.save(args.out, 'PNG')
    return 0


if __name__ == '__main__':
    sys.exit(main())
