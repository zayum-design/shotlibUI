#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
把 drama workflow 的项目导出文件 workflow-cloud.json 的风格锚点，从「国漫3D/古风言情」
改成「写实主义 / 都市写实 / 温暖救赎 + 逆袭翻身」，并把全项目已烘焙进提示词的
动漫/3D 措辞统一换成写实电影质感措辞。

背景（依据 backend 源码核实）：
- 剧本类型 = projectAssets.genre，对应 backend/src/assets/presets/drama/workflow/genres.json 的 id
- 电影风格三件套 = agentType(电影风格) / subStyle(子风格) / artStyle(画风)，
  对应 backend/src/assets/presets/drama/workflow/agent-types.json
- 三个 hint 字段(artStylePromptHint / subStyleHint)是 step1 预设原文，
  在出图时由 withStyleGlobalPrompt() 拼进 globalPrompt，必须与新风格同步
- era.visualStyle / globalPrompt / sceneStylePrompt 由剧本分解 LLM 产出（无确定性构建器、
  无"重生成 era"接口），此处按 SCRIPT_PARSING.md 的字段契约手写对齐：
    visualStyle      视觉风格，无长度限制
    globalPrompt     全局风格提示词，须含人物/装束
    sceneStylePrompt 场景专用风格前缀，≤40字，只含时代感/色调/光影/材质，禁人物与剧情元素

用法：python3 scripts/migrate-drama-workflow-style.py <workflow-cloud.json>
"""

import json
import re
import shutil
import sys
from collections import Counter

# ---------- 1. 风格锚点元数据 ----------

GENRE_NEW = "counterattack"  # 逆袭翻身

META_NEW = {
    "genre": GENRE_NEW,
    "agentType": "realism",  # 写实主义
    "subStyle": "realism_urban",  # 都市写实
    "artStyle": "realism_redemption",  # 温暖救赎
    # step1 预设原文（agent-types.json），出图时拼进 globalPrompt
    "artStylePromptHint": "现实主义温暖底色，市井烟火气，暖黄室内光，普通人的善意与互相取暖，平淡生活中的微光",
    "subStyleHint": "现代都市背景，上班族日常，城市生活细节，写字楼、地铁、咖啡厅场景，写实摄影风格",
}

# ---------- 2. era 三段风格提示词（按 SCRIPT_PARSING.md 契约手写）----------

ERA_NEW = {
    # 质感 / 色调 / 光影 / 造型配色 / 材质
    "visualStyle": "写实电影质感，暖黄与冷白交替的城市色调，自然光为主、室内暖黄光为辅，普通人写实造型与配色，材质纹理细腻",
    # 含人物与装束（globalPrompt 的硬要求）
    "globalPrompt": "写实电影风格人物，现代都市装束，普通人写实造型，温暖明润色彩，写实摄影质感，暖黄室内光与自然光细节，当代中国南方城市背景",
    # ≤40字；只含时代感/色调/光影/材质，禁人物、服装、剧情元素
    "sceneStylePrompt": "现代都市写实，暖黄与冷白对比色调，自然光与室内暖光，生活化材质纹理",
}

# ---------- 3. 措辞替换表（有序，长句在前）----------

REPLACEMENTS = [
    # --- 风格契约短语（国漫/3D/动漫）---
    ("国漫3D动画电影风格人物", "写实电影风格人物"),
    ("国漫3D动画电影渲染质感", "写实电影渲染质感"),
    ("国漫 3D 动画渲染质感", "写实电影渲染质感"),
    ("国漫3D动画渲染质感", "写实电影渲染质感"),
    ("国漫3D动画电影质感", "写实电影质感"),
    ("国漫3D动画质感", "写实电影质感"),
    ("国漫3D渲染质感", "写实摄影质感"),
    ("3D动漫渲染质感", "写实摄影质感"),
    ("3D动漫渲染", "写实摄影"),
    ("3D渲染丝绒光泽细腻", "丝绒光泽细腻"),
    ("3D渲染材质细腻", "材质纹理细腻"),
    ("细腻3D渲染材质", "细腻材质纹理"),
    ("细腻3D渲染", "细腻材质"),
    # --- 二次元词汇 ---
    ("东方审美造型与配色", "普通人写实造型与配色"),
    ("东方审美造型", "普通人写实造型"),
    ("东方审美配色", "写实配色"),
    ("国风配色", "写实配色"),
    # --- 动漫画"粒子光效" → 实拍雨雾/光晕 ---
    ("粒子光效在灯带间浮动", "灯光在灯带间柔和晕开"),
    ("雨丝斜切画面带着粒子微光", "雨丝斜切画面在路灯下泛着微光"),
    ("雨丝粒子在光里飞散", "雨丝在光里飞散"),
    ("雨雾如淡墨粒子弥散", "雨雾在水面上弥散"),
    ("雨丝粒子在逆光里发亮", "雨丝在逆光里发亮"),
    ("雨点砸在车窗上碎成细小粒子", "雨点砸在车窗上碎成细小水珠"),
    ("雨点砸窗碎成粒子", "雨点砸窗碎成水珠"),
    ("路灯的暖光在水墙上炸开成漫天雨雾粒子", "路灯的暖光在水墙上晕开成漫天雨雾"),
    ("粒子雨效与水面反射细腻", "雨效与水面反射细腻"),
    ("雨丝粒子在路灯暖光里飞散", "雨丝在路灯暖光里飞散"),
    ("路灯暖光在水雾里炸开成粒子", "路灯暖光在水雾里晕开"),
    ("粒子光效细节", "暖光光晕细节"),
    ("粒子水墨特效", "光影质感细节"),
    # --- 非 3D 的"渲染"措辞写实化 ---
    ("衬衫布料褶皱与裤线渲染细腻", "衬衫布料褶皱与裤线质感细腻"),
    ("丝质面料光泽与垂坠感渲染细腻", "丝质面料光泽与垂坠感质感细腻"),
    ("雨痕玻璃细腻材质渲染", "雨痕玻璃细腻材质质感"),
    ("雨夜反光细腻渲染", "雨夜反光细腻质感"),
]

# 残留自检关键词
LEFTOVER = re.compile(r"国漫|3D|二次元|赛璐璐|动漫|东方审美|粒子|国风")


def replace_in_strings(node, counter):
    """就地替换所有字符串值；嵌套 JSON 字符串(episodesData[*].script)同样按纯文本处理。"""
    if isinstance(node, dict):
        for key, value in node.items():
            node[key] = replace_in_strings(value, counter)
        return node
    if isinstance(node, list):
        for i, value in enumerate(node):
            node[i] = replace_in_strings(value, counter)
        return node
    if isinstance(node, str):
        for old, new in REPLACEMENTS:
            hits = node.count(old)
            if hits:
                counter[old] += hits
                node = node.replace(old, new)
        return node
    return node


def collect_leftover(node, path="", out=None):
    """收集仍含动漫/3D 关键词的字符串路径。"""
    if out is None:
        out = []
    if isinstance(node, dict):
        for key, value in node.items():
            collect_leftover(value, f"{path}.{key}" if path else key, out)
    elif isinstance(node, list):
        for i, value in enumerate(node):
            collect_leftover(value, f"{path}[{i}]", out)
    elif isinstance(node, str) and LEFTOVER.search(node):
        out.append((path, node))
    return out


def main():
    if len(sys.argv) < 2:
        print("用法: python3 scripts/migrate-drama-workflow-style.py <workflow-cloud.json>")
        return 1
    path = sys.argv[1]

    with open(path, encoding="utf-8") as fh:
        raw = fh.read()
    data = json.loads(raw)

    # --- 元数据 ---
    assets = data.get("projectAssets", {})
    meta_report = []
    for key, value in META_NEW.items():
        old = assets.get(key)
        assets[key] = value
        meta_report.append((key, old, value))

    # --- era 两处副本 ---
    era_report = []
    for era_path, era in (
        ("projectAssets.era", assets.get("era")),
        ("currentEpisodeData.era", data.get("currentEpisodeData", {}).get("era")),
    ):
        if not isinstance(era, dict):
            continue
        for key, value in ERA_NEW.items():
            old = era.get(key)
            era[key] = value
            era_report.append((f"{era_path}.{key}", old, value))

    # --- 全量措辞替换 ---
    counter = Counter()
    replace_in_strings(data, counter)

    # --- 自检：不应再有动漫/3D 残留 ---
    leftover = collect_leftover(data)

    out = json.dumps(data, ensure_ascii=False, indent=2)
    # 确认与原文件同为"2 空格缩进 + 不带尾换行"格式，避免无谓 diff
    fmt_matches = json.dumps(json.loads(raw), ensure_ascii=False, indent=2) == raw

    with open(path, "w", encoding="utf-8") as fh:
        fh.write(out)

    print("== 元数据 ==")
    for key, old, new in meta_report:
        print(f"  {key:22s} {old!r} -> {new!r}")
    print("\n== era ==")
    for key, old, new in era_report:
        print(f"  {key}\n      旧: {old}\n      新: {new}")
    print("\n== 措辞替换统计 ==")
    total = 0
    for old, _ in REPLACEMENTS:
        if counter.get(old):
            print(f"  {counter[old]:5d}x  {old}  ->  {[n for o, n in REPLACEMENTS if o == old][0]}")
            total += counter[old]
    print(f"  合计替换 {total} 处")
    print(f"\n格式与原文件一致(2空格缩进/无尾换行): {fmt_matches}")
    print(f"残留动漫/3D 关键词的字符串: {len(leftover)}")
    for p, s in leftover[:10]:
        print(f"    {p}: {s[:120]}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
